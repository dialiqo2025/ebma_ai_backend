import { promises as dns } from "node:dns";

/**
 * Hybrid work-email signup gate:
 * - Blocks free / disposable mailbox domains for *new* signups
 * - Existing accounts (any domain) can still sign in / finish verification
 * - Optional allowlist overrides the block for specific company domains
 */

const WORK_EMAIL_MESSAGE =
  "Use your work email. Personal or temporary addresses (Gmail, Outlook, Yopmail, etc.) aren’t supported for new accounts.";

/** Common free consumer + disposable / temporary mailbox providers. */
const BUILTIN_BLOCKED_DOMAINS = [
  // Google
  "gmail.com",
  "googlemail.com",
  // Microsoft consumer
  "outlook.com",
  "outlook.in",
  "hotmail.com",
  "hotmail.co.uk",
  "hotmail.fr",
  "live.com",
  "live.in",
  "msn.com",
  // Yahoo / AOL
  "yahoo.com",
  "yahoo.co.in",
  "yahoo.co.uk",
  "ymail.com",
  "aol.com",
  // Apple
  "icloud.com",
  "me.com",
  "mac.com",
  // Other consumer
  "proton.me",
  "protonmail.com",
  "zoho.com",
  "zohomail.com",
  "gmx.com",
  "gmx.net",
  "mail.com",
  "inbox.com",
  "rediffmail.com",
  // Disposable / temp
  "yopmail.com",
  "yopmail.fr",
  "mailinator.com",
  "guerrillamail.com",
  "guerrillamail.de",
  "guerrillamail.net",
  "guerrillamail.org",
  "sharklasers.com",
  "grr.la",
  "tempmail.com",
  "temp-mail.org",
  "temp-mail.io",
  "10minutemail.com",
  "10minutemail.net",
  "trashmail.com",
  "trashmail.me",
  "discard.email",
  "discardmail.com",
  "mailnesia.com",
  "maildrop.cc",
  "getnada.com",
  "nada.email",
  "emailondeck.com",
  "fakeinbox.com",
  "throwawaymail.com",
  "moakt.com",
  "mintemail.com",
  "mytemp.email",
  "tmpmail.org",
  "tmpmail.net",
  "dispostable.com",
  "mailcatch.com",
  "mailnull.com",
  "spamgourmet.com",
  "sharkemail.com",
] as const;

const parseDomainList = (raw: string | undefined) =>
  (raw || "")
    .split(",")
    .map((part) => part.trim().toLowerCase().replace(/^@/, ""))
    .filter(Boolean);

let disposableDomains: Set<string> | null = null;

/** ~120k temporary-mail domains from the `disposable-email-domains` package, loaded on first use. */
const disposableDomainSet = () => {
  if (!disposableDomains) {
    try {
      const list = require("disposable-email-domains") as unknown;
      disposableDomains = new Set(Array.isArray(list) ? (list as string[]) : []);
    } catch (error) {
      console.error("Could not load disposable-email-domains; using the built-in list only:", error);
      disposableDomains = new Set();
    }
  }
  return disposableDomains;
};

const blockedDomainSet = () => {
  const set = new Set<string>(BUILTIN_BLOCKED_DOMAINS);
  for (const domain of parseDomainList(process.env.SIGNUP_BLOCKED_EMAIL_DOMAINS)) {
    set.add(domain);
  }
  return set;
};

const allowedDomainSet = () => new Set(parseDomainList(process.env.SIGNUP_ALLOWED_EMAIL_DOMAINS));

export const workEmailSignupEnabled = () => {
  const raw = (process.env.SIGNUP_REQUIRE_WORK_EMAIL || "true").trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "off" && raw !== "no";
};

/** Labels of letters, digits and hyphens; the last label (TLD) is letters only, or punycode. */
const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;

export const extractEmailDomain = (email: string) => {
  const normalized = email.trim().toLowerCase();
  const at = normalized.lastIndexOf("@");
  if (at <= 0 || at === normalized.length - 1) return null;
  const domain = normalized.slice(at + 1).replace(/\.+$/, "");
  if (!domain || domain.length > 253 || !DOMAIN_RE.test(domain)) return null;
  return domain;
};

export const isBlockedSignupEmailDomain = (email: string) => {
  const domain = extractEmailDomain(email);
  if (!domain) return true;
  if (allowedDomainSet().has(domain)) return false;
  return blockedDomainSet().has(domain) || disposableDomainSet().has(domain);
};

export type WorkEmailGateResult =
  | { ok: true }
  | { ok: false; message: string; code: "work_email_required" };

/** Reject free/disposable domains for new account creation. */
export const assertWorkEmailForSignup = (email: string): WorkEmailGateResult => {
  if (!workEmailSignupEnabled()) return { ok: true };
  if (!isBlockedSignupEmailDomain(email)) return { ok: true };
  return { ok: false, message: WORK_EMAIL_MESSAGE, code: "work_email_required" };
};

export const WORK_EMAIL_REQUIRED_MESSAGE = WORK_EMAIL_MESSAGE;

// ---------------------------------------------------------------------------
// Full check: format + blocklists + "can this domain receive email" (MX lookup)
// ---------------------------------------------------------------------------

export const INVALID_EMAIL_MESSAGE = "Enter a valid email address.";
export const EMAIL_DOMAIN_INVALID_MESSAGE =
  "This email domain can't receive email. Check the address or use your work email.";

export type EmailCheckFailureCode = "invalid_email" | "work_email_required" | "email_domain_invalid";

export type EmailCheckResult =
  | { ok: true; email: string; domain: string }
  | { ok: false; code: EmailCheckFailureCode; message: string };

/** `ok` has a mail server, `no_mail` definitely has none, `unknown` = DNS didn't answer. */
export type DomainMailStatus = "ok" | "no_mail" | "unknown";
export type MxResolver = (domain: string) => Promise<{ exchange: string; priority: number }[]>;

const mxCheckEnabled = () => {
  const raw = (process.env.SIGNUP_EMAIL_MX_CHECK || "true").trim().toLowerCase();
  return raw !== "0" && raw !== "false" && raw !== "off" && raw !== "no";
};

const MX_TIMEOUT_MS = 3_000;
const MX_CACHE_TTL_MS = 60 * 60 * 1000;
const MX_CACHE_MAX = 5_000;
const mxCache = new Map<string, { status: Exclude<DomainMailStatus, "unknown">; at: number }>();

const defaultMxResolver: MxResolver = (domain) =>
  new dns.Resolver({ timeout: MX_TIMEOUT_MS, tries: 1 }).resolveMx(domain);

/** DNS answers that mean "this domain has no mail server", as opposed to "DNS is unreachable". */
const DEFINITIVE_NO_MAIL_CODES = new Set(["ENOTFOUND", "ENODATA", "NXDOMAIN"]);

const withTimeout = <T>(promise: Promise<T>, ms: number) =>
  new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(Object.assign(new Error("MX lookup timed out"), { code: "ETIMEOUT" })),
      ms,
    );
    timer.unref();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });

export const checkDomainReceivesMail = async (
  domain: string,
  resolveMx: MxResolver = defaultMxResolver,
): Promise<DomainMailStatus> => {
  const cached = mxCache.get(domain);
  if (cached && Date.now() - cached.at < MX_CACHE_TTL_MS) return cached.status;

  let status: DomainMailStatus;
  try {
    const records = await withTimeout(resolveMx(domain), MX_TIMEOUT_MS + 500);
    // A "null MX" (RFC 7505: a record whose exchange is ".") explicitly means "no mail here".
    const usable = records.filter((record) => record.exchange && record.exchange !== ".");
    status = usable.length ? "ok" : "no_mail";
  } catch (error) {
    const code = (error as { code?: string } | null)?.code ?? "";
    status = DEFINITIVE_NO_MAIL_CODES.has(code) ? "no_mail" : "unknown";
  }

  if (status !== "unknown") {
    if (mxCache.size >= MX_CACHE_MAX) mxCache.clear();
    mxCache.set(domain, { status, at: Date.now() });
  }
  return status;
};

/** Test hook: forget cached MX answers. */
export const clearMxCache = () => mxCache.clear();

/**
 * The one check for every place an account is created (self-signup, admin create/edit):
 * 1. a well-formed address with a real-looking domain,
 * 2. not a personal / disposable domain (unless `allowPersonalEmail`, or the domain is allowlisted);
 *    temporary inboxes are refused even with `allowPersonalEmail`,
 * 3. the domain has a mail server. If DNS doesn't answer, the address is allowed: the OTP email
 *    is still the final proof, and a DNS hiccup must never block real signups.
 */
export const validateSignupEmail = async (
  rawEmail: string,
  options: { allowPersonalEmail?: boolean; resolveMx?: MxResolver } = {},
): Promise<EmailCheckResult> => {
  const email = rawEmail.trim().toLowerCase();
  const at = email.lastIndexOf("@");
  const local = at > 0 ? email.slice(0, at) : "";
  const domain = extractEmailDomain(email);
  if (!domain || !local || local.length > 64 || /\s/.test(email) || local.includes("@")) {
    return { ok: false, code: "invalid_email", message: INVALID_EMAIL_MESSAGE };
  }

  const allowlisted = allowedDomainSet().has(domain);
  if (!allowlisted) {
    if (!options.allowPersonalEmail) {
      const gate = assertWorkEmailForSignup(email);
      if (!gate.ok) return { ok: false, code: gate.code, message: gate.message };
    } else if (disposableDomainSet().has(domain)) {
      return { ok: false, code: "work_email_required", message: WORK_EMAIL_MESSAGE };
    }

    if (mxCheckEnabled()) {
      const status = await checkDomainReceivesMail(domain, options.resolveMx);
      if (status === "no_mail") {
        return { ok: false, code: "email_domain_invalid", message: EMAIL_DOMAIN_INVALID_MESSAGE };
      }
    }
  }

  return { ok: true, email, domain };
};

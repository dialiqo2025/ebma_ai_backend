import type { NextFunction, Request, Response } from "express";
import { HttpStatusCodes as Code } from "../utils/httpType.util";

/**
 * Cloudflare Turnstile (bot check) for sign-up. Off until TURNSTILE_SECRET_KEY is set, so
 * nothing changes before the frontend widget is live. The frontend sends the widget token as
 * `turnstileToken` in the body or the `cf-turnstile-response` header.
 */

const VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const VERIFY_TIMEOUT_MS = 5_000;

const reject = (res: Response, message: string) =>
  res.status(Code.BAD_REQUEST).json({
    success: false,
    message,
    data: { code: "bot_check_failed" },
  });

export const turnstileGuard = async (req: Request, res: Response, next: NextFunction) => {
  const secret = process.env.TURNSTILE_SECRET_KEY?.trim();
  if (!secret) return next();

  const body = req.body as { turnstileToken?: unknown } | undefined;
  const header = req.headers["cf-turnstile-response"];
  const token =
    (typeof body?.turnstileToken === "string" && body.turnstileToken) ||
    (typeof header === "string" && header) ||
    "";
  if (!token) return reject(res, "Please complete the verification check and try again.");

  try {
    const form = new URLSearchParams({ secret, response: token });
    if (req.ip) form.set("remoteip", req.ip);
    const response = await fetch(VERIFY_URL, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    });
    const result = (await response.json()) as { success?: boolean; "error-codes"?: string[] };
    if (result.success) return next();
    console.warn("Turnstile rejected sign-up:", result["error-codes"]);
    return reject(res, "Verification check failed. Refresh the page and try again.");
  } catch (error) {
    // Cloudflare unreachable: let the request through; rate limits and the OTP still apply.
    console.error("Turnstile verification unavailable, allowing request:", error);
    return next();
  }
};

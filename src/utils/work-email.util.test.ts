import test from "node:test";
import assert from "node:assert/strict";

import {
  type MxResolver,
  checkDomainReceivesMail,
  clearMxCache,
  extractEmailDomain,
  validateSignupEmail,
} from "./work-email.util";

const dnsError = (code: string) => Object.assign(new Error(code), { code });
const hasMx: MxResolver = async () => [{ exchange: "mx.example.net", priority: 10 }];
const noDomain: MxResolver = async () => {
  throw dnsError("ENOTFOUND");
};
const noMxRecords: MxResolver = async () => {
  throw dnsError("ENODATA");
};
const dnsDown: MxResolver = async () => {
  throw dnsError("ETIMEOUT");
};

test.beforeEach(() => {
  clearMxCache();
  delete process.env.SIGNUP_ALLOWED_EMAIL_DOMAINS;
  delete process.env.SIGNUP_EMAIL_MX_CHECK;
  delete process.env.SIGNUP_REQUIRE_WORK_EMAIL;
});

test("made-up domains with no mail server are rejected", async () => {
  const result = await validateSignupEmail("asd@asd.asd", { resolveMx: noDomain });
  assert.deepEqual(result.ok ? null : result.code, "email_domain_invalid");

  const noMx = await validateSignupEmail("someone@real-site-without-mail.com", { resolveMx: noMxRecords });
  assert.equal(noMx.ok ? null : noMx.code, "email_domain_invalid");
});

test("a null MX record (domain says it takes no mail) is rejected", async () => {
  const result = await validateSignupEmail("a@nomail.example", {
    resolveMx: async () => [{ exchange: ".", priority: 0 }],
  });
  assert.equal(result.ok ? null : result.code, "email_domain_invalid");
});

test("work email on a domain with a mail server passes, normalised", async () => {
  const result = await validateSignupEmail("  Chetan@Acme-Corp.co.in ", { resolveMx: hasMx });
  assert.deepEqual(result, { ok: true, email: "chetan@acme-corp.co.in", domain: "acme-corp.co.in" });
});

test("personal and disposable domains are refused", async () => {
  for (const email of ["x@gmail.com", "x@yopmail.com", "x@mailinator.com"]) {
    const result = await validateSignupEmail(email, { resolveMx: hasMx });
    assert.equal(result.ok ? null : result.code, "work_email_required", email);
  }
});

test("allowPersonalEmail lets Gmail through but never temporary inboxes or dead domains", async () => {
  const gmail = await validateSignupEmail("x@gmail.com", { allowPersonalEmail: true, resolveMx: hasMx });
  assert.equal(gmail.ok, true);

  const temp = await validateSignupEmail("x@yopmail.com", { allowPersonalEmail: true, resolveMx: hasMx });
  assert.equal(temp.ok ? null : temp.code, "work_email_required");

  const fake = await validateSignupEmail("x@asd.asd", { allowPersonalEmail: true, resolveMx: noDomain });
  assert.equal(fake.ok ? null : fake.code, "email_domain_invalid");
});

test("allowlisted domains pass without any lookup", async () => {
  process.env.SIGNUP_ALLOWED_EMAIL_DOMAINS = "partner.example";
  let looked = false;
  const result = await validateSignupEmail("x@partner.example", {
    resolveMx: async () => {
      looked = true;
      return [];
    },
  });
  assert.equal(result.ok, true);
  assert.equal(looked, false);
});

test("a DNS outage never blocks a signup", async () => {
  const result = await validateSignupEmail("x@acme.com", { resolveMx: dnsDown });
  assert.equal(result.ok, true);
});

test("the MX check can be switched off", async () => {
  process.env.SIGNUP_EMAIL_MX_CHECK = "false";
  const result = await validateSignupEmail("asd@asd.asd", { resolveMx: noDomain });
  assert.equal(result.ok, true);
});

test("malformed addresses are rejected before any lookup", async () => {
  for (const email of ["a@b", "@acme.com", "a@acme", "a b@acme.com", "a@acme.c0m", "a@-acme.com", "a@acme..com"]) {
    const result = await validateSignupEmail(email, { resolveMx: hasMx });
    assert.equal(result.ok ? null : result.code, "invalid_email", email);
  }
  assert.equal(extractEmailDomain("a@xn--80ak6aa92e.com"), "xn--80ak6aa92e.com");
  assert.equal(extractEmailDomain("a@example.xn--p1ai"), "example.xn--p1ai");
});

test("MX answers are cached, DNS failures are not", async () => {
  let calls = 0;
  const counting: MxResolver = async () => {
    calls++;
    return [{ exchange: "mx", priority: 1 }];
  };
  await checkDomainReceivesMail("cached.example", counting);
  await checkDomainReceivesMail("cached.example", counting);
  assert.equal(calls, 1);

  let failing = 0;
  const flaky: MxResolver = async () => {
    failing++;
    throw dnsError("ESERVFAIL");
  };
  assert.equal(await checkDomainReceivesMail("flaky.example", flaky), "unknown");
  assert.equal(await checkDomainReceivesMail("flaky.example", flaky), "unknown");
  assert.equal(failing, 2);
});

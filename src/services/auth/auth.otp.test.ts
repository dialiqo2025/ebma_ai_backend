import test from "node:test";
import assert from "node:assert/strict";
import bcrypt from "bcrypt";

// Pure OTP helpers only: no query is made, so the database is never contacted.
import { checkOtpCode, generateOtpCode, otpCooldownRemaining } from "./auth.helper";

const state = async (code: string, overrides: Partial<Parameters<typeof checkOtpCode>[0]> = {}) => ({
  otp_code_hash: await bcrypt.hash(code, 4),
  otp_expires_at: new Date(Date.now() + 60_000),
  otp_attempts: 0,
  otp_sent_at: new Date(),
  ...overrides,
});

test("codes are random 6-digit strings (no more fixed 123456)", () => {
  delete process.env.OTP_FIXED_CODE;
  const codes = new Set(Array.from({ length: 200 }, () => generateOtpCode()));
  for (const code of codes) assert.match(code, /^\d{6}$/);
  assert.ok(codes.size > 190, "codes should not repeat");
});

test("OTP_FIXED_CODE works in development and is ignored in production", () => {
  const previous = process.env.NODE_ENV;
  process.env.OTP_FIXED_CODE = "123456";
  try {
    process.env.NODE_ENV = "development";
    assert.equal(generateOtpCode(), "123456");
    process.env.NODE_ENV = "production";
    const codes = new Set(Array.from({ length: 50 }, () => generateOtpCode()));
    assert.ok(codes.size > 1, "production must not use the fixed code");
  } finally {
    delete process.env.OTP_FIXED_CODE;
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
});

test("right code passes, wrong code counts an attempt", async () => {
  const s = await state("482913");
  assert.deepEqual(await checkOtpCode(s, "482913"), { ok: true });
  const wrong = await checkOtpCode(s, "000000");
  assert.equal(wrong.ok, false);
  if (!wrong.ok) {
    assert.equal(wrong.attempts, 1);
    assert.equal(wrong.clear, false);
  }
});

test("expired codes and too many attempts use up the challenge", async () => {
  const expired = await checkOtpCode(await state("111111", { otp_expires_at: new Date(Date.now() - 1) }), "111111");
  assert.equal(!expired.ok && expired.clear, true);

  const lastTry = await checkOtpCode(await state("111111", { otp_attempts: 4 }), "222222");
  assert.equal(!lastTry.ok && lastTry.clear && lastTry.code, 429);

  const locked = await checkOtpCode(await state("111111", { otp_attempts: 5 }), "111111");
  assert.equal(locked.ok, false, "even the right code fails once locked");
});

test("no pending code means nothing to verify", async () => {
  const result = await checkOtpCode(
    { otp_code_hash: null, otp_expires_at: null, otp_attempts: 0, otp_sent_at: null },
    "123456",
  );
  assert.equal(result.ok, false);
});

test("resend cooldown", () => {
  assert.equal(otpCooldownRemaining(null), 0);
  assert.ok(otpCooldownRemaining(new Date()) > 50);
  assert.equal(otpCooldownRemaining(new Date(Date.now() - 120_000)), 0);
});

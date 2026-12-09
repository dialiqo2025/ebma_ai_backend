import { eq, lt } from "drizzle-orm";
import { db } from "../../config/database/connection.database";
import { SignupRequests } from "../../schema";
import {
  OTP_RESEND_SECONDS,
  OTP_TTL_MINUTES,
  type OtpIssueResult,
  type OtpVerificationResult,
  checkOtpCode,
  deliverOtpEmail,
  generateOtpCode,
  hashOtpCode,
  normalizeEmail,
  otpCooldownRemaining,
  otpExpiryFromNow,
} from "./auth.helper";

export type SignupRequestRecord = typeof SignupRequests.$inferSelect;

const SIGNUP_REQUEST_MAX_AGE_HOURS = 24;

export const getSignupRequest = async (email: string) => {
  const [request] = await db
    .select()
    .from(SignupRequests)
    .where(eq(SignupRequests.email, normalizeEmail(email)))
    .limit(1);
  return request;
};

/**
 * Creates the pending signup, or refreshes its name/company if the person signs up again.
 * OTP state (and so the resend cooldown) is kept.
 */
export const upsertSignupRequest = async (values: {
  email: string;
  fullName: string;
  companyName: string | null;
  ip: string | null;
}) => {
  const [request] = await db
    .insert(SignupRequests)
    .values({
      email: normalizeEmail(values.email),
      full_name: values.fullName,
      company_name: values.companyName,
      ip: values.ip,
    })
    .onConflictDoUpdate({
      target: SignupRequests.email,
      set: {
        full_name: values.fullName,
        company_name: values.companyName,
        ip: values.ip,
        updated_at: new Date(),
      },
    })
    .returning();
  if (!request) throw new Error("Could not save signup request");
  return request;
};

export const issueSignupRequestOtp = async (
  request: SignupRequestRecord,
  enforceCooldown = true,
): Promise<OtpIssueResult> => {
  const retryAfter = enforceCooldown ? otpCooldownRemaining(request.otp_sent_at) : 0;
  if (retryAfter > 0) return { sent: false, reason: "cooldown", retryAfter };

  const code = generateOtpCode();
  if (!(await deliverOtpEmail({ to: request.email, name: request.full_name, code, purpose: "signup" }))) {
    return { sent: false, reason: "delivery_failed" };
  }

  await db
    .update(SignupRequests)
    .set({
      otp_code_hash: await hashOtpCode(code),
      otp_expires_at: otpExpiryFromNow(),
      otp_attempts: 0,
      otp_sent_at: new Date(),
      updated_at: new Date(),
    })
    .where(eq(SignupRequests.request_uuid, request.request_uuid));

  return { sent: true, expiresIn: OTP_TTL_MINUTES * 60, resendIn: OTP_RESEND_SECONDS };
};

export const verifySignupRequestOtp = async (
  request: SignupRequestRecord,
  code: string,
): Promise<OtpVerificationResult> => {
  const result = await checkOtpCode(request, code);
  if (result.ok) return result;

  if (result.clear || result.attempts !== undefined) {
    await db
      .update(SignupRequests)
      .set(
        result.clear
          ? { otp_code_hash: null, otp_expires_at: null, otp_attempts: 0, updated_at: new Date() }
          : { otp_attempts: result.attempts ?? 0, updated_at: new Date() },
      )
      .where(eq(SignupRequests.request_uuid, request.request_uuid));
  }
  return { ok: false, code: result.code, message: result.message };
};

/** Deletes pending signups untouched for a day. Returns how many were removed. */
export const cleanupStaleSignupRequests = async (maxAgeHours = SIGNUP_REQUEST_MAX_AGE_HOURS) => {
  const cutoff = new Date(Date.now() - maxAgeHours * 60 * 60 * 1000);
  const removed = await db
    .delete(SignupRequests)
    .where(lt(SignupRequests.updated_at, cutoff))
    .returning({ id: SignupRequests.request_uuid });
  return removed.length;
};

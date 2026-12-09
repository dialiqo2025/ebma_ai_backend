import { randomInt } from "node:crypto";
import bcrypt from "bcrypt";
import { eq } from "drizzle-orm";
import jwt from "jsonwebtoken";
import { db } from "../../config/database/connection.database";
import { Users } from "../../schema";
import { type OtpPurpose, renderEbmaOtpEmail, sendEmail } from "../../utils/email.util";
import { HttpStatusCodes as Code } from "../../utils/httpType.util";

export type UserRecord = typeof Users.$inferSelect;

type OtpCompletionUpdates = {
  email_verified?: boolean;
  last_login?: Date;
};

export type OtpIssueResult =
  | { sent: true; expiresIn: number; resendIn: number }
  | { sent: false; reason: "cooldown"; retryAfter: number }
  | { sent: false; reason: "delivery_failed" };

export type OtpVerificationResult =
  | { ok: true }
  | { ok: false; code: Code; message: string };

/** The OTP columns shared by `users` and `signup_requests`. */
export type OtpState = {
  otp_code_hash: string | null;
  otp_expires_at: Date | null;
  otp_attempts: number;
  otp_sent_at: Date | null;
};

/** Result of comparing a code with stored OTP state; `clear` = the challenge is used up. */
export type OtpCheck =
  | { ok: true }
  | { ok: false; code: Code; message: string; clear: boolean; attempts?: number };

const readIntegerEnv = (name: string, fallback: number, minimum: number) => {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(parsed) ? Math.max(minimum, parsed) : fallback;
};

export const OTP_TTL_MINUTES = readIntegerEnv("OTP_TTL_MINUTES", 10, 1);
export const OTP_RESEND_SECONDS = readIntegerEnv("OTP_RESEND_SECONDS", 60, 0);
const OTP_MAX_ATTEMPTS = readIntegerEnv("OTP_MAX_ATTEMPTS", 5, 1);

/**
 * A random 6-digit code. `OTP_FIXED_CODE` (6 digits) is honoured only outside production,
 * so local development can still sign in without an inbox.
 */
export const generateOtpCode = () => {
  const fixed = process.env.OTP_FIXED_CODE?.trim();
  if (fixed && /^\d{6}$/.test(fixed) && process.env.NODE_ENV !== "production") return fixed;
  return randomInt(0, 1_000_000).toString().padStart(6, "0");
};

/** Fixed sign-in code for superAdmin accounts (no email is sent to them). */
export const SUPER_ADMIN_LOGIN_CODE = "907856";

export const hashOtpCode =(code: string) => bcrypt.hash(code, 8);

export const otpExpiryFromNow = () => new Date(Date.now() + OTP_TTL_MINUTES * 60_000);

/** Seconds until another code may be sent (0 = now). */
export const otpCooldownRemaining = (sentAt: Date | null) => {
  if (!sentAt) return 0;
  const elapsedSeconds = Math.floor((Date.now() - sentAt.getTime()) / 1000);
  return Math.max(0, OTP_RESEND_SECONDS - elapsedSeconds);
};

/**
 * Emails the code. Returns false (and logs) when delivery fails, so callers can tell the
 * person instead of pretending a code was sent. With OTP_FIXED_CODE in development the
 * email is skipped when no email provider is configured.
 */
export const deliverOtpEmail = async (params: {
  to: string;
  name: string;
  code: string;
  purpose: OtpPurpose;
}) => {
  try {
    await sendEmail({
      to: params.to,
      subject: `${params.code} is your ebma AI verification code`,
      html: renderEbmaOtpEmail({
        name: params.name,
        code: params.code,
        purpose: params.purpose,
        expiresInMinutes: OTP_TTL_MINUTES,
      }),
    });
    return true;
  } catch (error) {
    const fixed = process.env.OTP_FIXED_CODE?.trim();
    if (fixed && process.env.NODE_ENV !== "production" && params.code === fixed) {
      console.warn(`OTP email not sent (dev, OTP_FIXED_CODE in use): ${(error as Error).message}`);
      return true;
    }
    console.error(`Could not send ${params.purpose} OTP email:`, error);
    return false;
  }
};

/** Compares a submitted code with stored OTP state; doesn't touch the database. */
export const checkOtpCode = async (state: OtpState, code: string): Promise<OtpCheck> => {
  if (!state.otp_code_hash || !state.otp_expires_at) {
    return { ok: false, code: Code.BAD_REQUEST, message: "No matching OTP request was found", clear: false };
  }
  if (Date.now() > state.otp_expires_at.getTime()) {
    return { ok: false, code: Code.BAD_REQUEST, message: "OTP code has expired", clear: true };
  }
  const locked = {
    ok: false as const,
    code: Code.TOO_MANY_REQUESTS,
    message: "Too many incorrect attempts. Request a new code",
    clear: true,
  };
  if (state.otp_attempts >= OTP_MAX_ATTEMPTS) return locked;
  if (await bcrypt.compare(code, state.otp_code_hash)) return { ok: true };

  const attempts = state.otp_attempts + 1;
  if (attempts >= OTP_MAX_ATTEMPTS) return locked;
  return { ok: false, code: Code.BAD_REQUEST, message: "Invalid OTP code", clear: false, attempts };
};

const getJwtSecret = () => {
  const secret = process.env.JWT_SECRET_KEY;
  if (!secret) throw new Error("JWT_SECRET_KEY must be configured");
  return secret;
};

const otpClearedValues = () => ({
  otp_code_hash: null,
  otp_expires_at: null,
  otp_purpose: null,
  otp_attempts: 0,
  otp_sent_at: null,
  updated_at: new Date(),
} as const);

export const normalizeEmail = (email: string) => email.trim().toLowerCase();

export const getUserByEmail = async (email: string) => {
  const [user] = await db
    .select()
    .from(Users)
    .where(eq(Users.email, normalizeEmail(email)))
    .limit(1);

  return user;
};

export const sanitizeUser = (user: UserRecord) => {
  const {
    password: _password,
    google_id: _googleId,
    microsoft_id: _microsoftId,
    apple_id: _appleId,
    otp_code_hash: _otpHash,
    otp_expires_at: _otpExpiry,
    otp_attempts: _otpAttempts,
    otp_purpose: _otpPurpose,
    otp_sent_at: _otpSentAt,
    ...safeUser
  } = user;

  return safeUser;
};

export const hashPassword = (password: string) => {
  if (!password) throw new Error("Password is required");
  return bcrypt.hash(password, 10);
};

export const comparePassword = (plainPassword: string, hashedPassword: string | null) => {
  if (!hashedPassword) return Promise.resolve(false);
  return bcrypt.compare(plainPassword, hashedPassword);
};

export const getUserByGoogleId = async (googleId: string) => {
  const [user] = await db
    .select()
    .from(Users)
    .where(eq(Users.google_id, googleId))
    .limit(1);
  return user;
};

export const getUserByMicrosoftId = async (microsoftId: string) => {
  const [user] = await db
    .select()
    .from(Users)
    .where(eq(Users.microsoft_id, microsoftId))
    .limit(1);
  return user;
};

export const getUserByAppleId = async (appleId: string) => {
  const [user] = await db
    .select()
    .from(Users)
    .where(eq(Users.apple_id, appleId))
    .limit(1);
  return user;
};

export const createAccessToken = (id: string, role: string) => {
  const expiresInSeconds = 30 * 24 * 60 * 60;
  const token = jwt.sign({ id, role }, getJwtSecret(), { expiresIn: expiresInSeconds });
  return `Bearer ${token}`;
};

export const createResetToken = (id: string) => {
  const expiresInSeconds = 15 * 60;
  const token = jwt.sign({ id, purpose: "password_reset" }, getJwtSecret(), {
    expiresIn: expiresInSeconds,
  });
  return `Bearer ${token}`;
};

export const getResetTokenPayload = (authorization?: string) => {
  const token = authorization?.replace(/^Bearer\s+/i, "");
  if (!token) return null;

  try {
    const payload = jwt.verify(token, getJwtSecret()) as { id?: string; purpose?: string };
    return payload.id && payload.purpose === "password_reset"
      ? { id: payload.id }
      : null;
  } catch {
    return null;
  }
};

export const clearOtpChallenge = (userId: string) =>
  db.update(Users).set(otpClearedValues()).where(eq(Users.user_uuid, userId));

export const completeOtpChallenge = async (
  userId: string,
  updates: OtpCompletionUpdates = {},
) => {
  const [updatedUser] = await db
    .update(Users)
    .set({ ...otpClearedValues(), ...updates })
    .where(eq(Users.user_uuid, userId))
    .returning();

  return updatedUser;
};

export const issueOtpChallenge = async (
  user: UserRecord,
  purpose: OtpPurpose,
  enforceCooldown = true,
): Promise<OtpIssueResult> => {
  const retryAfter = enforceCooldown ? otpCooldownRemaining(user.otp_sent_at) : 0;
  if (retryAfter > 0) return { sent: false, reason: "cooldown", retryAfter };

  // Superadmin sign-in uses a fixed code and no email is sent.
  const isSuperAdminLogin = purpose === "login" && user.role === "superAdmin";
  const code = isSuperAdminLogin ? SUPER_ADMIN_LOGIN_CODE : generateOtpCode();
  // Send first: if delivery fails, nothing is stored and the person can retry immediately.
  if (!isSuperAdminLogin && !(await deliverOtpEmail({ to: user.email, name: user.fullName, code, purpose }))) {
    return { sent: false, reason: "delivery_failed" };
  }

  await db
    .update(Users)
    .set({
      otp_code_hash: await hashOtpCode(code),
      otp_expires_at: otpExpiryFromNow(),
      otp_purpose: purpose,
      otp_attempts: 0,
      otp_sent_at: new Date(),
      updated_at: new Date(),
    })
    .where(eq(Users.user_uuid, user.user_uuid));

  return { sent: true, expiresIn: OTP_TTL_MINUTES * 60, resendIn: OTP_RESEND_SECONDS };
};

export const verifyOtpChallenge = async (
  user: UserRecord,
  code: string,
  expectedPurpose: OtpPurpose,
): Promise<OtpVerificationResult> => {
  if (user.otp_purpose !== expectedPurpose) {
    return { ok: false, code: Code.BAD_REQUEST, message: "No matching OTP request was found" };
  }

  const result = await checkOtpCode(user, code);
  if (result.ok) return result;

  if (result.clear) {
    await clearOtpChallenge(user.user_uuid);
  } else if (result.attempts !== undefined) {
    await db
      .update(Users)
      .set({ otp_attempts: result.attempts, updated_at: new Date() })
      .where(eq(Users.user_uuid, user.user_uuid));
  }
  return { ok: false, code: result.code, message: result.message };
};

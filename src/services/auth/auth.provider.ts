import { eq } from "drizzle-orm";
import { db } from "../../config/database/connection.database";
import { SignupRequests, Users } from "../../schema";
import { GenResObj } from "../../utils/responseFormat.util";
import { HttpStatusCodes as Code } from "../../utils/httpType.util";
import { sendUserPasswordUpdatedEmail } from "../user/user.helper";
import { ensureDefaultPaygSubscription } from "../billing/billing.provider";
import {
  clearOtpChallenge,
  comparePassword,
  completeOtpChallenge,
  createResetToken,
  createAccessToken,
  getResetTokenPayload,
  getUserByEmail,
  hashPassword,
  issueOtpChallenge,
  normalizeEmail,
  type OtpIssueResult,
  sanitizeUser,
  type UserRecord,
  verifyOtpChallenge,
} from "./auth.helper";
import {
  getSignupRequest,
  issueSignupRequestOtp,
  upsertSignupRequest,
  verifySignupRequestOtp,
} from "./signup-request.helper";
import {
  otpEmailType,
  passwordResetOtpVerifyType,
  resetPasswordType,
  signInOtpVerifyType,
  signInType,
  signUpOtpVerifyType,
  signUpType,
  updateProfileType,
} from "./auth.validate";
import { validateSignupEmail } from "../../utils/work-email.util";

/** Response for an OTP that wasn't sent: resend cooldown (429) or email delivery failure (503). */
const otpNotSentResponse = (
  otp: Exclude<OtpIssueResult, { sent: true }>,
  cooldownMessage: string,
  extra: Record<string, unknown> = {},
) =>
  otp.reason === "cooldown"
    ? GenResObj(Code.TOO_MANY_REQUESTS, false, cooldownMessage, { retryAfter: otp.retryAfter, ...extra })
    : GenResObj(
        Code.SERVICE_UNAVAILABLE,
        false,
        "We couldn't send the verification code right now. Please try again in a minute.",
        { code: "otp_delivery_failed", ...extra },
      );

export const signUp = async (payload: signUpType, meta: { ip?: string | null } = {}) => {
  const email = normalizeEmail(payload.email);
  const existingUser = await getUserByEmail(email);

  if (existingUser) {
    if (existingUser.email_verified) {
      return GenResObj(Code.CONFLICT, false, "An account with this email already exists", {
        verificationRequired: false,
        email,
      });
    }

    // Unverified account created before pending signups existed: finish verifying it.
    const otp = await issueOtpChallenge(existingUser, "signup");
    if (!otp.sent) {
      return otpNotSentResponse(otp, "Please wait before requesting another code", {
        verificationRequired: true,
        email,
      });
    }

    return GenResObj(Code.OK, true, "Verification code sent to your email", {
      user_uuid: existingUser.user_uuid,
      email: existingUser.email,
      verificationRequired: true,
      expiresIn: otp.expiresIn,
      resendIn: otp.resendIn,
    });
  }

  const emailCheck = await validateSignupEmail(email);
  if (!emailCheck.ok) {
    return GenResObj(Code.BAD_REQUEST, false, emailCheck.message, {
      code: emailCheck.code,
      verificationRequired: false,
      email,
    });
  }

  // No account yet: only a pending request. The user row is created once the OTP is verified.
  const request = await upsertSignupRequest({
    email,
    fullName: payload.fullName.trim(),
    companyName: payload.company_name?.trim() || null,
    ip: meta.ip ?? null,
  });
  const otp = await issueSignupRequestOtp(request);
  if (!otp.sent) {
    return otpNotSentResponse(otp, "Please wait before requesting another code", {
      verificationRequired: true,
      email,
    });
  }

  return GenResObj(Code.CREATED, true, "Verification code sent to your email", {
    email,
    verificationRequired: true,
    expiresIn: otp.expiresIn,
    resendIn: otp.resendIn,
  });
};

const signedInResponse = async (user: UserRecord, message: string) => {
  await ensureDefaultPaygSubscription(user.user_uuid);
  const token = createAccessToken(user.user_uuid, user.role);
  return GenResObj(Code.OK, true, message, { token, user: sanitizeUser(user) });
};

export const verifySignUpOtp = async (payload: signUpOtpVerifyType) => {
  const email = normalizeEmail(payload.email);
  const request = await getSignupRequest(email);

  if (request) {
    const result = await verifySignupRequestOtp(request, payload.code);
    if (!result.ok) return GenResObj(result.code, false, result.message);

    // The email is proven: create the account and drop the pending request together.
    const createdUser = await db.transaction(async (tx) => {
      const [created] = await tx
        .insert(Users)
        .values({
          fullName: request.full_name,
          company_name: request.company_name,
          email,
          password: null,
          auth_provider: "email",
          role: "user",
          email_verified: true,
          last_login: new Date(),
        })
        .onConflictDoNothing({ target: Users.email })
        .returning();
      await tx.delete(SignupRequests).where(eq(SignupRequests.request_uuid, request.request_uuid));
      return created;
    });

    // Someone created this account another way (e.g. Google) in the meantime.
    if (!createdUser) return GenResObj(Code.CONFLICT, false, "An account with this email already exists");
    return signedInResponse(createdUser, "Email verified successfully");
  }

  const user = await getUserByEmail(email);
  if (!user) return GenResObj(Code.NOT_FOUND, false, "No pending sign-up for this email. Sign up again.");
  if (user.email_verified) return GenResObj(Code.CONFLICT, false, "Email is already verified");

  const result = await verifyOtpChallenge(user, payload.code, "signup");
  if (!result.ok) return GenResObj(result.code, false, result.message);

  const verifiedUser = await completeOtpChallenge(user.user_uuid, {
    email_verified: true,
    last_login: new Date(),
  });
  if (!verifiedUser) throw new Error("Email verification failed");
  return signedInResponse(verifiedUser, "Email verified successfully");
};

export const resendSignUpOtp = async (payload: otpEmailType) => {
  const email = normalizeEmail(payload.email);
  const request = await getSignupRequest(email);

  if (request) {
    const otp = await issueSignupRequestOtp(request);
    if (!otp.sent) return otpNotSentResponse(otp, "Please wait before requesting another code");
    return GenResObj(Code.OK, true, "A new verification code was sent", {
      email,
      expiresIn: otp.expiresIn,
      resendIn: otp.resendIn,
    });
  }

  const user = await getUserByEmail(email);
  if (!user) return GenResObj(Code.NOT_FOUND, false, "No pending sign-up for this email. Sign up again.");
  if (user.email_verified) return GenResObj(Code.CONFLICT, false, "Email is already verified");

  const otp = await issueOtpChallenge(user, "signup");
  if (!otp.sent) return otpNotSentResponse(otp, "Please wait before requesting another code");

  return GenResObj(Code.OK, true, "A new verification code was sent", {
    email: user.email,
    expiresIn: otp.expiresIn,
    resendIn: otp.resendIn,
  });
};

export const signIn = async (payload: signInType) => {
  const email = normalizeEmail(payload.email);
  const user = await getUserByEmail(email);

  if (!user) {
    // Signed up but never verified: send them back to email verification.
    const request = await getSignupRequest(email);
    if (request) {
      const otp = await issueSignupRequestOtp(request);
      if (!otp.sent) {
        return otpNotSentResponse(otp, "Please wait before requesting another code", {
          verificationRequired: true,
          email,
        });
      }
      return GenResObj(Code.FORBIDDEN, false, "Verify your email before signing in", {
        verificationRequired: true,
        email,
        expiresIn: otp.expiresIn,
        resendIn: otp.resendIn,
      });
    }
    return GenResObj(Code.NOT_FOUND, false, "No account found for this email. Create an account first.");
  }
  if (!user.user_enabled) {
    return GenResObj(Code.FORBIDDEN, false, "This account has been disabled");
  }
  if (!user.email_verified) {
    const otp = await issueOtpChallenge(user, "signup");
    if (!otp.sent) {
      return otpNotSentResponse(otp, "Please wait before requesting another code", {
        verificationRequired: true,
        email: user.email,
      });
    }
    return GenResObj(Code.FORBIDDEN, false, "Verify your email before signing in", {
      verificationRequired: true,
      email: user.email,
      expiresIn: otp.expiresIn,
      resendIn: otp.resendIn,
    });
  }

  const otp = await issueOtpChallenge(user, "login");
  if (!otp.sent) return otpNotSentResponse(otp, "A sign-in code was already sent");

  return GenResObj(Code.OK, true, "Sign-in code sent", {
    otpRequired: true,
    email: user.email,
    expiresIn: otp.expiresIn,
    resendIn: otp.resendIn,
  });
};

export const verifySignInOtp = async (payload: signInOtpVerifyType) => {
  const user = await getUserByEmail(payload.email);
  if (!user) return GenResObj(Code.NOT_FOUND, false, "User not found");

  const result = await verifyOtpChallenge(user, payload.code, "login");
  if (!result.ok) return GenResObj(result.code, false, result.message);

  const signedInUser = await completeOtpChallenge(user.user_uuid, {
    last_login: new Date(),
  });

  if (!signedInUser) throw new Error("Sign-in verification failed");
  return signedInResponse(signedInUser, "Sign-in verified successfully");
};

export const updateProfile = async (req: any, payload: updateProfileType) => {
  const userId = req.user?.userId;
  if (!userId) return GenResObj(Code.UNAUTHORIZED, false, "Unauthorized");

  const [user] = await db.select().from(Users).where(eq(Users.user_uuid, userId)).limit(1);
  if (!user) return GenResObj(Code.NOT_FOUND, false, "User not found");
  if (user.email !== normalizeEmail(payload.email)) {
    return GenResObj(Code.BAD_REQUEST, false, "Email does not match");
  }
  if (!user.password) {
    return GenResObj(Code.BAD_REQUEST, false, "This account uses social login and has no password");
  }
  if (!(await comparePassword(payload.currentPassword, user.password))) {
    return GenResObj(Code.BAD_REQUEST, false, "Current password is incorrect");
  }
  if (payload.newPassword !== payload.confirmNewPassword) {
    return GenResObj(Code.BAD_REQUEST, false, "Passwords do not match");
  }

  const [updatedUser] = await db
    .update(Users)
    .set({ password: await hashPassword(payload.newPassword), updated_at: new Date() })
    .where(eq(Users.user_uuid, userId))
    .returning();
  if (!updatedUser) throw new Error("Password update failed");

  await sendUserPasswordUpdatedEmail({
    to: updatedUser.email,
    name: updatedUser.fullName,
    email: updatedUser.email,
    password: payload.newPassword,
    role: updatedUser.role,
  });

  return GenResObj(Code.OK, true, "Password updated successfully");
};

export const requestPasswordResetOtp = async (payload: otpEmailType) => {
  const user = await getUserByEmail(payload.email);
  if (!user || !user.email_verified || !user.password) {
    return GenResObj(Code.OK, true, "If that account exists, a reset code has been sent");
  }

  const otp = await issueOtpChallenge(user, "password_reset");
  if (!otp.sent) return otpNotSentResponse(otp, "Please wait before requesting another code");

  return GenResObj(Code.OK, true, "If that account exists, a reset code has been sent", {
    expiresIn: otp.expiresIn,
    resendIn: otp.resendIn,
  });
};

export const verifyPasswordResetOtp = async (payload: passwordResetOtpVerifyType) => {
  const user = await getUserByEmail(payload.email);
  if (!user) return GenResObj(Code.BAD_REQUEST, false, "Invalid or expired OTP code");

  const result = await verifyOtpChallenge(user, payload.code, "password_reset");
  if (!result.ok) return GenResObj(result.code, false, result.message);

  await clearOtpChallenge(user.user_uuid);
  return GenResObj(Code.OK, true, "OTP verified", {
    token: createResetToken(user.user_uuid),
  });
};

export const resetPassword = async (payload: resetPasswordType, authHeader?: string) => {
  const resetToken = getResetTokenPayload(authHeader);
  if (!resetToken) return GenResObj(Code.UNAUTHORIZED, false, "Reset token is invalid or expired");

  const [updatedUser] = await db
    .update(Users)
    .set({
      password: await hashPassword(payload.newPassword),
      updated_at: new Date(),
    })
    .where(eq(Users.user_uuid, resetToken.id))
    .returning();

  if (!updatedUser) return GenResObj(Code.NOT_FOUND, false, "User not found");
  await sendUserPasswordUpdatedEmail({
    to: updatedUser.email,
    name: updatedUser.fullName,
    email: updatedUser.email,
    password: payload.newPassword,
    role: updatedUser.role,
  });

  return GenResObj(Code.OK, true, "Password reset successfully");
};

export {
  getGoogleAuthUrl,
  handleGoogleCallback,
  getMicrosoftAuthUrl,
  handleMicrosoftCallback,
  getAppleAuthUrl,
  handleAppleCallback,
  oauthFailRedirect,
} from "./auth.oauth";
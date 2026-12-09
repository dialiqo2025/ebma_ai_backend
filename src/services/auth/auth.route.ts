import { Router } from "express";
import { AuthController } from "./auth.controller";
import { authCheck } from "../../middleware/jwt.middleware";
import { authRateLimit } from "../../middleware/auth-rate-limit";
import { turnstileGuard } from "../../middleware/turnstile.middleware";

const router = Router();

router.route("/sign-up").post(...authRateLimit.sendCode, turnstileGuard, AuthController.signUp);
router.route("/sign-up/verify-otp").post(...authRateLimit.verifyCode, AuthController.verifySignUpOtp);
router.route("/sign-up/resend-otp").post(...authRateLimit.sendCode, AuthController.resendSignUpOtp);

router.route("/sign-in").post(...authRateLimit.sendCode, AuthController.signIn);
router.route("/sign-in/verify-otp").post(...authRateLimit.verifyCode, AuthController.verifySignInOtp);

router.get("/google", AuthController.googleStart);
router.get("/google/callback", AuthController.googleCallback);

router.get("/microsoft", AuthController.microsoftStart);
router.get("/microsoft/callback", AuthController.microsoftCallback);

router.get("/apple", AuthController.appleStart);
router.post("/apple/callback", AuthController.appleCallback);
router.get("/apple/callback", AuthController.appleCallback);

router
  .route("/update-profile")
  .post(authCheck(["superAdmin", "admin", "tenant", "user", "superAnalyst", "compliance"]), AuthController.updateProfile);

router.route("/forgot-password/resend-otp").post(...authRateLimit.sendCode, AuthController.requestPasswordResetOtp);
router.route("/forgot-password/verify-otp").post(...authRateLimit.verifyCode, AuthController.verifyPasswordResetOtp);
router.route("/forgot-password/reset").post(AuthController.resetPassword);

export default router;

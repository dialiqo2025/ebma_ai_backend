import type { Request, RequestHandler, Response } from "express";
import { rateLimit } from "express-rate-limit";
import { HttpStatusCodes as Code } from "../utils/httpType.util";

/**
 * Rate limits for the public auth endpoints (sign-up, sign-in, OTP), so scripts can't
 * mass-create signups or spam verification emails. Counters live in this process's memory.
 * `req.ip` is the real client IP because `trust proxy` is set in src/index.ts.
 */

const positiveInteger = (name: string, fallback: number) => {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
};

const MINUTE = 60_000;

const rateLimitedHandler = (req: Request, res: Response) => {
  const resetTime = (req as Request & { rateLimit?: { resetTime?: Date } }).rateLimit?.resetTime;
  const retryAfter = resetTime ? Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000)) : 60;
  res.setHeader("Retry-After", String(retryAfter));
  res.status(Code.TOO_MANY_REQUESTS).json({
    success: false,
    message: `Too many attempts. Please try again in ${
      retryAfter >= 120 ? `${Math.ceil(retryAfter / 60)} minutes` : `${retryAfter} seconds`
    }.`,
    data: { code: "rate_limited", retryAfter },
  });
};

const emailFromBody = (req: Request) => {
  const value = (req.body as { email?: unknown } | undefined)?.email;
  return typeof value === "string" ? value.trim().toLowerCase() : "";
};

const limiter = (options: { windowMinutes: number; limit: number; byEmail?: boolean }): RequestHandler =>
  rateLimit({
    windowMs: options.windowMinutes * MINUTE,
    limit: options.limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    handler: rateLimitedHandler,
    ...(options.byEmail
      ? { keyGenerator: (req: Request) => `email:${emailFromBody(req)}`, skip: (req: Request) => !emailFromBody(req) }
      : {}),
  });

const disabled = () => {
  const raw = (process.env.AUTH_RATE_LIMIT || "true").trim().toLowerCase();
  return raw === "0" || raw === "false" || raw === "off" || raw === "no";
};

const passThrough: RequestHandler = (_req, _res, next) => next();

const build = () => {
  if (disabled()) return { sendCode: [passThrough], verifyCode: [passThrough] };
  return {
    /** Endpoints that send an email: per IP and per email address. */
    sendCode: [
      limiter({
        windowMinutes: positiveInteger("AUTH_SEND_LIMIT_WINDOW_MIN", 15),
        limit: positiveInteger("AUTH_SEND_LIMIT_PER_IP", 10),
      }),
      limiter({
        windowMinutes: 60,
        limit: positiveInteger("AUTH_SEND_LIMIT_PER_EMAIL", 5),
        byEmail: true,
      }),
    ],
    /** Code checks; the per-code attempt limit (OTP_MAX_ATTEMPTS) still applies on top. */
    verifyCode: [
      limiter({
        windowMinutes: positiveInteger("AUTH_SEND_LIMIT_WINDOW_MIN", 15),
        limit: positiveInteger("AUTH_VERIFY_LIMIT_PER_IP", 20),
      }),
    ],
  };
};

export const authRateLimit = build();

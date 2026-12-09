import express from "express";
import cors from "cors";
import "dotenv/config";
import http from "http";
import multer from "multer";
import { connectDB } from "./config/database/connection.database";
import router from "./services/route";
import { ZodError } from "zod";
import { BillingController } from "./services/billing/billing.controller";
import { observabilityRequestContext } from "./services/observability/observability.context";
import { apiTransactionMonitor } from "./services/observability/observability.middleware";
import { startObservabilityCleanup } from "./jobs/observability-cleanup";
import { startGpuHealthMonitor } from "./jobs/gpu-health-monitor";
import { startSignupRequestCleanup } from "./jobs/signup-request-cleanup";

const app = express();
const server = http.createServer(app);

const port = Number(process.env.PORT ?? 5002);

app.use("/api/v1/billing/webhook", express.raw({ type: "application/json" }));
app.post("/api/v1/billing/webhook", (req, res) => void BillingController.webhook(req, res));
app.use("/api/v1/billing/webhook/razorpay", express.raw({ type: "application/json" }));
app.post("/api/v1/billing/webhook/razorpay", (req, res) =>
  void BillingController.razorpayWebhook(req, res),
);
// Voice agent webhook is HMAC-signed over the exact bytes: keep the raw body.
app.use("/api/v1/voice/agent-events", express.raw({ type: "application/json", limit: "64kb" }));
// Phone-call bot config for the LiveKit agent: HMAC-signed over the exact bytes too.
app.use("/api/v1/voice/sip-config", express.raw({ type: "application/json", limit: "16kb" }));
// Needed so req.ip / X-Forwarded-For resolve correctly behind proxies.
app.set("trust proxy", 1);

// A long Arabic recording's transcript and segments can exceed the default limit.
app.patch("/api/v1/stt/transcriptions/:transcription_uuid", express.json({ limit: "5mb" }));
app.use(express.json({ limit: "256kb" }));
app.use(express.urlencoded({ extended: true, limit: "256kb" }));
app.use(observabilityRequestContext);
app.use(apiTransactionMonitor);

const corsOrigins = [
  process.env.CORS_ORIGINS,
  process.env.SITE_URL,
  process.env.PORTAL_URL,
  process.env.NEXT_PUBLIC_SITE_URL,
  process.env.NEXT_PUBLIC_PORTAL_URL,
  "http://localhost:3000",
  "http://localhost:3001",
  "http://127.0.0.1:3000",
  "http://127.0.0.1:3001",
  "ebma.ai",
  "https://ebma.ai",
  "www.ebma.ai",
  "https://www.ebma.ai",
  "https://ebma-ai-website.onrender.com",
  "https://ebma-ai-frontend.onrender.com",
  "admin.ebma.ai",
  "https://admin.ebma.ai",
  "https://admin.ebma.ai/"
]
  .filter(Boolean)
  .join(",")
  .split(",")
  .map((value) => value.trim().replace(/\/$/, ""))
  .filter(Boolean);

app.use(
  cors({
    origin: (origin, callback) => {
      // Allow non-browser tools (no Origin) and allowlisted marketing/portal origins.
      if (!origin || corsOrigins.includes(origin.replace(/\/$/, ""))) {
        callback(null, true);
        return;
      }
      callback(null, false);
    },
    credentials: true,
  }),
);

app.get("/api/v1/health", (_req, res) => {
  return res.status(200).json({
    success: true,
    message: "Server is running",
    data: null,
  });
});

app.use("/api/v1", router);

app.use((
  error: unknown,
  _req: express.Request,
  res: express.Response,
  _next: express.NextFunction,
) => {
  if (error instanceof ZodError) {
    return res.status(422).json({
      success: false,
      message: "Validation failed",
      data: error.issues.map((issue) => ({
        field: issue.path.join("."),
        message: issue.message,
      })),
    });
  }

  if (error instanceof multer.MulterError) {
    const tooLarge = error.code === "LIMIT_FILE_SIZE";
    return res.status(tooLarge ? 413 : 400).json({
      success: false,
      message: tooLarge
        ? "Uploaded file exceeds the size limit"
        : error.message || "File upload failed",
      data: { code: error.code },
    });
  }

  console.error("Unhandled request error:", error);
  return res.status(500).json({
    success: false,
    message: "Internal server error",
    data: null,
  });
});

server.listen(port, async () => {
  try {
    await connectDB();
    startObservabilityCleanup();
    startSignupRequestCleanup();
    startGpuHealthMonitor();
    console.log(`Server is running on ${port}`);
  } catch (error) {
    console.log("Getting error for server start :", process.env.PORT);
  }
});

declare global {
  namespace Express {
    interface Request {
      user?: any;
    }
  }
}

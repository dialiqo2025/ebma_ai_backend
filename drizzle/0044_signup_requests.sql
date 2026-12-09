-- Pending self-signups: the users row is created only after the email OTP is verified.
CREATE TABLE IF NOT EXISTS "signup_requests" (
	"request_uuid" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" varchar(255) NOT NULL,
	"full_name" varchar(255) NOT NULL,
	"company_name" varchar(255),
	"otp_code_hash" varchar(255),
	"otp_expires_at" timestamp,
	"otp_attempts" integer DEFAULT 0 NOT NULL,
	"otp_sent_at" timestamp,
	"ip" varchar(64),
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "signup_requests_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "signup_requests_updated_idx" ON "signup_requests" USING btree ("updated_at");

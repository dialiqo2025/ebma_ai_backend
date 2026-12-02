-- voice_bots already exists on the production database (created outside this repo); IF NOT EXISTS keeps
-- this migration a no-op there and creates the table everywhere else.
CREATE TABLE IF NOT EXISTS "voice_bots" (
	"bot_uuid" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_uuid" uuid NOT NULL REFERENCES "users"("user_uuid") ON DELETE CASCADE,
	"name" varchar(120) NOT NULL,
	"system_prompt" text NOT NULL,
	"greeting" text DEFAULT '' NOT NULL,
	"language" varchar(8) DEFAULT 'hi' NOT NULL,
	"stt_mode" varchar(16) DEFAULT 'native' NOT NULL,
	"end_silence_ms" integer DEFAULT 700 NOT NULL,
	"voice_mode" varchar(16) DEFAULT 'default' NOT NULL,
	"voice_id" varchar(255),
	"speed" real DEFAULT 1 NOT NULL,
	"pitch" real DEFAULT 1 NOT NULL,
	"temperature" real DEFAULT 0.4 NOT NULL,
	"barge_in" boolean DEFAULT true NOT NULL,
	"silence_timeout_s" integer DEFAULT 15 NOT NULL,
	"max_duration_s" integer DEFAULT 600 NOT NULL,
	"handoff_enabled" boolean DEFAULT true NOT NULL,
	"handoff_message" text DEFAULT '' NOT NULL,
	"goodbye_message" text DEFAULT '' NOT NULL,
	"tools" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "voice_bots_user_idx" ON "voice_bots" USING btree ("user_uuid");

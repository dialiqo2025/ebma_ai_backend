import { boolean, index, integer, jsonb, pgTable, real, text, timestamp, uuid, varchar } from "drizzle-orm/pg-core";
import { Users } from "./user.schema";

/**
 * Voice bots that answer phone calls bridged in from Talkify FreeSWITCH (through livekit-sip).
 * Talkify's ai_bot record stores bot_uuid as ebma_bot_id; the LiveKit agent fetches this config per
 * call from POST /api/v1/voice/sip-config. Usage is billed to user_uuid.
 *
 * Mirrors the voice_bots table that already exists in the database (created outside this repo).
 * Phone bots use preset voices only: voice_mode "preset" + voice_id = preset id.
 * speed, pitch and tools are kept for compatibility but not used yet.
 */
export const VoiceBots = pgTable(
  "voice_bots",
  {
    bot_uuid: uuid("bot_uuid").defaultRandom().primaryKey(),
    user_uuid: uuid("user_uuid")
      .notNull()
      .references(() => Users.user_uuid, { onDelete: "cascade" }),
    name: varchar("name", { length: 120 }).notNull(),
    system_prompt: text("system_prompt").notNull(),
    greeting: text("greeting").notNull().default(""),
    language: varchar("language", { length: 8 }).notNull().default("hi"),
    stt_mode: varchar("stt_mode", { length: 16 }).notNull().default("native"),
    end_silence_ms: integer("end_silence_ms").notNull().default(700),
    voice_mode: varchar("voice_mode", { length: 16 }).notNull().default("default"),
    voice_id: varchar("voice_id", { length: 255 }),
    speed: real("speed").notNull().default(1),
    pitch: real("pitch").notNull().default(1),
    temperature: real("temperature").notNull().default(0.4),
    barge_in: boolean("barge_in").notNull().default(true),
    silence_timeout_s: integer("silence_timeout_s").notNull().default(15),
    max_duration_s: integer("max_duration_s").notNull().default(600),
    handoff_enabled: boolean("handoff_enabled").notNull().default(true),
    handoff_message: text("handoff_message").notNull().default(""),
    goodbye_message: text("goodbye_message").notNull().default(""),
    tools: jsonb("tools").notNull().default([]),
    enabled: boolean("enabled").notNull().default(true),
    created_at: timestamp("created_at", { mode: "date" }).defaultNow().notNull(),
    updated_at: timestamp("updated_at", { mode: "date" }).defaultNow().notNull(),
  },
  (table) => [index("voice_bots_user_idx").on(table.user_uuid)],
);

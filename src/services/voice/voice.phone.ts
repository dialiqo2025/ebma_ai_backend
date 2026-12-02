import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../config/database/connection.database";
import { VoiceBots } from "../../schema";
import { GenResObj } from "../../utils/responseFormat.util";
import { HttpStatusCodes as Code } from "../../utils/httpType.util";
import { ensureWallet } from "../billing/billing.provider";
import { loadPrivateUserConfig } from "../llm/llm.user.provider";
import { getTtsVoicePreset, TTS_VOICE_PRESET_IDS } from "../tts/tts.voice-presets";
import { replyLanguageRule } from "../chat/chat.helper";
import { agentSharedSecret, encryptAgentMetadata } from "./voice.crypto";
import { DEFAULT_GREETING, greetingFor, resolveAgentLlm, VOICE_LANGUAGE_CODES } from "./voice.helper";

/** agent_id the LiveKit agent reports for phone calls (billing in handleAgentEvent). */
export const PHONE_AGENT_ID = "talkify-phone-bot";

const DEFAULT_PRESET = "violet";
const languageValidator = z.enum(VOICE_LANGUAGE_CODES as [string, ...string[]]);
const silenceTimeout = z
  .number()
  .int()
  .refine((value) => value === 0 || (value >= 5 && value <= 600), "Use 0 (off) or 5-600 seconds");

/** Portal input for a phone bot (stored in voice_bots). */
export const phoneBotValidator = z
  .object({
    name: z.string().trim().min(1).max(120),
    systemPrompt: z.string().max(12000).default(""),
    greeting: z.string().trim().max(300).default(DEFAULT_GREETING.en!),
    language: languageValidator.default("auto"),
    sttMode: z.enum(["native", "mixed", "romanized"]).default("native"),
    endSilenceMs: z.number().int().min(300).max(2000).default(300),
    voicePreset: z.enum(TTS_VOICE_PRESET_IDS).default(DEFAULT_PRESET),
    temperature: z.number().min(0).max(1.5).default(0.4),
    bargeIn: z.boolean().default(true),
    silenceTimeoutS: silenceTimeout.default(15),
    maxDurationS: z.number().int().min(60).max(3600).default(600),
    handoffEnabled: z.boolean().default(true),
    handoffMessage: z.string().trim().max(300).default(""),
    goodbyeMessage: z.string().trim().max(300).default(""),
    enabled: z.boolean().default(true),
  })
  .strict();

export type PhoneBotInput = z.infer<typeof phoneBotValidator>;
type VoiceBotRow = typeof VoiceBots.$inferSelect;

const sipConfigRequest = z.object({
  ebma_bot_id: z.string().uuid(),
  room_name: z.string().regex(/^sip-[A-Za-z0-9._:@+-]{1,120}$/),
  user_identity: z.string().regex(/^[A-Za-z0-9._:@+-]{1,128}$/),
  call_uuid: z.string().max(64).optional(),
  tenant_uuid: z.string().max(64).optional(),
  did: z.string().max(64).optional(),
  caller: z.string().max(64).optional(),
  ts: z.number().int(),
});

/** Preset id of a row; rows saved elsewhere (voice_mode "default"/"clone") fall back to the default preset. */
const presetOf = (row: Pick<VoiceBotRow, "voice_mode" | "voice_id">) =>
  row.voice_mode === "preset" && row.voice_id && (TTS_VOICE_PRESET_IDS as readonly string[]).includes(row.voice_id)
    ? row.voice_id
    : DEFAULT_PRESET;

/** Language the bot listens in; anything the realtime pipeline does not support becomes auto-detect. */
const languageOf = (row: Pick<VoiceBotRow, "language">) =>
  (VOICE_LANGUAGE_CODES as string[]).includes(row.language) ? row.language : "auto";

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** Phone-call rules + the bot's own instructions. Spoken over an 8 kHz phone line. */
export const buildPhoneSystemPrompt = (bot: { instructions: string; language: string }) =>
  [
    "You are a voice assistant answering a live phone call for a business. Everything you write is spoken aloud immediately by a text-to-speech engine.",
    "",
    "Rules:",
    // the bot replies in the caller's language (voice_bots has no separate reply language)
    `- ${replyLanguageRule({ language: bot.language, replyLanguage: bot.language } as never)}`,
    "- Write Indian languages in their native script. Keep brand names and technical terms that people normally say in English as they are.",
    "- Keep every reply to one or two short sentences. Never use markdown, lists, emojis or URLs. Say numbers, dates and units the way they should be spoken.",
    "- The caller's words come from speech recognition on a phone line and may contain mistakes. Infer what they most likely meant; ask a short question only if it is genuinely unclear.",
    "- If you do not know something, say so briefly instead of guessing.",
    bot.instructions.trim() ? `\nBusiness instructions:\n${bot.instructions.trim()}` : "",
  ].join("\n");

const verifySipSignature = (rawBody: Buffer, signature?: string) => {
  const secret = agentSharedSecret();
  if (!secret || !signature) return false;
  const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature.replace(/^sha256=/, "").toLowerCase());
  return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * Called by the LiveKit agent when a phone call arrives (HMAC-signed by the shared agent secret).
 * Returns the same encrypted session metadata a portal dispatch carries, bound to the call's room.
 */
export const getSipSessionConfig = async (rawBody: Buffer, signature?: string) => {
  if (!verifySipSignature(rawBody, signature)) return GenResObj(Code.UNAUTHORIZED, false, "Invalid signature");
  let parsed: z.infer<typeof sipConfigRequest>;
  try {
    parsed = sipConfigRequest.parse(JSON.parse(rawBody.toString("utf8")));
  } catch {
    return GenResObj(Code.BAD_REQUEST, false, "Invalid request");
  }
  if (Math.abs(Date.now() / 1000 - parsed.ts) > 300) return GenResObj(Code.UNAUTHORIZED, false, "Request expired");

  const [bot] = await db.select().from(VoiceBots).where(eq(VoiceBots.bot_uuid, parsed.ebma_bot_id)).limit(1);
  if (!bot || !bot.enabled) return GenResObj(Code.NOT_FOUND, false, "Phone bot not found");

  const wallet = await ensureWallet(bot.user_uuid);
  if (!wallet || Number(wallet.balance_credits) <= 0) {
    return GenResObj(Code.PAYMENT_REQUIRED, false, "Credits exhausted", { code: "insufficient_credits" });
  }

  const language = languageOf(bot);
  const preset = getTtsVoicePreset(presetOf(bot));
  const llm = resolveAgentLlm(await loadPrivateUserConfig(bot.user_uuid));
  const silence = Math.round(bot.silence_timeout_s);
  const payload = {
    v: 1,
    exp: Math.floor(Date.now() / 1000) + 120,
    tenant_id: bot.user_uuid,
    user_id: bot.user_uuid,
    agent_id: PHONE_AGENT_ID,
    conversation_id: randomUUID(),
    room_name: parsed.room_name,
    user_identity: parsed.user_identity,
    system_prompt: buildPhoneSystemPrompt({ instructions: bot.system_prompt, language }),
    greeting: bot.greeting.trim() || greetingFor(language, language),
    language,
    stt_mode: ["native", "mixed", "romanized"].includes(bot.stt_mode) ? bot.stt_mode : "native",
    end_silence_ms: clamp(Math.round(bot.end_silence_ms), 300, 2000),
    voice_id: `seed:${preset.seed}`,
    llm: { ...llm, temperature: clamp(Number(bot.temperature), 0, 1.5) },
    max_session_seconds: clamp(Math.round(bot.max_duration_s), 60, 3600),
    phone: {
      handoff_enabled: bot.handoff_enabled,
      handoff_message: bot.handoff_message.slice(0, 500),
      goodbye_message: bot.goodbye_message.slice(0, 500),
      barge_in: bot.barge_in,
      silence_timeout_s: silence >= 5 ? Math.min(silence, 600) : 0,
    },
  };
  return GenResObj(Code.OK, true, "Phone bot config", {
    metadata: encryptAgentMetadata(payload, parsed.room_name),
    botUuid: bot.bot_uuid,
    conversationId: payload.conversation_id,
  });
};

/** Columns the portal edits; speed, pitch and tools are left as they are. */
const toRow = (input: PhoneBotInput) => ({
  name: input.name,
  system_prompt: input.systemPrompt,
  greeting: input.greeting,
  language: input.language,
  stt_mode: input.sttMode,
  end_silence_ms: input.endSilenceMs,
  voice_mode: "preset",
  voice_id: input.voicePreset,
  temperature: input.temperature,
  barge_in: input.bargeIn,
  silence_timeout_s: input.silenceTimeoutS,
  max_duration_s: input.maxDurationS,
  handoff_enabled: input.handoffEnabled,
  handoff_message: input.handoffMessage,
  goodbye_message: input.goodbyeMessage,
  enabled: input.enabled,
});

/** Row as the portal sees it: the preset voice resolved, unused columns left out. */
const toView = (row: VoiceBotRow) => ({
  bot_uuid: row.bot_uuid,
  name: row.name,
  system_prompt: row.system_prompt,
  greeting: row.greeting,
  language: languageOf(row),
  stt_mode: row.stt_mode,
  end_silence_ms: row.end_silence_ms,
  voice_preset: presetOf(row),
  temperature: row.temperature,
  barge_in: row.barge_in,
  silence_timeout_s: row.silence_timeout_s,
  max_duration_s: row.max_duration_s,
  handoff_enabled: row.handoff_enabled,
  handoff_message: row.handoff_message,
  goodbye_message: row.goodbye_message,
  enabled: row.enabled,
  created_at: row.created_at,
  updated_at: row.updated_at,
});

export const listPhoneBots = async (userUuid: string) => {
  const rows = await db
    .select()
    .from(VoiceBots)
    .where(eq(VoiceBots.user_uuid, userUuid))
    .orderBy(desc(VoiceBots.created_at));
  return GenResObj(Code.OK, true, "Phone bots fetched successfully", rows.map(toView));
};

export const createPhoneBot = async (userUuid: string, input: PhoneBotInput) => {
  const [row] = await db.insert(VoiceBots).values({ user_uuid: userUuid, ...toRow(input) }).returning();
  if (!row) return GenResObj(Code.INTERNAL_SERVER_ERROR, false, "Phone bot could not be created");
  return GenResObj(Code.CREATED, true, "Phone bot created", toView(row));
};

export const updatePhoneBot = async (userUuid: string, botUuid: string, input: PhoneBotInput) => {
  const [row] = await db
    .update(VoiceBots)
    .set({ ...toRow(input), updated_at: new Date() })
    .where(and(eq(VoiceBots.bot_uuid, botUuid), eq(VoiceBots.user_uuid, userUuid)))
    .returning();
  if (!row) return GenResObj(Code.NOT_FOUND, false, "Phone bot not found");
  return GenResObj(Code.OK, true, "Phone bot updated", toView(row));
};

export const deletePhoneBot = async (userUuid: string, botUuid: string) => {
  const [row] = await db
    .delete(VoiceBots)
    .where(and(eq(VoiceBots.bot_uuid, botUuid), eq(VoiceBots.user_uuid, userUuid)))
    .returning({ id: VoiceBots.bot_uuid });
  if (!row) return GenResObj(Code.NOT_FOUND, false, "Phone bot not found");
  return GenResObj(Code.OK, true, "Phone bot deleted");
};

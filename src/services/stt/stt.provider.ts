import { and, asc, desc, eq, ilike, lt, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { db } from "../../config/database/connection.database";
import { SttSegments, SttSessions, SttTranscriptions } from "../../schema";
import { HttpStatusCodes as Code } from "../../utils/httpType.util";
import { GenResObj } from "../../utils/responseFormat.util";
import { prepareTextForTts } from "../llm/llm.provider";
import { recordUsage } from "../billing/billing.provider";
import { hasAvailableCredits } from "../billing/billing.guard";
import { recordSttResultObservation } from "../observability/observability.provider";
import { currentRequestContext } from "../observability/observability.context";
import {
  ARABIC_STT_LANGUAGE,
  arabicUploadsEnabled,
  INDIC_STT_LANGUAGES,
  isArabicSttLanguage,
  isArabicWsJobId,
  isSttModelConfigured,
  mapProviderTranscriptionStatus,
  maxUploadBytes,
  newArabicWsJobId,
  serializeSttSegment,
  serializeSttSession,
  serializeSttTranscription,
  toSttStartMessage,
} from "./stt.helper";
import {
  buildArabicWsUrlBase,
  publicSttWsUrl,
  checkArabicAvailability,
  createTranscriptionJob,
  deleteTranscriptionJob,
  downloadTranscriptionJob,
  getSttModelHealth,
  getTranscriptionJob,
  requestSttBrowserToken,
  SttModelError,
} from "./stt.model";
import { applySpeakerRoles, classifyAgentCaller, hasSpeakerRoles } from "./stt.speaker-roles";
import type {
  CreateSttSession,
  CreateSttTranscription,
  FinishArabicTranscription,
  FinishSttSession,
  ListSttSessions,
  ListSttTranscriptions,
  StartArabicTranscription,
  SttFinalSegment,
  SttTokenRequest,
  UpdateSttSession,
} from "./stt.validate";

const findOwnedSession = async (sessionUuid: string, userUuid: string) => {
  const [session] = await db
    .select()
    .from(SttSessions)
    .where(
      and(
        eq(SttSessions.session_uuid, sessionUuid),
        eq(SttSessions.user_uuid, userUuid),
      ),
    )
    .limit(1);

  return session;
};

export const createSttSession = async (userUuid: string, payload: CreateSttSession, projectUuid?: string, apiKeyUuid?: string) => {
  // Soft gate only when the user actually picks Arabic.
  if (isArabicSttLanguage(payload.language)) {
    const arabic = await checkArabicAvailability();
    if (!arabic.available) {
      return GenResObj(
        Code.SERVICE_UNAVAILABLE,
        false,
        arabic.reason || "Arabic transcription is currently unavailable",
      );
    }
  }

  const [session] = await db
    .insert(SttSessions)
    .values({
      user_uuid: userUuid,
      project_uuid: projectUuid ?? null,
      api_key_uuid: apiKeyUuid ?? null,
      request_id: currentRequestContext()?.requestId ?? null,
      language: payload.language,
      output_mode: payload.mode,
      sample_rate: isArabicSttLanguage(payload.language) ? 16000 : payload.sampleRate,
      end_silence_ms: payload.endSilenceMs,
      partials: payload.partials,
    })
    .returning();

  if (!session) throw new Error("STT session creation failed");

  return GenResObj(
    Code.CREATED,
    true,
    "STT session created successfully",
    {
      ...serializeSttSession(session),
      startMessage: toSttStartMessage(session),
      protocol: isArabicSttLanguage(session.language) ? "arabic" : "indic",
    },
  );
};

export const listSttSessions = async (userUuid: string, query: ListSttSessions) => {
  // Live sessions are capped at 20 minutes by the ASR service. Close database
  // records left behind by a browser that disappeared without calling /finish.
  const staleBefore = new Date(Date.now() - 25 * 60 * 1000);
  const staleSessions = await db
    .select({ sessionUuid: SttSessions.session_uuid })
    .from(SttSessions)
    .where(
      and(
        eq(SttSessions.user_uuid, userUuid),
        lt(SttSessions.updated_at, staleBefore),
        sql`${SttSessions.status} in ('connecting', 'streaming')`,
      ),
    );

  for (const stale of staleSessions) {
    await db
      .update(SttSessions)
      .set({
        status: "failed",
        transcript: sql`coalesce((select string_agg(${SttSegments.text}, ' ' order by ${SttSegments.segment_index}) from ${SttSegments} where ${SttSegments.session_uuid} = ${stale.sessionUuid}), '')`,
        phrase_count: sql`(select count(*)::int from ${SttSegments} where ${SttSegments.session_uuid} = ${stale.sessionUuid})`,
        audio_duration_seconds: sql`coalesce((select sum(${SttSegments.audio_seconds}) from ${SttSegments} where ${SttSegments.session_uuid} = ${stale.sessionUuid}), 0)`,
        error_code: "session_expired",
        error_message: "The live session expired before it could be closed cleanly.",
        completed_at: new Date(),
        updated_at: new Date(),
      })
      .where(
        and(
          eq(SttSessions.session_uuid, stale.sessionUuid),
          eq(SttSessions.user_uuid, userUuid),
          sql`${SttSessions.status} in ('connecting', 'streaming')`,
        ),
      );
  }

  const offset = (query.page - 1) * query.page_size;
  const filters = and(
    eq(SttSessions.user_uuid, userUuid),
    query.status ? eq(SttSessions.status, query.status) : undefined,
    query.language ? eq(SttSessions.language, query.language) : undefined,
    query.search ? ilike(SttSessions.transcript, `%${query.search}%`) : undefined,
  );

  const [countRow] = await db
    .select({ count: sql<number>`count(*)` })
    .from(SttSessions)
    .where(filters);

  const sessions = await db
    .select()
    .from(SttSessions)
    .where(filters)
    .orderBy(desc(SttSessions.created_at))
    .limit(query.page_size)
    .offset(offset);

  const totalCount = Number(countRow?.count ?? 0);
  const totalPages = Math.ceil(totalCount / query.page_size);

  return GenResObj(Code.OK, true, "STT sessions fetched successfully", {
    items: sessions.map((session) => serializeSttSession(session)),
    pagination: {
      page: query.page,
      pageSize: query.page_size,
      totalCount,
      totalPages,
      hasNextPage: query.page < totalPages,
    },
  });
};

export const getSttSession = async (sessionUuid: string, userUuid: string) => {
  const session = await findOwnedSession(sessionUuid, userUuid);
  if (!session) return GenResObj(Code.NOT_FOUND, false, "STT session not found");

  const segments = await db
    .select()
    .from(SttSegments)
    .where(eq(SttSegments.session_uuid, sessionUuid))
    .orderBy(asc(SttSegments.segment_index));

  return GenResObj(
    Code.OK,
    true,
    "STT session fetched successfully",
    serializeSttSession(session, segments),
  );
};

export const updateSttSession = async (
  sessionUuid: string,
  userUuid: string,
  payload: UpdateSttSession,
) => {
  const existing = await findOwnedSession(sessionUuid, userUuid);
  if (!existing) return GenResObj(Code.NOT_FOUND, false, "STT session not found");

  if (existing.status === "failed" && existing.phrase_count > 0) {
    return GenResObj(
      Code.CONFLICT,
      false,
      "A failed session containing transcript segments is immutable; create a new session",
    );
  }

  if (existing.status !== "created" && existing.status !== "failed") {
    return GenResObj(
      Code.CONFLICT,
      false,
      "Only created or failed STT sessions can be edited",
    );
  }

  const [updated] = await db
    .update(SttSessions)
    .set({
      ...(payload.language !== undefined ? { language: payload.language } : {}),
      ...(payload.mode !== undefined ? { output_mode: payload.mode } : {}),
      ...(payload.sampleRate !== undefined ? { sample_rate: payload.sampleRate } : {}),
      ...(payload.endSilenceMs !== undefined
        ? { end_silence_ms: payload.endSilenceMs }
        : {}),
      ...(payload.partials !== undefined ? { partials: payload.partials } : {}),
      status: "created",
      error_code: null,
      error_message: null,
      completed_at: null,
      updated_at: new Date(),
    })
    .where(
      and(
        eq(SttSessions.session_uuid, sessionUuid),
        eq(SttSessions.user_uuid, userUuid),
      ),
    )
    .returning();

  if (!updated) throw new Error("STT session update failed");

  return GenResObj(Code.OK, true, "STT session updated successfully", {
    ...serializeSttSession(updated),
    startMessage: toSttStartMessage(updated),
  });
};

export const deleteSttSession = async (
  sessionUuid: string,
  userUuid: string,
  force = false,
) => {
  const existing = await findOwnedSession(sessionUuid, userUuid);
  if (!existing) return GenResObj(Code.NOT_FOUND, false, "STT session not found");

  if (!force && (existing.status === "connecting" || existing.status === "streaming")) {
    return GenResObj(
      Code.CONFLICT,
      false,
      "Finish the active STT session before deleting it",
    );
  }

  const [deleted] = await db
    .delete(SttSessions)
    .where(
      and(
        eq(SttSessions.session_uuid, sessionUuid),
        eq(SttSessions.user_uuid, userUuid),
      ),
    )
    .returning();

  if (!deleted) throw new Error("STT session deletion failed");

  return GenResObj(Code.OK, true, "STT session deleted successfully", { sessionUuid });
};

export const createSttBrowserToken = async (
  sessionUuid: string,
  userUuid: string,
  payload: SttTokenRequest,
) => {
  const session = await findOwnedSession(sessionUuid, userUuid);
  if (!session) return GenResObj(Code.NOT_FOUND, false, "STT session not found");

  if (session.status === "streaming" || session.status === "completed") {
    return GenResObj(
      Code.CONFLICT,
      false,
      session.status === "streaming"
        ? "STT session is already streaming"
        : "STT session is already completed",
    );
  }

  if (session.status === "failed" && session.phrase_count > 0) {
    return GenResObj(
      Code.CONFLICT,
      false,
      "Create a new session to continue after a failed stream",
    );
  }

  try {
    if (isArabicSttLanguage(session.language)) {
      const arabic = await checkArabicAvailability();
      if (!arabic.available) {
        return GenResObj(
          Code.SERVICE_UNAVAILABLE,
          false,
          arabic.reason || "Arabic transcription is currently unavailable",
        );
      }
    }

    const token = await requestSttBrowserToken({
      subject: userUuid,
      ttlSeconds: payload.ttlSeconds,
      // Arabic token call is the same; lang is optional for Indic only.
      language: isArabicSttLanguage(session.language) ? "auto" : session.language,
    });

    const [updated] = await db
      .update(SttSessions)
      .set({
        status: "connecting",
        request_id: currentRequestContext()?.requestId ?? session.request_id,
        error_code: null,
        error_message: null,
        completed_at: null,
        updated_at: new Date(),
      })
      .where(
        and(
          eq(SttSessions.session_uuid, sessionUuid),
          eq(SttSessions.user_uuid, userUuid),
        ),
      )
      .returning();

    if (!updated) throw new Error("STT session token update failed");

    const wsUrl = isArabicSttLanguage(session.language)
      ? publicSttWsUrl(buildArabicWsUrlBase(), "arabic")
      : publicSttWsUrl(token.ws_url, "indic");

    return GenResObj(Code.OK, true, "STT browser token created successfully", {
      session: serializeSttSession(updated),
      connection: {
        token: token.token,
        wsUrl,
        expiresIn: token.expires_in,
        expiresAt: token.expires_at,
      },
      startMessage: toSttStartMessage(updated),
      protocol: isArabicSttLanguage(session.language) ? "arabic" : "indic",
    });
  } catch (error) {
    const modelError =
      error instanceof SttModelError
        ? error
        : new SttModelError("STT token creation failed", "token_creation_failed", 500);

    const [failed] = await db
      .update(SttSessions)
      .set({
        status: "failed",
        error_code: modelError.code,
        error_message: modelError.message,
        completed_at: new Date(),
        updated_at: new Date(),
      })
      .where(
        and(
          eq(SttSessions.session_uuid, sessionUuid),
          eq(SttSessions.user_uuid, userUuid),
        ),
      )
      .returning();

    if (!(error instanceof SttModelError)) {
      console.error("Unexpected STT token error:", error);
    }

    return GenResObj(
      modelError.httpStatus,
      false,
      modelError.message,
      failed ? serializeSttSession(failed) : undefined,
    );
  }
};

export const markSttSessionStarted = async (sessionUuid: string, userUuid: string) => {
  const session = await findOwnedSession(sessionUuid, userUuid);
  if (!session) return GenResObj(Code.NOT_FOUND, false, "STT session not found");

  if (session.status !== "connecting") {
    return GenResObj(
      Code.CONFLICT,
      false,
      "STT session must have a valid connection token before it can start",
    );
  }

  const [updated] = await db
    .update(SttSessions)
    .set({ status: "streaming", started_at: new Date(), updated_at: new Date() })
    .where(
      and(
        eq(SttSessions.session_uuid, sessionUuid),
        eq(SttSessions.user_uuid, userUuid),
        eq(SttSessions.status, "connecting"),
      ),
    )
    .returning();

  if (!updated) return GenResObj(Code.CONFLICT, false, "STT session could not be started");

  return GenResObj(
    Code.OK,
    true,
    "STT session started successfully",
    serializeSttSession(updated),
  );
};

export const addSttFinalSegment = async (
  sessionUuid: string,
  userUuid: string,
  payload: SttFinalSegment,
) => {
  const session = await findOwnedSession(sessionUuid, userUuid);
  if (!session) return GenResObj(Code.NOT_FOUND, false, "STT session not found");

  if (session.status !== "connecting" && session.status !== "streaming") {
    return GenResObj(Code.CONFLICT, false, "STT session is not active");
  }

  // This runs once per spoken phrase, so it stays at two short statements: no
  // transaction, no full segment re-read, no LLM call. The unique index makes the
  // insert idempotent, and the session totals are bumped relative to the row's
  // current values so concurrent segments cannot overwrite each other. Finishing
  // the session rebuilds the totals from the segments in order.
  const [inserted] = await db
    .insert(SttSegments)
    .values({
      session_uuid: sessionUuid,
      segment_index: payload.seg,
      text: payload.text,
      language: payload.lang,
      start_seconds: payload.t0,
      end_seconds: payload.t1,
      audio_seconds: payload.audio_s,
      decode_ms: payload.decode_ms,
      latency_ms: payload.latency_ms,
      reason: payload.reason,
    })
    .onConflictDoNothing({
      target: [SttSegments.session_uuid, SttSegments.segment_index],
    })
    .returning();

  let result: {
    duplicate: boolean;
    segment: typeof SttSegments.$inferSelect | undefined;
    session: typeof SttSessions.$inferSelect;
  };

  if (!inserted) {
    const [existingSegment] = await db
      .select()
      .from(SttSegments)
      .where(
        and(
          eq(SttSegments.session_uuid, sessionUuid),
          eq(SttSegments.segment_index, payload.seg),
        ),
      )
      .limit(1);

    result = { duplicate: true, segment: existingSegment, session };
  } else {
    const [updatedSession] = await db
      .update(SttSessions)
      .set({
        status: sql`case when ${SttSessions.status} = 'connecting' then 'streaming' else ${SttSessions.status} end`,
        transcript: sql`case when ${SttSessions.transcript} = '' then ${payload.text} else ${SttSessions.transcript} || ' ' || ${payload.text} end`,
        phrase_count: sql`${SttSessions.phrase_count} + 1`,
        audio_duration_seconds: sql`${SttSessions.audio_duration_seconds} + ${payload.audio_s}`,
        started_at: session.started_at ?? new Date(),
        updated_at: new Date(),
      })
      .where(
        and(
          eq(SttSessions.session_uuid, sessionUuid),
          eq(SttSessions.user_uuid, userUuid),
        ),
      )
      .returning();

    if (!updatedSession) throw new Error("STT session aggregation failed");
    result = { duplicate: false, segment: inserted, session: updatedSession };
  }

  if (!result.segment) throw new Error("STT segment persistence failed");

  if (!result.duplicate) {
    await recordUsage({
      userUuid,
      projectUuid: result.session.project_uuid,
      apiKeyUuid: result.session.api_key_uuid,
      type: "stt_seconds",
      quantity: Number(result.segment.audio_seconds),
      idempotencyKey: `stt:${sessionUuid}:${payload.seg}`,
      metadata: { sessionUuid, language: payload.lang },
    });
  }

  // The audio for this phrase was already transcribed, so it is saved and billed;
  // the flag tells the client to stop streaming when the wallet has run dry.
  const creditsExhausted = !(await hasAvailableCredits(userUuid));

  return GenResObj(
    result.duplicate ? Code.OK : Code.CREATED,
    true,
    result.duplicate
      ? "STT final segment was already saved"
      : "STT final segment saved successfully",
    {
      segment: serializeSttSegment(result.segment),
      session: serializeSttSession(result.session),
      credits_exhausted: creditsExhausted,
    },
  );
};

// The LLM rewrite of the stored transcript runs once, after the session ends and
// after the finish response is sent, so it never delays live transcription.
const polishSttSessionTranscript = async (
  sessionUuid: string,
  language: string,
  transcript: string,
) => {
  try {
    const polished = (
      await prepareTextForTts({ text: transcript, language, style: "natural" })
    ).data?.data?.text;

    if (typeof polished !== "string" || polished === transcript) return;

    await db
      .update(SttSessions)
      .set({ transcript: polished, updated_at: new Date() })
      .where(
        and(
          eq(SttSessions.session_uuid, sessionUuid),
          eq(SttSessions.transcript, transcript),
        ),
      );
  } catch (error) {
    console.error("STT transcript polish failed", error);
  }
};

export const finishSttSession = async (
  sessionUuid: string,
  userUuid: string,
  payload: FinishSttSession,
) => {
  const session = await findOwnedSession(sessionUuid, userUuid);
  if (!session) return GenResObj(Code.NOT_FOUND, false, "STT session not found");

  if (session.status === "completed") {
    return GenResObj(
      Code.OK,
      true,
      "STT session was already completed",
      serializeSttSession(session),
    );
  }

  // Segments only append to the running totals, so settle them here from the
  // stored segments, in segment order.
  const [updated] = await db
    .update(SttSessions)
    .set({
      status: payload.status,
      transcript: sql`coalesce((select string_agg(${SttSegments.text}, ' ' order by ${SttSegments.segment_index}) from ${SttSegments} where ${SttSegments.session_uuid} = ${sessionUuid}), '')`,
      phrase_count: sql`(select count(*)::int from ${SttSegments} where ${SttSegments.session_uuid} = ${sessionUuid})`,
      audio_duration_seconds: sql`coalesce((select sum(${SttSegments.audio_seconds}) from ${SttSegments} where ${SttSegments.session_uuid} = ${sessionUuid}), 0)`,
      error_code: payload.status === "failed" ? payload.errorCode ?? null : null,
      error_message: payload.status === "failed" ? payload.errorMessage ?? null : null,
      completed_at: new Date(),
      updated_at: new Date(),
    })
    .where(
      and(
        eq(SttSessions.session_uuid, sessionUuid),
        eq(SttSessions.user_uuid, userUuid),
      ),
    )
    .returning();

  if (!updated) throw new Error("STT session completion failed");

  if (updated.transcript && process.env.LLM_MODEL_ENDPOINT && process.env.LLM_API_KEY) {
    void polishSttSessionTranscript(sessionUuid, updated.language, updated.transcript);
  }

  return GenResObj(
    Code.OK,
    true,
    payload.status === "completed"
      ? "STT session completed successfully"
      : "STT session marked as failed",
    serializeSttSession(updated),
  );
};

export const getSttHealth = async () => {
  try {
    const health = await getSttModelHealth();
    return GenResObj(Code.OK, true, "EBMA ASR backend is healthy", health);
  } catch (error) {
    const modelError =
      error instanceof SttModelError
        ? error
        : new SttModelError("STT health check failed", "health_check_failed", 500);

    return GenResObj(modelError.httpStatus, false, modelError.message);
  }
};

export const getSttOptions = async () => {
  const arabic = await checkArabicAvailability();

  // Offer Arabic only while /ar/health reports the server is in Arabic mode.
  const languages = INDIC_STT_LANGUAGES.filter(
    (l) => l.code !== ARABIC_STT_LANGUAGE.code || arabic.available,
  );

  return GenResObj(Code.OK, true, "STT options fetched successfully", {
    languages,
    modes: ["native", "mixed", "romanized"],
    sampleRate: { min: 8000, max: 192000, default: 16000 },
    endSilenceMs: { min: 250, max: 3000, default: 400 },
    partialsDefault: true,
    maxSessionMinutes: 20,
    maxPhraseSeconds: 25,
    modelConfigured: isSttModelConfigured(),
    transport: "websocket",
    arabic: {
      available: arabic.available,
      reason: arabic.reason,
      protocol: "delta_segment",
      fileViaWebsocketOnly: !arabicUploadsEnabled(),
      fileUpload: arabicUploadsEnabled(),
      speakerIdentification: arabicUploadsEnabled(),
    },
    audio: {
      encoding: "pcm_s16le",
      channels: 1,
      recommendedFrameMs: { min: 20, max: 100, ideal: 50 },
    },
    fileTranscription: {
      enabled: true,
      maxUploadBytes: maxUploadBytes(),
      maxAudioMinutes: 120,
      acceptedFormats: [
        "wav",
        "mp3",
        "m4a",
        "aac",
        "flac",
        "ogg",
        "opus",
        "webm",
        "mp4",
      ],
      downloadFormats: ["txt", "srt", "vtt"],
      diarizeDefault: false,
      speakers: { min: 1, max: 20 },
      pollIntervalMs: 1500,
    },
  });
};

const findOwnedTranscription = async (
  transcriptionUuid: string,
  userUuid: string,
) => {
  const [row] = await db
    .select()
    .from(SttTranscriptions)
    .where(
      and(
        eq(SttTranscriptions.transcription_uuid, transcriptionUuid),
        eq(SttTranscriptions.user_uuid, userUuid),
      ),
    )
    .limit(1);

  return row;
};

const applyProviderJobSnapshot = async (
  row: typeof SttTranscriptions.$inferSelect,
  job: Record<string, unknown>,
) => {
  const status = mapProviderTranscriptionStatus(job.status);
  let result =
    status === "completed" && job.result && typeof job.result === "object"
      ? (job.result as Record<string, unknown>)
      : null;

  // Two-speaker diarized calls get Agent / Caller labels; others keep Speaker N.
  if (result && row.diarize && row.status !== "completed") {
    const roles = await classifyAgentCaller(result);
    if (roles) result = applySpeakerRoles(result, roles);
  }
  const error =
    job.error && typeof job.error === "object"
      ? (job.error as { code?: string; message?: string })
      : null;

  const [updated] = await db
    .update(SttTranscriptions)
    .set({
      status,
      stage: typeof job.stage === "string" ? job.stage : row.stage,
      progress:
        typeof job.progress === "number"
          ? Math.max(0, Math.min(1, job.progress))
          : row.progress,
      audio_seconds:
        typeof job.audio_seconds === "number"
          ? job.audio_seconds
          : typeof result?.duration_s === "number"
            ? result.duration_s
            : row.audio_seconds,
      transcript:
        typeof result?.text === "string"
          ? result.text
          : status === "completed"
            ? row.transcript
            : row.transcript,
      result_json: result ?? row.result_json,
      error_code:
        status === "failed" ? error?.code ?? row.error_code ?? "transcription_failed" : null,
      error_message:
        status === "failed"
          ? error?.message ?? row.error_message ?? "Transcription failed"
          : null,
      completed_at:
        status === "completed" || status === "failed" || status === "cancelled"
          ? row.completed_at ?? new Date()
          : null,
      updated_at: new Date(),
    })
    .where(eq(SttTranscriptions.transcription_uuid, row.transcription_uuid))
    .returning();

  if (status === "completed" && row.status !== "completed") {
    const seconds = typeof job.audio_seconds === "number"
      ? job.audio_seconds
      : typeof result?.duration_s === "number" ? result.duration_s : 0;
    if (seconds > 0) {
      await recordUsage({
        userUuid: row.user_uuid,
        projectUuid: row.project_uuid,
        apiKeyUuid: row.api_key_uuid,
        type: "stt_seconds",
        quantity: seconds,
        idempotencyKey: `stt-upload:${row.transcription_uuid}`,
        providerReference: row.provider_job_id,
        metadata: { transcriptionUuid: row.transcription_uuid, language: row.language },
      });
    }
  }

  if (["completed", "failed", "cancelled"].includes(status) && row.status !== status) {
    void recordSttResultObservation({
      transcriptionUuid: row.transcription_uuid,
      providerReference: row.provider_job_id,
      status: status as "completed" | "failed" | "cancelled",
      transcript: updated?.transcript ?? row.transcript,
      errorCode: updated?.error_code ?? null,
      errorMessage: updated?.error_message ?? null,
      result: updated?.result_json,
    }).catch((error) => console.error("STT result monitoring failed:", error));
  }

  return updated ?? row;
};

// The ASR service ends Arabic sessions at 30 minutes. Close rows left behind by a
// browser that disappeared before reporting a result.
const expireStaleArabicTranscriptions = async (userUuid: string) => {
  await db
    .update(SttTranscriptions)
    .set({
      status: "failed",
      stage: "failed",
      progress: 1,
      error_code: "arabic_stream_abandoned",
      error_message: "The browser closed before the Arabic transcription finished.",
      completed_at: new Date(),
      updated_at: new Date(),
    })
    .where(
      and(
        eq(SttTranscriptions.user_uuid, userUuid),
        eq(SttTranscriptions.status, "processing"),
        lt(SttTranscriptions.updated_at, new Date(Date.now() - 35 * 60 * 1000)),
        sql`${SttTranscriptions.provider_job_id} like 'arabic-ws:%'`,
      ),
    );
};

export const startArabicTranscription = async (
  userUuid: string,
  payload: StartArabicTranscription,
  projectUuid?: string,
  apiKeyUuid?: string,
) => {
  if (payload.fileSizeBytes > maxUploadBytes()) {
    return GenResObj(Code.REQUEST_TOO_LONG, false, "Uploaded file exceeds the size limit");
  }

  const arabic = await checkArabicAvailability();
  if (!arabic.available) {
    return GenResObj(
      Code.SERVICE_UNAVAILABLE,
      false,
      arabic.reason || "Arabic transcription is currently unavailable",
    );
  }

  try {
    const token = await requestSttBrowserToken({
      subject: userUuid,
      ttlSeconds: 300,
      language: "auto",
    });

    const [row] = await db
      .insert(SttTranscriptions)
      .values({
        user_uuid: userUuid,
        project_uuid: projectUuid ?? null,
        api_key_uuid: apiKeyUuid ?? null,
        request_id: currentRequestContext()?.requestId ?? null,
        provider_job_id: newArabicWsJobId(),
        original_filename: payload.filename,
        content_type: payload.contentType || null,
        file_size_bytes: payload.fileSizeBytes,
        language: "ar",
        diarize: false,
        speakers: null,
        status: "processing",
        stage: "transcribing",
        progress: 0,
      })
      .returning();

    if (!row) throw new Error("STT transcription creation failed");

    return GenResObj(Code.CREATED, true, "Arabic transcription started successfully", {
      transcription: serializeSttTranscription(row),
      connection: {
        token: token.token,
        wsUrl: publicSttWsUrl(buildArabicWsUrlBase(), "arabic"),
        expiresIn: token.expires_in,
        expiresAt: token.expires_at,
      },
    });
  } catch (error) {
    const modelError =
      error instanceof SttModelError
        ? error
        : new SttModelError(
            "Arabic transcription could not be started",
            "arabic_transcription_start_failed",
            500,
          );

    if (!(error instanceof SttModelError)) {
      console.error("Unexpected Arabic transcription start error:", error);
    }

    return GenResObj(modelError.httpStatus, false, modelError.message, {
      error: { code: modelError.code, message: modelError.message },
    });
  }
};

export const finishArabicTranscription = async (
  transcriptionUuid: string,
  userUuid: string,
  payload: FinishArabicTranscription,
) => {
  const row = await findOwnedTranscription(transcriptionUuid, userUuid);
  if (!row) return GenResObj(Code.NOT_FOUND, false, "STT transcription not found");

  if (!isArabicWsJobId(row.provider_job_id)) {
    return GenResObj(Code.CONFLICT, false, "This is not an Arabic streaming transcription");
  }

  // A repeated report must not overwrite the result or bill the file twice.
  if (row.status !== "processing") {
    return GenResObj(
      Code.OK,
      true,
      "STT transcription already finished",
      serializeSttTranscription(row),
    );
  }

  const [updated] = await db
    .update(SttTranscriptions)
    .set(
      payload.status === "completed"
        ? {
            status: "completed",
            stage: "done",
            progress: 1,
            transcript: payload.segments.map((segment) => segment.text).join(" "),
            audio_seconds: payload.audioSeconds,
            result_json: { segments: payload.segments, protocol: "arabic_ws" },
            error_code: null,
            error_message: null,
            completed_at: new Date(),
            updated_at: new Date(),
          }
        : {
            status: "failed",
            stage: "failed",
            progress: 1,
            error_code: payload.errorCode,
            error_message: payload.errorMessage,
            completed_at: new Date(),
            updated_at: new Date(),
          },
    )
    .where(
      and(
        eq(SttTranscriptions.transcription_uuid, transcriptionUuid),
        eq(SttTranscriptions.status, "processing"),
      ),
    )
    .returning();

  if (updated && payload.status === "completed" && payload.audioSeconds > 0) {
    await recordUsage({
      userUuid: updated.user_uuid,
      projectUuid: updated.project_uuid,
      apiKeyUuid: updated.api_key_uuid,
      type: "stt_seconds",
      quantity: payload.audioSeconds,
      idempotencyKey: `stt-upload:${transcriptionUuid}`,
      providerReference: updated.provider_job_id,
      metadata: { transcriptionUuid, language: "ar" },
    });
  }


  if (updated) {
    void recordSttResultObservation({
      transcriptionUuid: updated.transcription_uuid,
      providerReference: updated.provider_job_id,
      status: payload.status,
      transcript: updated.transcript,
      errorCode: updated.error_code,
      errorMessage: updated.error_message,
      result: updated.result_json,
    }).catch((error) => console.error("Arabic STT result monitoring failed:", error));
  }

  return GenResObj(
    Code.OK,
    true,
    "Arabic transcription saved successfully",
    serializeSttTranscription(updated ?? row),
  );
};

export const createSttTranscription = async (
  userUuid: string,
  payload: CreateSttTranscription,
  file: Express.Multer.File,
  projectUuid?: string,
  apiKeyUuid?: string,
) => {
  if (!file?.buffer?.length) {
    return GenResObj(Code.BAD_REQUEST, false, "Audio file is required");
  }

  if (file.size > maxUploadBytes()) {
    return GenResObj(Code.REQUEST_TOO_LONG, false, "Uploaded file exceeds the size limit");
  }

  // Arabic uploads go to EBMA ASR Arabic's job API (/ar/v1/transcriptions, speaker identification included).
  // EBMA_ASR_ARABIC_UPLOADS=0 restores the old rule: the browser streams Arabic files itself.
  if (isArabicSttLanguage(payload.language)) {
    if (!arabicUploadsEnabled()) {
      return GenResObj(
        Code.BAD_REQUEST,
        false,
        "Arabic files cannot be uploaded: send a JSON request without a file and stream the audio over the returned connection",
      );
    }
    const arabic = await checkArabicAvailability();
    if (!arabic.available) {
      return GenResObj(
        Code.SERVICE_UNAVAILABLE,
        false,
        arabic.reason || "Arabic transcription is currently unavailable",
      );
    }
  }

  const [operation] = await db
    .insert(SttTranscriptions)
    .values({
      user_uuid: userUuid,
      project_uuid: projectUuid ?? null,
      api_key_uuid: apiKeyUuid ?? null,
      request_id: currentRequestContext()?.requestId ?? null,
      provider_job_id: `pending:${randomUUID()}`,
      original_filename: file.originalname || "recording",
      content_type: file.mimetype || null,
      file_size_bytes: file.size,
      language: payload.language,
      diarize: payload.diarize,
      speakers: payload.speakers ?? null,
      status: "queued",
      stage: "uploading",
    })
    .returning();
  if (!operation) throw new Error("STT transcription operation creation failed");

  try {
    const created = await createTranscriptionJob({
      file: file.buffer,
      filename: file.originalname || "recording",
      contentType: file.mimetype,
      language: payload.language,
      diarize: payload.diarize,
      ...(payload.speakers !== undefined ? { speakers: payload.speakers } : {}),
    });

    const [row] = await db
      .update(SttTranscriptions)
      .set({
        provider_job_id: created.job_id,
        status: mapProviderTranscriptionStatus(created.status ?? "queued"),
        stage: "queued",
        updated_at: new Date(),
      })
      .where(eq(SttTranscriptions.transcription_uuid, operation.transcription_uuid))
      .returning();

    if (!row) throw new Error("STT transcription creation failed");

    return GenResObj(
      Code.ACCEPTED,
      true,
      "Transcription job started successfully",
      serializeSttTranscription(row),
    );
  } catch (error) {
    const modelError =
      error instanceof SttModelError
        ? error
        : new SttModelError(
            "STT transcription upload failed",
            "transcription_upload_failed",
            500,
          );

    if (!(error instanceof SttModelError)) {
      console.error("Unexpected STT transcription upload error:", error);
    }

    const [failed] = await db.update(SttTranscriptions).set({
      status: "failed",
      stage: "failed",
      progress: 1,
      error_code: modelError.code,
      error_message: modelError.message,
      completed_at: new Date(),
      updated_at: new Date(),
    }).where(eq(SttTranscriptions.transcription_uuid, operation.transcription_uuid)).returning();

    return GenResObj(modelError.httpStatus, false, modelError.message, {
      error: { code: modelError.code, message: modelError.message },
      transcription: failed ? serializeSttTranscription(failed) : undefined,
    });
  }
};

export const listSttTranscriptions = async (
  userUuid: string,
  query: ListSttTranscriptions,
) => {
  await expireStaleArabicTranscriptions(userUuid);

  const offset = (query.page - 1) * query.page_size;
  const filters = and(
    eq(SttTranscriptions.user_uuid, userUuid),
    query.status ? eq(SttTranscriptions.status, query.status) : undefined,
    query.language ? eq(SttTranscriptions.language, query.language) : undefined,
    query.search
      ? ilike(SttTranscriptions.original_filename, `%${query.search}%`)
      : undefined,
  );

  const [countRow] = await db
    .select({ count: sql<number>`count(*)` })
    .from(SttTranscriptions)
    .where(filters);

  const rows = await db
    .select()
    .from(SttTranscriptions)
    .where(filters)
    .orderBy(desc(SttTranscriptions.created_at))
    .limit(query.page_size)
    .offset(offset);

  const totalCount = Number(countRow?.count ?? 0);
  const totalPages = Math.ceil(totalCount / query.page_size);

  return GenResObj(Code.OK, true, "STT transcriptions fetched successfully", {
    items: rows.map(serializeSttTranscription),
    pagination: {
      page: query.page,
      pageSize: query.page_size,
      totalCount,
      totalPages,
      hasNextPage: query.page < totalPages,
    },
  });
};

export const getSttTranscription = async (
  transcriptionUuid: string,
  userUuid: string,
) => {
  const row = await findOwnedTranscription(transcriptionUuid, userUuid);
  if (!row) return GenResObj(Code.NOT_FOUND, false, "STT transcription not found");

  if (row.status === "queued" || row.status === "processing") {
    // Arabic streams are reported by the browser — there is no upstream job to poll.
    if (isArabicWsJobId(row.provider_job_id)) {
      await expireStaleArabicTranscriptions(userUuid);
      const latest = await findOwnedTranscription(transcriptionUuid, userUuid);
      return GenResObj(
        Code.OK,
        true,
        "STT transcription fetched successfully",
        serializeSttTranscription(latest ?? row),
      );
    }

    try {
      const job = await getTranscriptionJob(row.provider_job_id);
      const synced = await applyProviderJobSnapshot(row, job);
      return GenResObj(
        Code.OK,
        true,
        "STT transcription fetched successfully",
        serializeSttTranscription(synced),
      );
    } catch (error) {
      if (error instanceof SttModelError && error.httpStatus === 404) {
        const [failed] = await db
          .update(SttTranscriptions)
          .set({
            status: "failed",
            error_code: "provider_job_missing",
            error_message: "The upstream transcription job was not found",
            completed_at: new Date(),
            updated_at: new Date(),
          })
          .where(eq(SttTranscriptions.transcription_uuid, transcriptionUuid))
          .returning();

        return GenResObj(
          Code.OK,
          true,
          "STT transcription fetched successfully",
          serializeSttTranscription(failed ?? row),
        );
      }

      const modelError =
        error instanceof SttModelError
          ? error
          : new SttModelError(
              "Failed to refresh transcription status",
              "transcription_refresh_failed",
              500,
            );

      return GenResObj(modelError.httpStatus, false, modelError.message, {
        transcription: serializeSttTranscription(row),
        error: { code: modelError.code, message: modelError.message },
      });
    }
  }

  return GenResObj(
    Code.OK,
    true,
    "STT transcription fetched successfully",
    serializeSttTranscription(row),
  );
};

export const downloadSttTranscription = async (
  transcriptionUuid: string,
  userUuid: string,
  format: "txt" | "srt" | "vtt",
) => {
  let row = await findOwnedTranscription(transcriptionUuid, userUuid);
  if (!row) {
    return { response: GenResObj(Code.NOT_FOUND, false, "STT transcription not found") };
  }

  if (row.status !== "completed") {
    // Refresh once in case the job finished since last poll.
    if (row.status === "queued" || row.status === "processing") {
      const refreshed = await getSttTranscription(transcriptionUuid, userUuid);
      if (!refreshed.data.success) return { response: refreshed };
      const latest = refreshed.data.data;
      if (latest?.status !== "completed") {
        return {
          response: GenResObj(
            Code.CONFLICT,
            false,
            "Transcript download is not ready yet",
            latest,
          ),
        };
      }
      // The refresh may have just saved Agent/Caller labels; render from the saved row.
      row = (await findOwnedTranscription(transcriptionUuid, userUuid)) ?? row;
    } else {
      return {
        response: GenResObj(
          Code.CONFLICT,
          false,
          "Transcript download is only available for completed jobs",
          serializeSttTranscription(row),
        ),
      };
    }
  }

  const safeName = (row.original_filename || "transcript").replace(/\.[^.]+$/, "");

  // Arabic WS jobs store the transcript locally — no upstream download.
  // Agent/Caller-labeled jobs are rendered locally too, since upstream files say "Speaker N".
  const withRoles = hasSpeakerRoles(row.result_json);
  if (isArabicWsJobId(row.provider_job_id) || withRoles) {
    const text = (row.transcript || "").trim();
    const cueText = (seg: { text?: string; speaker?: unknown }) => {
      const body = String(seg.text || "").trim();
      return withRoles && typeof seg.speaker === "string" && seg.speaker ? `${seg.speaker}: ${body}` : body;
    };
    if (format === "txt" && withRoles) {
      const lines = ((row.result_json as { segments?: unknown }).segments as Array<{ text?: string; speaker?: unknown }> | undefined ?? [])
        .map(cueText)
        .filter(Boolean)
        .join("\n");
      return {
        file: {
          content: Buffer.from(lines || text || " ", "utf8"),
          contentType: "text/plain; charset=utf-8",
          format,
          fileName: `${safeName}.txt`,
        },
      };
    }
    if (format === "txt") {
      return {
        file: {
          content: Buffer.from(text || " ", "utf8"),
          contentType: "text/plain; charset=utf-8",
          format,
          fileName: `${safeName}.txt`,
        },
      };
    }
    // Minimal SRT/VTT from stored segments when present.
    const segments = Array.isArray((row.result_json as { segments?: unknown } | null)?.segments)
      ? ((row.result_json as { segments: Array<{ start?: number; end?: number; text?: string; speaker?: unknown }> })
          .segments)
      : [{ start: 0, end: Number(row.audio_seconds) || 1, text }];

    const pad = (n: number, w: number) => String(Math.floor(n)).padStart(w, "0");
    const ts = (seconds: number, vtt: boolean) => {
      const s = Math.max(0, seconds);
      const h = Math.floor(s / 3600);
      const m = Math.floor((s % 3600) / 60);
      const sec = Math.floor(s % 60);
      const ms = Math.floor((s % 1) * 1000);
      const sep = vtt ? "." : ",";
      return `${pad(h, 2)}:${pad(m, 2)}:${pad(sec, 2)}${sep}${pad(ms, 3)}`;
    };

    if (format === "srt") {
      const body = segments
        .map((seg, i) => {
          const start = Number(seg.start) || 0;
          const end = Number(seg.end) || start + 1;
          return `${i + 1}\n${ts(start, false)} --> ${ts(end, false)}\n${cueText(seg)}\n`;
        })
        .join("\n");
      return {
        file: {
          content: Buffer.from(body || " ", "utf8"),
          contentType: "application/x-subrip",
          format,
          fileName: `${safeName}.srt`,
        },
      };
    }

    const vttBody =
      "WEBVTT\n\n" +
      segments
        .map((seg) => {
          const start = Number(seg.start) || 0;
          const end = Number(seg.end) || start + 1;
          return `${ts(start, true)} --> ${ts(end, true)}\n${cueText(seg)}\n`;
        })
        .join("\n");
    return {
      file: {
        content: Buffer.from(vttBody, "utf8"),
        contentType: "text/vtt",
        format,
        fileName: `${safeName}.vtt`,
      },
    };
  }

  try {
    const file = await downloadTranscriptionJob(row.provider_job_id, format);
    return {
      file: {
        ...file,
        fileName: `${safeName}.${format}`,
      },
    };
  } catch (error) {
    const modelError =
      error instanceof SttModelError
        ? error
        : new SttModelError(
            "Failed to download transcription",
            "transcription_download_failed",
            500,
          );

    return {
      response: GenResObj(modelError.httpStatus, false, modelError.message, {
        error: { code: modelError.code, message: modelError.message },
      }),
    };
  }
};

export const deleteSttTranscription = async (
  transcriptionUuid: string,
  userUuid: string,
) => {
  const row = await findOwnedTranscription(transcriptionUuid, userUuid);
  if (!row) return GenResObj(Code.NOT_FOUND, false, "STT transcription not found");

  if (!isArabicWsJobId(row.provider_job_id)) {
    try {
      await deleteTranscriptionJob(row.provider_job_id);
    } catch (error) {
      // Still delete locally if upstream is already gone.
      if (!(error instanceof SttModelError && error.httpStatus === 404)) {
        const modelError =
          error instanceof SttModelError
            ? error
            : new SttModelError(
                "Failed to cancel upstream transcription job",
                "transcription_delete_failed",
                500,
              );
        return GenResObj(modelError.httpStatus, false, modelError.message);
      }
    }
  }

  await db
    .delete(SttTranscriptions)
    .where(
      and(
        eq(SttTranscriptions.transcription_uuid, transcriptionUuid),
        eq(SttTranscriptions.user_uuid, userUuid),
      ),
    );

  return GenResObj(Code.OK, true, "STT transcription deleted successfully", {
    transcriptionUuid,
  });
};

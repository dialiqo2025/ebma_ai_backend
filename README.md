# ebma_ai_backend

Express and PostgreSQL management API for the EBMA AI web application.

## Daily new-user CSV report

The backend includes a one-shot job that emails a CSV containing accounts created during
the previous local calendar day, together with profile, plan, wallet, and TTS/STT/LLM usage
totals for that same window.

```bash
npm run build
npm run report:new-users
```

## Daily user-usage CSV report

The user-usage report is separate from the new-registration report. It emails an active-user
summary CSV and, by default, a request-detail CSV for the previous local calendar day. Status
comes from persisted STT/TTS operations and Assistant/Translation API records; quantities and
credits come from the billing ledger. Failed operations remain visible with zero credits when
they were not billed.

```bash
npm run build
npm run migrate
npm run report:usage
```

For a controlled backfill or test:

```bash
npm run report:usage:dev -- --date=2026-10-20
```

Configuration:

```env
DAILY_USAGE_REPORT_ENABLED=true
DAILY_USAGE_REPORT_TO_EMAIL=operations@example.com
DAILY_USAGE_REPORT_TIMEZONE=Asia/Kolkata
DAILY_USAGE_REPORT_SEND_EMPTY=false
DAILY_USAGE_REPORT_INCLUDE_DETAILS=true
```

When the usage-specific recipient or timezone is empty, the job falls back to the matching
`DAILY_USER_REPORT_*` setting for backward-compatible deployment. Each report date is claimed
in `daily_usage_reports`, so completed deliveries are not sent twice and failed/stale runs can
be retried safely. Schedule `npm run report:usage` with the same `30 18 * * *` UTC expression
when reports should cover midnight-to-midnight in Asia/Kolkata.

For a controlled backfill or test, run the source job with an explicit local report date:

```bash
npm run report:new-users:dev -- --date=2026-10-20
```

Run `npm run migrate` before enabling the job. Configure
`DAILY_USER_REPORT_TO_EMAIL` (or let it fall back to `CUSTOM_PRICING_TO_EMAIL`),
`DAILY_USER_REPORT_TIMEZONE` (default `Asia/Kolkata`), and
`DAILY_USER_REPORT_SEND_EMPTY` (default `false`). The job records one durable execution per
report date and safely retries failed runs or processing runs that have been stale for an hour.

Use a platform scheduler instead of starting a timer in the API process. Render schedules
cron expressions in UTC, so midnight in Asia/Kolkata is `30 18 * * *`. The cron command is:

```bash
npm run report:new-users
```

## GPU health alert conditions

The superadmin GPU Health Monitor supports independent email conditions for healthy/running,
high usage, unavailable, and recovered states. Defaults notify only for high usage and
unavailable states. High usage is detected when the health response reaches the configured
percentage of `max_sessions`, or when `jobs_queued` / `queue_depth` reports queued work.
State changes notify immediately; unchanged states respect the configured repeat-alert interval.
Apply the latest database migrations before using these settings.

## TTS API

All TTS routes require the JWT access token returned by the auth flow:

```text
Authorization: Bearer <access-token>
```

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/api/v1/tts/options` | Frontend limits and runtime availability |
| `GET` | `/api/v1/tts/voice-presets/:preset_id/preview` | Preview a system voice in the requested language |
| `POST` | `/api/v1/tts/generations` | Create a generation request |
| `GET` | `/api/v1/tts/generations` | List the signed-in user's history |
| `GET` | `/api/v1/tts/generations/:generation_uuid` | Get one request |
| `PATCH` | `/api/v1/tts/generations/:generation_uuid` | Edit a queued or failed request |
| `DELETE` | `/api/v1/tts/generations/:generation_uuid` | Delete a request and its audio |
| `POST` | `/api/v1/tts/generations/:generation_uuid/generate` | Generate or retry audio (buffered) |
| `POST` | `/api/v1/tts/generations/:generation_uuid/stream` | Stream PCM while synthesizing (play as it arrives) |
| `GET` | `/api/v1/tts/generations/:generation_uuid/audio` | Stream generated audio securely |

Create payload:

```json
{
  "text": "नमस्ते, आप कैसे हैं?",
  "language": "hi",
  "voiceMode": "default",
  "voicePreset": "violet",
  "speed": 1,
  "pitch": 1,
  "outputFormat": "wav"
}
```

For the system voice, `voicePreset` accepts `violet`, `indigo`, `aurora`, or `ember` and
defaults to `violet`. Each preset maps to a stable model seed, so repeated generations use
the same voice identity. For cloned voices, send `"voiceMode": "clone"` and a non-empty
`voiceId`; system presets do not alter the clone flow.
Text is limited to 1,500 characters; speed and pitch accept values from 0.5 to 1.5.

List query parameters are `page`, `page_size` (maximum 100), `status`, `language`, and
`search`.

## TTS model adapter

EBMA TTS is served on the same GPU host under a different path than ASR:

```text
POST https://<host>/tts/v1/audio/speech
Authorization: Bearer <API key>
Content-Type: application/json
```

Set `TTS_MODEL_ENDPOINT` to that full URL (not `/tts` or `/tts/?key=`).

To use fixed speaker references for the four system presets, set
`TTS_PRESET_REFERENCE_MANIFEST` to the absolute path of a JSON manifest:

```json
{
  "version": "v1",
  "presets": {
    "violet": { "audioFile": "violet.wav", "transcript": "<exact spoken words>" },
    "indigo": { "audioFile": "indigo.wav", "transcript": "<exact spoken words>" },
    "aurora": { "audioFile": "aurora.wav", "transcript": "<exact spoken words>" },
    "ember": { "audioFile": "ember.wav", "transcript": "<exact spoken words>" }
  }
}
```

Use approved, nonempty 16-bit PCM WAV recordings. Relative audio paths are
resolved from the manifest directory. Each recording must fit within
`TTS_CLONE_SAMPLE_MAX_BYTES` (10 MiB by default). The same preset recording
guides its preview and single-part, streaming, and multipart synthesis in every
language. When the setting is empty, preset requests use the legacy behavior.
With the setting enabled, invalid or missing references fail the preset request.

Release the manifest and all four files together. Use a new version and restart
the backend workers when changing recordings. Test the previews and generated
audio in staging for each target language before deploying. Browsers may retain
a preview fetched before the rollout for up to 24 hours. Use a fresh browser
session for rollout verification. Restore the previous manifest and restart the
workers to roll back.

The adapter in `src/services/tts/tts.model.ts` sends:

```json
{
  "input": "...",
  "stream": false,
  "temperature": 0.8,
  "top_k": 50,
  "language": "en",
  "voice_mode": "default",
  "seed": 42,
  "speed": 1,
  "pitch": 1,
  "output_format": "wav"
}
```

With `stream: false` the model returns a complete `audio/wav` body, which is stored under
`TTS_AUDIO_DIRECTORY`.

For live playback, call `POST /tts/generations/:uuid/stream`. The management API sets
`stream: true` on the GPU, pipes raw `audio/pcm` (s16le) to the client with headers
`X-Audio-Sample-Rate` / `X-Audio-Channels`, and still saves a WAV for history after the
stream ends. Configure `TTS_STREAM_SAMPLE_RATE` (default 24000) if pitch sounds wrong.

ASR docs under `docs/ebma-asr/` cover speech-to-text only (`/health`, `/v1/tokens`, `/ws`).

Keep `TTS_AUTO_PROCESS=false` while iterating; call the generate endpoint explicitly, or set
it to `true` to process during creation.

## STT API

The STT integration follows the EBMA ASR documentation: this API keeps the long-lived API
key private and mints a short-lived browser token. The browser then sends microphone audio
directly to the GPU WebSocket. Raw audio does not pass through or get stored by this server.

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/api/v1/stt/options` | Languages, modes, limits, and audio requirements |
| `GET` | `/api/v1/stt/health` | Authenticated GPU health and load check |
| `POST` | `/api/v1/stt/sessions` | Create a transcription session |
| `GET` | `/api/v1/stt/sessions` | List the signed-in user's transcription history |
| `GET` | `/api/v1/stt/sessions/:session_uuid` | Get a session and its final segments |
| `PATCH` | `/api/v1/stt/sessions/:session_uuid` | Edit a created or failed session |
| `DELETE` | `/api/v1/stt/sessions/:session_uuid` | Delete a session and its segments |
| `POST` | `/api/v1/stt/sessions/:session_uuid/token` | Mint a short-lived WebSocket token |
| `POST` | `/api/v1/stt/sessions/:session_uuid/start` | Mark the session streaming after `ready` |
| `POST` | `/api/v1/stt/sessions/:session_uuid/segments` | Save an idempotent WebSocket `final` event |
| `POST` | `/api/v1/stt/sessions/:session_uuid/finish` | Mark the session completed or failed |
| `POST` | `/api/v1/stt/transcriptions` | Upload a recording (multipart `file`) and start a job |
| `GET` | `/api/v1/stt/transcriptions` | List file transcription jobs |
| `GET` | `/api/v1/stt/transcriptions/:transcription_uuid` | Poll job status / read transcript |
| `GET` | `/api/v1/stt/transcriptions/:transcription_uuid/download` | Download `txt` / `srt` / `vtt` |
| `DELETE` | `/api/v1/stt/transcriptions/:transcription_uuid` | Cancel or delete a job |

Deleting a `connecting` or `streaming` session requires `?force=true`. This removes its saved
record but cannot close a browser's GPU WebSocket. The UI asks the user to confirm this and
stops the session first when it is running in the same tab.

Create a session:

```json
{
  "language": "hi",
  "mode": "native",
  "sampleRate": 48000,
  "endSilenceMs": 700,
  "partials": true
}
```

The create and token responses include the exact WebSocket `startMessage`. After receiving
the token, connect to `connection.wsUrl + "?token=" + connection.token`, send the supplied
`startMessage` as soon as the socket opens, wait for `ready`, then send 16-bit signed
little-endian mono PCM frames. (The GPU replies with `ready` only after it receives `start`.)

When a `final` event arrives, send the event unchanged to the segments endpoint:

```json
{
  "type": "final",
  "seg": 1,
  "text": "भूमि अधिग्रहण",
  "lang": "hi",
  "t0": 1.09,
  "t1": 2.4,
  "audio_s": 1.31,
  "decode_ms": 620,
  "latency_ms": 1330,
  "reason": "pause"
}
```

Segment writes are idempotent on session plus `seg`, so retrying the same event does not
duplicate transcript text. Partial events are intentionally not persisted because the model
may revise them.

The model supports `native`, `mixed`, and `romanized` output. The current frontend option
called “English translation” is not supported by the supplied ASR contract and must not be
sent as a mode.

## STT file transcription (upload → transcript)

Besides live WebSocket STT, this API proxies EBMA long-form file jobs. The GPU API key stays
on the server. The browser uploads to this management API only.

```text
POST multipart file  ->  202 transcription  ->  poll GET until completed  ->  read text / download
```

Upload (`multipart/form-data`):

- field `file` (required): audio or video
- fields/query: `language` (default `hi`), `diarize` (`true`/`1`), `speakers` (1–20, optional)

This server forwards the raw bytes to `POST {EBMA_ASR_BACKEND_URL}/v1/transcriptions` and
stores ownership + cached results in `stt_transcriptions`. Poll
`GET /api/v1/stt/transcriptions/:id` every ~1.5s while `status` is `queued` or `processing`.
When `completed`, `transcript` and `result` (segments/speakers) are available. Download with
`?format=txt|srt|vtt`.

## Billing (Stripe + Razorpay)

Checkout supports two payment providers. Omit `provider` (or send `"stripe"`) for the
existing Stripe Checkout flow. Send `"razorpay"` to create a Razorpay Payment Link instead.

| Env | Purpose |
|---|---|
| `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` | Stripe Checkout + webhook |
| `STRIPE_CURRENCY` | Stripe amount currency (default `INR`) |
| `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` | Razorpay Payment Links |
| `RAZORPAY_WEBHOOK_SECRET` | HMAC for `POST /api/v1/billing/webhook/razorpay` |
| `RAZORPAY_CURRENCY` | Razorpay amount currency (default `INR`) |
| `FRONTEND_URL` | Success / cancel redirect base for both providers |

Webhooks (raw body, mounted separately so signatures never collide):

- `POST /api/v1/billing/webhook/stripe`
- `POST /api/v1/billing/webhook/razorpay`

Razorpay v1 is one-time Payment Links only (wallet top-up and plan purchase). Monthly or
yearly plans paid via Razorpay activate a local service subscription without Razorpay
auto-renew; true auto-renew remains on Stripe.

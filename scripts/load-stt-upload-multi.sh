#!/usr/bin/env bash
# =============================================================================
# STT file-upload load test — multiple audio files, fully configurable.
#
#   POST {BASE_URL}{UPLOAD_PATH}  (multipart: file, language, diarize, ...)
#   then polls GET {BASE_URL}{STATUS_PATH}/<transcriptionUuid> until done.
#
# Usage:
#   1) Edit the CONFIG block below, then:   bash load-stt-upload-multi.sh
#   2) Or override anything with env vars:  TOKEN="Bearer ..." CONCURRENCY=10 \
#                                             DURATION_SEC=600 bash load-stt-upload-multi.sh
#
# Stop early: Ctrl+C once = stop starting new uploads and finish in-flight ones,
#             Ctrl+C twice = kill everything and write the report.
#
# Realtime: every state change (UPLOADING > QUEUED > PROCESSING > COMPLETED/FAILED)
#           is printed as it happens, plus a LIVE board every LIVE_BOARD_EVERY_SEC
#           listing which files are uploading / queued / processing right now.
#           From another terminal:  tail -f <OUT_DIR>/events.log
#
# Output (OUT_DIR): results.tsv (every request), intervals.tsv (periodic reports),
#                   per_file.tsv, summary.txt, events.log, run.log, worker logs in logs/
# =============================================================================

# ============================== CONFIG ======================================
# --- Target -----------------------------------------------------------------
BASE_URL="${BASE_URL:-https://api.ebma.ai}"
UPLOAD_PATH="${UPLOAD_PATH:-/api/v1/stt/transcriptions}"
STATUS_PATH="${STATUS_PATH:-/api/v1/stt/transcriptions}"   # + /<uuid>
TOKEN="${TOKEN:-Bearer ebma_sk_N3bRHzsjR5Z6sKLaeLOkb-srNvZgYap3}"                 # "Bearer <jwt>" or "Bearer ebma_sk_..."  (required)
INSECURE_TLS="${INSECURE_TLS:-0}"  # 1 = curl -k (self-signed certs)

# --- Audio files --------------------------------------------------------------
AUDIO_DIR="${AUDIO_DIR:-/mnt/audio_files_stt_test}"
AUDIO_EXTS="${AUDIO_EXTS:-wav mp3 m4a flac ogg opus webm aac}"  # picked up from AUDIO_DIR
FILES_LIST="${FILES_LIST:-}"       # optional: explicit space-separated file names/paths (overrides auto-discovery)
FILE_PICK="${FILE_PICK:-roundrobin}"   # roundrobin | random | first
                                       #   roundrobin = alternate files evenly across all workers
                                       #   random     = random file every request
                                       #   first      = always the first file only

# --- Request fields ----------------------------------------------------------
LANGUAGE="${LANGUAGE:-hi}"         # default language for every file
FILE_LANGUAGES="${FILE_LANGUAGES:-}"   # optional per-file override: "a.wav=hi,b.wav=en"
DIARIZE="${DIARIZE:-false}"        # true | false
EXTRA_FIELDS="${EXTRA_FIELDS:-}"   # extra multipart fields: "speakers=2,foo=bar"

# --- Load shape ----------------------------------------------------------------
CONCURRENCY="${CONCURRENCY:-4}"          # parallel workers (simultaneous uploads)
TOTAL_UPLOADS="${TOTAL_UPLOADS:-0}"      # total uploads to send (0 = no limit, use DURATION_SEC)
DURATION_SEC="${DURATION_SEC:-600}"      # how long to keep uploading (0 = no limit, use TOTAL_UPLOADS)
                                         #   if both are set, whichever is hit first stops the test
RAMP_UP_SEC="${RAMP_UP_SEC:-0}"          # spread worker start-up over this many seconds
SLEEP_BETWEEN_SEC="${SLEEP_BETWEEN_SEC:-0}"  # pause per worker after each request (think time)
WAIT_FOR_RESULT="${WAIT_FOR_RESULT:-1}"  # 1 = worker waits for the job to finish before next upload
                                         # 0 = fire-and-forget (only measures the upload / 202)

# --- Timeouts / polling --------------------------------------------------------
UPLOAD_TIMEOUT_SEC="${UPLOAD_TIMEOUT_SEC:-120}"  # curl max-time for the upload
CONNECT_TIMEOUT_SEC="${CONNECT_TIMEOUT_SEC:-10}"
POLL_INTERVAL_SEC="${POLL_INTERVAL_SEC:-1}"      # seconds between status checks (= resolution of queued/asr timings)
POLL_TIMEOUT_SEC="${POLL_TIMEOUT_SEC:-600}"      # give up on a job after this long -> status=poll_timeout
POLL_REQ_TIMEOUT_SEC="${POLL_REQ_TIMEOUT_SEC:-30}"

# --- Realtime logs -------------------------------------------------------------
LOG_EVENTS="${LOG_EVENTS:-1}"                  # 1 = print a line whenever a job changes state
LOG_EVERY_POLL="${LOG_EVERY_POLL:-0}"          # 1 = also print every status poll (noisy)
LIVE_BOARD_EVERY_SEC="${LIVE_BOARD_EVERY_SEC:-5}"  # print the live queue/processing board every N sec (0 = off)
LIVE_BOARD_MAX_ROWS="${LIVE_BOARD_MAX_ROWS:-40}"   # max in-flight rows shown on the board
COLOR="${COLOR:-auto}"                         # auto | always | never

# --- Reporting ---------------------------------------------------------------
REPORT_EVERY_SEC="${REPORT_EVERY_SEC:-30}"     # stats report interval
GRACE_SEC="${GRACE_SEC:-900}"                  # max wait for in-flight jobs after stop
OUT_DIR="${OUT_DIR:-./stt-load-results/$(date +%Y%m%d-%H%M%S)}"

# --- Queue analysis ------------------------------------------------------------
BASELINE_QUEUE_SEC="${BASELINE_QUEUE_SEC:-3}"  # normal "queued" time with no load (used for the verdict)
SWEEP="${SWEEP:-}"                             # e.g. "1 2 3 4" = run each concurrency level in turn
                                               #   and print one comparison table (ignores CONCURRENCY/DURATION_SEC)
UPLOADS_PER_LEVEL="${UPLOADS_PER_LEVEL:-0}"    # uploads per sweep level (0 = level x 4)
SWEEP_PAUSE_SEC="${SWEEP_PAUSE_SEC:-10}"       # idle gap between sweep levels so the server drains
# ============================ END CONFIG ======================================

set -uo pipefail

die() { echo "ERROR: $*" >&2; exit 1; }

# =============================================================================
# SWEEP mode: re-run this script once per concurrency level, then compare.
# =============================================================================
if [[ -n "$SWEEP" ]]; then
  mkdir -p "$OUT_DIR" || die "cannot create $OUT_DIR"
  SWEEP_STOP=0
  trap 'SWEEP_STOP=1' INT
  levels=()
  for c in $SWEEP; do
    [[ "$c" =~ ^[1-9][0-9]*$ ]] || die "SWEEP values must be whole numbers >= 1 (got '$c')"
    levels+=("$c")
  done
  first=1
  for c in "${levels[@]}"; do
    (( SWEEP_STOP )) && break
    if (( ! first && SWEEP_PAUSE_SEC > 0 )); then
      echo; echo ">>> pausing ${SWEEP_PAUSE_SEC}s so the server drains before the next level"; sleep "$SWEEP_PAUSE_SEC"
    fi
    first=0
    n=$UPLOADS_PER_LEVEL; (( n > 0 )) || n=$(( c * 4 ))
    echo; echo ">>>>>>>>>>>>>>>>>>>> SWEEP LEVEL: concurrency=$c  uploads=$n <<<<<<<<<<<<<<<<<<<<"
    SWEEP="" CONCURRENCY="$c" TOTAL_UPLOADS="$n" DURATION_SEC=0 OUT_DIR="$OUT_DIR/c$c" \
      TOKEN="$TOKEN" bash "$0"
  done
  trap - INT

  TABLE="$OUT_DIR/sweep.tsv"
  base_q=""
  {
    printf 'concurrency\tdone\tok\tqueued_avg\tqueued_p50\tqueued_p95\tqueued_max\tasr_avg\tasr_p95\te2e_avg\te2e_p95\tmax_processing\tmax_queued\textra_wait_vs_first\n'
    for c in "${levels[@]}"; do
      r="$OUT_DIR/c$c/results.tsv"; [[ -f "$r" ]] || continue
      stats=$(awk -F'\t' -v FS='\t' 'NR>1' "$r" | awk -F'\t' '
        function st(arr, n,   i, j, v, s) {
          for (i = 2; i <= n; i++) { v = arr[i]; j = i - 1; while (j >= 1 && arr[j] > v) { arr[j+1] = arr[j]; j-- } arr[j+1] = v }
          s = 0; for (i = 1; i <= n; i++) s += arr[i]
          if (!n) return "0.0\t0.0\t0.0\t0.0"
          return sprintf("%.1f\t%.1f\t%.1f\t%.1f", s/n, arr[int(0.5*(n-1))+1], arr[int(0.95*(n-1))+1], arr[n])
        }
        { d++ } $12==1 { o++; q[++nq]=$15; a[++na]=$16; e[++ne]=$9 }
        END {
          split(st(q, nq), Q, "\t"); split(st(a, na), A, "\t"); split(st(e, ne), E, "\t")
          printf "%d\t%d\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s", d, o, Q[1], Q[2], Q[3], Q[4], A[1], A[3], E[1], E[3]
        }')
      peaks=$(cat "$OUT_DIR/c$c/peaks.txt" 2>/dev/null || printf '-\t-')
      qavg=$(cut -f3 <<< "$stats")
      [[ -z "$base_q" ]] && base_q="$qavg"
      extra=$(awk -v a="$qavg" -v b="$base_q" 'BEGIN{printf "%+.1fs", a-b}')
      printf '%s\t%s\t%s\t%s\n' "$c" "$stats" "$peaks" "$extra"
    done
  } > "$TABLE"

  {
    echo
    echo "==================== CONCURRENCY SWEEP: DO REQUESTS QUEUE? ===================="
    column -t -s $'\t' "$TABLE" 2>/dev/null || cat "$TABLE"
    echo
    echo "queued_*        = seconds a job sat in 'queued' before ASR started (completed jobs)"
    echo "asr_*           = seconds in 'processing' (actual transcription)"
    echo "max_processing  = most jobs seen in 'processing' at the same moment (can read +1 high: state is seen via polling)"
    echo "                  the reliable signal is queued time growing with concurrency"
    echo "extra_wait      = queued_avg minus queued_avg of the first level (the queue cost of concurrency)"
    echo
    awk -F'\t' 'NR>1 { c=$1; mp=$12; ex=$14+0
        if (mp != "-" && mp+0 < c+0 && ex > 1)
          printf "c=%s: SERIALISED — only %s processed at once, others waited %+.1fs extra in queue\n", c, mp, ex
        else if (ex > 1)
          printf "c=%s: queuing — jobs waited %+.1fs extra in queue (max %s processing at once)\n", c, ex, mp
        else
          printf "c=%s: no extra queuing — %s processing at once\n", c, mp }' "$TABLE"
    echo "files: $TABLE  and per-level folders $OUT_DIR/c<N>/"
    echo "==============================================================================="
  } | tee "$OUT_DIR/sweep_summary.txt"
  exit 0
fi

# ---------- validation ----------
[[ -n "$TOKEN" ]] || die "TOKEN is empty. Set it in the CONFIG block or: TOKEN='Bearer ...' bash $0"
[[ "$TOKEN" == Bearer\ * ]] || TOKEN="Bearer $TOKEN"
command -v curl >/dev/null || die "curl is required"
command -v awk  >/dev/null || die "awk is required"
for v in CONCURRENCY TOTAL_UPLOADS DURATION_SEC RAMP_UP_SEC REPORT_EVERY_SEC POLL_TIMEOUT_SEC GRACE_SEC \
         LIVE_BOARD_EVERY_SEC LIVE_BOARD_MAX_ROWS; do
  [[ "${!v}" =~ ^[0-9]+$ ]] || die "$v must be a whole number (got '${!v}')"
done
(( CONCURRENCY >= 1 )) || die "CONCURRENCY must be >= 1"
(( TOTAL_UPLOADS > 0 || DURATION_SEC > 0 )) || die "Set TOTAL_UPLOADS and/or DURATION_SEC (both are 0 = would run forever)"
(( REPORT_EVERY_SEC >= 1 )) || REPORT_EVERY_SEC=30
case "$FILE_PICK" in roundrobin|random|first) ;; *) die "FILE_PICK must be roundrobin|random|first";; esac

# ---------- discover audio files ----------
FILES=()
if [[ -n "$FILES_LIST" ]]; then
  for f in $FILES_LIST; do
    [[ "$f" == /* ]] || f="$AUDIO_DIR/$f"
    FILES+=("$f")
  done
else
  [[ -d "$AUDIO_DIR" ]] || die "AUDIO_DIR not found: $AUDIO_DIR"
  shopt -s nullglob nocaseglob
  for ext in $AUDIO_EXTS; do
    for f in "$AUDIO_DIR"/*."$ext"; do FILES+=("$f"); done
  done
  shopt -u nullglob nocaseglob
fi
(( ${#FILES[@]} > 0 )) || die "No audio files found in $AUDIO_DIR (extensions: $AUDIO_EXTS)"
for f in "${FILES[@]}"; do [[ -f "$f" && -r "$f" ]] || die "File not readable: $f"; done
NUM_FILES=${#FILES[@]}

lang_for() {   # $1 = file path -> language
  local base pair
  base=$(basename "$1")
  IFS=',' read -ra _pairs <<< "$FILE_LANGUAGES"
  for pair in "${_pairs[@]}"; do
    [[ "${pair%%=*}" == "$base" ]] && { echo "${pair#*=}"; return; }
  done
  echo "$LANGUAGE"
}

# ---------- setup ----------
mkdir -p "$OUT_DIR/logs" "$OUT_DIR/.work/inflight" "$OUT_DIR/.work/bodies" || die "cannot create $OUT_DIR"
WORK="$OUT_DIR/.work"
RUN_LOG="$OUT_DIR/run.log"
RESULTS="$OUT_DIR/results.tsv"
INTERVALS="$OUT_DIR/intervals.tsv"
PER_FILE="$OUT_DIR/per_file.tsv"
SUMMARY="$OUT_DIR/summary.txt"
STOP_FLAG="$WORK/STOP"
EVENTS_LOG="$OUT_DIR/events.log"
: > "$RUN_LOG"; : > "$EVENTS_LOG"

C_RST=""; C_UP=""; C_Q=""; C_P=""; C_OK=""; C_BAD=""; C_DIM=""; C_HDR=""
if [[ "$COLOR" == always || ( "$COLOR" == auto && -t 1 ) ]]; then
  C_RST=$'\e[0m'; C_UP=$'\e[36m'; C_Q=$'\e[33m'; C_P=$'\e[35m'
  C_OK=$'\e[32m'; C_BAD=$'\e[31m'; C_DIM=$'\e[2m'; C_HDR=$'\e[1;34m'
fi
state_color() {
  case "$1" in
    UPLOADING|UPLOADED) printf '%s' "$C_UP" ;;
    QUEUED)             printf '%s' "$C_Q" ;;
    PROCESSING)         printf '%s' "$C_P" ;;
    COMPLETED)          printf '%s' "$C_OK" ;;
    POLL)               printf '%s' "$C_DIM" ;;
    *)                  printf '%s' "$C_BAD" ;;
  esac
}

HAS_JQ=0; command -v jq >/dev/null && HAS_JQ=1
PY=""; command -v python3 >/dev/null && PY=python3

CURL_COMMON=(-sS --connect-timeout "$CONNECT_TIMEOUT_SEC")
[[ "$INSECURE_TLS" == "1" ]] && CURL_COMMON+=(-k)

EXTRA_FORM=()
if [[ -n "$EXTRA_FIELDS" ]]; then
  IFS=',' read -ra _ef <<< "$EXTRA_FIELDS"
  for kv in "${_ef[@]}"; do EXTRA_FORM+=(--form-string "$kv"); done
fi

log() { local l="[$(date '+%F %T')] $*"; echo "$l"; echo "$l" >> "$RUN_LOG"; }
now() { date +%s.%N 2>/dev/null | grep -E '^[0-9]+\.[0-9]+$' || date +%s; }
since() { awk -v s="$1" -v e="$(now)" 'BEGIN{printf "%.3f", e-s}'; }

json_get() {   # $1 = json text, $2 = .path.to.field
  if (( HAS_JQ )); then
    jq -r "$2 // empty" <<< "$1" 2>/dev/null
  elif [[ -n "$PY" ]]; then
    "$PY" -c '
import json,sys
try: d=json.loads(sys.argv[1])
except Exception: sys.exit()
for p in sys.argv[2].strip(".").split("."):
    d = d.get(p) if isinstance(d, dict) else None
if d not in (None, False, ""): print(json.dumps(d) if isinstance(d,(dict,list)) else d)
' "$1" "$2" 2>/dev/null
  else
    # crude fallback: "key":"value"
    local k="${2##*.}"
    grep -o "\"$k\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" <<< "$1" | head -1 | sed 's/.*:[[:space:]]*"\(.*\)"/\1/'
  fi
}

# ---------- realtime helpers (called from inside worker; use its locals) ----------
# ev STATE message...   -> one realtime line on screen + events.log + run.log
ev() {
  local st="$1"; shift
  [[ "$LOG_EVENTS" == 1 ]] || return 0
  local ts; ts=$(date '+%T')
  local id; id=$(printf 'w%-2s #%-4s %-24s' "$w" "$seq" "$base")
  printf '[%s] %s%-10s%s %s %s\n' "$ts" "$(state_color "$st")" "$st" "$C_RST" "$id" "$*"
  printf '[%s] %-10s %s %s\n' "$ts" "$st" "$id" "$*" | tee -a "$EVENTS_LOG" >> "$RUN_LOG"
}
# set_state STATE  -> updates this job's in-flight file (read by the live board)
#   cols: file state state_since_epoch job_start_epoch uuid worker seq
set_state() {
  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$base" "$1" "$(date +%s)" "${t0%.*}" "${uuid:-}" "$w" "$seq" \
    > "$WORK/inflight/$tag"
}

# ---------- worker ----------
# row cols: 1 end_epoch 2 worker 3 seq 4 file 5 lang 6 http 7 upload_sec 8 poll_sec
#           9 e2e_sec 10 uuid 11 status 12 ok 13 err_code 14 bytes 15 queued_sec 16 asr_sec
#           17 asr_start_epoch 18 asr_end_epoch (as observed by polling)
worker() {
  trap '' INT          # first Ctrl+C must not kill in-flight jobs (curl/sleep inherit this too)
  trap - TERM EXIT
  local w="$1" quota="$2" seq=0 q_sec a_sec asr_s asr_e
  local out="$WORK/worker-$w.tsv" wlog="$OUT_DIR/logs/worker-$w.log"
  local f base lang idx t0 code body uuid status ok err poll_sec up_sec pt0 pcode pbody tag
  local prev st_t st_up msg
  : > "$out"

  while [[ ! -f "$STOP_FLAG" ]]; do
    (( quota > 0 && seq >= quota )) && break
    (( DURATION_SEC > 0 )) && (( $(date +%s) >= END_EPOCH )) && break
    seq=$((seq + 1))

    case "$FILE_PICK" in
      roundrobin) idx=$(( ( (w - 1) + (seq - 1) * CONCURRENCY ) % NUM_FILES )) ;;
      random)     idx=$(( RANDOM % NUM_FILES )) ;;
      first)      idx=0 ;;
    esac
    f="${FILES[$idx]}"; base=$(basename "$f"); lang=$(lang_for "$f")
    tag="w${w}_${seq}"
    uuid=""; err=""; q_sec=0; a_sec=0; asr_s=""; asr_e=""
    t0=$(now)
    set_state UPLOADING
    ev UPLOADING "lang=$lang size=$(wc -c < "$f" | tr -d ' ')B"

    code=$(curl "${CURL_COMMON[@]}" --max-time "$UPLOAD_TIMEOUT_SEC" \
      -o "$WORK/bodies/$tag.json" -w '%{http_code}' \
      -X POST "${BASE_URL}${UPLOAD_PATH}" \
      -H "Authorization: ${TOKEN}" \
      -F "file=@${f}" \
      --form-string "language=${lang}" \
      --form-string "diarize=${DIARIZE}" \
      ${EXTRA_FORM[@]+"${EXTRA_FORM[@]}"} 2>>"$wlog")
    [[ "$code" =~ ^[0-9]{3}$ ]] || code="000"
    up_sec=$(since "$t0")

    body=$(cat "$WORK/bodies/$tag.json" 2>/dev/null)
    uuid=$(json_get "$body" ".data.transcriptionUuid")
    status=$(json_get "$body" ".data.status")
    err=$(json_get "$body" ".data.error.code")
    poll_sec=0; ok=0
    msg=$(json_get "$body" ".message")
    echo "[$(date '+%T')] seq=$seq file=$base lang=$lang http=$code up=${up_sec}s uuid=${uuid:--} msg=$msg" >> "$wlog"

    if [[ "$code" == 200 || "$code" == 202 ]] && [[ -n "$uuid" ]]; then
      status="${status:-queued}"
      ev UPLOADED "http=$code in ${up_sec}s job=$uuid"
      prev="${status^^}"; st_t=$(now)
      set_state "$prev"
      ev "$prev" "job=$uuid"
      if [[ "$WAIT_FOR_RESULT" == "1" ]]; then
        pt0=$(date +%s)
        while [[ "$status" != completed && "$status" != failed && "$status" != cancelled ]]; do
          if (( $(date +%s) - pt0 >= POLL_TIMEOUT_SEC )); then
            st_up=$(since "$st_t")
            [[ "$prev" == QUEUED ]] && q_sec=$(awk -v a="$q_sec" -v b="$st_up" 'BEGIN{printf "%.1f", a+b}')
            [[ "$prev" == PROCESSING ]] && a_sec=$(awk -v a="$a_sec" -v b="$st_up" 'BEGIN{printf "%.1f", a+b}') && asr_e=$(now)
            status="poll_timeout"; break
          fi
          sleep "$POLL_INTERVAL_SEC"
          pcode=$(curl "${CURL_COMMON[@]}" --max-time "$POLL_REQ_TIMEOUT_SEC" \
            -o "$WORK/bodies/$tag.poll.json" -w '%{http_code}' \
            -H "Authorization: ${TOKEN}" "${BASE_URL}${STATUS_PATH}/${uuid}" 2>>"$wlog")
          pbody=$(cat "$WORK/bodies/$tag.poll.json" 2>/dev/null)
          status=$(json_get "$pbody" ".data.status"); status="${status:-unknown}"
          err=$(json_get "$pbody" ".data.error.code")
          echo "[$(date '+%T')] seq=$seq poll http=$pcode status=$status" >> "$wlog"
          [[ "$LOG_EVERY_POLL" == 1 ]] && ev POLL "http=$pcode status=$status"
          if [[ "${status^^}" != "$prev" ]]; then
            st_up=$(since "$st_t")
            [[ "$prev" == QUEUED ]] && q_sec=$(awk -v a="$q_sec" -v b="$st_up" 'BEGIN{printf "%.1f", a+b}')
            [[ "$prev" == PROCESSING ]] && a_sec=$(awk -v a="$a_sec" -v b="$st_up" 'BEGIN{printf "%.1f", a+b}') && asr_e=$(now)
            [[ "${status^^}" == PROCESSING ]] && asr_s=$(now)
            if [[ "$status" != completed && "$status" != failed && "$status" != cancelled ]]; then
              ev "${status^^}" "after ${st_up%.*}s in $prev"
              set_state "${status^^}"
            fi
            prev="${status^^}"; st_t=$(now)
          fi
        done
        poll_sec=$(since "$t0"); poll_sec=$(awk -v a="$poll_sec" -v b="$up_sec" 'BEGIN{printf "%.3f", a-b}')
        if [[ "$status" == completed ]]; then
          ok=1
          ev COMPLETED "total $(since "$t0")s = upload ${up_sec}s + queued ${q_sec}s + asr ${a_sec}s"
        else
          ev "${status^^}" "after $(since "$t0")s ${err:+error=$err}"
        fi
      else
        ok=1
      fi
    else
      ev UPLOAD_FAIL "http=$code in ${up_sec}s ${err:+error=$err }${msg:+msg=$msg}"
    fi

    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
      "$(now)" "$w" "$seq" "$base" "$lang" "$code" "$up_sec" "$poll_sec" "$(since "$t0")" \
      "${uuid:-}" "${status:-}" "$ok" "${err:-}" "$(wc -c < "$f" | tr -d ' ')" "$q_sec" "$a_sec" "$asr_s" "$asr_e" >> "$out"
    echo "[$(date '+%T')] seq=$seq done ok=$ok status=${status:--}" >> "$wlog"
    rm -f "$WORK/inflight/$tag" "$WORK/bodies/$tag.json" "$WORK/bodies/$tag.poll.json"

    if [[ "$SLEEP_BETWEEN_SEC" != 0 && ! -f "$STOP_FLAG" ]]; then sleep "$SLEEP_BETWEEN_SEC"; fi
  done
  echo "[$(date '+%T')] worker $w finished after $seq requests" >> "$wlog"
}

# ---------- reporting ----------
merged() { cat "$WORK"/worker-*.tsv 2>/dev/null; }

col_stats() {   # stdin = numbers -> "avg p50 p95 p99 max"
  grep -E '^[0-9]+(\.[0-9]+)?$' | sort -n | awk '
    {a[NR]=$1; s+=$1}
    END {
      if (!NR) { print "0.000 0.000 0.000 0.000 0.000"; exit }
      i50=int(0.50*(NR-1))+1; i95=int(0.95*(NR-1))+1; i99=int(0.99*(NR-1))+1
      printf "%.3f %.3f %.3f %.3f %.3f", s/NR, a[i50], a[i95], a[i99], a[NR]
    }'
}

report() {   # $1 = label
  local label="$1" rows elapsed inflight ndone okc failc rate rpm up e2e proc
  rows=$(merged)
  elapsed=$(awk -v s="$START" -v e="$(now)" 'BEGIN{printf "%d", e-s}')
  inflight=$(find "$WORK/inflight" -type f 2>/dev/null | wc -l | tr -d ' ')
  ndone=$(grep -c . <<< "$rows")
  okc=$(awk -F'\t' '$12==1' <<< "$rows" | grep -c .)
  failc=$((ndone - okc))
  rate=$(awk -v o="$okc" -v d="$ndone" 'BEGIN{printf "%.1f", d ? 100*o/d : 0}')
  rpm=$(awk -v d="$ndone" -v e="$elapsed" 'BEGIN{printf "%.2f", e ? d*60/e : 0}')
  up=$(cut -f7 <<< "$rows" | col_stats)
  e2e=$(awk -F'\t' '$12==1{print $9}' <<< "$rows" | col_stats)
  proc=$(awk -F'\t' '$12==1 && $8>0{print $8}' <<< "$rows" | col_stats)
  local qs as; qs=$(awk -F'\t' '$12==1{print $15}' <<< "$rows" | col_stats)
  as=$(awk -F'\t' '$12==1{print $16}' <<< "$rows" | col_stats)

  {
    echo
    echo "-------- REPORT $label  (elapsed ${elapsed}s) --------"
    echo "done=$ndone ok=$okc fail=$failc success=${rate}% in_flight=$inflight throughput=${rpm}/min"
    echo "upload  (s) avg/p50/p95/p99/max: $up"
    echo "queued  (s) avg/p50/p95/p99/max: $qs   (waiting before ASR starts)"
    echo "asr     (s) avg/p50/p95/p99/max: $as   (in 'processing')"
    echo "peak at once: processing=$(peak_proc) queued=$MAX_QUEUED   (concurrency=$CONCURRENCY)"
    echo "e2e     (s) avg/p50/p95/p99/max: $e2e   (completed only)"
    echo "http:   $(cut -f6  <<< "$rows" | grep . | sort | uniq -c | awk '{printf "%s=%s ", $2, $1}')"
    echo "status: $(cut -f11 <<< "$rows" | sed 's/^$/(none)/' | grep . | sort | uniq -c | awk '{printf "%s=%s ", $2, $1}')"
    local errs; errs=$(cut -f13 <<< "$rows" | grep . | sort | uniq -c | sort -rn | head -5 | awk '{printf "%s=%s ", $2, $1}')
    [[ -n "$errs" ]] && echo "errors: $errs"
  } | tee -a "$RUN_LOG"

  printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$label" "$elapsed" "$ndone" "$okc" "$failc" "$rate" "$inflight" "$rpm" \
    "$(echo "$up $e2e" | tr ' ' '\t')" >> "$INTERVALS"
}

# Most jobs whose observed 'processing' intervals overlap at one moment
# (computed from recorded start/end, so a finished-but-not-yet-polled job doesn't inflate it).
peak_proc() {
  merged | awk -F'\t' '$17 != "" && $18 != "" { print $17 "\t1"; print $18 "\t-1" }' \
    | sort -t$'\t' -k1,1n -k2,2n | awk -F'\t' '{ c += $2; if (c > m) m = c } END { print m + 0 }'
}

# Live board: every in-flight job, its state and how long it has been there.
board() {
  local now_s el rows ndone okc
  now_s=$(date +%s)
  el=$(awk -v s="$START" -v e="$(now)" 'BEGIN{printf "%d", e-s}')
  rows=$(cat "$WORK"/inflight/* 2>/dev/null)
  ndone=$(merged | grep -c .)
  okc=$(merged | awk -F'\t' '$12==1' | grep -c .)
  {
    echo
    printf '%s==== LIVE %s  t=%ss | %s | done=%s ok=%s fail=%s ====%s\n' "$C_HDR" "$(date '+%T')" "$el" \
      "$(cut -f2 <<< "$rows" | grep . | sort | uniq -c | awk '{printf "%s=%s ", tolower($2), $1}' | sed 's/ $//' | sed 's/^$/idle/')" \
      "$ndone" "$okc" "$((ndone - okc))" "$C_RST"
    # per-file breakdown: which files are queued / processing right now
    if [[ -n "$rows" ]]; then
      awk -F'\t' '
        { if (!($1 in seen)) { seen[$1]=1; ord[++n]=$1 } c[$1 SUBSEP $2]++ }
        END {
          split("UPLOADING QUEUED PROCESSING", S, " ")
          for (i = 1; i <= n; i++) {
            f = ord[i]; line = ""
            for (j = 1; j <= 3; j++) line = line sprintf("%s=%d  ", tolower(S[j]), c[f SUBSEP S[j]] + 0)
            printf "  %-28s %s\n", f, line
          }
        }' <<< "$rows"
      echo "  ${C_DIM}-- in flight (state, time in state, total age) --${C_RST}"
      awk -F'\t' -v n="$now_s" '
        BEGIN { o["UPLOADING"]=1; o["QUEUED"]=2; o["PROCESSING"]=3 }
        { printf "%d\t%d\t%s\n", (($2 in o) ? o[$2] : 4), n-$4, $0 }' <<< "$rows" \
      | sort -t$'\t' -k1,1n -k2,2nr | head -n "$LIVE_BOARD_MAX_ROWS" \
      | while IFS=$'\t' read -r _ord age file st st_since _start uuid wk sq; do
          printf '  %s%-10s%s w%-2s #%-4s %-28s in-state %4ss  age %4ss  %s\n' \
            "$(state_color "$st")" "$st" "$C_RST" "$wk" "$sq" "$file" "$((now_s - st_since))" "$age" "${uuid:-}"
        done
      local total; total=$(grep -c . <<< "$rows")
      (( total > LIVE_BOARD_MAX_ROWS )) && echo "  ... $((total - LIVE_BOARD_MAX_ROWS)) more"
    fi
  } | tee -a "$RUN_LOG"
}

alive_workers() { local n=0 p; for p in "${PIDS[@]}"; do kill -0 "$p" 2>/dev/null && n=$((n+1)); done; echo "$n"; }

INTERRUPTS=0
on_int() {
  INTERRUPTS=$((INTERRUPTS + 1))
  touch "$STOP_FLAG"
  if (( INTERRUPTS == 1 )); then
    log "Ctrl+C — no new uploads; waiting for in-flight jobs (Ctrl+C again to kill now)"
  else
    log "Second Ctrl+C — killing workers"
    for p in "${PIDS[@]}"; do pkill -P "$p" 2>/dev/null; kill "$p" 2>/dev/null; done
  fi
}

# ---------- run ----------
export -f worker json_get lang_for now since
export BASE_URL UPLOAD_PATH STATUS_PATH TOKEN DIARIZE LANGUAGE FILE_LANGUAGES FILE_PICK \
  CONCURRENCY NUM_FILES DURATION_SEC WAIT_FOR_RESULT UPLOAD_TIMEOUT_SEC POLL_INTERVAL_SEC \
  POLL_TIMEOUT_SEC POLL_REQ_TIMEOUT_SEC SLEEP_BETWEEN_SEC OUT_DIR WORK STOP_FLAG HAS_JQ PY

START=$(now)
END_EPOCH=$(( ${START%.*} + DURATION_SEC ))
export END_EPOCH

log "STT multi-file upload load test"
log "  target      : ${BASE_URL}${UPLOAD_PATH}"
log "  files       : $NUM_FILES (pick=$FILE_PICK)"
for f in "${FILES[@]}"; do log "                $(basename "$f")  $(wc -c < "$f" | tr -d ' ') bytes  lang=$(lang_for "$f")"; done
log "  diarize     : $DIARIZE   extra fields: ${EXTRA_FIELDS:-none}"
log "  load        : concurrency=$CONCURRENCY total=$( ((TOTAL_UPLOADS)) && echo "$TOTAL_UPLOADS" || echo unlimited) duration=$( ((DURATION_SEC)) && echo "${DURATION_SEC}s" || echo unlimited) ramp_up=${RAMP_UP_SEC}s sleep_between=${SLEEP_BETWEEN_SEC}s"
log "  wait result : $WAIT_FOR_RESULT  (poll every ${POLL_INTERVAL_SEC}s, timeout ${POLL_TIMEOUT_SEC}s)"
log "  output      : $OUT_DIR"
log "-----"

printf 'label\telapsed_s\tdone\tok\tfail\tsuccess_pct\tin_flight\tper_min\tup_avg\tup_p50\tup_p95\tup_p99\tup_max\te2e_avg\te2e_p50\te2e_p95\te2e_p99\te2e_max\n' > "$INTERVALS"

trap on_int INT TERM
PIDS=()
MAX_QUEUED=0
for w in $(seq 1 "$CONCURRENCY"); do
  quota=0
  if (( TOTAL_UPLOADS > 0 )); then
    quota=$(( TOTAL_UPLOADS / CONCURRENCY + (w <= TOTAL_UPLOADS % CONCURRENCY ? 1 : 0) ))
    (( quota == 0 )) && continue
  fi
  if (( RAMP_UP_SEC > 0 && w > 1 )); then
    sleep "$(awk -v r="$RAMP_UP_SEC" -v c="$CONCURRENCY" 'BEGIN{printf "%.3f", r/c}')"
    [[ -f "$STOP_FLAG" ]] && break
  fi
  worker "$w" "$quota" &
  PIDS+=($!)
  log "  worker $w started (pid $!, quota=$( ((quota)) && echo "$quota" || echo unlimited))"
done

next=$REPORT_EVERY_SEC
next_board=$LIVE_BOARD_EVERY_SEC
while (( $(alive_workers) > 0 )); do
  sleep 1
  states=$(cat "$WORK"/inflight/* 2>/dev/null | cut -f2)
  cur=$(grep -c '^QUEUED$' <<< "$states");     (( cur > MAX_QUEUED )) && MAX_QUEUED=$cur
  el=$(awk -v s="$START" -v e="$(now)" 'BEGIN{printf "%d", e-s}')
  if (( LIVE_BOARD_EVERY_SEC > 0 && el >= next_board )); then board; next_board=$(( el + LIVE_BOARD_EVERY_SEC )); fi
  if (( el >= next )); then report "t=${el}s"; next=$(( next + REPORT_EVERY_SEC )); fi
  if (( DURATION_SEC > 0 && el >= DURATION_SEC + GRACE_SEC )); then
    log "Grace period over — killing remaining workers"
    for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null; done
    break
  fi
done
wait 2>/dev/null
trap - INT TERM

# ---------- final ----------
report "FINAL"

{
  printf 'end_epoch\tworker\tseq\tfile\tlang\thttp\tupload_sec\tprocess_sec\te2e_sec\tuuid\tstatus\tok\terr_code\tbytes\tqueued_sec\tasr_sec\tasr_start\tasr_end\n'
  merged | sort -n
} > "$RESULTS"
MAX_PROC=$(peak_proc)
printf '%s\t%s\n' "$MAX_PROC" "$MAX_QUEUED" > "$OUT_DIR/peaks.txt"

Q_AVG=$(awk -F'\t' '$12==1{print $15}' <<< "$(merged)" | col_stats | cut -d' ' -f1)
Q_P95=$(awk -F'\t' '$12==1{print $15}' <<< "$(merged)" | col_stats | cut -d' ' -f3)
VERDICT=$(awk -v a="$Q_AVG" -v p="$Q_P95" -v b="$BASELINE_QUEUE_SEC" -v mp="$MAX_PROC" -v c="$CONCURRENCY" 'BEGIN{
  if (a - b > 1) printf "QUEUING: jobs waited %.1fs on average in queue (p95 %.1fs) = ~%.1fs more than the %ss baseline; max %d processing at once with %d sent", a, p, a-b, b, mp, c
  else printf "NO extra queuing: avg queued %.1fs (p95 %.1fs) is within the %ss baseline; max %d processing at once with %d sent", a, p, b, mp, c }')

{
  printf 'file\trequests\tok\tfail\tsuccess_pct\tup_avg\tup_p50\tup_p95\tup_p99\tup_max\te2e_avg\te2e_p50\te2e_p95\te2e_p99\te2e_max\tqueued_avg\tqueued_p50\tqueued_p95\tqueued_p99\tqueued_max\tasr_avg\tasr_p50\tasr_p95\tasr_p99\tasr_max\n'
  for f in "${FILES[@]}"; do
    b=$(basename "$f")
    rows=$(merged | awk -F'\t' -v b="$b" '$4==b')
    n=$(grep -c . <<< "$rows"); o=$(awk -F'\t' '$12==1' <<< "$rows" | grep -c .)
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$b" "$n" "$o" "$((n - o))" \
      "$(awk -v o="$o" -v n="$n" 'BEGIN{printf "%.1f", n ? 100*o/n : 0}')" \
      "$(cut -f7 <<< "$rows" | col_stats | tr ' ' '\t')" \
      "$(awk -F'\t' '$12==1{print $9}' <<< "$rows" | col_stats | tr ' ' '\t')" \
      "$(awk -F'\t' '$12==1{print $15}' <<< "$rows" | col_stats | tr ' ' '\t')" \
      "$(awk -F'\t' '$12==1{print $16}' <<< "$rows" | col_stats | tr ' ' '\t')"
  done
} > "$PER_FILE"

{
  echo "================ STT MULTI-FILE LOAD TEST SUMMARY ================"
  echo "target        ${BASE_URL}${UPLOAD_PATH}"
  echo "started       $(date -d "@${START%.*}" '+%F %T' 2>/dev/null || echo "${START%.*}")"
  echo "wall time     $(awk -v s="$START" -v e="$(now)" 'BEGIN{printf "%d", e-s}')s"
  echo "concurrency   $CONCURRENCY   total=$TOTAL_UPLOADS duration=${DURATION_SEC}s ramp=${RAMP_UP_SEC}s"
  echo "diarize       $DIARIZE   wait_for_result=$WAIT_FOR_RESULT   pick=$FILE_PICK"
  echo "stopped early $( ((INTERRUPTS)) && echo "yes (Ctrl+C)" || echo no)"
  echo
  echo ">>> $VERDICT"
  echo
  echo "---- Overall (last report) ----"
  tail -n 1 "$INTERVALS" | awk -F'\t' '{printf "done=%s ok=%s fail=%s success=%s%% throughput=%s/min\nupload p50/p95=%ss/%ss   e2e p50/p95=%ss/%ss\n", $3,$4,$5,$6,$8,$10,$11,$15,$16}'
  echo
  echo "---- Per file ----"
  column -t -s $'\t' "$PER_FILE" 2>/dev/null || cat "$PER_FILE"
  echo
  echo "---- Intervals ----"
  column -t -s $'\t' "$INTERVALS" 2>/dev/null || cat "$INTERVALS"
  echo
  echo "Legend: 202=accepted  429=rate limit/too_many_jobs  503=ASR down  601=bad/expired token  000=network/timeout"
  echo "        queued = time in 'queued' before ASR starts; asr = time in 'processing' (resolution = POLL_INTERVAL_SEC)"
  echo "Files: results.tsv  per_file.tsv  intervals.tsv  events.log  run.log  logs/worker-*.log"
  echo "=================================================================="
} | tee "$SUMMARY" >> "$RUN_LOG"
cat "$SUMMARY"

rm -rf "$WORK"


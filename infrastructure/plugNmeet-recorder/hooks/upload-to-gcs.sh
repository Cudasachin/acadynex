#!/bin/sh
#
# upload-to-gcs.sh — plugNmeet recorder `post_transcoding` hook (Phase 8 #4).
#
# Copies every finished recording into a GCS bucket so a class survives the
# loss of the GCP disk. It is a COPY, not a move: the LMS still serves the file
# from the local volume and owns its retention, and backend
# src/services/gcsBackup.js deletes the offsite object when the local file is
# purged. That is a deliberate deviation from docs/others/hooks.md, whose
# "delete the local source after upload" rule is for REPLACING local storage,
# not for backing it up.
#
# Why the object name is `recordings/<room_id>/<file_name>`: the LMS never sees
# this script's paths, but it does know the class (-> room id) and the file
# name, so both sides derive the same key independently and the purge path can
# delete the copy without any bookkeeping.
#
# Contract (docs/others/hooks.md + plugNmeet-protocol/hooks/process_manager.go):
#   * one-shot hook: stdin is one JSON object, and stdout must be exactly one
#     JSON object. The manager runs the command with CombinedOutput, so stdout
#     and stderr are MERGED — a single log line on stderr makes the response
#     invalid JSON and the whole hook "fails". Every diagnostic therefore goes
#     to $GCS_HOOK_LOG, never to stderr.
#   * a failure must not cost the recording. The file stays local, we exit
#     non-zero so the recorder logs it, and the recorder still notifies
#     plugNmeet (transcoder_service.go logs the hook error and carries on).
#   * hook_timeout in recorder-config.yaml is 5m and GCS_UPLOAD_TIMEOUT must
#     stay below it, so a hung bucket can only ever delay one upload.
#
# Auth: the GCE metadata server's VM service account. No key file to mount,
# rotate or leak. Off GCE (local dev) there is no metadata server, so the hook
# reports that and passes the payload through untouched.
#
# Env:
#   GCS_BACKUP_BUCKET   empty/unset = offsite backup disabled (pass through)
#   GCS_BACKUP_PREFIX   object key prefix, default "recordings"
#   GCS_HOOK_LOG        default /tmp/upload-to-gcs.log
#   GCS_UPLOAD_TIMEOUT  seconds per object, default 240

LOG=${GCS_HOOK_LOG:-/tmp/upload-to-gcs.log}
PREFIX=${GCS_BACKUP_PREFIX:-recordings}
UPLOAD_TIMEOUT=${GCS_UPLOAD_TIMEOUT:-240}
METADATA_TOKEN_URL=http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token

log() {
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >>"$LOG" 2>/dev/null || true
}

payload=$(cat)

# Nothing received (or an empty line): answer nothing at all. An empty response
# is legal for the manager; a bare newline would not be valid JSON.
[ -n "$payload" ] || exit 0

if [ -z "${GCS_BACKUP_BUCKET:-}" ]; then
  log "GCS_BACKUP_BUCKET is unset — offsite backup disabled, passing through"
  printf '%s\n' "$payload"
  exit 0
fi

# A broken install must be visible, so these exit non-zero rather than
# pretending the backup happened.
command -v jq >/dev/null 2>&1 || { log "FATAL: jq is not installed in the recorder image"; printf '%s\n' "$payload"; exit 1; }
command -v curl >/dev/null 2>&1 || { log "FATAL: curl is not installed in the recorder image"; printf '%s\n' "$payload"; exit 1; }

field() { printf '%s' "$payload" | jq -r "$1 // empty" 2>>"$LOG"; }

input_path=$(field '.input_path')
file_name=$(field '.file_name')
room_id=$(field '.room_id')
recording_id=$(field '.recording_id')

# The recorder hands us the DIRECTORY holding the final file plus its name
# (transcoder_service.go: InputPath = filepath.Dir(absPath)).
if [ -n "$input_path" ] && [ -n "$file_name" ] && [ -f "$input_path/$file_name" ]; then
  source_file="$input_path/$file_name"
elif [ -n "$input_path" ] && [ -f "$input_path" ]; then
  source_file="$input_path"
else
  log "FATAL: source not found (input_path='$input_path' file_name='$file_name')"
  printf '%s\n' "$payload"
  exit 1
fi

# Without the room id the object would be undeletable by the LMS purge path
# (gcsBackup.js derives the key from the class), so refuse to create it.
if [ -z "$room_id" ]; then
  log "FATAL: room_id missing for recording $recording_id — refusing to store an orphan"
  printf '%s\n' "$payload"
  exit 1
fi

base_name=$(basename "$source_file")
object="$PREFIX/$room_id/$base_name"

case "$base_name" in
  *.mp4)              content_type=video/mp4 ;;
  *.webm)             content_type=video/webm ;;
  *.mkv)              content_type=video/x-matroska ;;
  *.json)             content_type=application/json ;;
  *)                  content_type=application/octet-stream ;;
esac

bytes=$(wc -c <"$source_file" 2>>"$LOG" | tr -d ' ')
log "uploading recording_id=$recording_id room=$room_id file=$source_file ($bytes bytes) -> gs://$GCS_BACKUP_BUCKET/$object"

metadata_token() {
  curl -fsS -m 5 -H 'Metadata-Flavor: Google' "$METADATA_TOKEN_URL" 2>>"$LOG" \
    | jq -r '.access_token // empty' 2>>"$LOG"
}

token=$(metadata_token)
if [ -z "$token" ]; then
  # Metadata can be briefly unavailable right after a VM start.
  sleep 2
  token=$(metadata_token)
fi
if [ -z "$token" ]; then
  log "FATAL: no access token from the GCE metadata server (not on GCE, or the VM has no service account)"
  printf '%s\n' "$payload"
  exit 1
fi

encoded_name=$(jq -rn --arg v "$object" '$v|@uri')
response_file=$(mktemp "${TMPDIR:-/tmp}/gcs-upload.XXXXXX") || { log "FATAL: mktemp failed"; printf '%s\n' "$payload"; exit 1; }
# shellcheck disable=SC2064  # expand now: $response_file is stable anyway
trap "rm -f '$response_file'" EXIT

http_code=$(curl -sS -m "$UPLOAD_TIMEOUT" -o "$response_file" -w '%{http_code}' \
  -X POST \
  -H "Authorization: Bearer $token" \
  -H "Content-Type: $content_type" \
  --upload-file "$source_file" \
  "https://storage.googleapis.com/upload/storage/v1/b/${GCS_BACKUP_BUCKET}/o?name=${encoded_name}&uploadType=media" \
  2>>"$LOG") || http_code=0

case "$http_code" in
  2??)
    log "OK: gs://$GCS_BACKUP_BUCKET/$object (HTTP $http_code) — local file kept as the serving copy"
    printf '%s\n' "$payload"
    exit 0
    ;;
  *)
    log "FATAL: upload of $object failed (HTTP $http_code): $(head -c 512 "$response_file" 2>/dev/null)"
    printf '%s\n' "$payload"
    exit 1
    ;;
esac

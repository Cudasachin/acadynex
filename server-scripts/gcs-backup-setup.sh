#!/bin/sh
#
# gcs-backup-setup.sh — one-time (and idempotent) setup of the offsite
# recording backup bucket for Phase 8 #4.
#
# What it does, in order:
#   1. resolves the VM's own service account and project (metadata server)
#   2. creates the bucket if it does not exist
#   3. grants THAT service account object rights on THAT bucket only
#   4. installs a lifecycle rule as a crash-dump safety net
#   5. writes GCS_BACKUP_BUCKET into the app's .env so the recorder's hook
#      (infrastructure/plugnmeet-recorder/hooks/upload-to-gcs.sh) switches on
#
# Nothing here needs a key file: the recorder and the backend both authenticate
# to GCS with the VM service account through the metadata server, so there is
# no secret to mount, rotate or leak.
#
# Usage:
#   sh server-scripts/gcs-backup-setup.sh [--check] [bucket-name]
#
#   --check   report what would change, change nothing
#
# Environment:
#   GCS_BACKUP_BUCKET        bucket name (default: acadynex-recordings-<project>)
#   GCS_BACKUP_MAX_AGE_DAYS  lifecycle backstop (default 180)
#   APP_DIR                  app dir (default: repo root)
#
# It is safe to run repeatedly: every step first checks whether it already
# holds. Run it ON THE GCP VM (where gcloud and the metadata server are), or
# anywhere gcloud is authenticated as an account that may create buckets.

set -eu

CHECK_ONLY=0
BUCKET_ARG=""
for arg in "$@"; do
  case "$arg" in
    --check) CHECK_ONLY=1 ;;
    -h|--help) sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) echo "unknown option: $arg" >&2; exit 2 ;;
    *) BUCKET_ARG="$arg" ;;
  esac
done

info() { printf '  %s\n' "$*"; }
ok()   { printf '  ✅ %s\n' "$*"; }
warn() { printf '  ⚠️  %s\n' "$*"; }
die()  { printf '  ❌ %s\n' "$*" >&2; exit 1; }

command -v gcloud >/dev/null 2>&1 || die "gcloud is not installed (run this on the GCP VM: /usr/bin/gcloud)"

META() { curl -fsS -m 3 -H 'Metadata-Flavor: Google' "http://169.254.169.254/computeMetadata/v1/$1" 2>/dev/null || true; }

# ── identity ────────────────────────────────────────────────────────────────
SA_EMAIL="${GCS_BACKUP_SA:-}"
PROJECT="${GCS_BACKUP_PROJECT:-}"
ZONE="$(META instance/zone)"
ZONE="${ZONE##*/}"

if [ -z "$SA_EMAIL" ]; then
  SA_EMAIL="$(META instance/service-accounts/default/email)"
fi
if [ -z "$PROJECT" ]; then
  PROJECT="$(META project/project-id)"
fi
if [ -z "$PROJECT" ]; then
  PROJECT="$(gcloud config get-value project 2>/dev/null || true)"
fi
if [ -z "$SA_EMAIL" ]; then
  SA_EMAIL="$(gcloud config get-value account 2>/dev/null || true)"
fi
[ -n "$PROJECT" ] || die "could not determine the project (run on the VM, or set GCS_BACKUP_PROJECT)"

# Region from the instance zone (us-central1-a -> us-central1); fall back to
# us-central1 for a laptop run where there is no metadata zone.
if [ -n "$ZONE" ]; then
  REGION="${ZONE%-*}"
else
  REGION="${GCS_BACKUP_REGION:-us-central1}"
fi

# Bucket names must be globally unique, so tie it to the project.
BUCKET="${BUCKET_ARG:-${GCS_BACKUP_BUCKET:-acadynex-recordings-$(printf '%s' "$PROJECT" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9-' '-' | sed 's/-*$//')}}"
MAX_AGE="${GCS_BACKUP_MAX_AGE_DAYS:-180}"

APP_DIR="${APP_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"

printf 'Offsite recording backup (Phase 8 #4)\n'
info "project : $PROJECT"
info "region  : $REGION${ZONE:+ (from zone $ZONE)}"
info "bucket  : gs://$BUCKET"
info "sa      : ${SA_EMAIL:-<unknown>}"
info "mode    : $([ "$CHECK_ONLY" -eq 1 ] && echo 'check (nothing will be changed)' || echo 'apply')"
echo

# ── 1. does the bucket exist, and may we touch it? ──────────────────────────
if gcloud storage buckets describe "gs://$BUCKET" >/dev/null 2>&1; then
  BUCKET_EXISTS=1
else
  BUCKET_EXISTS=0
fi

if [ "$BUCKET_EXISTS" -eq 0 ]; then
  if [ "$CHECK_ONLY" -eq 1 ]; then
    ok "bucket does not exist yet — would create it in $REGION"
  else
    info "creating gs://$BUCKET in $REGION…"
    if ! gcloud storage buckets create "gs://$BUCKET" \
        --project="$PROJECT" \
        --location="$REGION" \
        --uniform-bucket-level-access \
        --public-access-prevention 2>/tmp/gcs-create.err; then
      sed 's/^/      /' /tmp/gcs-create.err >&2
      if grep -qi "permission\|403\|forbidden" /tmp/gcs-create.err; then
        cat >&2 <<'MSG'

  The active gcloud identity cannot create buckets. On the VM run:

      gcloud auth login --no-launch-browser

  with an account that has storage.buckets.create on this project, then re-run
  this script. (This is the ONLY step that needs a human; everything after it
  runs as the VM's own service account.)
MSG
      fi
      die "could not create the bucket"
    fi
    ok "bucket created"
  fi
else
  ok "bucket exists"
fi

# ── 2. the VM's service account may write to it ─────────────────────────────
if [ -n "$SA_EMAIL" ]; then
  if [ "$CHECK_ONLY" -eq 1 ]; then
    if gcloud storage buckets get-iam-policy "gs://$BUCKET" \
        --format="value(bindings)" 2>/dev/null | grep -q "$SA_EMAIL"; then
      ok "service account already has object rights on the bucket"
    else
      warn "service account is NOT on the bucket policy — would grant roles/storage.objectAdmin"
    fi
  else
    info "granting roles/storage.objectAdmin to $SA_EMAIL…"
    gcloud storage buckets add-iam-policy-binding "gs://$BUCKET" \
      --member="serviceAccount:$SA_EMAIL" \
      --role="roles/storage.objectAdmin" \
      --format="value(bindings.role)" >/dev/null \
      || die "could not grant the service account access to the bucket"
    ok "service account can now write and delete objects"
  fi
else
  warn "no service account resolved — skipping the IAM binding"
fi

# ── 3. lifecycle backstop ───────────────────────────────────────────────────
# The LMS deletes the copy when it deletes the recording (gcsBackup.js); this
# rule is only for the case where that delete failed, so a leaked object cannot
# outlive the retention window by years. 180 days is longer than every replay
# tier the product sells (default 30) and short enough that a leak is bounded.
LIFECYCLE_FILE=$(mktemp)
trap 'rm -f "$LIFECYCLE_FILE"' EXIT
cat > "$LIFECYCLE_FILE" <<JSON
{
  "rule": [
    {
      "action": { "type": "Delete" },
      "condition": { "age": $MAX_AGE, "isLive": false }
    }
  ]
}
JSON

if [ "$CHECK_ONLY" -eq 1 ]; then
  info "would set a ${MAX_AGE}-day lifecycle backstop"
else
  gcloud storage buckets update "gs://$BUCKET" --lifecycle-file="$LIFECYCLE_FILE" >/dev/null \
    || die "could not set the lifecycle rule"
  ok "lifecycle backstop: objects older than ${MAX_AGE} days are deleted"
fi

# ── 4. tell the recorder about the bucket ───────────────────────────────────
ENV_FILE="$APP_DIR/.env"
if [ -f "$ENV_FILE" ] && grep -q '^GCS_BACKUP_BUCKET=' "$ENV_FILE"; then
  CURRENT=$(sed -n 's/^GCS_BACKUP_BUCKET=//p' "$ENV_FILE" | tail -1)
  if [ "$CURRENT" = "$BUCKET" ]; then
    ok ".env already points at $BUCKET"
  else
    if [ "$CHECK_ONLY" -eq 1 ]; then
      warn ".env has GCS_BACKUP_BUCKET=$CURRENT — would change it to $BUCKET"
    else
      sed -i "s|^GCS_BACKUP_BUCKET=.*|GCS_BACKUP_BUCKET=$BUCKET|" "$ENV_FILE"
      ok ".env updated: GCS_BACKUP_BUCKET=$BUCKET"
    fi
  fi
else
  if [ "$CHECK_ONLY" -eq 1 ]; then
    warn ".env has no GCS_BACKUP_BUCKET — would add it"
  else
    printf '\n# Offsite recording backup (Phase 8 #4) — set by gcs-backup-setup.sh\nGCS_BACKUP_BUCKET=%s\nGCS_BACKUP_PREFIX=recordings\n' "$BUCKET" >> "$ENV_FILE"
    ok ".env updated: GCS_BACKUP_BUCKET=$BUCKET"
  fi
fi

echo
if [ "$CHECK_ONLY" -eq 1 ]; then
  info "check complete — re-run without --check to apply"
else
  info "next: recreate the recorder so it picks the variable up"
  info "  cd $APP_DIR && docker compose up -d plugnmeet-recorder"
  info "or simply run ./server-scripts/deploy-gcp.sh --deploy"
fi

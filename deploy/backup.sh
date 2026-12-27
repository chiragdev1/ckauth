#!/usr/bin/env bash
# nightly backup, uploaded to /opt/ckauth by every deploy: a database dump on this disk, then an encrypted copy of the dump
# and the settings files off the server
# run by hand:  bash /opt/ckauth/backup.sh                (--local-only: just the dump, nothing leaves the server)
# schedule:     crontab -e  ->  30 2 * * * bash /opt/ckauth/backup.sh >> /opt/ckauth/backups/backup.log 2>&1
# off-site:     needs restic and /opt/ckauth/backup.env (deploy/backup.env.sample); setup in docs/DEPLOYMENT.md, step 10
# each step reports its own failure and the rest still run; the exit code is 1 if any failed. tests: scripts/checks/backup.test.js
set -euo pipefail

# the privacy policy promises 14 days (frontend/src/pages/legal.tsx): 13 leaves room for one missed night.
# check-repo.js fails if this reaches the policy's number
KEEP_DAYS=${KEEP_DAYS:-13}
# half a day less, so a job that starts a few seconds early still deletes last fortnight's copy tonight, not tomorrow
KEEP_MINUTES=$((KEEP_DAYS * 1440 - 720))
APP_DIR=${APP_DIR:-/opt/ckauth}
BACKUP_DIR="$APP_DIR/backups"
OFFSITE_ENV="$APP_DIR/backup.env"
# utc, like the database's times: restoring compares the two (docs/DEPLOYMENT.md, "Restoring a backup")
FILE="$BACKUP_DIR/ckauth-$(date -u +%F-%H%M).sql.gz"

LOCAL_ONLY=
case "${1:-}" in
  '') ;;
  --local-only) LOCAL_ONLY=1 ;;
  *) echo "usage: backup.sh [--local-only]" >&2; exit 2 ;;
esac

log() { echo "$(date -Is) $*"; }

status=0
# step <name> <function>: a failure is logged and remembered, and doesn't stop the steps after it.
# inside "if", set -e is off, so every function below chains its commands with &&
step() {
  if "$2"; then return 0; fi
  log "$1 FAILED" >&2
  status=1
  return 1
}

# anything outside a step (a missing folder, a bad setting) must not end in silence either
trap 'log "backup FAILED: line $LINENO" >&2' ERR
# a failed dump is half a database: never leave it behind
trap 'rm -f "$FILE.partial"' EXIT

dump() {
  # write to a temp name first so a failed dump never looks like a good backup
  docker compose exec -T db pg_dump -U ckauth --clean --if-exists ckauth | gzip > "$FILE.partial" &&
    mv "$FILE.partial" "$FILE"
}

# by today's date, and after a failed dump too, or a broken backup would also keep deleted users' data forever.
# the newest dump always stays, however old: with nothing newer it's the only way back
clean_local() {
  local newest
  newest=$(find "$BACKUP_DIR" -maxdepth 1 -name 'ckauth-*.sql.gz' -printf '%T@ %p\n' | sort -n | tail -n 1 | cut -d' ' -f2-) &&
    find "$BACKUP_DIR" -maxdepth 1 -name 'ckauth-*.sql.gz' -mmin +"$KEEP_MINUTES" ! -path "$newest" -delete &&
    # left by a run that was killed, so its exit trap never ran
    find "$BACKUP_DIR" -maxdepth 1 -name 'ckauth-*.partial' -mmin +1440 -delete
}

open_offsite() {
  set -a
  # shellcheck source=/dev/null
  . "$OFFSITE_ENV" || return 1
  set +a
  # clears only stale locks, left by a run that was killed; cleanup can't run while one exists
  restic unlock --quiet
}

# the settings files go along: without them a new server can't start. backup.env stays out, it holds the key to this store
upload() { restic backup --quiet --tag ckauth-db "$FILE" "$APP_DIR/.env" "$APP_DIR/api.env"; }

# not "forget --keep-within": that counts back from the newest copy, so if uploads stopped nothing would ever be deleted
expired_snapshots() {
  restic snapshots --tag ckauth-db --json | python3 -c '
import datetime, json, sys
cutoff = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(minutes=int(sys.argv[1]))
when = lambda snapshot: datetime.datetime.fromisoformat(snapshot["time"])
# the newest always stays, as on this disk
print(*[s["id"] for s in sorted(json.load(sys.stdin) or [], key=when)[:-1] if when(s) < cutoff])
' "$KEEP_MINUTES"
}

clean_offsite() {
  local expired
  expired=$(expired_snapshots) || return 1
  if [ -n "$expired" ]; then
    # unquoted on purpose: one argument per snapshot id
    # shellcheck disable=SC2086
    restic forget --quiet $expired || return 1
  fi
  # every night, so a prune that was interrupted is finished by the next; 0 = keep no leftover pieces of deleted copies
  restic prune --quiet --max-unused 0
}

check_offsite() { restic check --quiet; }

# tells an outside service that tonight worked. it raises the alarm when this call stops coming, which also covers a dead
# server or a missing cron job
heartbeat() { curl --fail --silent --show-error --max-time 10 --retry 3 --output /dev/null "$BACKUP_PING_URL"; }

mkdir -p "$BACKUP_DIR"
# group-only: the deploy group (you and github actions), nobody else
chmod 2770 "$BACKUP_DIR"
cd "$APP_DIR"

dumped=
if step 'database dump' dump; then
  dumped=1
  log "backup ok: $FILE ($(du -h "$FILE" | cut -f1))"
fi
step 'cleanup of old dumps' clean_local || true

if [ -n "$LOCAL_ONLY" ]; then exit "$status"; fi

# a failure, not a note: a backup that was never set up looks the same as one that works until the day it's needed
if [ ! -f "$OFFSITE_ENV" ]; then
  log "off-site backup NOT made: $OFFSITE_ENV is missing, the only copy is on this server" >&2
  exit 1
fi

if step 'opening the off-site store' open_offsite; then
  if [ -n "$dumped" ] && step 'off-site upload' upload; then log 'off-site backup ok'; fi
  step 'off-site cleanup' clean_offsite || true
  step 'off-site check' check_offsite || true
fi

if [ "$status" = 0 ]; then
  if [ -n "${BACKUP_PING_URL:-}" ]; then
    step 'heartbeat' heartbeat || true
  else
    log 'no alert if this stops: BACKUP_PING_URL is not set'
  fi
fi
exit "$status"

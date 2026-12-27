#!/usr/bin/env sh
# Ship archived WAL segments + a periodic base backup offsite so PITR is
# possible even if the VPS disk is lost. Pair with DB_ARCHIVE_MODE=on (set in
# .env.local) which makes Postgres copy each WAL segment into WAL_ARCHIVE_DIR.
#
# Requires: rclone configured with a remote named $RCLONE_REMOTE (e.g. b2, r2, s3).
# Run hourly from cron:
#   0 * * * * /opt/stashernews/scripts/backup-wal-offsite.sh >> /var/log/wal-sync.log 2>&1
set -eu

WAL_ARCHIVE_DIR="${WAL_ARCHIVE_DIR:-/var/lib/stashernews/wal-archive}"
RCLONE_REMOTE="${RCLONE_REMOTE:?RCLONE_REMOTE must be set, e.g. 'b2:stashernews-wal'}"
BASE_BACKUP_HOURS="${BASE_BACKUP_HOURS:-24}"  # take a fresh base backup daily
POSTGRES_USER="${POSTGRES_USER:-sn}"
DB_CONTAINER="${DB_CONTAINER:-db}"
DB_WAL_DIR="${DB_WAL_DIR:-/wal-archive}"  # db container mount of the wal_archive volume

mkdir -p "$WAL_ARCHIVE_DIR"

# Daily base backup (required once before WAL segments are useful for PITR).
# Only stamp the freshness flag on success — on failure we retry next run.
BASE_FLAG="$WAL_ARCHIVE_DIR/.last-base"
needs_base=0
if [ ! -f "$BASE_FLAG" ]; then
  needs_base=1
else
  age_h=$(( ($(date +%s) - $(stat -c %Y "$BASE_FLAG")) / 3600 ))
  [ "$age_h" -ge "$BASE_BACKUP_HOURS" ] && needs_base=1
fi
base_failed=0
if [ "$needs_base" -eq 1 ]; then
  echo "$(date -u +%FT%TZ) taking base backup"
  if [ ! -d "$WAL_ARCHIVE_DIR/base" ] && [ -d "$WAL_ARCHIVE_DIR/base.old" ]; then
    mv "$WAL_ARCHIVE_DIR/base.old" "$WAL_ARCHIVE_DIR/base"
  fi
  rm -rf "$WAL_ARCHIVE_DIR/base.tmp" "$WAL_ARCHIVE_DIR/base.old"
  if docker exec "$DB_CONTAINER" pg_basebackup -D "$DB_WAL_DIR/base.tmp" -Ft -z -P -U "$POSTGRES_USER"; then
    if [ -d "$WAL_ARCHIVE_DIR/base" ]; then
      mv "$WAL_ARCHIVE_DIR/base" "$WAL_ARCHIVE_DIR/base.old"
    fi
    mv "$WAL_ARCHIVE_DIR/base.tmp" "$WAL_ARCHIVE_DIR/base"
    rm -rf "$WAL_ARCHIVE_DIR/base.old"
    date -u +%FT%TZ > "$BASE_FLAG"
  else
    rm -rf "$WAL_ARCHIVE_DIR/base.tmp"
    base_failed=1
    echo "$(date -u +%FT%TZ) WARNING: base backup failed; will retry next run" >&2
  fi
fi

# Ship everything in the archive dir. `copy`, not `sync`: the B2 bucket has
# Object Lock (14-day retention), and sync's remote deletions fail on locked
# files. WAL segments are never deleted locally, and the daily base backup
# replaces base/ in place — copy uploads the new version, the bucket's
# lifecycle rule (90d) handles all retention.
rclone copy "$WAL_ARCHIVE_DIR" "$RCLONE_REMOTE" --transfers 4 --checkers 8

if [ "$base_failed" -ne 0 ]; then
  echo "$(date -u +%FT%TZ) wal segments synced; exiting non-zero due to base backup failure" >&2
  exit 1
fi

echo "$(date -u +%FT%TZ) wal offsite sync complete"

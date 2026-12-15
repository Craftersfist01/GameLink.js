#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BACKUP_DIR="${BACKUP_DIR:-$ROOT/backups}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"
AGE_RECIPIENT="${AGE_RECIPIENT:-}"
OFFSITE_RCLONE_REMOTE="${OFFSITE_RCLONE_REMOTE:-}"
COMPOSE=(docker compose --env-file "$ROOT/.env" -f "$ROOT/deploy/docker-compose.yml")

if [[ ! -f "$ROOT/.env" ]]; then
  echo "Missing $ROOT/.env." >&2
  exit 1
fi
if [[ -z "$AGE_RECIPIENT" || -z "$OFFSITE_RCLONE_REMOTE" ]]; then
  echo "AGE_RECIPIENT and OFFSITE_RCLONE_REMOTE are required; refusing to create an unencrypted off-site backup." >&2
  exit 1
fi
if ! command -v age >/dev/null 2>&1 || ! command -v rclone >/dev/null 2>&1; then
  echo "Both age and rclone must be installed on the backup host." >&2
  exit 1
fi
if ! [[ "$RETENTION_DAYS" =~ ^[0-9]+$ ]]; then
  echo "RETENTION_DAYS must be a non-negative integer." >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUTPUT="$BACKUP_DIR/gamelink-$STAMP.dump.age"
WORK="$(mktemp -d)"
chmod 700 "$WORK"
trap 'rm -rf "$WORK"' EXIT

"${COMPOSE[@]}" exec -T postgres sh -c 'pg_dump -Fc -U "$POSTGRES_USER" "$POSTGRES_DB"' > "$WORK/database.dump"
if [[ ! -s "$WORK/database.dump" ]]; then
  echo "PostgreSQL backup is empty; refusing to upload it." >&2
  exit 1
fi

age --encrypt --recipient "$AGE_RECIPIENT" --output "$OUTPUT" "$WORK/database.dump"
chmod 600 "$OUTPUT"
if [[ ! -s "$OUTPUT" ]]; then
  rm -f "$OUTPUT"
  echo "Encrypted backup is empty; refusing to upload it." >&2
  exit 1
fi

rclone copyto "$OUTPUT" "${OFFSITE_RCLONE_REMOTE%/}/$(basename "$OUTPUT")" --immutable
find "$BACKUP_DIR" -type f -name 'gamelink-*.dump.age' -mtime "+$RETENTION_DAYS" -delete
echo "Encrypted backup uploaded to $OFFSITE_RCLONE_REMOTE and retained locally at $OUTPUT"

#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "\${BASH_SOURCE[0]}")/../.." && pwd)"
BACKUP_DIR="\${BACKUP_DIR:-$ROOT/backups}"
RETENTION_DAYS="\${RETENTION_DAYS:-14}"
COMPOSE=(docker compose --env-file "$ROOT/.env" -f "$ROOT/deploy/docker-compose.yml")

if [[ ! -f "$ROOT/.env" ]]; then
  echo "Missing $ROOT/.env; copy deploy/.env.example and configure it first." >&2
  exit 1
fi
if ! [[ "$RETENTION_DAYS" =~ ^[0-9]+$ ]]; then
  echo "RETENTION_DAYS must be a non-negative integer." >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUTPUT="$BACKUP_DIR/gamelink-$STAMP.dump"

"\${COMPOSE[@]}" exec -T postgres sh -c 'pg_dump -Fc -U "$POSTGRES_USER" "$POSTGRES_DB"' > "$OUTPUT"
if [[ ! -s "$OUTPUT" ]]; then
  rm -f "$OUTPUT"
  echo "PostgreSQL backup is empty; refusing to keep it." >&2
  exit 1
fi
chmod 600 "$OUTPUT"
find "$BACKUP_DIR" -type f -name 'gamelink-*.dump' -mtime "+$RETENTION_DAYS" -delete
echo "Backup written to $OUTPUT"

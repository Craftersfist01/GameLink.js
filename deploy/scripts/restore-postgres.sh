#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
COMPOSE=(docker compose --env-file "$ROOT/.env" -f "$ROOT/deploy/docker-compose.yml")
BACKUP="${1:-}"

if [[ "${CONFIRM_RESTORE:-}" != "YES" ]]; then
  echo "Restore is destructive. Re-run with CONFIRM_RESTORE=YES after verifying the backup." >&2
  exit 2
fi
if [[ -z "$BACKUP" || ! -f "$BACKUP" ]]; then
  echo "Usage: CONFIRM_RESTORE=YES sh deploy/scripts/restore-postgres.sh backups/file.dump" >&2
  exit 2
fi
if [[ ! -f "$ROOT/.env" ]]; then
  echo "Missing $ROOT/.env." >&2
  exit 1
fi

"${COMPOSE[@]}" exec -T postgres sh -c 'pg_restore --exit-on-error --clean --if-exists --no-owner --no-privileges -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < "$BACKUP"
echo "Restore completed from $BACKUP"

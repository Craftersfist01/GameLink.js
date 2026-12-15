#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BACKUP="${1:-}"
AGE_IDENTITY_FILE="${AGE_IDENTITY_FILE:-}"

if [[ "${CONFIRM_RESTORE:-}" != "YES" ]]; then
  echo "Restore is destructive. Re-run with CONFIRM_RESTORE=YES after verifying the encrypted backup." >&2
  exit 2
fi
if [[ -z "$BACKUP" || ! -f "$BACKUP" ]]; then
  echo "Usage: CONFIRM_RESTORE=YES AGE_IDENTITY_FILE=/secure/age.key bash deploy/scripts/restore-postgres-offsite.sh backups/file.dump.age" >&2
  exit 2
fi
if [[ -z "$AGE_IDENTITY_FILE" || ! -f "$AGE_IDENTITY_FILE" ]]; then
  echo "AGE_IDENTITY_FILE must point to the matching private age identity stored outside the backup host." >&2
  exit 2
fi
if ! command -v age >/dev/null 2>&1; then
  echo "age must be installed on the restore host." >&2
  exit 1
fi

WORK="$(mktemp -d)"
chmod 700 "$WORK"
trap 'rm -rf "$WORK"' EXIT
DECRYPTED="$WORK/database.dump"

age --decrypt --identity "$AGE_IDENTITY_FILE" --output "$DECRYPTED" "$BACKUP"
chmod 600 "$DECRYPTED"
if [[ ! -s "$DECRYPTED" ]]; then
  echo "Decrypted PostgreSQL backup is empty." >&2
  exit 1
fi

bash "$ROOT/deploy/scripts/restore-postgres.sh" "$DECRYPTED"

#!/usr/bin/env bash
# LIMS-Target PostgreSQL Backup Script (Linux VPS / Docker)
# Usage:
#   ./scripts/backup_db.sh [BACKUP_DIR]
# Supports either Docker Compose container (lims-target-postgres) or direct pg_dump via DATABASE_URL.
set -euo pipefail

BACKUP_DIR="${1:-./backups}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
CONTAINER_NAME="${PG_CONTAINER:-lims-target-postgres}"
PG_USER="${PG_USER:-lims_app}"
PG_DB="${PG_DB:-lims_target}"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_FILE="${BACKUP_DIR}/lims_target_${STAMP}.dump"

mkdir -p "${BACKUP_DIR}"
chmod 700 "${BACKUP_DIR}"

if command -v docker >/dev/null 2>&1 && docker ps --format '{{.Names}}' | grep -qx "${CONTAINER_NAME}"; then
  docker exec "${CONTAINER_NAME}" pg_dump -U "${PG_USER}" -d "${PG_DB}" --format=custom --no-owner > "${OUT_FILE}"
elif command -v pg_dump >/dev/null 2>&1 && [ -n "${DATABASE_URL:-}" ]; then
  pg_dump --format=custom --no-owner "${DATABASE_URL}" > "${OUT_FILE}"
else
  echo "ERROR: Neither running Docker container '${CONTAINER_NAME}' nor pg_dump + DATABASE_URL is available." >&2
  exit 1
fi

chmod 600 "${OUT_FILE}"
sha256sum "${OUT_FILE}" > "${OUT_FILE}.sha256"

# Prune backups older than RETENTION_DAYS
find "${BACKUP_DIR}" -maxdepth 1 -type f \( -name 'lims_target_*.dump' -o -name 'lims_target_*.dump.sha256' \) -mtime +"${RETENTION_DAYS}" -delete

echo "Backup created: ${OUT_FILE} ($(stat -c%s "${OUT_FILE}") bytes)"

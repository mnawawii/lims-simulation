#!/usr/bin/env bash
# LIMS-Target PostgreSQL Restore & Verification Script (Linux VPS / Docker)
# Usage:
#   ./scripts/restore_db.sh <BACKUP_DUMP_FILE> [TARGET_DB]
# Always verifies SHA-256 checksum if <BACKUP_DUMP_FILE>.sha256 exists.
set -euo pipefail

DUMP_FILE="${1:-}"
TARGET_DB="${2:-lims_target_restore_test}"
CONTAINER_NAME="${PG_CONTAINER:-lims-target-postgres}"
PG_USER="${PG_USER:-lims_app}"

if [ -z "${DUMP_FILE}" ] || [ ! -f "${DUMP_FILE}" ]; then
  echo "Usage: $0 <backup_dump_file> [target_db]" >&2
  exit 1
fi

if [ -f "${DUMP_FILE}.sha256" ]; then
  sha256sum -c "${DUMP_FILE}.sha256"
fi

if command -v docker >/dev/null 2>&1 && docker ps --format '{{.Names}}' | grep -qx "${CONTAINER_NAME}"; then
  docker exec "${CONTAINER_NAME}" psql -U "${PG_USER}" -d postgres -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS \"${TARGET_DB}\";"
  docker exec "${CONTAINER_NAME}" psql -U "${PG_USER}" -d postgres -v ON_ERROR_STOP=1 -c "CREATE DATABASE \"${TARGET_DB}\";"
  docker exec -i "${CONTAINER_NAME}" pg_restore -U "${PG_USER}" -d "${TARGET_DB}" --no-owner --exit-on-error < "${DUMP_FILE}"
  echo "Restore verification counts in ${TARGET_DB}:"
  docker exec "${CONTAINER_NAME}" psql -U "${PG_USER}" -d "${TARGET_DB}" -c "
    SELECT
      (SELECT COUNT(*) FROM samples) AS samples,
      (SELECT COUNT(*) FROM patients_pii) AS patients_pii,
      (SELECT COUNT(*) FROM biospecimen_items) AS items,
      (SELECT COUNT(*) FROM audit_events) AS audit_events;
  "
else
  echo "ERROR: Running Docker container '${CONTAINER_NAME}' not found." >&2
  exit 1
fi

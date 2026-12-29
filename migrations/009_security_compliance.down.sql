-- Phase 10: Security & Compliance Hardening
-- Reversible DOWN migration

DROP TABLE IF EXISTS pii_deletion_requests;

ALTER TABLE patients_pii
  DROP COLUMN IF EXISTS anonymized_at,
  DROP COLUMN IF EXISTS retention_until,
  DROP COLUMN IF EXISTS consent_recorded_at,
  DROP COLUMN IF EXISTS consent_scope,
  DROP COLUMN IF EXISTS consent_status,
  DROP COLUMN IF EXISTS pii_key_version,
  DROP COLUMN IF EXISTS pii_encrypted_payload;

DROP TABLE IF EXISTS user_sessions;
DROP TABLE IF EXISTS users;

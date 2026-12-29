-- Phase 10: Security & Compliance Hardening (Auth, TOTP MFA, Sessions, PII Encryption, Consent, Retention, Two-Person Anonymization)
-- Reversible non-destructive UP migration

CREATE TABLE IF NOT EXISTS users (
  user_id SERIAL PRIMARY KEY,
  username VARCHAR(64) NOT NULL UNIQUE CHECK (username ~ '^[a-z0-9._-]{3,64}$'),
  display_name VARCHAR(120) NOT NULL,
  role VARCHAR(32) NOT NULL
    CHECK (role IN ('admin', 'lab_supervisor', 'lab_technician', 'clinical_officer', 'researcher')),
  password_hash TEXT NOT NULL,
  mfa_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  mfa_secret_enc TEXT,
  failed_login_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_login_attempts >= 0),
  locked_until TIMESTAMPTZ,
  password_updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_users_role_active
  ON users (role, is_active);

CREATE TABLE IF NOT EXISTS user_sessions (
  session_id BIGSERIAL PRIMARY KEY,
  token_hash VARCHAR(64) NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  ip_address VARCHAR(64) NOT NULL DEFAULT '',
  user_agent VARCHAR(255) NOT NULL DEFAULT '',
  mfa_verified BOOLEAN NOT NULL DEFAULT FALSE,
  expires_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_user_sessions_user
  ON user_sessions (user_id, expires_at DESC);

-- Non-destructive compliance & at-rest encryption columns on patients_pii
ALTER TABLE patients_pii
  ADD COLUMN IF NOT EXISTS pii_encrypted_payload TEXT,
  ADD COLUMN IF NOT EXISTS pii_key_version VARCHAR(32) NOT NULL DEFAULT 'v1',
  ADD COLUMN IF NOT EXISTS consent_status VARCHAR(24) NOT NULL DEFAULT 'granted'
    CHECK (consent_status IN ('granted', 'withdrawn', 'pending', 'expired')),
  ADD COLUMN IF NOT EXISTS consent_scope TEXT NOT NULL DEFAULT 'tb_research_sequencing',
  ADD COLUMN IF NOT EXISTS consent_recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ADD COLUMN IF NOT EXISTS retention_until DATE,
  ADD COLUMN IF NOT EXISTS anonymized_at TIMESTAMPTZ;

-- Controlled anonymization/deletion workflow with DB-enforced two-person approval
CREATE TABLE IF NOT EXISTS pii_deletion_requests (
  request_id SERIAL PRIMARY KEY,
  patient_uuid UUID NOT NULL REFERENCES patients_pii(patient_uuid) ON DELETE RESTRICT,
  request_type VARCHAR(24) NOT NULL DEFAULT 'anonymize'
    CHECK (request_type IN ('anonymize')),
  reason TEXT NOT NULL CHECK (length(trim(reason)) >= 5),
  requested_by VARCHAR(120) NOT NULL,
  requested_role VARCHAR(32) NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'executed')),
  approved_by VARCHAR(120),
  approved_role VARCHAR(32),
  decision_note TEXT NOT NULL DEFAULT '',
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_at TIMESTAMPTZ,
  executed_at TIMESTAMPTZ,
  CONSTRAINT chk_two_person_approval CHECK (approved_by IS NULL OR approved_by <> requested_by)
);

CREATE INDEX IF NOT EXISTS idx_pii_del_req_status
  ON pii_deletion_requests (status, requested_at DESC);

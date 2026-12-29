-- Migration 005 (UP): Phase 6 Result Import (Idempotent Jobs, Versioned Sample Results, & Quarantine)
-- Reversible via 005_result_imports.down.sql

-- 1. Import job ledger (enforces idempotency via payload_sha256 per import_type)
CREATE TABLE result_import_jobs (
  import_id BIGSERIAL PRIMARY KEY,
  import_type VARCHAR(32) NOT NULL
    CHECK (import_type IN ('xpert_csv', 'seq_qc_csv', 'pipeline_manifest_json')),
  filename VARCHAR(255) NOT NULL DEFAULT '',
  payload_sha256 CHAR(64) NOT NULL,
  status VARCHAR(24) NOT NULL DEFAULT 'committed'
    CHECK (status IN ('committed', 'rejected', 'duplicate_skipped')),
  total_rows INTEGER NOT NULL DEFAULT 0 CHECK (total_rows >= 0),
  matched_count INTEGER NOT NULL DEFAULT 0 CHECK (matched_count >= 0),
  quarantined_count INTEGER NOT NULL DEFAULT 0 CHECK (quarantined_count >= 0),
  summary_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  imported_by VARCHAR(120) NOT NULL,
  imported_role VARCHAR(48) NOT NULL,
  imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Enforce strict idempotency: only one committed import per (import_type, payload_sha256)
CREATE UNIQUE INDEX idx_import_jobs_idempotent
  ON result_import_jobs (import_type, payload_sha256)
  WHERE status = 'committed';

CREATE INDEX idx_import_jobs_time ON result_import_jobs (imported_at DESC);

-- 2. Versioned sample results attached to samples & stages
CREATE TABLE sample_results (
  result_id BIGSERIAL PRIMARY KEY,
  import_id BIGINT NOT NULL REFERENCES result_import_jobs(import_id) ON DELETE RESTRICT,
  sample_id VARCHAR(64) NOT NULL REFERENCES samples(sample_id) ON DELETE RESTRICT,
  stage_key VARCHAR(48) NOT NULL REFERENCES workflow_stages(stage_key) ON DELETE RESTRICT,
  result_type VARCHAR(32) NOT NULL
    CHECK (result_type IN ('xpert', 'seq_qc', 'genomics_manifest')),
  batch_id VARCHAR(64) NOT NULL DEFAULT '',
  run_code VARCHAR(64) NOT NULL DEFAULT '',
  version_no INTEGER NOT NULL DEFAULT 1 CHECK (version_no >= 1),
  is_latest BOOLEAN NOT NULL DEFAULT TRUE,
  qc_status VARCHAR(16) NOT NULL DEFAULT 'PASS' CHECK (qc_status IN ('PASS', 'WARN', 'FAIL')),
  summary_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  raw_payload_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  report_path TEXT NOT NULL DEFAULT '',
  imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (sample_id, result_type, version_no)
);

CREATE INDEX idx_sample_results_sample ON sample_results (sample_id, result_type, is_latest);
CREATE INDEX idx_sample_results_import ON sample_results (import_id);

-- 3. Quarantine table for unmatched or ambiguous rows (never guess a match)
CREATE TABLE import_quarantine_rows (
  quarantine_id BIGSERIAL PRIMARY KEY,
  import_id BIGINT NOT NULL REFERENCES result_import_jobs(import_id) ON DELETE RESTRICT,
  row_index INTEGER NOT NULL CHECK (row_index >= 0),
  raw_sample_id VARCHAR(128) NOT NULL DEFAULT '',
  reason TEXT NOT NULL,
  raw_row_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  status VARCHAR(24) NOT NULL DEFAULT 'quarantined'
    CHECK (status IN ('quarantined', 'resolved', 'dismissed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_import_quarantine_import ON import_quarantine_rows (import_id, status);

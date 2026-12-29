-- Migration 001 (UP): Foundation & Phase 2 Workflow Stages, History, Decisions, PII Separation & Append-Only Audit Trail
-- Reversible via 001_workflow_stages.down.sql

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Segregated sensitive personal data (UU PDP)
CREATE TABLE patients_pii (
  patient_uuid UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  full_name TEXT NOT NULL,
  date_of_birth DATE,
  sex VARCHAR(32),
  address TEXT,
  external_ref VARCHAR(64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Configurable workflow stages (editable by admin without code changes)
CREATE TABLE workflow_stages (
  stage_key VARCHAR(48) PRIMARY KEY CHECK (stage_key ~ '^[a-z][a-z0-9_]{1,47}$'),
  label VARCHAR(120) NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL,
  is_terminal BOOLEAN NOT NULL DEFAULT FALSE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  stuck_threshold_days NUMERIC(6,2) NOT NULL DEFAULT 7.00 CHECK (stuck_threshold_days >= 0),
  decision_trigger_outcomes TEXT[] NOT NULL DEFAULT ARRAY['error', 'qc_fail'],
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_workflow_stages_order ON workflow_stages (sort_order);

-- 3. Pseudonymous lab sample master record (zero PII columns)
CREATE TABLE samples (
  sample_id VARCHAR(64) PRIMARY KEY CHECK (sample_id ~ '^[A-Za-z][A-Za-z0-9_-]{2,63}$'),
  patient_uuid UUID REFERENCES patients_pii(patient_uuid) ON DELETE RESTRICT,
  specimen_type VARCHAR(64) NOT NULL DEFAULT 'Sputum',
  referral_code VARCHAR(64) NOT NULL DEFAULT '',
  current_stage_key VARCHAR(48) NOT NULL REFERENCES workflow_stages(stage_key),
  workflow_status VARCHAR(32) NOT NULL DEFAULT 'in_progress'
    CHECK (workflow_status IN ('in_progress', 'decision_needed', 'completed', 'stopped')),
  mtb_status VARCHAR(32) NOT NULL DEFAULT 'pending'
    CHECK (mtb_status IN ('pending', 'detected', 'not_detected', 'error', 'indeterminate')),
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_samples_stage ON samples (current_stage_key);
CREATE INDEX idx_samples_status ON samples (workflow_status);

-- 4. Per-stage history (date received, date processed, operator, outcome, notes, attempt)
CREATE TABLE sample_stage_history (
  history_id BIGSERIAL PRIMARY KEY,
  sample_id VARCHAR(64) NOT NULL REFERENCES samples(sample_id) ON DELETE RESTRICT,
  stage_key VARCHAR(48) NOT NULL REFERENCES workflow_stages(stage_key),
  attempt_no INTEGER NOT NULL DEFAULT 1 CHECK (attempt_no >= 1),
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ,
  operator VARCHAR(120) NOT NULL DEFAULT '',
  outcome VARCHAR(32) NOT NULL DEFAULT 'pending'
    CHECK (outcome IN ('pending', 'pass', 'warn', 'qc_fail', 'error', 'mtb_detected', 'mtb_not_detected', 'completed', 'stopped')),
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_stage_history_sample ON sample_stage_history (sample_id, received_at DESC);
CREATE INDEX idx_stage_history_stage ON sample_stage_history (stage_key, outcome);

-- 5. Explicit human decision gates (continue / stop / repeat with mandatory reason)
CREATE TABLE stage_decisions (
  decision_id BIGSERIAL PRIMARY KEY,
  sample_id VARCHAR(64) NOT NULL REFERENCES samples(sample_id) ON DELETE RESTRICT,
  history_id BIGINT REFERENCES sample_stage_history(history_id) ON DELETE RESTRICT,
  stage_key VARCHAR(48) NOT NULL REFERENCES workflow_stages(stage_key),
  decision VARCHAR(16) NOT NULL CHECK (decision IN ('continue', 'stop', 'repeat')),
  reason TEXT NOT NULL CHECK (length(trim(reason)) >= 3),
  target_stage_key VARCHAR(48) REFERENCES workflow_stages(stage_key),
  decided_by VARCHAR(120) NOT NULL,
  decided_role VARCHAR(48) NOT NULL,
  decided_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_stage_decisions_sample ON stage_decisions (sample_id, decided_at DESC);

-- 6. Deterministic research pseudonyms (RES-####) for researcher role
CREATE TABLE research_pseudonyms (
  sample_id VARCHAR(64) PRIMARY KEY REFERENCES samples(sample_id) ON DELETE RESTRICT,
  research_code VARCHAR(32) NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 7. Append-only audit trail (database trigger blocks UPDATE/DELETE)
CREATE TABLE audit_events (
  event_id BIGSERIAL PRIMARY KEY,
  occurred_at_utc TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actor_id VARCHAR(120) NOT NULL,
  actor_role VARCHAR(48) NOT NULL,
  action VARCHAR(64) NOT NULL,
  entity_type VARCHAR(64) NOT NULL,
  entity_id VARCHAR(128) NOT NULL,
  before_json JSONB,
  after_json JSONB,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX idx_audit_events_entity ON audit_events (entity_type, entity_id, occurred_at_utc DESC);
CREATE INDEX idx_audit_events_time ON audit_events (occurred_at_utc DESC);

CREATE OR REPLACE FUNCTION prevent_audit_events_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only: % is forbidden', TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_audit_events_append_only
BEFORE UPDATE OR DELETE ON audit_events
FOR EACH ROW EXECUTE FUNCTION prevent_audit_events_mutation();

-- Seed default configurable workflow stages (editable via Admin UI)
INSERT INTO workflow_stages (stage_key, label, description, sort_order, is_terminal, stuck_threshold_days, decision_trigger_outcomes)
VALUES
  ('received',        'Diterima (Sputum)',        'Penerimaan sampel sputum & pencatatan awal',            10, FALSE, 2.00, ARRAY['error']),
  ('decontamination', 'Dekontaminasi (A/B/C)',    'Dekontaminasi & pembagian ke 3 tabung ulir A, B, C',    20, FALSE, 3.00, ARRAY['error', 'qc_fail']),
  ('xpert',           'Xpert MTB/RIF Ultra',      'Uji Xpert MTB/RIF Ultra (1 tabung); lanjut/henti manual',30, FALSE, 3.00, ARRAY['error', 'qc_fail']),
  ('extraction',      'Ekstraksi DNA',            'Ekstraksi DNA (tabung B/C) & evaluasi QC ekstraksi',    40, FALSE, 5.00, ARRAY['error', 'qc_fail']),
  ('pcr',             'PCR',                      'Amplifikasi PCR target TB',                             50, FALSE, 5.00, ARRAY['error', 'qc_fail']),
  ('library_prep',    'Preparasi Library',        'Preparasi library & indeksing untuk sequencing',        60, FALSE, 7.00, ARRAY['error', 'qc_fail']),
  ('sequencing',      'Sequencing',               'Proses sequencing (Illumina/Nanopore/GeneMind/HUGO)',   70, FALSE, 7.00, ARRAY['error', 'qc_fail']),
  ('analysis',        'Analisis Bioinformatika',  'Pipeline genomik TB, QC, resistensi & lineage',         80, FALSE, 7.00, ARRAY['error', 'qc_fail']),
  ('completed',       'Selesai',                  'Alur kerja sampel selesai sepenuhnya',                  90, TRUE,  0.00, ARRAY[]::TEXT[]),
  ('stopped',         'Dihentikan',               'Sampel dihentikan berdasarkan keputusan eksplisit user',100, TRUE, 0.00, ARRAY[]::TEXT[]);

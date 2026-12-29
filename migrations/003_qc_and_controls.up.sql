-- Migration 003 (UP): Phase 4 Configurable QC Rules, Thresholds, Evaluations & Control Samples
-- Reversible via 003_qc_and_controls.down.sql

-- 1. Configurable QC rules per procedure (zero hard-coded thresholds in app code)
CREATE TABLE qc_rules (
  rule_id SERIAL PRIMARY KEY,
  procedure_key VARCHAR(48) NOT NULL REFERENCES workflow_stages(stage_key) ON DELETE RESTRICT,
  metric_key VARCHAR(64) NOT NULL CHECK (metric_key ~ '^[a-z][a-z0-9_]{1,63}$'),
  label VARCHAR(120) NOT NULL,
  unit VARCHAR(32) NOT NULL DEFAULT '',
  rule_type VARCHAR(24) NOT NULL DEFAULT 'range'
    CHECK (rule_type IN ('range', 'min', 'max', 'boolean_pass')),
  pass_min NUMERIC(12,4),
  pass_max NUMERIC(12,4),
  warn_min NUMERIC(12,4),
  warn_max NUMERIC(12,4),
  is_placeholder BOOLEAN NOT NULL DEFAULT TRUE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (procedure_key, metric_key)
);

CREATE INDEX idx_qc_rules_proc ON qc_rules (procedure_key, is_active);

-- 2. QC Batches (group samples and control samples per procedure run)
CREATE TABLE qc_batches (
  qc_batch_id SERIAL PRIMARY KEY,
  batch_code VARCHAR(64) NOT NULL UNIQUE CHECK (batch_code ~ '^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$'),
  procedure_key VARCHAR(48) NOT NULL REFERENCES workflow_stages(stage_key) ON DELETE RESTRICT,
  batch_status VARCHAR(32) NOT NULL DEFAULT 'open'
    CHECK (batch_status IN ('open', 'passed', 'flagged_control_fail', 'closed')),
  control_flag_reason TEXT NOT NULL DEFAULT '',
  operator VARCHAR(120) NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_qc_batches_proc ON qc_batches (procedure_key, batch_status);

-- 3. Control samples tracked per batch (any FAIL flags the entire batch)
CREATE TABLE qc_control_samples (
  control_id BIGSERIAL PRIMARY KEY,
  qc_batch_id INTEGER NOT NULL REFERENCES qc_batches(qc_batch_id) ON DELETE RESTRICT,
  control_code VARCHAR(64) NOT NULL,
  control_type VARCHAR(24) NOT NULL
    CHECK (control_type IN ('internal', 'positive', 'negative', 'ntc')),
  expected_outcome VARCHAR(64) NOT NULL DEFAULT '',
  measured_metrics_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  status VARCHAR(16) NOT NULL CHECK (status IN ('PASS', 'WARN', 'FAIL')),
  reasons TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  operator VARCHAR(120) NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (qc_batch_id, control_code)
);

CREATE INDEX idx_qc_controls_batch ON qc_control_samples (qc_batch_id, status);

-- 4. Per-sample/item QC evaluations (linked to Phase 2 decision gate on FAIL)
CREATE TABLE qc_evaluations (
  evaluation_id BIGSERIAL PRIMARY KEY,
  sample_id VARCHAR(64) NOT NULL REFERENCES samples(sample_id) ON DELETE RESTRICT,
  item_id BIGINT REFERENCES biospecimen_items(item_id) ON DELETE RESTRICT,
  qc_batch_id INTEGER REFERENCES qc_batches(qc_batch_id) ON DELETE RESTRICT,
  procedure_key VARCHAR(48) NOT NULL REFERENCES workflow_stages(stage_key) ON DELETE RESTRICT,
  metrics_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  status VARCHAR(16) NOT NULL CHECK (status IN ('PASS', 'WARN', 'FAIL')),
  reasons TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  rule_snapshot_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  triggered_decision_gate BOOLEAN NOT NULL DEFAULT FALSE,
  operator VARCHAR(120) NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  evaluated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_qc_evals_sample ON qc_evaluations (sample_id, evaluated_at DESC);
CREATE INDEX idx_qc_evals_batch ON qc_evaluations (qc_batch_id);

-- Seed CLEARLY LABELED PLACEHOLDER QC rules (replace via Admin UI with validated lab thresholds)
INSERT INTO qc_rules (procedure_key, metric_key, label, unit, rule_type, pass_min, pass_max, warn_min, warn_max, is_placeholder, notes)
VALUES
  ('extraction', 'dna_conc_ng_ul', 'Konsentrasi DNA (Qubit) [PLACEHOLDER]', 'ng/uL', 'min', 2.0, NULL, 1.0, NULL, TRUE, '[PLACEHOLDER] Ganti dengan ambang tervalidasi lab sebelum produksi'),
  ('extraction', 'a260_280',       'Rasio Kemurnian A260/280 [PLACEHOLDER]', 'ratio', 'range', 1.70, 2.00, 1.50, 2.15, TRUE, '[PLACEHOLDER] Ganti dengan ambang tervalidasi lab sebelum produksi'),
  ('extraction', 'a260_230',       'Rasio Kemurnian A260/230 [PLACEHOLDER]', 'ratio', 'min', 1.80, NULL, 1.40, NULL, TRUE, '[PLACEHOLDER] Ganti dengan ambang tervalidasi lab sebelum produksi'),
  ('xpert',      'xpert_ic_ct',    'Ct Kontrol Internal (SPC) Xpert [PLACEHOLDER]', 'Ct', 'range', 15.0, 34.0, 12.0, 38.0, TRUE, '[PLACEHOLDER] Ganti dengan ambang kit Xpert MTB/RIF Ultra'),
  ('pcr',        'pcr_conc_ng_ul', 'Konsentrasi Amplikon PCR [PLACEHOLDER]', 'ng/uL', 'min', 5.0, NULL, 2.0, NULL, TRUE, '[PLACEHOLDER] Ganti dengan ambang PCR target lab'),
  ('library_prep','lib_conc_nm',   'Konsentrasi Library [PLACEHOLDER]', 'nM', 'min', 4.0, NULL, 2.0, NULL, TRUE, '[PLACEHOLDER] Ganti dengan ambang loading sequencer');

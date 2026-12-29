-- Migration 006 (UP): Phase 7 Generic SOPs, Immutable Version History & Execution Records
-- Reversible via 006_sops_and_executions.down.sql

-- 1. Generic SOP header (fits any procedure; optional link to a workflow stage)
CREATE TABLE sops (
  sop_id SERIAL PRIMARY KEY,
  sop_code VARCHAR(48) NOT NULL UNIQUE CHECK (sop_code ~ '^[A-Za-z0-9][A-Za-z0-9._-]{1,47}$'),
  title VARCHAR(200) NOT NULL,
  purpose TEXT NOT NULL DEFAULT '',
  owner VARCHAR(120) NOT NULL DEFAULT '',
  linked_stage_key VARCHAR(48) REFERENCES workflow_stages(stage_key) ON DELETE SET NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_sops_stage ON sops (linked_stage_key) WHERE is_active = TRUE;

-- 2. Immutable SOP versions (never overwrite content/steps; always publish version_no + 1)
CREATE TABLE sop_versions (
  version_id BIGSERIAL PRIMARY KEY,
  sop_id INTEGER NOT NULL REFERENCES sops(sop_id) ON DELETE RESTRICT,
  version_no INTEGER NOT NULL CHECK (version_no >= 1),
  change_note TEXT NOT NULL DEFAULT '',
  approver VARCHAR(120) NOT NULL DEFAULT '',
  approved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  steps_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  attachments_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_current BOOLEAN NOT NULL DEFAULT TRUE,
  created_by VARCHAR(120) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (sop_id, version_no)
);

CREATE INDEX idx_sop_versions_sop ON sop_versions (sop_id, version_no DESC);

-- Enforce immutability of published SOP version content (only is_current flag may be updated)
CREATE OR REPLACE FUNCTION prevent_sop_version_content_mutation()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'sop_versions is immutable: DELETE is forbidden';
  END IF;
  IF NEW.sop_id IS DISTINCT FROM OLD.sop_id
     OR NEW.version_no IS DISTINCT FROM OLD.version_no
     OR NEW.change_note IS DISTINCT FROM OLD.change_note
     OR NEW.approver IS DISTINCT FROM OLD.approver
     OR NEW.steps_jsonb IS DISTINCT FROM OLD.steps_jsonb
     OR NEW.attachments_jsonb IS DISTINCT FROM OLD.attachments_jsonb THEN
    RAISE EXCEPTION 'sop_versions content is immutable: publish a new version instead of overwriting';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_sop_versions_immutable
BEFORE UPDATE OR DELETE ON sop_versions
FOR EACH ROW EXECUTE FUNCTION prevent_sop_version_content_mutation();

-- 3. SOP Execution records pinned to the exact version_id used
CREATE TABLE sop_executions (
  execution_id BIGSERIAL PRIMARY KEY,
  sop_id INTEGER NOT NULL REFERENCES sops(sop_id) ON DELETE RESTRICT,
  version_id BIGINT NOT NULL REFERENCES sop_versions(version_id) ON DELETE RESTRICT,
  version_no_snapshot INTEGER NOT NULL CHECK (version_no_snapshot >= 1),
  executed_by VARCHAR(120) NOT NULL,
  executed_role VARCHAR(48) NOT NULL,
  linked_sample_ids TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  linked_batch_id VARCHAR(64) NOT NULL DEFAULT '',
  reagent_lots_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  step_completions_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  deviations_jsonb JSONB NOT NULL DEFAULT '[]'::jsonb,
  status VARCHAR(24) NOT NULL DEFAULT 'in_progress'
    CHECK (status IN ('in_progress', 'completed', 'aborted')),
  signed_off_by VARCHAR(120) NOT NULL DEFAULT '',
  signed_off_at TIMESTAMPTZ,
  notes TEXT NOT NULL DEFAULT '',
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ
);

CREATE INDEX idx_sop_executions_sop ON sop_executions (sop_id, started_at DESC);
CREATE INDEX idx_sop_executions_status ON sop_executions (status);

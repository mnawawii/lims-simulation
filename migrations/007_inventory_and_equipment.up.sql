-- Phase 8: Inventory (Reagents & Consumables) and Equipment Registry
-- Reversible UP migration

CREATE TABLE IF NOT EXISTS reagent_inventory (
  reagent_id SERIAL PRIMARY KEY,
  reagent_code VARCHAR(64) NOT NULL UNIQUE,
  name TEXT NOT NULL,
  category VARCHAR(64) NOT NULL DEFAULT 'reagent',
  lot_number VARCHAR(128) NOT NULL,
  expiry_date DATE NOT NULL,
  quantity NUMERIC(12, 3) NOT NULL CHECK (quantity >= 0),
  unit VARCHAR(32) NOT NULL DEFAULT 'rxn',
  min_stock NUMERIC(12, 3) NOT NULL DEFAULT 0 CHECK (min_stock >= 0),
  storage_location TEXT NOT NULL DEFAULT '',
  expiry_warn_days INTEGER NOT NULL DEFAULT 30 CHECK (expiry_warn_days >= 0),
  status VARCHAR(32) NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'depleted', 'quarantined', 'retired')),
  notes TEXT NOT NULL DEFAULT '',
  created_by VARCHAR(128) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_reagent_inventory_expiry
  ON reagent_inventory (expiry_date);

CREATE INDEX IF NOT EXISTS idx_reagent_inventory_status
  ON reagent_inventory (status);

CREATE TABLE IF NOT EXISTS reagent_usage_logs (
  usage_id SERIAL PRIMARY KEY,
  reagent_id INTEGER NOT NULL REFERENCES reagent_inventory(reagent_id) ON DELETE RESTRICT,
  quantity_used NUMERIC(12, 3) NOT NULL CHECK (quantity_used > 0),
  quantity_before NUMERIC(12, 3) NOT NULL,
  quantity_after NUMERIC(12, 3) NOT NULL CHECK (quantity_after >= 0),
  linked_batch_id VARCHAR(64) REFERENCES sequencing_batches(batch_id) ON DELETE SET NULL,
  linked_sop_execution_id BIGINT REFERENCES sop_executions(execution_id) ON DELETE SET NULL,
  used_by VARCHAR(128) NOT NULL,
  used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  warning_flags JSONB NOT NULL DEFAULT '[]'::jsonb,
  notes TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_reagent_usage_reagent
  ON reagent_usage_logs (reagent_id, used_at DESC);

CREATE INDEX IF NOT EXISTS idx_reagent_usage_batch
  ON reagent_usage_logs (linked_batch_id)
  WHERE linked_batch_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_reagent_usage_sop_exec
  ON reagent_usage_logs (linked_sop_execution_id)
  WHERE linked_sop_execution_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS equipment_registry (
  equipment_id SERIAL PRIMARY KEY,
  equipment_code VARCHAR(64) NOT NULL UNIQUE,
  name TEXT NOT NULL,
  equipment_type VARCHAR(64) NOT NULL DEFAULT 'instrument',
  serial_number VARCHAR(128) NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  status VARCHAR(32) NOT NULL DEFAULT 'operational'
    CHECK (status IN ('operational', 'maintenance', 'out_of_service', 'retired')),
  last_calibration_date DATE,
  next_calibration_date DATE,
  last_maintenance_date DATE,
  next_maintenance_date DATE,
  calibration_interval_days INTEGER
    CHECK (calibration_interval_days IS NULL OR calibration_interval_days > 0),
  notes TEXT NOT NULL DEFAULT '',
  created_by VARCHAR(128) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_equipment_registry_status
  ON equipment_registry (status);

CREATE INDEX IF NOT EXISTS idx_equipment_registry_next_cal
  ON equipment_registry (next_calibration_date);

CREATE TABLE IF NOT EXISTS equipment_usage_logs (
  log_id SERIAL PRIMARY KEY,
  equipment_id INTEGER NOT NULL REFERENCES equipment_registry(equipment_id) ON DELETE RESTRICT,
  log_type VARCHAR(32) NOT NULL
    CHECK (log_type IN ('usage', 'calibration', 'maintenance', 'repair')),
  linked_batch_id VARCHAR(64) REFERENCES sequencing_batches(batch_id) ON DELETE SET NULL,
  linked_sop_execution_id BIGINT REFERENCES sop_executions(execution_id) ON DELETE SET NULL,
  performed_by VARCHAR(128) NOT NULL,
  performed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  next_due_date DATE,
  warning_flags JSONB NOT NULL DEFAULT '[]'::jsonb,
  notes TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_equipment_usage_equipment
  ON equipment_usage_logs (equipment_id, performed_at DESC);

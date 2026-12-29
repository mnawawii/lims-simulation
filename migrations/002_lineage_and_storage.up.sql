-- Migration 002 (UP): Phase 3 Sample Lineage (Parent-Child) & Configurable Storage Hierarchy
-- Reversible via 002_lineage_and_storage.down.sql

-- 1. Configurable Freezers / Fridges
CREATE TABLE freezers (
  freezer_id SERIAL PRIMARY KEY,
  freezer_code VARCHAR(32) NOT NULL UNIQUE CHECK (freezer_code ~ '^[A-Za-z0-9_-]{2,32}$'),
  name VARCHAR(120) NOT NULL,
  temperature_c NUMERIC(5,1) NOT NULL,
  location VARCHAR(120) NOT NULL DEFAULT '',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Shelves / Racks within a Freezer
CREATE TABLE shelves (
  shelf_id SERIAL PRIMARY KEY,
  freezer_id INTEGER NOT NULL REFERENCES freezers(freezer_id) ON DELETE RESTRICT,
  shelf_code VARCHAR(32) NOT NULL CHECK (shelf_code ~ '^[A-Za-z0-9_-]{1,32}$'),
  label VARCHAR(120) NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (freezer_id, shelf_code)
);

CREATE INDEX idx_shelves_freezer ON shelves (freezer_id, sort_order);

-- 3. Storage Boxes (configurable rows x cols grid, e.g. 9x9, 10x10)
CREATE TABLE storage_boxes (
  box_id SERIAL PRIMARY KEY,
  shelf_id INTEGER NOT NULL REFERENCES shelves(shelf_id) ON DELETE RESTRICT,
  box_code VARCHAR(48) NOT NULL UNIQUE CHECK (box_code ~ '^[A-Za-z0-9_-]{2,48}$'),
  label VARCHAR(120) NOT NULL,
  box_type VARCHAR(48) NOT NULL DEFAULT 'cryobox',
  rows_count INTEGER NOT NULL DEFAULT 9 CHECK (rows_count BETWEEN 1 AND 26),
  cols_count INTEGER NOT NULL DEFAULT 9 CHECK (cols_count BETWEEN 1 AND 24),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_storage_boxes_shelf ON storage_boxes (shelf_id);

-- 4. Physical Biospecimen Items with Self-Referencing Parent-Child Lineage
CREATE TABLE biospecimen_items (
  item_id BIGSERIAL PRIMARY KEY,
  item_code VARCHAR(80) NOT NULL UNIQUE CHECK (item_code ~ '^[A-Za-z][A-Za-z0-9_-]{2,79}$'),
  sample_id VARCHAR(64) NOT NULL REFERENCES samples(sample_id) ON DELETE RESTRICT,
  parent_item_id BIGINT REFERENCES biospecimen_items(item_id) ON DELETE RESTRICT,
  item_type VARCHAR(32) NOT NULL CHECK (
    item_type IN ('sputum', 'tube_a', 'tube_b', 'tube_c', 'dna_extract', 'pcr_product', 'library', 'sequencing_input')
  ),
  volume_ul NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (volume_ul >= 0),
  initial_volume_ul NUMERIC(10,2) NOT NULL DEFAULT 0 CHECK (initial_volume_ul >= 0),
  unit VARCHAR(16) NOT NULL DEFAULT 'uL',
  status VARCHAR(24) NOT NULL DEFAULT 'stored' CHECK (
    status IN ('stored', 'checked_out', 'consumed', 'discarded')
  ),
  freeze_thaw_count INTEGER NOT NULL DEFAULT 0 CHECK (freeze_thaw_count >= 0),
  box_id INTEGER REFERENCES storage_boxes(box_id) ON DELETE RESTRICT,
  grid_position VARCHAR(8),
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_items_sample ON biospecimen_items (sample_id);
CREATE INDEX idx_items_parent ON biospecimen_items (parent_item_id);
CREATE INDEX idx_items_box ON biospecimen_items (box_id);

-- Enforce physical consistency: at most ONE active (stored/checked_out) item per (box_id, grid_position)
CREATE UNIQUE INDEX idx_items_unique_box_slot
  ON biospecimen_items (box_id, grid_position)
  WHERE box_id IS NOT NULL AND grid_position IS NOT NULL AND status IN ('stored', 'checked_out');

-- 5. Item Storage & Movement History (check-in, check-out, return, move, consume)
CREATE TABLE item_storage_events (
  storage_event_id BIGSERIAL PRIMARY KEY,
  item_id BIGINT NOT NULL REFERENCES biospecimen_items(item_id) ON DELETE RESTRICT,
  event_type VARCHAR(24) NOT NULL CHECK (
    event_type IN ('check_in', 'check_out', 'return', 'move', 'consume', 'discard')
  ),
  from_box_id INTEGER REFERENCES storage_boxes(box_id) ON DELETE RESTRICT,
  from_position VARCHAR(8),
  to_box_id INTEGER REFERENCES storage_boxes(box_id) ON DELETE RESTRICT,
  to_position VARCHAR(8),
  volume_delta_ul NUMERIC(10,2) NOT NULL DEFAULT 0,
  freeze_thaw_delta INTEGER NOT NULL DEFAULT 0,
  operator VARCHAR(120) NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_storage_events_item ON item_storage_events (item_id, occurred_at DESC);

-- Seed default configurable freezer -> shelf -> box structure (editable by lab members)
INSERT INTO freezers (freezer_code, name, temperature_c, location) VALUES
  ('FRZ-80A', 'Ultra-Low Freezer -80C A', -80.0, 'Ruang Bioarchive Lt. 2'),
  ('FRZ-20A', 'Freezer DNA -20C A',       -20.0, 'Ruang Molekuler Lt. 2'),
  ('FRG-04A', 'Kulkas Reagen/Sputum 4C',    4.0, 'Ruang Penerimaan Lt. 1');

INSERT INTO shelves (freezer_id, shelf_code, label, sort_order)
SELECT freezer_id, 'R1', 'Rak 1 (Atas)', 1 FROM freezers WHERE freezer_code = 'FRZ-80A'
UNION ALL
SELECT freezer_id, 'R2', 'Rak 2 (Tengah)', 2 FROM freezers WHERE freezer_code = 'FRZ-80A'
UNION ALL
SELECT freezer_id, 'R1', 'Rak 1 (DNA & PCR)', 1 FROM freezers WHERE freezer_code = 'FRZ-20A'
UNION ALL
SELECT freezer_id, 'R2', 'Rak 2 (Library)', 2 FROM freezers WHERE freezer_code = 'FRZ-20A'
UNION ALL
SELECT freezer_id, 'S1', 'Rak 1 (Sputum Masuk)', 1 FROM freezers WHERE freezer_code = 'FRG-04A';

INSERT INTO storage_boxes (shelf_id, box_code, label, box_type, rows_count, cols_count)
SELECT s.shelf_id, 'BOX-SPT-001', 'Kotak Sputum Primer 001', 'tube_rack', 9, 9
  FROM shelves s JOIN freezers f ON f.freezer_id = s.freezer_id WHERE f.freezer_code = 'FRG-04A' AND s.shelf_code = 'S1'
UNION ALL
SELECT s.shelf_id, 'BOX-DEC-001', 'Kotak Dekontaminasi A/B/C 001', 'cryobox', 9, 9
  FROM shelves s JOIN freezers f ON f.freezer_id = s.freezer_id WHERE f.freezer_code = 'FRZ-80A' AND s.shelf_code = 'R1'
UNION ALL
SELECT s.shelf_id, 'BOX-DEC-002', 'Kotak Dekontaminasi A/B/C 002', 'cryobox', 9, 9
  FROM shelves s JOIN freezers f ON f.freezer_id = s.freezer_id WHERE f.freezer_code = 'FRZ-80A' AND s.shelf_code = 'R2'
UNION ALL
SELECT s.shelf_id, 'BOX-DNA-001', 'Kotak Ekstrak DNA 001', 'cryobox', 9, 9
  FROM shelves s JOIN freezers f ON f.freezer_id = s.freezer_id WHERE f.freezer_code = 'FRZ-20A' AND s.shelf_code = 'R1'
UNION ALL
SELECT s.shelf_id, 'BOX-LIB-001', 'Kotak PCR & Library 001', 'cryobox', 9, 9
  FROM shelves s JOIN freezers f ON f.freezer_id = s.freezer_id WHERE f.freezer_code = 'FRZ-20A' AND s.shelf_code = 'R2';

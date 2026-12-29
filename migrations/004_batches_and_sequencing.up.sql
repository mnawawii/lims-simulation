-- Migration 004 (UP): Phase 5 Batches, Plates/Pools, Configurable Sequencing Platforms & Runs
-- Reversible via 004_batches_and_sequencing.down.sql

-- 1. Configurable sequencing platform definitions (Illumina, Nanopore, GeneMind, HUGO, etc.)
CREATE TABLE sequencing_platforms (
  platform_key VARCHAR(32) PRIMARY KEY CHECK (platform_key ~ '^[a-z][a-z0-9_]{1,31}$'),
  display_name VARCHAR(80) NOT NULL,
  vendor VARCHAR(80) NOT NULL DEFAULT '',
  read_layout VARCHAR(16) NOT NULL DEFAULT 'paired_end'
    CHECK (read_layout IN ('paired_end', 'single_end')),
  requires_i7_index BOOLEAN NOT NULL DEFAULT FALSE,
  requires_i5_index BOOLEAN NOT NULL DEFAULT FALSE,
  requires_barcode BOOLEAN NOT NULL DEFAULT FALSE,
  pipeline_platform_value VARCHAR(32) NOT NULL,
  samplesheet_format_jsonb JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Sequencing batches / plates / pools
CREATE TABLE sequencing_batches (
  batch_id VARCHAR(64) PRIMARY KEY CHECK (batch_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$'),
  platform_key VARCHAR(32) NOT NULL REFERENCES sequencing_platforms(platform_key) ON DELETE RESTRICT,
  assay VARCHAR(32) NOT NULL DEFAULT 'wgs' CHECK (assay IN ('wgs', 'tngs_amplicon', 'targeted_panel')),
  plate_type VARCHAR(32) NOT NULL DEFAULT '96_well_plate'
    CHECK (plate_type IN ('96_well_plate', 'pool', 'flowcell')),
  kit_name VARCHAR(120) NOT NULL DEFAULT '',
  reagent_lot VARCHAR(64) NOT NULL DEFAULT '',
  operator VARCHAR(120) NOT NULL DEFAULT '',
  prep_date DATE NOT NULL DEFAULT CURRENT_DATE,
  status VARCHAR(24) NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'ready', 'running', 'completed', 'failed')),
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_seq_batches_platform ON sequencing_batches (platform_key, status);

-- 3. Batch sample/library assignments (wells, indexes/barcodes, FASTQ paths)
CREATE TABLE batch_items (
  batch_item_id BIGSERIAL PRIMARY KEY,
  batch_id VARCHAR(64) NOT NULL REFERENCES sequencing_batches(batch_id) ON DELETE CASCADE,
  sample_id VARCHAR(64) NOT NULL REFERENCES samples(sample_id) ON DELETE RESTRICT,
  item_id BIGINT REFERENCES biospecimen_items(item_id) ON DELETE RESTRICT,
  well_position VARCHAR(16) NOT NULL DEFAULT '',
  index_i7 VARCHAR(32) NOT NULL DEFAULT '',
  index_i5 VARCHAR(32) NOT NULL DEFAULT '',
  barcode_id VARCHAR(32) NOT NULL DEFAULT '',
  fastq_1 TEXT NOT NULL DEFAULT '',
  fastq_2 TEXT NOT NULL DEFAULT '',
  collection_date VARCHAR(16) NOT NULL DEFAULT '',
  pdst_file TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (batch_id, sample_id)
);

CREATE INDEX idx_batch_items_batch ON batch_items (batch_id, well_position);
CREATE UNIQUE INDEX idx_batch_items_unique_well
  ON batch_items (batch_id, well_position)
  WHERE well_position <> '';

-- 4. Sequencing runs linked to batches & platforms (ready to link Phase 6 imported results)
CREATE TABLE sequencing_runs (
  run_id BIGSERIAL PRIMARY KEY,
  run_code VARCHAR(64) NOT NULL UNIQUE CHECK (run_code ~ '^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$'),
  batch_id VARCHAR(64) NOT NULL REFERENCES sequencing_batches(batch_id) ON DELETE RESTRICT,
  platform_key VARCHAR(32) NOT NULL REFERENCES sequencing_platforms(platform_key) ON DELETE RESTRICT,
  instrument_name VARCHAR(120) NOT NULL DEFAULT '',
  flowcell_id VARCHAR(80) NOT NULL DEFAULT '',
  run_status VARCHAR(24) NOT NULL DEFAULT 'planned'
    CHECK (run_status IN ('planned', 'running', 'completed', 'failed', 'aborted')),
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  operator VARCHAR(120) NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_seq_runs_batch ON sequencing_runs (batch_id);

-- Seed 4 configurable platform definitions (Illumina, Nanopore, GeneMind, HUGO)
INSERT INTO sequencing_platforms (
  platform_key, display_name, vendor, read_layout,
  requires_i7_index, requires_i5_index, requires_barcode,
  pipeline_platform_value, samplesheet_format_jsonb
) VALUES
  (
    'illumina',
    'Illumina',
    'Illumina',
    'paired_end',
    TRUE, TRUE, FALSE,
    'illumina',
    '{
      "section_header": "[Data]",
      "columns": [
        {"header": "Sample_ID", "source": "sample_id"},
        {"header": "Sample_Well", "source": "well_position"},
        {"header": "I7_Index_ID", "source": "index_i7"},
        {"header": "I5_Index_ID", "source": "index_i5"},
        {"header": "Sample_Project", "source": "batch_id"},
        {"header": "Description", "source": "assay"}
      ]
    }'::jsonb
  ),
  (
    'nanopore',
    'Oxford Nanopore',
    'Oxford Nanopore Technologies',
    'single_end',
    FALSE, FALSE, TRUE,
    'nanopore',
    '{
      "section_header": "",
      "columns": [
        {"header": "alias", "source": "sample_id"},
        {"header": "barcode", "source": "barcode_id"},
        {"header": "experiment_id", "source": "batch_id"},
        {"header": "assay", "source": "assay"},
        {"header": "kit", "source": "kit_name"}
      ]
    }'::jsonb
  ),
  (
    'genemind',
    'GeneMind',
    'GeneMind Biosciences',
    'paired_end',
    TRUE, FALSE, FALSE,
    'genemind',
    '{
      "section_header": "",
      "columns": [
        {"header": "SampleID", "source": "sample_id"},
        {"header": "Well", "source": "well_position"},
        {"header": "Index1", "source": "index_i7"},
        {"header": "Index2", "source": "index_i5"},
        {"header": "BatchID", "source": "batch_id"},
        {"header": "Assay", "source": "assay"}
      ]
    }'::jsonb
  ),
  (
    'hugo',
    'HUGO',
    'HUGO Sequencing Platform',
    'paired_end',
    TRUE, FALSE, FALSE,
    'hugo',
    '{
      "section_header": "",
      "columns": [
        {"header": "sample_code", "source": "sample_id"},
        {"header": "position", "source": "well_position"},
        {"header": "index_i7", "source": "index_i7"},
        {"header": "index_i5", "source": "index_i5"},
        {"header": "batch_code", "source": "batch_id"},
        {"header": "panel", "source": "assay"}
      ]
    }'::jsonb
  );

-- Migration 004 (DOWN): Rollback Phase 5 Batches, Platforms & Sequencing Runs
-- WARNING: Always take a pg_dump backup before rolling back in non-test environments.

DROP TABLE IF EXISTS sequencing_runs;
DROP INDEX IF EXISTS idx_batch_items_unique_well;
DROP TABLE IF EXISTS batch_items;
DROP TABLE IF EXISTS sequencing_batches;
DROP TABLE IF EXISTS sequencing_platforms;

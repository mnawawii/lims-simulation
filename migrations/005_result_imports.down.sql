-- Migration 005 (DOWN): Rollback Phase 6 Result Import Tables
-- WARNING: Always take a pg_dump backup before rolling back in non-test environments.

DROP TABLE IF EXISTS import_quarantine_rows;
DROP TABLE IF EXISTS sample_results;
DROP INDEX IF EXISTS idx_import_jobs_idempotent;
DROP TABLE IF EXISTS result_import_jobs;

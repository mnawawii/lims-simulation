-- Migration 003 (DOWN): Rollback Phase 4 Configurable QC Rules & Control Samples
-- WARNING: Always take a pg_dump backup before rolling back in non-test environments.

DROP TABLE IF EXISTS qc_evaluations;
DROP TABLE IF EXISTS qc_control_samples;
DROP TABLE IF EXISTS qc_batches;
DROP TABLE IF EXISTS qc_rules;

-- Migration 006 (DOWN): Rollback Phase 7 SOPs, Versions & Executions
-- WARNING: Always take a pg_dump backup before rolling back in non-test environments.

DROP TABLE IF EXISTS sop_executions;
DROP TRIGGER IF EXISTS trg_sop_versions_immutable ON sop_versions;
DROP FUNCTION IF EXISTS prevent_sop_version_content_mutation();
DROP TABLE IF EXISTS sop_versions;
DROP TABLE IF EXISTS sops;

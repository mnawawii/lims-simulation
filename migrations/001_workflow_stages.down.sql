-- Migration 001 (DOWN): Rollback Phase 2 Workflow Stages, History, Decisions, PII & Audit Trail
-- WARNING: Dropping tables deletes stored rows. Always take a pg_dump backup before rolling back in non-test environments.

DROP TRIGGER IF EXISTS trg_audit_events_append_only ON audit_events;
DROP FUNCTION IF EXISTS prevent_audit_events_mutation();
DROP TABLE IF EXISTS audit_events;
DROP TABLE IF EXISTS research_pseudonyms;
DROP TABLE IF EXISTS stage_decisions;
DROP TABLE IF EXISTS sample_stage_history;
DROP TABLE IF EXISTS samples;
DROP TABLE IF EXISTS workflow_stages;
DROP TABLE IF EXISTS patients_pii;

# Database Migrations & Rollback Guide

Every schema change in **LIMS-Target** ships as a paired, transactional SQL migration (`<NNN>_<name>.up.sql` and `<NNN>_<name>.down.sql`) executed via [`scripts/migrate.mjs`](../scripts/migrate.mjs).

## Backup Before Migrating (Required in Non-Test Environments)

```bash
# Create a logical compressed backup before running any migration
pg_dump --format=custom --no-owner "$DATABASE_URL" > "backup_$(date -u +%Y%m%dT%H%M%SZ).dump"
```

## Running Migrations

```bash
# Check applied migrations
npm run migrate:status

# Apply all pending UP migrations
npm run migrate:up

# Roll back the most recent migration
npm run migrate:down
```

## Migration Registry

| ID | Summary | Rollback Note |
|---|---|---|
| `001_workflow_stages` | Creates `patients_pii`, `workflow_stages`, `samples`, `sample_stage_history`, `stage_decisions`, `research_pseudonyms`, and append-only `audit_events` (with `BEFORE UPDATE OR DELETE` trigger), plus seeds 10 configurable default TB workflow stages. | `001_workflow_stages.down.sql` drops the trigger, function, and all 7 tables cleanly. Always back up data with `pg_dump` before rolling back. |
| `002_lineage_and_storage` | Creates configurable `freezers`, `shelves`, `storage_boxes`, self-referencing `biospecimen_items` (with partial unique index enforcing 1 active item per box slot), and `item_storage_events`, plus seeds 3 default freezers, 5 shelves, and 5 9×9 boxes. | `002_lineage_and_storage.down.sql` drops `item_storage_events`, `biospecimen_items`, `storage_boxes`, `shelves`, and `freezers` without affecting Phase 2 workflow tables. |
| `003_qc_and_controls` | Creates configurable `qc_rules` (with clearly labeled `[PLACEHOLDER]` thresholds), `qc_batches`, `qc_control_samples`, and `qc_evaluations`. | `003_qc_and_controls.down.sql` drops `qc_evaluations`, `qc_control_samples`, `qc_batches`, and `qc_rules` without affecting Phases 2–3 tables. |
| `004_batches_and_sequencing` | Creates configurable `sequencing_platforms` (seeded with Illumina, Nanopore, GeneMind, HUGO), `sequencing_batches`, `batch_items` (with unique well & sample constraints), and `sequencing_runs`. | `004_batches_and_sequencing.down.sql` drops `sequencing_runs`, `batch_items`, `sequencing_batches`, and `sequencing_platforms` without affecting Phases 2–4 tables. |
| `005_result_imports` | Creates `result_import_jobs` (with SHA-256 unique idempotency index), versioned `sample_results`, and `import_quarantine_rows` for unmatched/ambiguous rows. | `005_result_imports.down.sql` drops `import_quarantine_rows`, `sample_results`, and `result_import_jobs` without affecting Phases 2–5 tables. |
| `006_sops_and_executions` | Creates generic `sops`, immutable `sop_versions` (with `BEFORE UPDATE OR DELETE` content-immutability trigger), and version-pinned `sop_executions`. | `006_sops_and_executions.down.sql` drops `sop_executions`, immutability trigger/function, `sop_versions`, and `sops` without affecting Phases 2–6 tables. |
| `007_inventory_and_equipment` | Creates `reagent_inventory` (with `quantity >= 0` constraint), `reagent_usage_logs` (linked to batches/SOP executions), `equipment_registry` (calibration & maintenance schedules), and `equipment_usage_logs`. | `007_inventory_and_equipment.down.sql` drops `equipment_usage_logs`, `equipment_registry`, `reagent_usage_logs`, and `reagent_inventory` without affecting Phases 2–7 tables. |
| `008_dashboard_search_notifications` | Creates `saved_search_views`, `notification_acknowledgements`, and composite B-tree performance indexes on `samples` and `sample_results` for 5,000+ sample master search and dashboard aggregation. | `008_dashboard_search_notifications.down.sql` drops the 4 Phase 9 indexes and both tables cleanly without affecting Phases 2–8 tables. |
| `009_security_compliance` | Creates `users` (scrypt hashes + TOTP MFA), `user_sessions`, `pii_deletion_requests` (with DB `CHECK` enforcing two-person approval), and adds non-destructive encryption/consent/retention/anonymization columns to `patients_pii`. | `009_security_compliance.down.sql` drops `pii_deletion_requests`, the 7 added columns on `patients_pii`, `user_sessions`, and `users` without affecting Phases 2–9 tables. |

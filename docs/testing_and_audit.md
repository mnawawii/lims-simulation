# LIMS-Target — Test Coverage Summary, Permissions Matrix & Final Consistency Audit

---

## 1. Automated Test Coverage Summary (32 / 32 Passing)

All automated suites run sequentially (`node --test --test-concurrency=1`) via `npm test` against a dedicated PostgreSQL 16 test database (`lims_target_test`), verifying every migration `up` → `down` → `up` cycle cleanly.

| Suite | Tests | Type | What Is Covered |
|---|---:|---|---|
| [`test_lims_contracts.mjs`](../tests/test_lims_contracts.mjs) | 8 | Unit / Contract | Aliquot parsing, Samplesheet v1 validation/export, Manifest v1 JSON & CSV import, strict rejection of PII/invalid payloads, `Peneliti` masking. |
| [`test_phase2_workflow.mjs`](../tests/test_phase2_workflow.mjs) | 4 | Integration | Migration `001`, admin stage/SLA config, full sample journey (incl. QC fail → decision → repeat → complete), invalid transitions, TAT/stuck flagging, `researcher` masking, append-only `audit_events` DB trigger. |
| [`test_phase3_lineage_storage.mjs`](../tests/test_phase3_lineage_storage.mjs) | 3 | Integration | Migration `002`, bidirectional lineage (`sputum → A/B/C → DNA → PCR → library`), physical consistency (1 item/slot, full box blocked, non-negative volume, freeze–thaw), pseudonymous PDF QR labels (zero PII), scanner lookup. |
| [`test_phase4_qc_controls.mjs`](../tests/test_phase4_qc_controls.mjs) | 3 | Integration | Migration `003`, DB-driven QC rule changes altering `PASS/WARN/FAIL` without code changes, failed QC feeding Phase 2 decision gate, batch control failure flagging entire batch. |
| [`test_phase5_batches_sequencing.mjs`](../tests/test_phase5_batches_sequencing.mjs) | 2 | Integration | Migration `004`, all 4 platforms (`Illumina`, `Nanopore`, `GeneMind`, `HUGO`) platform & 8-column pipeline CSV export + `SAMPLESHEET_EXPORT` audit, invalid batch rejection (index collision, R2 mismatch), `researcher` block. |
| [`test_phase6_result_import.mjs`](../tests/test_phase6_result_import.mjs) | 3 | Integration | Migration `005`, Xpert CSV / Seq QC CSV / Pipeline Manifest JSON preview & commit, unmatched-row quarantine, SHA-256 idempotency & versioning, `422` rejection with zero DB mutation, `researcher` masking. |
| [`test_phase7_sops.mjs`](../tests/test_phase7_sops.mjs) | 2 | Integration | Migration `006`, generic SOP creation, DB-enforced `sop_versions` immutability, old executions retaining `v1` while new executions use `v2`, `researcher` write block & masking. |
| [`test_phase8_inventory_equipment.mjs`](../tests/test_phase8_inventory_equipment.mjs) | 2 | Integration | Migration `007`, atomic reagent stock decrement linked to batch/SOP execution, negative-stock `400`, `EXPIRED_REAGENT` / `LOW_STOCK` / `CALIBRATION_OVERDUE` warnings, calibration reset, audit & `researcher` `403`. |
| [`test_phase9_dashboard_search_export.mjs`](../tests/test_phase9_dashboard_search_export.mjs) | 2 | Integration | Migration `008`, dashboard-to-SQL consistency, in-app notifications & acknowledgement with masking, saved views, PII-oracle prevention, masked CSV/Excel export & `MASTER_EXPORT` audit. |
| [`test_phase10_security_compliance.mjs`](../tests/test_phase10_security_compliance.mjs) | 3 | Integration | Migration `009`, security headers, password policy, 5-attempt lockout (`423`), real session cookie login, TOTP MFA setup/challenge, AES-256-GCM PII encryption, `PII_READ` logging, two-person anonymization (blocking self-approval), strict prod mode (`401`), rate limiting (`429`). |
| **Total** | **32** | **Unit + Integration** | **All 9 migrations (`001`–`009`), all APIs, RBAC, masking, and DB triggers** |

### Additional Verified Evidence
- **5,000-Sample Benchmark (`npm run bench:phase9`):** `dashboard_summary_ms = 204.4 ms`, `master_filtered_researcher_ms = 7.8 ms`, `csv_export_5000_masked_ms = 215.2 ms` (398 KB).
- **Live Backup & Restore (`scripts/backup_db.sh` + `scripts/restore_db.sh`):** 201,522-byte custom dump verified via SHA-256 and restored into scratch DB with 100% row parity (`40` samples, `40` `patients_pii`, `223` items, `635` `audit_events`).
- **Browser UI Verification:** Verified Phases 2–10 live in Chromium with screenshots archived in phase reports.

### Known Test Gaps (Honest Disclosure)
1. **No automated headless browser (Playwright/Cypress) regression suite:** UI flows were verified manually via browser subagent per phase rather than automated DOM specs in `npm test`.
2. **No load/concurrency stress test:** `benchmark_phase9.mjs` measures single-client 5,000-sample query latency, not multi-user concurrent write contention.
3. **In-memory rate limiter:** Tested in single-process mode; multi-replica deployments would require a shared Redis store.
4. **TLS / Nginx reverse proxy:** Documented in [`docs/deployment_linux_vps.md`](deployment_linux_vps.md) but not exercised in local HTTP dev tests.

---

## 2. Complete RBAC Permissions Matrix

| Capability / Area | `admin` | `clinical_officer` | `lab_supervisor` | `lab_technician` | `researcher` |
|---|:---:|:---:|:---:|:---:|:---:|
| View Patient PII (`full_name`, DOB, address) | Yes (logged) | Yes (logged) | No | No | **No (`RES-####` only)** |
| Manage Consent, Retention & 2-Person Anonymization | Yes | Yes | No | No | No |
| Admin PII Access Review Report | Yes | No | No | No | No |
| Create User Accounts (`POST /auth/users`) | Yes | No | No | No | No |
| Configure Workflow Stages & SLA Thresholds | Yes | No | No | No | No |
| Configure Freezers / Shelves / Boxes | Yes | No | Yes | No | No |
| Configure QC Rules & Sequencing Platforms | Yes | No | No | No | No |
| Sample Intake, Stage Outcomes & Decisions | Yes | No | Yes | Yes | Read-only (masked) |
| Physical Items, Storage Moves & QR Labels | Yes | No | Yes | Yes | Read-only (masked) |
| QC Evaluations & Control Samples | Yes | No | Yes | Yes | Read-only (masked) |
| Sequencing Batches, Runs & Samplesheet Export | Yes | No | Yes | Yes | No export / Read-only |
| Result Import (Preview & Commit) | Yes | No | Yes | Yes | Read-only (masked) |
| Author/Publish SOP Versions | Yes | No | Yes | No | Read-only |
| Execute SOP Checklists | Yes | No | Yes | Yes | Read-only (masked) |
| Inventory Usage & Equipment Logs | Yes | No | Yes | Yes | Read-only |
| Dashboard, Notifications & Master Search/Export | Yes (full) | Yes (PII) | Yes (no PII) | Yes (no PII) | Yes (**strictly masked**) |

---

## 3. Final Consistency Audit

Verified programmatically against the live PostgreSQL 16 schema and repository files:
- **PostgreSQL tables:** `36` total (`35` domain/compliance tables + `schema_migrations`), **`0` unused tables** — every table is actively referenced in `server/*.js` and/or `scripts/*.mjs`.
- **Backend modules (`server/*.js`):** `17` modules (plus `server/index.js`), **`0` unreferenced/dead modules**.
- **Frontend modules (`js/*.js`):** `11` modules, **`0` unreferenced modules** in `index.html`.
- **Naming conventions:** Consistent `snake_case` in PostgreSQL columns/JSON APIs, `camelCase` in JS internals, Bahasa Indonesia labels in UI, and `SYN-*` prefixes on all synthetic seed identifiers.
- **Legacy static views note:** The original `localStorage`-based tabs (`Registrasi`, `Penyimpanan`, `Ambil & kembali`, `Genomik & Manifest`, `Pencarian`, `Permintaan`, `Laporan`, `Pengaturan`) and `js/lims_core.js` remain intentionally preserved in `index.html` to keep all 8 original `test_lims_contracts.mjs` contract tests passing without breaking backward compatibility.

---

## 4. Open Issues & Pre-Production Checklist

1. **Replace `[PLACEHOLDER]` QC rules** (`qc_rules.is_placeholder = true`) with validated laboratory thresholds via Admin UI before processing real samples.
2. **Optional plaintext PII column removal:** Legacy plaintext columns (`patients_pii.full_name`, `date_of_birth`, `address`) are currently retained alongside `pii_encrypted_payload` for reversible migration `009`. Approve a follow-up migration to null/drop plaintext columns once `/etc/lims-target/pii.key` backups are verified on the VPS.
3. **Production cutover:** Set `NODE_ENV=production` and `ALLOW_HEADER_AUTH=false`, provision `/etc/lims-target/pii.key` (`chmod 600`), terminate TLS at Nginx/Caddy, configure daily `backup_db.sh` cron + off-site replication, and create real user accounts with **TOTP MFA** enabled (do **not** run `npm run seed` in production).
4. **DPO / Legal review:** Have your institutional DPO review [`docs/security_compliance.md`](security_compliance.md) and consent wording before storing real patient data under UU PDP.

# LIMS-Target — Developer Guide

## 1. Architecture Overview

**LIMS-Target** runs on a minimal-dependency **Node.js 22 + Express 4 + PostgreSQL 16** backend serving a modular Bahasa Indonesia single-page web UI (`index.html` + `js/*.js`).

- **Runtime dependencies (5 total):** `express`, `pg`, `dotenv`, `pdfkit`, `qrcode`.
- **Zero third-party dependencies** for crypto/TOTP (`node:crypto`), CSV/Excel export, rate limiting, or testing (`node:test`).
- **Database immutability triggers:**
  - `trg_audit_events_append_only` blocks `UPDATE` and `DELETE` on `audit_events`.
  - `trg_sop_versions_immutable` blocks content mutation/deletion on `sop_versions`.

## 2. Folder Structure

```text
lims-simulation/
├── index.html                  # Main SPA shell & navigation wiring
├── js/
│   ├── contracts.js            # Shared v1 samplesheet & manifest validator
│   ├── lims_core.js            # Legacy static contract helpers (kept for backward compatibility)
│   ├── workflow_ui.js          # Phase 2: Status Board, Timeline, Decision Queue, Stages
│   ├── lineage_storage_ui.js   # Phase 3: Lineage Tree, Box Map, Scanner, PDF QR Labels
│   ├── qc_ui.js                # Phase 4: Configurable QC Rules, Evaluations, Control Batches
│   ├── sequencing_ui.js        # Phase 5: Platforms, Batches, Runs, Samplesheet Exports
│   ├── imports_ui.js           # Phase 6: Xpert/SeqQC/Manifest Preview, Commit, Quarantine
│   ├── sop_ui.js               # Phase 7: Generic SOPs, Immutable Versions, Checklists
│   ├── inventory_ui.js         # Phase 8: Reagent Inventory & Equipment Registry
│   ├── dashboard_search_ui.js  # Phase 9: Operational Dashboard, Notifications, Master Search/Export
│   └── security_ui.js          # Phase 10: Session Login, TOTP MFA, PII Access Review, Anonymization
├── server/
│   ├── index.js                # HTTP server entrypoint
│   ├── app.js                  # Express app, security middleware, and /api/v1/* routes
│   ├── db.js                   # pg Pool & withTransaction helper
│   ├── rbac.js                 # 5-role policy helpers & server-side masking
│   ├── audit.js                # Append-only audit_events writer
│   ├── crypto_pii.js           # AES-256-GCM PII crypto & RFC 6238 TOTP
│   ├── security_middleware.js  # CSP/HSTS headers, cookies, sliding-window rate limiter
│   ├── auth_service.js         # scrypt password hashing, lockout, sessions, MFA
│   ├── compliance_service.js   # PII encryption backfill, PII_READ logging, 2-person anonymization
│   ├── workflow_service.js     # Configurable stages, history, decisions, TAT
│   ├── lineage_storage_service.js # Parent-child items & storage consistency rules
│   ├── labels_service.js       # PDFKit + QR pseudonymous label renderer
│   ├── qc_service.js           # DB-driven QC rules & control batch flagging
│   ├── sequencing_service.js   # Platform definitions, batches, runs, samplesheet CSVs
│   ├── import_service.js       # Strict parsers, preview, SHA-256 idempotent commit, quarantine
│   ├── sop_service.js          # Generic SOPs, immutable versions, execution checklists
│   ├── inventory_service.js    # Reagent decrements, equipment calibration/maintenance warnings
│   └── analytics_service.js    # Dashboard aggregates, in-app notifications, master search/export
├── migrations/                 # 9 paired reversible SQL migrations (001–009 up/down)
├── scripts/
│   ├── migrate.mjs             # Transactional migration runner (up/down/status)
│   ├── seed.mjs                # Idempotent synthetic dataset seeder (40 samples, 5 accounts, etc.)
│   ├── benchmark_phase9.mjs    # 5,000-sample performance benchmark
│   ├── backup_db.sh            # pg_dump --format=custom + SHA-256 + pruning
│   └── restore_db.sh           # Verified pg_restore + row-count check
├── tests/                      # 10 test suites (32 automated tests via node:test)
├── examples/                   # Synthetic CSV/JSON fixtures for result imports
└── docs/                       # User, Admin, Developer, Migration, Security, VPS, Audit docs
```

## 3. Data Model Summary (35 Domain Tables + `schema_migrations`)

- **Phase 2 (`001`):** `patients_pii`, `workflow_stages`, `samples`, `sample_stage_history`, `stage_decisions`, `research_pseudonyms`, `audit_events`
- **Phase 3 (`002`):** `freezers`, `shelves`, `storage_boxes`, `biospecimen_items`, `item_storage_events`
- **Phase 4 (`003`):** `qc_rules`, `qc_batches`, `qc_control_samples`, `qc_evaluations`
- **Phase 5 (`004`):** `sequencing_platforms`, `sequencing_batches`, `batch_items`, `sequencing_runs`
- **Phase 6 (`005`):** `result_import_jobs`, `sample_results`, `import_quarantine_rows`
- **Phase 7 (`006`):** `sops`, `sop_versions`, `sop_executions`
- **Phase 8 (`007`):** `reagent_inventory`, `reagent_usage_logs`, `equipment_registry`, `equipment_usage_logs`
- **Phase 9 (`008`):** `saved_search_views`, `notification_acknowledgements` (+ 4 composite performance indexes)
- **Phase 10 (`009`):** `users`, `user_sessions`, `pii_deletion_requests` (+ encrypted PII, consent & retention columns on `patients_pii`)

## 4. Local Setup From Scratch

```bash
# 1. Install dependencies (Node.js 22+ required)
npm install

# 2. Configure environment
cp .env.example .env

# 3. Start PostgreSQL 16 via Docker Compose
docker compose up -d

# 4. Create test database (once)
docker exec lims-target-postgres psql -U lims_app -d postgres -c "CREATE DATABASE lims_target_test;"

# 5. Apply all 9 migrations and seed synthetic data
npm run migrate:up
npm run seed

# 6. Run full test suite (32 tests)
npm test

# 7. Start the application
npm start
```

## 5. Migrations & Testing Commands

```bash
npm run migrate:status   # List applied migrations
npm run migrate:up       # Apply all pending UP migrations
npm run migrate:down     # Revert the most recent migration
npm run seed             # Idempotently seed synthetic data (zero real patient data)
npm test                 # Run all 10 test suites sequentially (--test-concurrency=1)
npm run bench:phase9     # Run 5,000-sample benchmark on lims_target_test
```

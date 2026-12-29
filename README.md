# LIMS-Target — Tuberculosis Research Laboratory Information Management System

**LIMS-Target** is a full-stack web application (**Node.js 22 + Express + PostgreSQL 16**) for tuberculosis (TB) research laboratories, tracking biospecimens from sputum intake through decontamination (tubes A/B/C), Xpert MTB/RIF Ultra, DNA extraction, PCR, library prep, sequencing (**Illumina, Nanopore, GeneMind, HUGO**), and TB genomics pipeline result integration — with UU PDP privacy controls and an append-only audit trail.

> **Synthetic Data Only:** All bundled fixtures and seed scripts contain 100% fictional synthetic data. Zero real patient data or real SOPs are included in this repository.

---

## Quick Start (From Scratch)

```bash
# 1. Install dependencies (Node.js 22+ & Docker Compose required)
npm install

# 2. Create local environment file
cp .env.example .env

# 3. Start PostgreSQL 16
docker compose up -d

# 4. Create the test database (first run only)
docker exec lims-target-postgres psql -U lims_app -d postgres -c "CREATE DATABASE lims_target_test;"

# 5. Apply all 9 reversible migrations & seed synthetic dataset (40 samples, 223 items, 5 accounts)
npm run migrate:up
npm run seed

# 6. Run the full automated test suite (32 tests across contracts + Phases 2–10)
npm test

# 7. Start the LIMS-Target server
npm start
```

Open `http://127.0.0.1:3000/` in your browser. Synthetic dev accounts (see **Keamanan & Kepatuhan → 1. Sesi & MFA**):
- `admin_syn` / `SynAdmin#2026!` (`admin`)
- `sup_syn` / `SynSuper#2026!` (`lab_supervisor`)
- `lab_syn` / `SynLabTech#2026!` (`lab_technician`)
- `clin_syn` / `SynClinic#2026!` (`clinical_officer`)
- `res_syn` / `SynResearch#2026!` (`researcher` — strictly masked `RES-####`)

---

## Feature Summary (Phases 2–10)

| Module | Capabilities |
|---|---|
| **Workflow & Decisions** | Admin-configurable stages & SLA thresholds, per-stage date received/processed history, explicit human decision gates (`continue` / `stop` / `repeat` + reason), TAT & stuck-sample flagging. |
| **Lineage & Storage** | Bidirectional parent–child tree (`sputum → A/B/C → DNA → PCR → library`), configurable `freezer → shelf → box → position` map, physical consistency enforcement, freeze–thaw tracking, scanner lookup, and pseudonymous PDF QR labels. |
| **QC & Controls** | DB-configurable QC rules (seeded with `[PLACEHOLDER]` thresholds), live `PASS / WARN / FAIL` evaluation feeding the decision gate, and per-batch control samples flagging failed batches as a whole. |
| **Batches & Sequencing** | Configurable platform definitions (`Illumina`, `Nanopore`, `GeneMind`, `HUGO`), plate/well/index management, validated platform & generic 8-column pipeline CSV samplesheet export with audit logging. |
| **Result Import** | Strict preview-before-commit parsers for Xpert MTB/RIF Ultra CSV, Sequencing QC CSV, and TB Genomics Pipeline Manifest JSON; SHA-256 idempotency, versioning, and unmatched-row quarantine. |
| **SOPs & Checklists** | Generic SOP library, DB-immutable version history, stage-linked suggestions, and interactive version-pinned execution checklists with deviations & sign-off. |
| **Inventory & Equipment** | Reagent/consumable lot tracking, atomic stock decrements linked to batches/SOPs, negative-stock blocking, equipment calibration/maintenance schedules, and expiry/overdue warnings. |
| **Dashboard, Search & Export** | Live operational dashboard, in-app notifications with acknowledgement, paginated master table search with saved views & column chooser, role-masked CSV/Excel export, and 5,000-sample benchmark. |
| **Security & UU PDP Compliance** | `scrypt` auth, password policy, lockout, server-side sessions, RFC 6238 TOTP MFA, rate limiting, secure headers, AES-256-GCM PII encryption at rest, `PII_READ` logging, Admin Access Review, two-person anonymization, and verified backup/restore scripts. |

---

## Documentation

- **User Guide (by role):** [`docs/user_guide.md`](docs/user_guide.md)
- **Administrator Guide:** [`docs/admin_guide.md`](docs/admin_guide.md)
- **Developer Guide:** [`docs/developer_guide.md`](docs/developer_guide.md)
- **Linux VPS Deployment, Upgrade & Rollback:** [`docs/deployment_linux_vps.md`](docs/deployment_linux_vps.md)
- **Database Migrations & Rollback Registry:** [`docs/migrations.md`](docs/migrations.md)
- **Security, KMS, OWASP Top 10 & UU PDP Checklist:** [`docs/security_compliance.md`](docs/security_compliance.md)
- **Test Coverage Summary & Consistency Audit:** [`docs/testing_and_audit.md`](docs/testing_and_audit.md)
- **Shared Genomics Contracts:** [`docs/contracts.md`](docs/contracts.md)

## License & Citation

- **Citation:** See [`CITATION.cff`](CITATION.cff).
- **License:** Released under the [MIT License](LICENSE).

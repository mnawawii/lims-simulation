# LIMS-Target — Administrator Guide

This guide covers all configuration and governance tasks restricted to the **Administrator** (`admin`) role (and **Supervisor Lab** where noted).

---

## 1. Configuring Workflow Stages & SLA Thresholds

1. Open **Tahapan Workflow** (or use `POST/PATCH /api/v1/stages`).
2. You can add new stages, rename labels, reorder `sort_order`, toggle `is_terminal` / `is_active`, and set `stuck_threshold_days` (the turnaround-time threshold after which samples are flagged as stuck on the dashboard and in-app notifications).
3. Changes take effect immediately without restarting the server or editing code.

---

## 2. Configuring Storage Hierarchy (Freezers → Shelves → Boxes)

1. Open **Peta Penyimpanan** (or use `POST /api/v1/storage/freezers`, `/shelves`, `/boxes`).
2. Add freezers/fridges with temperature (`4°C`, `-20°C`, `-80°C`), add shelves/racks under each freezer, and create boxes with custom grid dimensions (`rows_count` 1–26 × `cols_count` 1–24).
3. Boxes reaching **≥ 80% occupancy** automatically trigger `near_full_box` notifications on **Dasbor & Notifikasi**.

---

## 3. Replacing `[PLACEHOLDER]` QC Thresholds

> **Important:** The seeded QC rules in `qc_rules` carry `[PLACEHOLDER]` labels and fictional thresholds. Replace them with your laboratory's validated SOP thresholds before operational use.

1. Open **QC & Kontrol → Konfigurasi Aturan QC** (Admin only; `POST/PATCH /api/v1/qc/rules`).
2. For each procedure (`extraction`, `pcr`, `xpert`, `library_prep`, `sequencing`), set `pass_min`, `pass_max`, `warn_min`, `warn_max`, and clear `is_placeholder = false`.
3. All subsequent QC evaluations immediately use the updated rules and record a rule snapshot on every evaluation.

---

## 4. Configuring Sequencing Platforms

- Platforms (**Illumina**, **Nanopore**, **GeneMind**, **HUGO**) live in the `sequencing_platforms` table (`GET/POST/PATCH /api/v1/platforms`).
- Each platform defines `read_layout` (`paired_end` or `single_end`), index/barcode requirements (`requires_i7_index`, `requires_i5_index`, `requires_barcode`), and `samplesheet_format_jsonb` (header columns & CSV mapping).
- Add a new sequencing platform or assay format by inserting/updating a platform definition — no platform-specific code branches are required.

---

## 5. Managing SOPs & Versions (Admin / Supervisor Lab)

- Open **SOP & Checklist** to author generic SOPs linked to any workflow stage (`linked_stage_key`).
- Published versions in `sop_versions` are **database-immutable** (enforced by PostgreSQL trigger `trg_sop_versions_immutable`). To update a protocol, publish a new version with a `change_note` and `approver`; historical executions remain permanently linked to the exact version used.

---

## 6. User Accounts, Password Policy & TOTP MFA

1. Create accounts via `POST /api/v1/auth/users` (Admin only).
2. **Enforced password policy:** ≥ 12 characters, at least 1 uppercase, 1 lowercase, 1 digit, and 1 symbol.
3. **Lockout policy:** 5 consecutive failed logins lock the account for 15 minutes and log `AUTH_LOCKOUT`.
4. **MFA recommendation:** Require all `admin` and `clinical_officer` accounts (who can view PII) to enable **TOTP MFA** via **Keamanan & Kepatuhan → 1. Sesi & MFA**. Verify MFA adoption on the PII Access Review screen.

---

## 7. UU PDP Governance: PII Access Review & Two-Person Anonymization

1. **Access Review Report (`Keamanan & Kepatuhan → 2. Tinjauan Akses PII`):**
   - Review all accounts with `admin` or `clinical_officer` roles, verify their `MFA TOTP` status, check `AES-256-GCM` encryption coverage, and inspect recent `PII_READ` audit logs.
2. **Two-Person Anonymization (`Keamanan & Kepatuhan → 3. Consent & Anonimisasi`):**
   - Person 1 (`admin` or `clinical_officer`) submits an anonymization request with a reason.
   - Person 2 (a **different** `admin` or `clinical_officer`; self-approval is blocked with `403` and DB `CHECK`) approves and executes the request.
   - Execution irreversibly clears `patients_pii` (`[ANONYMIZED]`), retains all pseudonymous research samples/lineage, and logs `PII_ANONYMIZED` to `audit_events`.

# LIMS-Target — User Guide (By Role)

**LIMS-Target** is a laboratory information management system for a tuberculosis (TB) research laboratory tracking samples from sputum receipt through decontamination (tubes A/B/C), Xpert MTB/RIF Ultra, DNA extraction, PCR, library prep, sequencing (Illumina, Nanopore, GeneMind, HUGO), and bioinformatics analysis.

---

## 1. Roles & Access Summary

| Role | Bahasa Indonesia UI Label | Primary Responsibilities | Patient Identity (PII) Access |
|---|---|---|---|
| `admin` | **Administrator** | Full system configuration (stages, freezers, QC rules, platforms, users), PII access review, two-person anonymization. | Full (logged as `PII_READ`) |
| `clinical_officer` | **Petugas Klinis** | Patient identity entry, consent & retention management, two-person anonymization co-approval, read-only lab status. | Full (logged as `PII_READ`) |
| `lab_supervisor` | **Supervisor Lab** | Sample workflow, decision gates, QC batches & controls, SOP authoring/versioning, inventory/equipment, batch/run sign-off. | Masked / Hidden |
| `lab_technician` | **Petugas Lab** | Daily wet-lab operations: sample intake, tube splitting, storage check-in/out, QC entry, SOP execution checklists, reagent usage, result imports. | Masked / Hidden |
| `researcher` | **Peneliti** | Read-only analysis across dashboards, master table, timelines, lineage, results, and masked CSV/Excel exports. | **Strictly Pseudonymous (`RES-####` only)** |

---

## 2. Logging In & TOTP MFA

1. Open **Keamanan & Kepatuhan → 1. Sesi & MFA**.
2. Enter your username and password (minimum 12 characters, mixed case, digit, and symbol).
3. If TOTP MFA is enabled on your account, enter the 6-digit code from your authenticator app (Google Authenticator, Authy, etc.).
4. To enable MFA on your own account: click **Buat Kunci & QR TOTP Baru**, scan the QR code with your authenticator app, enter the 6-digit code, and click **Verifikasi & Aktifkan MFA**.
5. Always click **Keluar (Revoke Sesi)** on shared laboratory workstations when finished.

---

## 3. Daily Workflows by Role

### A. Petugas Lab (`lab_technician`) & Supervisor Lab (`lab_supervisor`)

1. **Sample Intake & Stage Progression (`Papan Status`)**
   - Samples move through configurable stages: `received → decontamination → xpert → extraction → pcr → library_prep → sequencing → analysis → completed/stopped`.
   - Click any sample to open **Linimasa Sampel**, record `date received`, `date processed`, operator, outcome (`pass`, `warn`, `qc_fail`, `error`, `mtb_detected`, `mtb_not_detected`), and notes.
   - Samples may continue regardless of whether MTB is detected or not detected.

2. **Decision Gates (`Antrean Keputusan`)**
   - When a stage records `error` or `qc_fail` (or a failed QC evaluation triggers the gate), the sample enters `decision_needed`.
   - Open **Antrean Keputusan** and record an explicit human decision: **Lanjut (continue)**, **Henti (stop)**, or **Ulang (repeat)** with a mandatory reason.

3. **Lineage, Storage & QR Labels (`Silsilah Sampel` & `Peta Penyimpanan`)**
   - Split sputum into tubes **A, B, C** (keeping B/C for extraction or backup), then derive `dna_extract → pcr_product → library`.
   - Place items into configurable freezer → shelf → box → grid slots (`A1`–`I9`). The system blocks double-occupied slots, full boxes, and negative volumes, and increments freeze–thaw cycles on retrieval.
   - Print pseudonymous QR PDF labels (`cryotube_38x19`, `cryotube_25x13`, `cryobox_50x25`, `a4_sheet`) and use the barcode/camera scanner box for fast check-in/out.

4. **QC & Control Samples (`QC & Kontrol`)**
   - Enter measured metrics (e.g., DNA concentration, purity ratios, Ct values) to get live `PASS / WARN / FAIL` evaluation against configured rules.
   - Track batch controls (`internal`, `positive`, `negative`, `ntc`). Any failed control flags the entire batch (`flagged_control_fail`).

5. **Sequencing Batches & Samplesheets (`Batch & Sequencing`)**
   - Create batches for **Illumina**, **Nanopore**, **GeneMind**, or **HUGO**, assign wells/indexes/barcodes and kit/reagent lots, and export validated platform-specific or generic 8-column pipeline CSV samplesheets (pseudonymous IDs only, audit-logged).

6. **Result Imports (`Impor Hasil`)**
   - Upload Xpert MTB/RIF Ultra CSV, Sequencing QC CSV, or TB Genomics Pipeline Manifest JSON.
   - Always inspect the **zero-write Preview** first; unmatched/ambiguous rows are quarantined rather than guessed. Re-importing the exact same file is idempotent.

7. **SOP Checklists (`SOP & Checklist`)**
   - Follow stage-suggested SOPs, tick completed steps, record reagent lots and any deviations, and sign off. Old executions remain permanently pinned to the SOP version used.

8. **Inventory & Equipment (`Inventaris & Alat`)**
   - Record reagent usage linked to batches or SOP executions (stock decrements atomically; negative stock is blocked).
   - Pay attention to yellow/red warning banners for **expired reagents**, **low stock**, or **overdue calibration/maintenance** instruments.

### B. Petugas Klinis (`clinical_officer`)

- View and manage patient identity, consent status/scope, and retention dates in **Keamanan & Kepatuhan → 3. Consent & Anonimisasi**.
- Every view of identity fields is automatically recorded as `PII_READ` in the append-only audit trail.
- Co-approve (or request) controlled **two-person anonymization** when a patient withdraws consent or reaches end of retention.

### C. Peneliti (`researcher`)

- Full read-only access to **Dasbor & Notifikasi**, **Tabel Master & Ekspor**, **Papan Status**, **Linimasa Sampel**, **Silsilah Sampel**, **Impor Hasil**, and **SOP & Checklist**.
- All sample IDs are deterministically masked as `RES-####`; patient names, DOBs, addresses, referral codes, and PII search queries are stripped server-side across UI, API, notifications, exports, and audit logs.
- Use **Tabel Master & Ekspor** to filter, save custom views, choose columns, and download masked CSV or Excel (`.xls`) datasets.

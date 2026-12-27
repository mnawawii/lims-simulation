# Target Architecture Mapping: `lims-simulation` → Server-Backed Clinical/Reference LIMS

> **Research Use Only:** `lims-simulation` is a static, client-side educational and portfolio prototype using 100% synthetic data stored in browser `localStorage`. It is **not** a validated clinical diagnostic system or production LIMS. This document specifies how its entities, v1 data contracts, masking model, and audit trail map onto a future server-backed LIMS (without building that server here).

---

## 1. Entity-to-Relational Table Mapping

| Client-Side Entity (`lims-simulation` `localStorage`) | Target Server Table (PostgreSQL / Relational) | Key Columns & Constraints | Notes |
|---|---|---|---|
| `D.s[]` (`id`, `nama`, `tl`, `alamat`, `jk`) | `patients` + `specimens` (split PII from lab records) | `patient_uuid` (PK, separate encrypted schema/vault), `specimen_id` (PK, pseudonymous `^[A-Za-z][A-Za-z0-9_-]{2,63}$`, no `YYYYMMDD` DOB), `specimen_type`, `referral_code`, `received_at` | In production, PII lives in a segregated identity vault with column-level encryption; lab workflows and pipelines only ever receive `specimen_id` (`sample_id`). |
| `D.s[].a[]` (`box`, `pos`, `n`, `vol`, `st`, `ft`) | `aliquots` + `storage_locations` | `aliquot_id` (`specimen_id + '-A' + n`, UNIQUE), `freezer_id`, `rack_id`, `box_code`, `grid_position` (`A1`–`I9`), `volume_ul` (`CHECK >= 0`), `status` (`ENUM`), `freeze_thaw_count`, `updated_at` | Enforce `UNIQUE (freezer_id, rack_id, box_code, grid_position) WHERE status <> 'Habis'` via partial unique index to prevent double-booking slots. |
| `D.s[].seq` (`batch_id`, `platform`, `assay`, `fastq_1`, `fastq_2`, `collection_date`, `pdst_file`) | `sequencing_batches` + `sequencing_libraries` | `batch_id` (PK), `specimen_id` (FK), `aliquot_id` (FK), `platform` (`illumina`\|`nanopore`), `assay` (`wgs`\|`tngs_amplicon`), `fastq_r1_uri`, `fastq_r2_uri`, `fastq_r1_md5`, `fastq_r2_md5`, `collection_date`, `pdst_uri` | `fastq_*_uri` maps to immutable object-storage URIs (e.g., `s3://` or institutional NAS) rather than local paths. Exporting Samplesheet v1 is a deterministic query over `sequencing_libraries WHERE batch_id = ?`. |
| `D.s[].genomics` (attached from Batch Results Manifest v1) | `pipeline_runs` + `genomics_results` + `drug_resistance_calls` + `heteroresistance_flags` | `run_id` (PK), `batch_id` (FK), `specimen_id` (FK), `schema_version`, `pipeline_name`, `pipeline_version`, `tool_versions_jsonb`, `reference_accession`, `catalogue_name`, `catalogue_version`, `catalogue_commit`, `qc_status` (`PASS`\|`WARN`\|`FAIL`), `qc_reasons[]`, `qc_metrics_jsonb`, `dr_type`, `main_lineage`, `sub_lineage`, `mixed_infection`, `cluster_id`, `nearest_neighbour_id`, `nearest_neighbour_snp_distance`, `snp_threshold`, `raw_manifest_uri`, `report_html_uri` | Store both normalized queryable rows (`drug_resistance_calls` keyed by canonical 19-drug vocabulary `drug_code`, `call IN ('S','R','U')`, supporting HGVS variants & WHO confidence grade) AND the immutable raw `batch_*.manifest.v1.json` blob with SHA-256 digest for full reproducibility. |
| `D.mask_map` (`raw_id -> RES-####`) | `research_pseudonyms` (project-scoped) | `project_id`, `specimen_id` (FK), `research_code` (UNIQUE per project), `created_at` | Project-scoped irreversible study codes so researchers working on Project A cannot link records to Project B or raw clinical accessions. |
| `D.log[]` (`w`, `id`, `t`, `o`) | `audit_events` (append-only) | `event_id` (BIGSERIAL PK), `occurred_at_utc` (`TIMESTAMPTZ`), `actor_user_id`, `actor_role`, `action_type` (`REGISTER`, `TAKE`, `RETURN`, `EXPORT_SAMPLESHEET_V1`, `IMPORT_MANIFEST_V1`, `REJECT_MANIFEST`), `target_entity`, `target_id`, `payload_sha256`, `details_jsonb` | Database role permissions grant `INSERT` and `SELECT` only (no `UPDATE` or `DELETE`) to satisfy ISO 15189 / clinical reference lab traceability expectations. |

---

## 2. Role-Based Access Control (RBAC) Mapping

| Simulation Role | Production Role(s) | Permissions & Masking Rules |
|---|---|---|
| `Petugas Lab` | `lab_technician`, `bioinformatician`, `lab_supervisor` | Register specimens, manage cryobox aliquots, link sequencing libraries, export validated Samplesheet v1 CSV, ingest schema-validated Batch Results Manifest v1 JSON/CSV, view unmasked pseudonymous lab `specimen_id`, inspect provenance and QC failure reasons. Patient PII view gated separately to authorized clinical officers. |
| `Peneliti` | `research_viewer` | Strictly read-only (`GET` endpoints only). Server-side serializer replaces `specimen_id`, `aliquot_id`, `nearest_neighbour_id`, report filename stems, and audit-log target references with project-scoped `research_code` (`RES-####`) **before** JSON leaves the API—never relying on client-side hiding. Patient PII fields are omitted from the API response entirely. |

---

## 3. API & Artifact Storage Boundaries

1. **Samplesheet v1 Export (`LIMS → Pipeline`)**
   - Endpoint: `POST /api/v1/batches/{batch_id}/samplesheet.csv`
   - Server validates every selected `sequencing_libraries` row against `samplesheet.v1.schema.json` (identical rules to `js/contracts.js` and `validate_contracts.py`), signs an audit event (`EXPORT_SAMPLESHEET_V1`), and streams the CSV + SHA-256 checksum to the workflow orchestrator (Nextflow Tower / Seqera Platform / institutional HPC).
2. **Results Manifest v1 Ingest (`Pipeline → LIMS`)**
   - Endpoint: `POST /api/v1/batches/{batch_id}/manifests` (accepts `application/json` for Batch Results Manifest v1 or `text/csv` for flattened summary CSV).
   - Server validates payload against `results_manifest.batch.v1.schema.json` and `drug_variant_vocabulary.v1.json` inside a single DB transaction: any schema or semantic violation (e.g., `QC FAIL` containing resistance calls, non-canonical drug code, missing non-diagnostic disclaimer, summary count mismatch) aborts the transaction (`HTTP 422 Unprocessable Entity`) with structured field errors and zero partial writes.
   - On success, raw manifest JSON and self-contained HTML reports (`artifacts.report`, `artifacts.batch_report`) are written to immutable object storage with pre-signed short-lived download URLs gated by RBAC.

---

## 4. Security & Compliance Gaps Intentionally Out of Scope in This Simulation

- Authentication / SSO / MFA (simulation uses a demo role switcher).
- Server-side cryptographic pseudonymization and TLS/encryption at rest.
- Clinical sign-off workflow (dual verification by molecular biologist + clinical microbiologist before releasing diagnostic reports).
- External LIS / EHR HL7 FHIR `DiagnosticReport` / `Observation` outbound messaging.

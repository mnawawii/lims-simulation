# Data Contracts Reference

> **Research Use Only:** This static browser simulation uses 100% synthetic data and is not a validated clinical diagnostic tool or production LIMS.

All versioned data contracts for the connected TB genomics portfolio are maintained in one canonical location:

- **Canonical source:** [`tb-drug-resistance-pipeline/docs/contracts/`](https://github.com/mnawawii/tb-drug-resistance-pipeline/tree/phase-7-report-generator/docs/contracts) (Contract version `1.0.0`)

## Contracts Implemented in `lims-simulation` (Phase 8)

Implemented in zero-dependency client-side modules [`js/contracts.js`](../js/contracts.js) and [`js/lims_core.js`](../js/lims_core.js):

1. **Samplesheet v1 (`samplesheet.v1.schema.json`) — Export (`LIMS → Pipeline`)**
   - Exported from selected LIMS samples via the **Genomik & Manifest** view (`Petugas Lab` role only).
   - Columns: `sample_id,fastq_1,fastq_2,platform,assay,batch_id,collection_date,pdst_file`.
   - Enforces pseudonymous `sample_id` (`^[A-Za-z][A-Za-z0-9_-]{2,63}$`, no `YYYYMMDD` DOB), `illumina` paired-end `fastq_2` requirement, `nanopore` empty `fastq_2` rule, FASTQ extensions, ISO date checks, and no duplicate `sample_id`.
   - Every valid export appends an audit-trail entry (`Ekspor Samplesheet v1`).

2. **Batch & Per-Sample Results Manifest v1 (`results_manifest.batch.v1.schema.json`) — Import (`Pipeline → LIMS`)**
   - Imported via file upload, pasted JSON, or bundled synthetic examples under [`examples/`](../examples/).
   - Enforces `schema_version === "1.0.0"`, mandatory non-diagnostic `disclaimer`, pseudonymous `sample_id`, `qc.status ∈ {PASS, WARN, FAIL}`, non-empty `qc.reasons` on `WARN`/`FAIL`, empty `resistance` on `FAIL`, canonical 19-drug WHO codes, canonical HGVS variant notation, WHO confidence grades, and batch summary count reconciliation.
   - Invalid files are rejected cleanly with field-level error messages and **zero** state mutation.

3. **Flattened Manifest CSV — Alternative Import Format**
   - Supports importing flattened lab summary CSVs with required columns:
     `sample_id,batch_id,qc_status,qc_reasons,dr_type,resistant_drugs,het_flag_count,main_lineage,sub_lineage,cluster_id,nearest_neighbour_snp_distance,report_path`
     (optional columns: `nearest_neighbour_id`, `snp_threshold`, `platform`, `assay`, `uncertain_drugs`, `mean_depth`, `breadth_10x_pct`, `pct_mapped`, `contamination_estimate_pct`).
   - Enforces the same pseudonymous ID, QC-FAIL non-reporting, canonical drug code (`;` or `|` delimited), and single-batch rules before attaching results and logging audit entries.

4. **Drug & Variant Vocabulary v1 (`drug_variant_vocabulary.v1.json`)**
   - All 19 canonical drug codes (`RIF`, `INH`, `EMB`, `PZA`, `LEV`, `MXF`, `BDQ`, `LZD`, `CFZ`, `CYC`, `DLM`, `PMD`, `AMI`, `STM`, `ETH`, `KAN`, `CAP`, `RFB`, `PAS`) and 6 WHO confidence grades are enforced in `js/contracts.js`.

5. **Role-Based Masking (`Peneliti` vs `Petugas Lab`)**
   - In `Peneliti` (Researcher) view, all sample IDs (`S-26-0003` → `RES-0003`), aliquot IDs (`RES-0003-A1`), cluster `nearest_neighbour_id`, report filename stems containing raw IDs, patient names (`identitas disembunyikan`), and audit-trail messages are masked deterministically, and write/export/import actions are blocked.

6. **Future Server Architecture**
   - See [`docs/lims-target-mapping.md`](lims-target-mapping.md) for the relational schema, immutable audit log, RBAC, and API mapping onto a server-backed LIMS.

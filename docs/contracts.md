# Data Contracts Reference

> **Research Use Only:** This static browser simulation uses 100% synthetic data and is not a clinical diagnostic or production LIMS.

All versioned data contracts for the connected TB genomics portfolio are maintained in one canonical location:

- **Canonical source:** [`tb-drug-resistance-pipeline/docs/contracts/`](https://github.com/mnawawii/tb-drug-resistance-pipeline/tree/phase-1-contracts/docs/contracts) (Contract version `1.0.0`)

## Contracts Relevant to `lims-simulation` (Implemented in Phase 8)

1. **Samplesheet v1 (`samplesheet.v1.schema.json`)** — Exported directly from selected aliquots in `lims-simulation` (`sample_id`, `fastq_1`, `fastq_2`, `platform`, `assay`, `batch_id`, `collection_date`, `pdst_file`), enforcing pseudonymous IDs (e.g., `S-26-0001-A1`).
2. **Batch & Sample Results Manifest v1 (`results_manifest.batch.v1.schema.json`)** — Imported back into `lims-simulation` to attach QC status, resistance summary, lineage, cluster ID, and report links to existing sample records with role-based masking and audit trail logging.
3. **Drug & Variant Vocabulary v1 (`drug_variant_vocabulary.v1.json`)** — Single drug-code table (`RIF`, `INH`, `EMB`, `PZA`, `LEV`, `MXF`, `BDQ`, `LZD`, `AMI`, etc.) and HGVS variant conventions rendered in the LIMS UI.

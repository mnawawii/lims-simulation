# LIMS Sampel TB — Client-Side Laboratory Sample Management Simulation

> **Research Use Only:** This static browser simulation uses **100% synthetic/fictional data** stored locally in `localStorage`. It is **not** a validated clinical diagnostic tool or a production LIMS.

An interactive, zero-dependency static HTML/CSS/JavaScript LIMS simulation that closes the sample-tracking loop in the [**Connected TB Genomics Portfolio**](https://github.com/mnawawii/portfolio/blob/main/docs/SERIES_OVERVIEW.md): register biospecimens into 9×9 freezer cryoboxes, export contract-validated **Samplesheet v1 CSVs** to Nextflow, and import **Batch Results Manifest v1** JSON or flattened CSV outputs back onto sample records with role-based ID masking and audit trails.

- **Live Demo:** https://mnawawii.github.io/lims-simulation/

## Quick Start

```bash
node --test tests/test_lims_contracts.mjs && python3 -m http.server 8080
```

Then open `http://localhost:8080/` and choose **Petugas Lab** (full read/write + export/import) or **Peneliti** (read-only with deterministic `RES-####` ID masking).

## Architecture & Closed Workflow Loop

```mermaid
flowchart LR
    UI["index.html (Static UI · localStorage)"]
    CORE["js/lims_core.js<br/>Cryobox Slots · Linkage · Masking · Audit Log"]
    CON["js/contracts.js<br/>v1 Samplesheet & Batch Manifest Validator"]
    PIPE["tb-drug-resistance-pipeline<br/>(Nextflow DSL2 + Docker)"]

    UI <--> CORE
    CORE <--> CON
    CORE -->|"1. Export Samplesheet v1 CSV"| PIPE
    PIPE -->|"2. Import Batch Results Manifest v1 (JSON / CSV)"| CORE
```

## Key Capabilities

- **9×9 cryobox & aliquot tracking:** Automated slot allocation (`A1`–`I9`), remaining volume (µL), freeze-thaw cycle counting, and `Utuh` / `Ada sisa` / `Diambil` / `Habis` status management.
- **Samplesheet v1 CSV export (`LIMS → Pipeline`):** Per-sample sequencing linkage (`sample_id`, `batch_id`, `platform`, `assay`, `fastq_1`, `fastq_2`, `collection_date`, `pdst_file`) validated against `samplesheet.v1.schema.json` before download.
- **Batch Results Manifest v1 import (`Pipeline → LIMS`):** Imports full JSON manifests or flattened summary CSVs, attaches QC status/reasons, DR type, canonical WHO drug codes, heteroresistance flags, lineage, cluster ID/SNP distance, and report paths, and rejects invalid files with field-level error lists and zero state mutation.
- **Strict role-based masking (`Peneliti` vs `Petugas Lab`):** `Peneliti` is read-only and deterministically masks sample IDs (`S-26-0003` → `RES-0003`), aliquot IDs (`RES-0003-A1`), patient names (`identitas disembunyikan`), cluster neighbour IDs, report paths, search index, and audit-trail messages.
- **Target server architecture:** See [`docs/lims-target-mapping.md`](docs/lims-target-mapping.md) for how these client-side entities map onto a server-backed PostgreSQL + RBAC + object-storage LIMS.

## Shared Data Contracts

Canonical v1 contracts live in [`tb-drug-resistance-pipeline/docs/contracts/`](https://github.com/mnawawii/tb-drug-resistance-pipeline/tree/main/docs/contracts) (`v1.0.0`). See [`docs/contracts.md`](docs/contracts.md) and bundled synthetic fixtures in [`examples/`](examples/) (including [`examples/batch_LIMS-RT-01.manifest.v1.json`](examples/batch_LIMS-RT-01.manifest.v1.json), produced by a live Nextflow Docker round-trip).

## Testing

```bash
# Run zero-dependency Node contract, import/export, and masking tests (8 tests)
node --test tests/test_lims_contracts.mjs
```

## Limitations

- Persistence uses browser `localStorage` only; there is no authentication server, database, or clinical sign-off workflow.
- Role masking is enforced client-side for demonstration purposes; production deployments must enforce pseudonymization server-side before payloads leave the API (documented in [`docs/lims-target-mapping.md`](docs/lims-target-mapping.md)).
- One-click demo import buttons use `fetch()` and require serving over HTTP (e.g., GitHub Pages or `python3 -m http.server`); manual file upload and paste work offline under `file://`.

## Citation & License

- **Citation:** See [`CITATION.cff`](CITATION.cff).
- **License:** Released under the [MIT License](LICENSE).

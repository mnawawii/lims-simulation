# LIMS Sampel — Laboratory Sample Management Simulation

An interactive, single-file static prototype of a Laboratory Information Management System (LIMS) for biospecimen tracking, built with vanilla HTML, CSS, and JavaScript.

**Live Demo:** https://mnawawii.github.io/lims-simulation/

## Features

- **Role-based simulation**: Switch between **Lab Officer (`Petugas Lab`)** and **Researcher (`Peneliti`)**, with patient identifiers masked in Researcher view.
- **Sample registration & automated slot allocation**: Register multi-aliquot samples (Plasma, Swab, DNA, EDTA Whole Blood) and assign coordinates automatically across 9×9 cryobox grids (`A1`–`I9`).
- **Freezer box map**: Visual status indicators (`Utuh`, `Ada sisa`, `Diambil`) with clickable tube inspection.
- **Check-out & return tracking**: Track consumed volume (µL), remaining volume, freeze-thaw cycle counts, and automatic exhaustion status (`Habis`).
- **Search & audit trail**: Filter aliquots by ID, sample type, status, or box coordinate and inspect per-aliquot activity history.
- **Client-side persistence**: State persists locally in `localStorage` with a one-click reset to sample records.

## Privacy Note

All sample records, patient names, and activity logs in this simulation are **100% synthetic/fictional** and stored only in the user's browser (`localStorage`). No real patient data or clinical sample identifiers are included.

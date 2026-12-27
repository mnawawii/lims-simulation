import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const C = require(path.join(REPO_ROOT, 'js', 'contracts.js'));
const L = require(path.join(REPO_ROOT, 'js', 'lims_core.js'));

function readExample(name) {
  return fs.readFileSync(path.join(REPO_ROOT, 'examples', name), 'utf8');
}

test('parseAliquotId handles sample IDs containing -A safely', () => {
  assert.deepEqual(L.parseAliquotId('S-26-0001-A1'), { sampleId: 'S-26-0001', aliquotNum: 1 });
  assert.deepEqual(L.parseAliquotId('SYN-PHYLO-A1-A2'), { sampleId: 'SYN-PHYLO-A1', aliquotNum: 2 });
  assert.equal(L.parseAliquotId('S-26-0001'), null);
});

test('Samplesheet v1 export succeeds for valid linked LIMS samples and logs audit trail', () => {
  const state = L.createInitialState();
  const prevLogLen = state.log.length;

  const res = L.exportSamplesheet(state, ['S-26-0003', 'S-26-0004'], 'Petugas Lab');
  assert.equal(res.ok, true, 'Expected valid export: ' + res.errors.join('; '));
  assert.equal(res.rowCount, 2);
  assert.equal(res.filename, 'samplesheet_LIMS-RT-01.v1.csv');

  const check = C.validateSamplesheetCsvText(res.csv);
  assert.equal(check.ok, true, 'Exported CSV must pass Samplesheet v1 validation: ' + check.errors.join('; '));
  assert.equal(check.rows.length, 2);
  assert.equal(check.rows[0].sample_id, 'S-26-0003');
  assert.equal(check.rows[1].sample_id, 'S-26-0004');
  assert.equal(state.log.length, prevLogLen + 1);
  assert.match(state.log[0].t, /Ekspor Samplesheet v1/);
  assert.equal(state.log[0].o, 'Petugas Lab');
});

test('Samplesheet v1 validation rejects PII DOB IDs, missing Illumina R2, Nanopore R2, bad dates, and Peneliti export', () => {
  const badRows = [
    {
      sample_id: 'P19900512',
      fastq_1: 'reads/a_R1.fastq.gz',
      fastq_2: '',
      platform: 'illumina',
      assay: 'wgs',
      batch_id: 'BATCH-01',
      collection_date: '2026-02-30',
      pdst_file: 'bad.xlsx'
    },
    {
      sample_id: 'SYN-NANOPORE-01',
      fastq_1: 'reads/np.fastq.gz',
      fastq_2: 'reads/np2.fastq.gz',
      platform: 'nanopore',
      assay: 'tngs_amplicon',
      batch_id: 'BATCH-01',
      collection_date: '2026-04',
      pdst_file: ''
    }
  ];
  const errs = C.validateSamplesheetRows(badRows);
  assert.ok(errs.some(e => e.includes('YYYYMMDD')));
  assert.ok(errs.some(e => e.includes('requires non-empty fastq_2')));
  assert.ok(errs.some(e => e.includes('invalid calendar date')));
  assert.ok(errs.some(e => e.includes('.csv or .tsv')));
  assert.ok(errs.some(e => e.includes('expects empty fastq_2')));

  const state = L.createInitialState();
  const denied = L.exportSamplesheet(state, ['S-26-0003'], 'Peneliti');
  assert.equal(denied.ok, false);
  assert.ok(denied.errors[0].includes('Peneliti'));
});

test('Batch Results Manifest v1 JSON import attaches phylogeny/clusters and tNGS results with audit logs', () => {
  const state = L.createInitialState();

  // 1. Import 6-isolate synthetic WGS phylogeny cohort with createUnmatched=true
  const phyloRes = L.importManifest(state, readExample('batch_SYNTHETIC-PHYLO-01.manifest.v1.json'), {
    role: 'Petugas Lab',
    filename: 'batch_SYNTHETIC-PHYLO-01.manifest.v1.json',
    createUnmatched: true
  });
  assert.equal(phyloRes.ok, true, phyloRes.errors.join('; '));
  assert.equal(phyloRes.format, 'json');
  assert.equal(phyloRes.matched.length, 6);
  assert.equal(phyloRes.created.length, 6);
  assert.equal(phyloRes.unmatched.length, 0);

  const clA1 = L.findSample(state, 'SYNTH-CLUSTA-01');
  assert.ok(clA1 && clA1.genomics);
  assert.equal(clA1.genomics.qc_status, 'PASS');
  assert.equal(clA1.genomics.cluster.cluster_id, 'CLUST-01');
  assert.ok(clA1.genomics.resistant_drugs.includes('RIF'));

  // 2. Import 4-isolate synthetic tNGS cohort (includes PASS, WARN, FAIL, U call, 4.8% het flag)
  const tngsRes = L.importManifest(state, readExample('batch_SYNTHETIC-TNGS-01.manifest.v1.json'), {
    role: 'Petugas Lab',
    filename: 'batch_SYNTHETIC-TNGS-01.manifest.v1.json',
    createUnmatched: true
  });
  assert.equal(tngsRes.ok, true, tngsRes.errors.join('; '));
  assert.equal(tngsRes.matched.length, 4);

  const failSample = L.findSample(state, 'SYNTH-TNGS-04');
  assert.equal(failSample.genomics.qc_status, 'FAIL');
  assert.equal(failSample.genomics.resistant_drugs.length, 0);
  assert.ok(failSample.genomics.qc_reasons.length > 0);

  const hetSample = L.findSample(state, 'SYNTH-TNGS-02');
  assert.ok(hetSample.genomics.het_flag_count >= 1);
  assert.ok(state.log.some(entry => entry.t.includes('Impor Manifest v1 (JSON)')));
});

test('Invalid manifests are strictly rejected with zero state mutation', () => {
  const state = L.createInitialState();
  const beforeSnapshot = JSON.stringify(state);

  // Bundled invalid batch manifest example
  const bad1 = L.importManifest(state, readExample('invalid_batch_manifest.v1.json'), {
    role: 'Petugas Lab',
    filename: 'invalid_batch_manifest.v1.json'
  });
  assert.equal(bad1.ok, false);
  assert.ok(bad1.errors.length >= 2);
  assert.equal(JSON.stringify(state), beforeSnapshot, 'State must not change after rejected import');

  // Corrupt a valid manifest: QC FAIL with resistance calls + bad disclaimer + non-HGVS
  const validObj = JSON.parse(readExample('batch_SYNTHETIC-TNGS-01.manifest.v1.json'));
  validObj.disclaimer = 'Short note only';
  const failObj = validObj.samples.find(s => s.qc.status === 'FAIL');
  failObj.resistance = [{
    drug_code: 'ZZZ',
    drug_name: 'unknown',
    call: 'R',
    supporting_variants: [{
      gene: 'rpoB',
      hgvs: 'S450L',
      allele_frequency: 0.99,
      depth: 100,
      who_confidence_grade: 'Assoc w R'
    }]
  }];
  const bad2 = L.importManifest(state, JSON.stringify(validObj), {
    role: 'Petugas Lab',
    filename: 'corrupt.json'
  });
  assert.equal(bad2.ok, false);
  assert.ok(bad2.errors.some(e => e.includes('disclaimer')));
  assert.ok(bad2.errors.some(e => e.includes('QC-FAIL')));
  assert.ok(bad2.errors.some(e => e.includes('unknown drug code')));
  assert.ok(bad2.errors.some(e => e.includes('not canonical HGVS')));
  assert.equal(JSON.stringify(state), beforeSnapshot, 'State must remain unchanged');

  // Peneliti cannot import even a valid manifest
  const denied = L.importManifest(state, readExample('batch_SYNTHETIC-TNGS-01.manifest.v1.json'), {
    role: 'Peneliti',
    filename: 'batch_SYNTHETIC-TNGS-01.manifest.v1.json'
  });
  assert.equal(denied.ok, false);
  assert.ok(denied.errors[0].includes('Peneliti'));
  assert.equal(JSON.stringify(state), beforeSnapshot);
});

test('Flattened CSV manifest import validates strictly and matches default LIMS samples', () => {
  const state = L.createInitialState();
  const res = L.importManifest(state, readExample('batch_flattened.v1.csv'), {
    role: 'Petugas Lab',
    filename: 'batch_flattened.v1.csv',
    createUnmatched: false
  });
  assert.equal(res.ok, true, res.errors.join('; '));
  assert.equal(res.format, 'csv');
  assert.deepEqual(res.matched, ['S-26-0003', 'S-26-0004', 'S-26-0006']);
  assert.equal(res.created.length, 0);
  assert.equal(res.unmatched.length, 0);

  const s3 = L.findSample(state, 'S-26-0003');
  assert.equal(s3.genomics.qc_status, 'PASS');
  assert.equal(s3.genomics.dr_type, 'RR-TB');
  assert.deepEqual(s3.genomics.resistant_drugs, ['RIF']);
  assert.equal(s3.genomics.cluster.cluster_id, 'CLUST-01');
  assert.equal(s3.genomics.cluster.nearest_neighbour_snp_distance, 3);

  const s6 = L.findSample(state, 'S-26-0006');
  assert.equal(s6.genomics.qc_status, 'WARN');
  assert.deepEqual(s6.genomics.qc_reasons, ['LOW_MEAN_DEPTH']);
  assert.equal(s6.genomics.het_flag_count, 1);

  // Invalid flattened CSV: QC FAIL with resistant drug + unknown drug code
  const snap = JSON.stringify(state);
  const badCsv = [
    'sample_id,batch_id,qc_status,qc_reasons,dr_type,resistant_drugs,het_flag_count,main_lineage,sub_lineage,cluster_id,nearest_neighbour_snp_distance,report_path',
    'S-26-0003,BAD-01,FAIL,,RR-TB,RIF;FAKE,0,lineage4,lineage4.9,,,reports/x.html'
  ].join('\n');
  const badRes = L.importManifest(state, badCsv, { role: 'Petugas Lab', filename: 'bad.csv' });
  assert.equal(badRes.ok, false);
  assert.ok(badRes.errors.some(e => e.includes('qc_reasons')));
  assert.ok(badRes.errors.some(e => e.includes('QC-FAIL')));
  assert.ok(badRes.errors.some(e => e.includes('FAKE')));
  assert.equal(JSON.stringify(state), snap);
});

test('Peneliti role deterministically masks sample IDs, aliquot IDs, patient names, neighbour IDs, report paths, and audit logs', () => {
  const state = L.createInitialState();
  L.exportSamplesheet(state, ['S-26-0003', 'S-26-0004'], 'Petugas Lab');
  L.importManifest(state, readExample('batch_flattened.v1.csv'), {
    role: 'Petugas Lab',
    filename: 'batch_flattened.v1.csv'
  });

  // Lab Officer sees unmasked identifiers
  assert.equal(L.maskId(state, 'S-26-0003', 'Petugas Lab'), 'S-26-0003');
  assert.equal(L.maskPatientName('Pasien Contoh 3', 'Petugas Lab'), 'Pasien Contoh 3');
  assert.equal(L.maskReportPath(state, 'reports/S-26-0003_report.html', 'Petugas Lab'), 'reports/S-26-0003_report.html');

  // Researcher sees deterministic RES-#### codes everywhere
  const m3 = L.maskId(state, 'S-26-0003', 'Peneliti');
  const m4 = L.maskId(state, 'S-26-0004', 'Peneliti');
  assert.match(m3, /^RES-\d{4}$/);
  assert.match(m4, /^RES-\d{4}$/);
  assert.notEqual(m3, m4);
  assert.equal(L.maskId(state, 'S-26-0003-A2', 'Peneliti'), m3 + '-A2');
  assert.equal(L.maskPatientName('Pasien Contoh 3', 'Peneliti'), 'identitas disembunyikan');

  const maskedReport = L.maskReportPath(state, 'reports/S-26-0003_report.html', 'Peneliti');
  assert.equal(maskedReport.includes('S-26-0003'), false);
  assert.ok(maskedReport.includes(m3));

  // Verify ZERO raw sample IDs or patient names survive in Peneliti audit trail
  const rawSampleIds = state.s.map(s => s.id);
  const rawNames = state.s.map(s => s.nama);
  for (const entry of state.log) {
    const renderedId = L.maskText(state, entry.id, 'Peneliti');
    const renderedTxt = L.maskText(state, entry.t, 'Peneliti');
    for (const sid of rawSampleIds) {
      assert.equal(renderedId.includes(sid), false, `Raw sample ID ${sid} leaked in log.id: ${renderedId}`);
      assert.equal(renderedTxt.includes(sid), false, `Raw sample ID ${sid} leaked in log.t: ${renderedTxt}`);
    }
    for (const nm of rawNames) {
      assert.equal(renderedTxt.toLowerCase().includes(nm.toLowerCase()), false, `Patient name ${nm} leaked in log.t`);
    }
  }
});

test('Live pipeline round-trip manifest (batch_LIMS-RT-01.manifest.v1.json) imports cleanly onto default LIMS samples', (t) => {
  const rtPath = path.join(REPO_ROOT, 'examples', 'batch_LIMS-RT-01.manifest.v1.json');
  if (!fs.existsSync(rtPath)) {
    t.skip('batch_LIMS-RT-01.manifest.v1.json not generated yet');
    return;
  }
  const state = L.createInitialState();
  const res = L.importManifest(state, fs.readFileSync(rtPath, 'utf8'), {
    role: 'Petugas Lab',
    filename: 'batch_LIMS-RT-01.manifest.v1.json',
    createUnmatched: false
  });
  assert.equal(res.ok, true, res.errors.join('; '));
  assert.deepEqual(res.matched.sort(), ['S-26-0003', 'S-26-0004']);
  assert.equal(res.unmatched.length, 0);

  const s3 = L.findSample(state, 'S-26-0003');
  assert.equal(s3.genomics.qc_status, 'PASS');
  assert.equal(s3.genomics.dr_type, 'RR-TB');
  assert.deepEqual(s3.genomics.resistant_drugs, ['RIF']);
  const rifEntry = s3.genomics.resistance.find(r => r.drug_code === 'RIF');
  assert.ok(rifEntry.supporting_variants.some(v => v.gene === 'rpoB' && v.hgvs === 'p.Ser450Leu'));

  const s4 = L.findSample(state, 'S-26-0004');
  assert.equal(s4.genomics.qc_status, 'PASS');
  assert.equal(s4.genomics.dr_type, 'Susceptible');
  assert.equal(s4.genomics.resistant_drugs.length, 0);
});

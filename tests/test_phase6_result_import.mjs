import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { runMigrations } from '../scripts/migrate.mjs';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const { createPool } = require('../server/db.js');
const { createApp } = require('../server/app.js');

const TEST_DB_URL = process.env.TEST_DATABASE_URL || 'postgres://lims_app:lims_dev_password@127.0.0.1:5432/lims_target_test';

let pool;
let server;
let baseUrl;

function readFixture(name) {
  return fs.readFileSync(path.join(REPO_ROOT, 'examples', name), 'utf8');
}

async function api(urlPath, { method = 'GET', role = 'lab_technician', user = 'Import Test', body } = {}) {
  const resp = await fetch(baseUrl + '/api/v1' + urlPath, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'x-lims-role': role,
      'x-lims-user': user
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, body: json };
}

test.before(async () => {
  await runMigrations('up', TEST_DB_URL);
  const downAll = await runMigrations('down', TEST_DB_URL, { all: true });
  assert.ok(downAll.reverted.includes('005_result_imports'), '005 DOWN must revert cleanly');
  const upAll = await runMigrations('up', TEST_DB_URL);
  assert.ok(upAll.executed.includes('005_result_imports'), '005 UP must re-apply cleanly');

  pool = createPool(TEST_DB_URL);
  const app = createApp(pool);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;

  // Register 3 synthetic samples matching our fixtures (SYN-UNMATCHED-999 intentionally NOT registered!)
  for (const sid of ['SYN-TB-0029', 'SYN-TB-0033', 'SYN-TB-0037']) {
    await api('/samples', {
      method: 'POST',
      body: { sample_id: sid, patient: { full_name: `Pasien Rahasia ${sid}` } }
    });
  }
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (pool) await pool.end();
});

test('1. Xpert CSV, Seq QC CSV, and Pipeline Manifest JSON preview & commit end-to-end with quarantine', async () => {
  // --- A. Xpert CSV ---
  const xpertRaw = readFixture('xpert_synthetic_batch.csv');
  const prevX = await api('/imports/preview', {
    method: 'POST',
    body: { import_type: 'xpert_csv', filename: 'xpert_synthetic_batch.csv', raw_text: xpertRaw }
  });
  assert.equal(prevX.status, 200);
  assert.equal(prevX.body.ok, true);
  assert.equal(prevX.body.matched.length, 3);
  assert.equal(prevX.body.quarantined.length, 1);
  assert.equal(prevX.body.quarantined[0].raw_sample_id, 'SYN-UNMATCHED-999');

  const comX = await api('/imports/commit', {
    method: 'POST',
    body: { import_type: 'xpert_csv', filename: 'xpert_synthetic_batch.csv', raw_text: xpertRaw }
  });
  assert.equal(comX.status, 201);
  assert.equal(comX.body.status, 'committed');
  assert.equal(comX.body.matched_count, 3);
  assert.equal(comX.body.quarantined_count, 1);

  // --- B. Sequencing QC CSV ---
  const seqQcRaw = readFixture('seq_qc_synthetic_batch.csv');
  const comQ = await api('/imports/commit', {
    method: 'POST',
    body: { import_type: 'seq_qc_csv', filename: 'seq_qc_synthetic_batch.csv', raw_text: seqQcRaw }
  });
  assert.equal(comQ.status, 201);
  assert.equal(comQ.body.matched_count, 3);

  // --- C. Pipeline Results Manifest JSON ---
  const manRaw = readFixture('pipeline_manifest_syn_tb.v1.json');
  const comM = await api('/imports/commit', {
    method: 'POST',
    body: { import_type: 'pipeline_manifest_json', filename: 'pipeline_manifest_syn_tb.v1.json', raw_text: manRaw }
  });
  assert.equal(comM.status, 201);
  assert.equal(comM.body.matched_count, 2);

  // Verify sample profile displays all 3 result types for SYN-TB-0029
  const prof = await api('/samples/SYN-TB-0029/results');
  assert.equal(prof.status, 200);
  assert.equal(prof.body.latest.xpert.summary.rif_resistance, 'Detected');
  assert.equal(prof.body.latest.seq_qc.summary.q30_pct, 92.4);
  assert.equal(prof.body.latest.genomics_manifest.summary.dr_type, 'MDR-TB');
  assert.equal(prof.body.latest.genomics_manifest.summary.cluster.cluster_id, 'CLUST-SYN-01');
  assert.equal(prof.body.latest.genomics_manifest.report_path, 'reports/SYN-TB-0029_report.html');
});

test('2. Re-import is strictly idempotent; modified re-import increments version_no cleanly', async () => {
  const xpertRaw = readFixture('xpert_synthetic_batch.csv');
  // Re-importing the exact same Xpert CSV -> duplicate_skipped, zero duplicates!
  const dupRes = await api('/imports/commit', {
    method: 'POST',
    body: { import_type: 'xpert_csv', filename: 'xpert_synthetic_batch.csv', raw_text: xpertRaw }
  });
  assert.equal(dupRes.status, 200);
  assert.equal(dupRes.body.status, 'duplicate_skipped');
  assert.equal(dupRes.body.matched_count, 0);

  // Modified Xpert CSV (updated SPC Ct for SYN-TB-0029) -> creates version 2!
  const updatedCsv = [
    'Sample ID,Test Result,MTB Result,RIF Resistance,SPC Ct,Assay,Test Date,Instrument SN',
    'SYN-TB-0029,MTB Detected High; RIF Resistance Detected,MTB Detected High,Detected,25.2,Xpert MTB/RIF Ultra,2026-04-13,GX-SYN-002'
  ].join('\n');
  const v2Res = await api('/imports/commit', {
    method: 'POST',
    body: { import_type: 'xpert_csv', filename: 'xpert_v2.csv', raw_text: updatedCsv }
  });
  assert.equal(v2Res.status, 201);
  assert.equal(v2Res.body.attached[0].version_no, 2);

  const prof = await api('/samples/SYN-TB-0029/results');
  assert.equal(prof.body.latest.xpert.version_no, 2);
  assert.equal(prof.body.latest.xpert.summary.spc_ct, 25.2);
  assert.equal(prof.body.all_versions.filter((r) => r.result_type === 'xpert').length, 2);
});

test('3. Bad files rejected safely (422) with zero DB mutation + researcher masking & import block', async () => {
  const beforeJobs = await api('/imports/jobs');
  const beforeCount = beforeJobs.body.jobs.length;

  // Bad Xpert CSV
  const badXpert = await api('/imports/commit', {
    method: 'POST',
    body: {
      import_type: 'xpert_csv',
      filename: 'bad_xpert.csv',
      raw_text: 'Sample ID,MTB Result,RIF Resistance,SPC Ct\nSYN-TB-0029,UNKNOWN_VAL,MAYBE,999'
    }
  });
  assert.equal(badXpert.status, 422);
  assert.ok(badXpert.body.details.length >= 2);

  // Bad Seq QC CSV (FAIL with empty qc_reasons)
  const badQc = await api('/imports/commit', {
    method: 'POST',
    body: {
      import_type: 'seq_qc_csv',
      filename: 'bad_qc.csv',
      raw_text: 'sample_id,batch_id,run_code,platform,q30_pct,mean_depth,pct_mapped,breadth_10x_pct,contamination_pct,qc_status,qc_reasons\nSYN-TB-0029,B1,R1,illumina,90,50,95,95,1,FAIL,'
    }
  });
  assert.equal(badQc.status, 422);

  // Bad Pipeline Manifest JSON
  const badJson = await api('/imports/commit', {
    method: 'POST',
    body: {
      import_type: 'pipeline_manifest_json',
      filename: 'invalid_batch_manifest.v1.json',
      raw_text: readFixture('invalid_batch_manifest.v1.json')
    }
  });
  assert.equal(badJson.status, 422);

  // Confirm ZERO jobs were inserted from the 3 rejected imports
  const afterJobs = await api('/imports/jobs');
  assert.equal(afterJobs.body.jobs.length, beforeCount);

  // Researcher cannot import (403)
  const deniedImp = await api('/imports/commit', {
    method: 'POST',
    role: 'researcher',
    body: { import_type: 'xpert_csv', raw_text: readFixture('xpert_synthetic_batch.csv') }
  });
  assert.equal(deniedImp.status, 403);

  // Researcher sees strictly masked sample results (zero raw SYN-TB-0029 or SYN-TB-0033 anywhere!)
  const boardRes = await api('/board', { role: 'researcher' });
  const resCode = boardRes.body.columns.flatMap((c) => c.samples)[0].sample_id;
  assert.match(resCode, /^RES-\d{4}$/);

  // Find RES code for SYN-TB-0029 by checking all 3 samples
  const allResCodes = boardRes.body.columns.flatMap((c) => c.samples).map((s) => s.sample_id);
  for (const rc of allResCodes) {
    const rProf = await api(`/samples/${rc}/results`, { role: 'researcher' });
    assert.equal(rProf.status, 200);
    const jsonStr = JSON.stringify(rProf.body);
    assert.equal(jsonStr.includes('SYN-TB-0029'), false, 'Raw SYN-TB-0029 leaked in researcher results');
    assert.equal(jsonStr.includes('SYN-TB-0033'), false, 'Raw SYN-TB-0033 (neighbour) leaked in researcher results');
    assert.equal(jsonStr.includes('Pasien Rahasia'), false, 'Patient PII leaked in researcher results');
  }
});

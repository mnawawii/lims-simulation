import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { runMigrations } from '../scripts/migrate.mjs';

const require = createRequire(import.meta.url);
const { createPool } = require('../server/db.js');
const { createApp } = require('../server/app.js');

const TEST_DB_URL = process.env.TEST_DATABASE_URL || 'postgres://lims_app:lims_dev_password@127.0.0.1:5432/lims_target_test';

let pool;
let server;
let baseUrl;

async function api(path, { method = 'GET', role = 'lab_technician', user = 'Seq Test', body, text = false } = {}) {
  const resp = await fetch(baseUrl + '/api/v1' + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'x-lims-role': role,
      'x-lims-user': user
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  if (text) {
    return { status: resp.status, contentType: resp.headers.get('content-type'), text: await resp.text() };
  }
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, body: json };
}

test.before(async () => {
  await runMigrations('up', TEST_DB_URL);
  const downAll = await runMigrations('down', TEST_DB_URL, { all: true });
  assert.ok(downAll.reverted.includes('004_batches_and_sequencing'), '004 DOWN must revert cleanly');
  const upAll = await runMigrations('up', TEST_DB_URL);
  assert.ok(upAll.executed.includes('004_batches_and_sequencing'), '004 UP must re-apply cleanly');

  pool = createPool(TEST_DB_URL);
  const app = createApp(pool);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (pool) await pool.end();
});

test('1. All 4 platforms (Illumina, Nanopore, GeneMind, HUGO) export valid platform & pipeline samplesheets + audit log', async () => {
  const secretName = 'Pasien Rahasia Sequencing Lima';
  const platforms = [
    { key: 'illumina', batchId: 'TST-ILL-01', assay: 'wgs', i7: 'UDP01', i5: 'UDP01', bc: '', fq2: 'reads/s_R2.fastq.gz', expectHeader: '[Data]\nSample_ID,Sample_Well,I7_Index_ID,I5_Index_ID,Sample_Project,Description' },
    { key: 'nanopore', batchId: 'TST-ONT-01', assay: 'tngs_amplicon', i7: '', i5: '', bc: 'barcode01', fq2: '', expectHeader: 'alias,barcode,experiment_id,assay,kit' },
    { key: 'genemind', batchId: 'TST-GM-01', assay: 'wgs', i7: 'GM01', i5: 'G501', bc: '', fq2: 'reads/s_R2.fastq.gz', expectHeader: 'SampleID,Well,Index1,Index2,BatchID,Assay' },
    { key: 'hugo', batchId: 'TST-HUGO-01', assay: 'targeted_panel', i7: 'HG01', i5: '', bc: '', fq2: 'reads/s_R2.fastq.gz', expectHeader: 'sample_code,position,index_i7,index_i5,batch_code,panel' }
  ];

  const sid = 'SYN-SEQ-0001';
  await api('/samples', { method: 'POST', body: { sample_id: sid, patient: { full_name: secretName } } });

  for (const p of platforms) {
    const bRes = await api('/batches', {
      method: 'POST',
      body: { batch_id: p.batchId, platform_key: p.key, assay: p.assay, kit_name: 'Kit Uji', reagent_lot: 'LOT-01' }
    });
    assert.equal(bRes.status, 201, JSON.stringify(bRes.body));

    const itRes = await api(`/batches/${p.batchId}/items`, {
      method: 'POST',
      body: {
        sample_id: sid,
        well_position: 'A1',
        index_i7: p.i7,
        index_i5: p.i5,
        barcode_id: p.bc,
        fastq_1: `reads/${sid}_R1.fastq.gz`,
        fastq_2: p.fq2,
        collection_date: '2026-04'
      }
    });
    assert.equal(itRes.status, 201, JSON.stringify(itRes.body));

    // Platform-specific samplesheet
    const platCsv = await api(`/batches/${p.batchId}/samplesheet?mode=platform`, { text: true });
    assert.equal(platCsv.status, 200, platCsv.text);
    assert.ok(platCsv.text.startsWith(p.expectHeader), `${p.key} platform header mismatch: ${platCsv.text}`);
    assert.ok(platCsv.text.includes(sid));
    assert.equal(platCsv.text.includes(secretName), false, 'Platform samplesheet must NEVER contain patient PII');

    // Generic pipeline samplesheet CSV
    const pipeCsv = await api(`/batches/${p.batchId}/samplesheet?mode=pipeline`, { text: true });
    assert.equal(pipeCsv.status, 200, pipeCsv.text);
    assert.ok(pipeCsv.text.startsWith('sample_id,fastq_1,fastq_2,platform,assay,batch_id,collection_date,pdst_file\n'));
    assert.ok(pipeCsv.text.includes(`${sid},reads/${sid}_R1.fastq.gz,${p.fq2},${p.key},${p.assay},${p.batchId},2026-04,`));
    assert.equal(pipeCsv.text.includes(secretName), false, 'Pipeline samplesheet must NEVER contain patient PII');

    // Link a sequencing run to the batch
    const runRes = await api('/runs', {
      method: 'POST',
      body: { run_code: `RUN-${p.batchId}`, batch_id: p.batchId, instrument_name: `${p.key} Instrument`, flowcell_id: `FC-${p.key}`, run_status: 'completed' }
    });
    assert.equal(runRes.status, 201);
  }

  // Verify SAMPLESHEET_EXPORT entries recorded in audit_events
  const auditRes = await api('/audit?limit=50');
  const exportEvents = auditRes.body.events.filter((e) => e.action === 'SAMPLESHEET_EXPORT');
  assert.ok(exportEvents.length >= 8, `Expected >= 8 SAMPLESHEET_EXPORT audit events, got ${exportEvents.length}`);
});

test('2. Invalid batches are blocked with clear errors (index collision, missing R2, Nanopore R2) + researcher blocked', async () => {
  await api('/samples', { method: 'POST', body: { sample_id: 'SYN-BAD-0001', patient: { full_name: 'Pasien Bad 1' } } });
  await api('/samples', { method: 'POST', body: { sample_id: 'SYN-BAD-0002', patient: { full_name: 'Pasien Bad 2' } } });

  // Invalid Illumina batch: duplicate index i7/i5 + missing fastq_2
  await api('/batches', { method: 'POST', body: { batch_id: 'BAD-ILL-01', platform_key: 'illumina', assay: 'wgs' } });
  await api('/batches/BAD-ILL-01/items', {
    method: 'POST',
    body: { sample_id: 'SYN-BAD-0001', well_position: 'A1', index_i7: 'SAME', index_i5: 'SAME', fastq_1: 'a_R1.fastq.gz', fastq_2: '' }
  });
  await api('/batches/BAD-ILL-01/items', {
    method: 'POST',
    body: { sample_id: 'SYN-BAD-0002', well_position: 'A2', index_i7: 'SAME', index_i5: 'SAME', fastq_1: 'b_R1.fastq.gz', fastq_2: 'b_R2.fastq.gz' }
  });

  const illFail = await api('/batches/BAD-ILL-01/samplesheet?mode=pipeline');
  assert.equal(illFail.status, 422);
  assert.ok(illFail.body.details.some((d) => d.includes('tabrakan indeks')));
  assert.ok(illFail.body.details.some((d) => d.includes('fastq_2')));

  // Invalid Nanopore batch: missing barcode + non-empty fastq_2
  await api('/batches', { method: 'POST', body: { batch_id: 'BAD-ONT-01', platform_key: 'nanopore', assay: 'wgs' } });
  await api('/batches/BAD-ONT-01/items', {
    method: 'POST',
    body: { sample_id: 'SYN-BAD-0001', well_position: 'P1', barcode_id: '', fastq_1: 'ont.fastq.gz', fastq_2: 'unexpected_R2.fastq.gz' }
  });

  const ontFail = await api('/batches/BAD-ONT-01/samplesheet?mode=pipeline');
  assert.equal(ontFail.status, 422);
  assert.ok(ontFail.body.details.some((d) => d.includes('barcode_id')));
  assert.ok(ontFail.body.details.some((d) => d.includes('single-end')));

  // Researcher cannot export samplesheet (403) and sees masked IDs in batch detail
  const resExport = await api('/batches/TST-ILL-01/samplesheet?mode=pipeline', { role: 'researcher' });
  assert.equal(resExport.status, 403);

  const resDetail = await api('/batches/TST-ILL-01', { role: 'researcher' });
  assert.equal(resDetail.status, 200);
  assert.equal(JSON.stringify(resDetail.body).includes('SYN-SEQ-0001'), false);
});

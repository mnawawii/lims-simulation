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

async function api(urlPath, { method = 'GET', role = 'lab_technician', user = 'SOP Test', body } = {}) {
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
  assert.ok(downAll.reverted.includes('006_sops_and_executions'), '006 DOWN must revert cleanly');
  const upAll = await runMigrations('up', TEST_DB_URL);
  assert.ok(upAll.executed.includes('006_sops_and_executions'), '006 UP must re-apply cleanly');

  pool = createPool(TEST_DB_URL);
  const app = createApp(pool);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;

  await api('/samples', {
    method: 'POST',
    body: { sample_id: 'SYN-SOP-0001', patient: { full_name: 'Pasien Rahasia SOP' } }
  });
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (pool) await pool.end();
});

test('1. Generic SOP versioning is immutable; old executions retain v1 while new executions use v2', async () => {
  // Create generic SOP v1 (2 steps) linked to extraction stage
  const cRes = await api('/sops', {
    method: 'POST',
    role: 'lab_supervisor',
    user: 'Sup A',
    body: {
      sop_code: 'SOP-TST-01',
      title: 'Prosedur Uji Generik',
      purpose: 'Pengujian versi imutabel',
      linked_stage_key: 'extraction',
      approver: 'Sup A',
      steps: [
        { title: 'Langkah 1 v1', instructions: 'Inkubasi awal', duration_min: 10, temperature_c: 56 },
        { title: 'Langkah 2 v1', instructions: 'Elusi akhir', checkpoint: true }
      ]
    }
  });
  assert.equal(cRes.status, 201, JSON.stringify(cRes.body));
  assert.equal(cRes.body.version.version_no, 1);

  // Stage-to-SOP suggestion returns SOP-TST-01 for extraction
  const sug = await api('/sops?stage_key=extraction');
  assert.equal(sug.status, 200);
  assert.ok(sug.body.sops.some((s) => s.sop_code === 'SOP-TST-01'));

  // Start execution #1 on v1, record deviation, and sign off
  const ex1 = await api('/sop-executions', {
    method: 'POST',
    body: {
      sop_code: 'SOP-TST-01',
      linked_sample_ids: ['SYN-SOP-0001'],
      reagent_lots: [{ name: 'Buffer X', lot: 'LOT-01' }]
    }
  });
  assert.equal(ex1.status, 201, JSON.stringify(ex1.body));
  assert.equal(ex1.body.execution.version_no, 1);
  assert.equal(ex1.body.execution.version_steps.length, 2);

  const exec1Id = ex1.body.execution.execution_id;
  const upd1 = await api(`/sop-executions/${exec1Id}`, {
    method: 'PATCH',
    body: {
      step_completions: [
        { step_no: 1, completed: true, note: 'OK' },
        { step_no: 2, completed: true, note: 'OK' }
      ],
      add_deviation: { step_no: 1, severity: 'minor', description: 'Inkubasi 12 menit bukan 10 menit' },
      sign_off: true
    }
  });
  assert.equal(upd1.status, 200);
  assert.equal(upd1.body.execution.status, 'completed');
  assert.equal(upd1.body.execution.deviations.length, 1);

  // Locked after sign-off (409)
  const lockedRes = await api(`/sop-executions/${exec1Id}`, {
    method: 'PATCH',
    body: { notes: 'Coba ubah setelah sign-off' }
  });
  assert.equal(lockedRes.status, 409);

  // Publish v2 (3 steps) with change_note and approver
  const v2Res = await api('/sops/SOP-TST-01/versions', {
    method: 'POST',
    role: 'lab_supervisor',
    body: {
      change_note: 'Tambahkan langkah verifikasi QC baru',
      approver: 'Sup A',
      steps: [
        { title: 'Langkah 1 v2', instructions: 'Cek alat' },
        { title: 'Langkah 2 v2', instructions: 'Inkubasi' },
        { title: 'Langkah 3 v2', instructions: 'Elusi & QC', checkpoint: true }
      ]
    }
  });
  assert.equal(v2Res.status, 201);
  assert.equal(v2Res.body.version.version_no, 2);

  // DB immutability trigger blocks overwriting v1 steps_jsonb
  await assert.rejects(
    pool.query("UPDATE sop_versions SET steps_jsonb = '[]'::jsonb WHERE version_no = 1"),
    /immutable/
  );

  // Old execution #1 MUST still show version_no=1 and its original 2 steps!
  const ex1After = await api(`/sop-executions/${exec1Id}`);
  assert.equal(ex1After.status, 200);
  assert.equal(ex1After.body.execution.version_no, 1);
  assert.equal(ex1After.body.execution.version_is_current, false);
  assert.equal(ex1After.body.execution.version_steps.length, 2);
  assert.equal(ex1After.body.execution.version_steps[0].title, 'Langkah 1 v1');

  // New execution #2 uses v2 (3 steps)
  const ex2 = await api('/sop-executions', {
    method: 'POST',
    body: { sop_code: 'SOP-TST-01', linked_sample_ids: ['SYN-SOP-0001'] }
  });
  assert.equal(ex2.status, 201);
  assert.equal(ex2.body.execution.version_no, 2);
  assert.equal(ex2.body.execution.version_steps.length, 3);
});

test('2. Researcher is blocked from writing SOPs/executions and sees masked sample IDs', async () => {
  const denied = await api('/sops', {
    method: 'POST',
    role: 'researcher',
    body: { sop_code: 'SOP-NOPE', title: 'Nope', steps: [{ title: 'X' }] }
  });
  assert.equal(denied.status, 403);

  const listExec = await api('/sop-executions', { role: 'researcher' });
  assert.equal(listExec.status, 200);
  const str = JSON.stringify(listExec.body);
  assert.equal(str.includes('SYN-SOP-0001'), false, 'Raw sample_id must never appear in researcher SOP executions');
  assert.ok(str.includes('RES-'), 'Masked RES-#### code should appear instead');
});

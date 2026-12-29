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

async function api(path, { method = 'GET', role = 'lab_technician', user = 'Test User', body } = {}) {
  const resp = await fetch(baseUrl + '/api/v1' + path, {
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
  // Clean reset via down(all) -> up -> down(all) -> up to verify reversibility on test DB
  try {
    await runMigrations('down', TEST_DB_URL, { all: true });
  } catch {
    // ignore if fresh DB
  }
  const up1 = await runMigrations('up', TEST_DB_URL);
  assert.ok(up1.executed.includes('001_workflow_stages'), 'UP migration must execute');
  const down1 = await runMigrations('down', TEST_DB_URL, { all: true });
  assert.ok(down1.reverted.includes('001_workflow_stages'), 'DOWN migration must revert');
  const up2 = await runMigrations('up', TEST_DB_URL);
  assert.ok(up2.executed.includes('001_workflow_stages'), 'Re-applying UP migration must succeed');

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

test('1. Admin can configure stages (add & update SLA) without code changes; non-admin is blocked', async () => {
  const denied = await api('/stages', {
    method: 'POST',
    role: 'lab_technician',
    body: { stage_key: 'culture_mgit', label: 'Kultur MGIT', sort_order: 25 }
  });
  assert.equal(denied.status, 403);

  const created = await api('/stages', {
    method: 'POST',
    role: 'admin',
    user: 'Admin Test',
    body: {
      stage_key: 'culture_mgit',
      label: 'Kultur MGIT',
      description: 'Tahap kultur opsional',
      sort_order: 25,
      stuck_threshold_days: 14,
      decision_trigger_outcomes: ['error', 'qc_fail']
    }
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.stage.stage_key, 'culture_mgit');

  const updated = await api('/stages/culture_mgit', {
    method: 'PATCH',
    role: 'admin',
    user: 'Admin Test',
    body: { is_active: false, stuck_threshold_days: 10 }
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.stage.is_active, false);
  assert.equal(updated.body.stage.stuck_threshold_days, 10);
});

test('2. Full synthetic sample journey through ALL stages including QC fail -> decision -> repeat -> completion', async () => {
  const sampleId = 'SYN-E2E-0001';
  const createRes = await api('/samples', {
    method: 'POST',
    role: 'lab_technician',
    user: 'Tech A',
    body: {
      sample_id: sampleId,
      specimen_type: 'Sputum',
      referral_code: 'RUJ-E2E-01',
      received_at: '2026-04-01T08:00:00Z',
      patient: { full_name: 'Pasien Uji E2E Satu', date_of_birth: '1991-02-03' }
    }
  });
  assert.equal(createRes.status, 201, JSON.stringify(createRes.body));
  // lab_technician must NOT see PII patient object
  assert.equal(createRes.body.sample.patient, null);

  // Stage 1: received -> decontamination
  let r = await api(`/samples/${sampleId}/outcome`, {
    method: 'POST',
    body: { outcome: 'pass', processed_at: '2026-04-01T12:00:00Z', operator: 'Tech A', notes: 'Sputum ok' }
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.sample.current_stage_key, 'decontamination');

  // Stage 2: decontamination -> xpert
  r = await api(`/samples/${sampleId}/outcome`, {
    method: 'POST',
    body: { outcome: 'pass', processed_at: '2026-04-02T10:00:00Z', operator: 'Tech A', notes: 'Split A/B/C' }
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.sample.current_stage_key, 'xpert');

  // Stage 3: xpert -> MTB NOT DETECTED still continues to extraction!
  r = await api(`/samples/${sampleId}/outcome`, {
    method: 'POST',
    body: { outcome: 'mtb_not_detected', processed_at: '2026-04-03T09:00:00Z', operator: 'Tech A', notes: 'MTB not detected, tetap lanjut' }
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.sample.current_stage_key, 'extraction');
  assert.equal(r.body.sample.mtb_status, 'not_detected');

  // Stage 4 (Attempt 1): extraction -> qc_fail triggers decision_needed!
  r = await api(`/samples/${sampleId}/outcome`, {
    method: 'POST',
    body: { outcome: 'qc_fail', processed_at: '2026-04-04T09:00:00Z', operator: 'Tech A', notes: 'DNA rendah tabung B' }
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.sample.current_stage_key, 'extraction');
  assert.equal(r.body.sample.workflow_status, 'decision_needed');

  // Invalid transition: cannot record another outcome while awaiting decision
  const blocked = await api(`/samples/${sampleId}/outcome`, {
    method: 'POST',
    body: { outcome: 'pass', processed_at: '2026-04-04T12:00:00Z' }
  });
  assert.equal(blocked.status, 409);

  // Verify sample appears in Needs-Decision Queue
  const queueRes = await api('/decisions/queue');
  assert.equal(queueRes.status, 200);
  assert.ok(queueRes.body.items.some((i) => i.sample_id === sampleId));

  // Invalid decision: empty reason must be rejected
  const badDec = await api(`/samples/${sampleId}/decisions`, {
    method: 'POST',
    role: 'lab_supervisor',
    body: { decision: 'repeat', reason: ' ' }
  });
  assert.equal(badDec.status, 400);

  // Valid human decision: REPEAT extraction using backup tube C
  const repDec = await api(`/samples/${sampleId}/decisions`, {
    method: 'POST',
    role: 'lab_supervisor',
    user: 'Supervisor B',
    body: { decision: 'repeat', reason: 'Ulang ekstraksi menggunakan tabung cadangan C' }
  });
  assert.equal(repDec.status, 201);
  assert.equal(repDec.body.sample.current_stage_key, 'extraction');
  assert.equal(repDec.body.sample.workflow_status, 'in_progress');
  assert.equal(repDec.body.next_history.attempt_no, 2);

  // Stage 4 (Attempt 2): extraction PASS -> pcr -> library_prep -> sequencing -> analysis -> completed
  const remaining = ['pcr', 'library_prep', 'sequencing', 'analysis', 'completed'];
  let ts = Date.now() + 2000;
  for (const expectedNext of remaining) {
    ts += 60_000;
    const stepRes = await api(`/samples/${sampleId}/outcome`, {
      method: 'POST',
      body: { outcome: 'pass', processed_at: new Date(ts).toISOString(), operator: 'Tech A' }
    });
    assert.equal(stepRes.status, 200, JSON.stringify(stepRes.body));
    assert.equal(stepRes.body.sample.current_stage_key, expectedNext);
  }

  // Invalid transition: cannot advance or decide after terminal completed state
  const afterComplete = await api(`/samples/${sampleId}/outcome`, {
    method: 'POST',
    body: { outcome: 'pass', processed_at: new Date(ts + 60_000).toISOString() }
  });
  assert.equal(afterComplete.status, 409);

  // Check full timeline, history, decisions, and audit trail
  const tl = await api(`/samples/${sampleId}/timeline`, { role: 'clinical_officer' });
  assert.equal(tl.status, 200);
  assert.equal(tl.body.sample.workflow_status, 'completed');
  assert.equal(tl.body.sample.patient.full_name, 'Pasien Uji E2E Satu');
  assert.equal(tl.body.decisions.length, 1);
  assert.equal(tl.body.decisions[0].decision, 'repeat');
  assert.ok(tl.body.history.filter((h) => h.stage_key === 'extraction').length === 2);
  assert.ok(tl.body.audit.length >= 9);
});

test('3. Invalid transitions: processed_at < received_at, continue without decision_needed, and terminal stop', async () => {
  const sid = 'SYN-INV-0001';
  await api('/samples', {
    method: 'POST',
    body: { sample_id: sid, received_at: '2026-04-10T10:00:00Z', patient: { full_name: 'Pasien Uji Inv' } }
  });

  // processed_at before received_at -> 400
  const early = await api(`/samples/${sid}/outcome`, {
    method: 'POST',
    body: { outcome: 'pass', processed_at: '2026-04-09T10:00:00Z' }
  });
  assert.equal(early.status, 400);

  // continue decision when not decision_needed -> 409
  const badCont = await api(`/samples/${sid}/decisions`, {
    method: 'POST',
    body: { decision: 'continue', reason: 'Coba lanjut tanpa gate' }
  });
  assert.equal(badCont.status, 409);

  // Explicit STOP decision on in_progress sample -> allowed!
  const stopRes = await api(`/samples/${sid}/decisions`, {
    method: 'POST',
    body: { decision: 'stop', reason: 'Sampel rusak saat pengiriman' }
  });
  assert.equal(stopRes.status, 201);
  assert.equal(stopRes.body.sample.workflow_status, 'stopped');

  // Cannot decide again once stopped -> 409
  const stopAgain = await api(`/samples/${sid}/decisions`, {
    method: 'POST',
    body: { decision: 'stop', reason: 'Stop kedua' }
  });
  assert.equal(stopAgain.status, 409);
});

test('4. TAT & stuck-sample flagging + Researcher server-side masking & append-only audit enforcement', async () => {
  const stuckId = 'SYN-STK-0001';
  const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
  await api('/samples', {
    method: 'POST',
    body: {
      sample_id: stuckId,
      received_at: tenDaysAgo,
      patient: { full_name: 'Pasien Rahasia Sintetis' }
    }
  });

  // TAT summary flags stuck sample (> 2d threshold for received)
  const tatRes = await api('/tat/summary', { role: 'lab_supervisor' });
  assert.equal(tatRes.status, 200);
  assert.ok(tatRes.body.stuck_samples.some((s) => s.sample_id === stuckId));

  // Researcher sees RES-#### code, zero raw sample_id, and zero patient PII
  const boardRes = await api('/board', { role: 'researcher' });
  assert.equal(boardRes.status, 200);
  const serializedBoard = JSON.stringify(boardRes.body);
  assert.equal(serializedBoard.includes(stuckId), false, 'Raw sample_id must never appear in researcher board response');
  assert.equal(serializedBoard.includes('Pasien Rahasia Sintetis'), false, 'Patient PII must never appear in researcher board response');

  // Researcher timeline lookup by RES-#### must also mask audit before_json/after_json
  const resCode = boardRes.body.columns
    .flatMap((c) => c.samples)
    .find((s) => s.current_stage_key === 'received' && s.tat.is_stuck).sample_id;
  assert.match(resCode, /^RES-\d{4}$/);
  const tlRes = await api(`/samples/${resCode}/timeline`, { role: 'researcher' });
  assert.equal(tlRes.status, 200);
  const serializedTl = JSON.stringify(tlRes.body);
  assert.equal(serializedTl.includes(stuckId), false, 'Raw sample_id must never leak in researcher timeline or audit JSON');
  assert.equal(serializedTl.includes('Pasien Rahasia Sintetis'), false, 'Patient PII must never leak in researcher timeline');

  // Researcher cannot write
  const deniedWrite = await api('/samples', {
    method: 'POST',
    role: 'researcher',
    body: { sample_id: 'SYN-NOPE-01' }
  });
  assert.equal(deniedWrite.status, 403);

  // Append-only audit_events DB trigger blocks UPDATE and DELETE
  await assert.rejects(
    pool.query("UPDATE audit_events SET action = 'TAMPERED' WHERE event_id = (SELECT MIN(event_id) FROM audit_events)"),
    /append-only/
  );
  await assert.rejects(
    pool.query('DELETE FROM audit_events WHERE event_id = (SELECT MIN(event_id) FROM audit_events)'),
    /append-only/
  );
});

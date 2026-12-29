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

async function api(path, { method = 'GET', role = 'lab_technician', user = 'QC Test', body } = {}) {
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
  await runMigrations('up', TEST_DB_URL);
  const down003 = await runMigrations('down', TEST_DB_URL, { all: true });
  assert.ok(down003.reverted.includes('003_qc_and_controls'), '003 DOWN must revert cleanly');
  const up003 = await runMigrations('up', TEST_DB_URL);
  assert.ok(up003.executed.includes('003_qc_and_controls'), '003 UP must re-apply cleanly');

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

test('1. Changing QC rules in DB alters PASS/WARN/FAIL outcomes without code changes; non-admin blocked', async () => {
  const rulesRes = await api('/qc/rules?procedure_key=extraction');
  assert.equal(rulesRes.status, 200);
  const dnaRule = rulesRes.body.rules.find((r) => r.metric_key === 'dna_conc_ng_ul');
  assert.ok(dnaRule && dnaRule.is_placeholder === true, 'Seeded rule must be labeled placeholder');

  // Under placeholder rule (pass_min=2.0), 4.0 ng/uL -> PASS
  const p1 = await api('/qc/preview', {
    method: 'POST',
    body: { procedure_key: 'extraction', metrics: { dna_conc_ng_ul: 4.0, a260_280: 1.85 } }
  });
  assert.equal(p1.status, 200);
  assert.equal(p1.body.status, 'PASS');

  // Non-admin cannot change rule (403)
  const denied = await api(`/qc/rules/${dnaRule.rule_id}`, {
    method: 'PATCH',
    role: 'lab_technician',
    body: { pass_min: 10.0, warn_min: 5.0 }
  });
  assert.equal(denied.status, 403);

  // Admin raises threshold to pass_min=10.0, warn_min=5.0, clears placeholder flag
  const upd = await api(`/qc/rules/${dnaRule.rule_id}`, {
    method: 'PATCH',
    role: 'admin',
    user: 'Admin QC',
    body: { pass_min: 10.0, warn_min: 5.0, is_placeholder: false }
  });
  assert.equal(upd.status, 200);
  assert.equal(upd.body.rule.is_placeholder, false);

  // Same 4.0 ng/uL now evaluates to FAIL without any code change!
  const p2 = await api('/qc/preview', {
    method: 'POST',
    body: { procedure_key: 'extraction', metrics: { dna_conc_ng_ul: 4.0, a260_280: 1.85 } }
  });
  assert.equal(p2.status, 200);
  assert.equal(p2.body.status, 'FAIL');
  assert.ok(p2.body.reasons.length >= 1);

  // 7.0 ng/uL now evaluates to WARN
  const p3 = await api('/qc/preview', {
    method: 'POST',
    body: { procedure_key: 'extraction', metrics: { dna_conc_ng_ul: 7.0, a260_280: 1.85 } }
  });
  assert.equal(p3.status, 200);
  assert.equal(p3.body.status, 'WARN');
});

test('2. Failing QC evaluation feeds Phase 2 decision gate and masks sample IDs for researcher', async () => {
  const sid = 'SYN-QCG-0001';
  await api('/samples', {
    method: 'POST',
    body: { sample_id: sid, initial_stage_key: 'extraction', patient: { full_name: 'Pasien QC Gate' } }
  });

  // Record failing extraction QC -> must trigger decision_needed in Phase 2 queue
  const evalRes = await api('/qc/evaluations', {
    method: 'POST',
    body: {
      sample_id: sid,
      procedure_key: 'extraction',
      metrics: { dna_conc_ng_ul: 0.4, a260_280: 1.2 },
      notes: 'Gagal QC ekstraksi',
      feed_decision_gate: true
    }
  });
  assert.equal(evalRes.status, 201, JSON.stringify(evalRes.body));
  assert.equal(evalRes.body.evaluation.status, 'FAIL');
  assert.equal(evalRes.body.evaluation.triggered_decision_gate, true);

  // Verify sample is now in Phase 2 Needs-Decision Queue
  const qRes = await api('/decisions/queue');
  assert.equal(qRes.status, 200);
  assert.ok(qRes.body.items.some((i) => i.sample_id === sid && i.workflow_status === 'decision_needed'));

  // Researcher view of QC evaluations must mask raw sample_id
  const resEvals = await api('/qc/evaluations', { role: 'researcher' });
  assert.equal(resEvals.status, 200);
  const serialized = JSON.stringify(resEvals.body);
  assert.equal(serialized.includes(sid), false, 'Raw sample_id must never appear in researcher QC evaluations');
});

test('3. Control samples: passing controls pass batch; failed NTC flags entire batch and writes audit log', async () => {
  const bRes = await api('/qc/batches', {
    method: 'POST',
    body: { batch_code: 'QC-TST-PCR-01', procedure_key: 'pcr', notes: 'Batch uji kontrol' }
  });
  assert.equal(bRes.status, 201);
  assert.equal(bRes.body.batch.batch_status, 'open');

  // Positive control PASS -> batch becomes passed
  const c1 = await api('/qc/batches/QC-TST-PCR-01/controls', {
    method: 'POST',
    body: { control_code: 'POS-01', control_type: 'positive', status: 'PASS', expected_outcome: 'Band positive' }
  });
  assert.equal(c1.status, 201);
  assert.equal(c1.body.batch.batch_status, 'passed');

  // NTC control FAIL -> flags ENTIRE batch as flagged_control_fail
  const c2 = await api('/qc/batches/QC-TST-PCR-01/controls', {
    method: 'POST',
    body: {
      control_code: 'NTC-01',
      control_type: 'ntc',
      status: 'FAIL',
      reasons: ['Kontaminasi amplikon pada NTC']
    }
  });
  assert.equal(c2.status, 201);
  assert.equal(c2.body.batch.batch_status, 'flagged_control_fail');
  assert.ok(c2.body.batch.control_flag_reason.includes('NTC-01'));

  // Audit log records QC_BATCH_FLAGGED
  const auditRes = await api('/audit?limit=20');
  assert.ok(auditRes.body.events.some((e) => e.action === 'QC_BATCH_FLAGGED' && e.entity_id === 'QC-TST-PCR-01'));
});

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

function dateOffsetIso(daysFromToday) {
  return new Date(Date.now() + daysFromToday * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

async function api(urlPath, { method = 'GET', role = 'lab_technician', user = 'Phase9 Tester', body } = {}) {
  const resp = await fetch(baseUrl + '/api/v1' + urlPath, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'x-lims-role': role,
      'x-lims-user': user
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await resp.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: resp.status, body: json, text, headers: resp.headers };
}

test.before(async () => {
  await runMigrations('up', TEST_DB_URL);
  const downAll = await runMigrations('down', TEST_DB_URL, { all: true });
  assert.ok(downAll.reverted.includes('008_dashboard_search_notifications'), '008 DOWN must revert cleanly');
  const upAll = await runMigrations('up', TEST_DB_URL);
  assert.ok(upAll.executed.includes('008_dashboard_search_notifications'), '008 UP must re-apply cleanly');

  pool = createPool(TEST_DB_URL);
  const app = createApp(pool);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;

  // Seed 3 synthetic samples with distinct stages, 1 decision_needed, 1 QC FAIL, 1 near-full box, 1 expired reagent, 1 overdue instrument
  await api('/samples', {
    method: 'POST',
    role: 'admin',
    body: {
      sample_id: 'SYN-P9-0001',
      referral_code: 'RUJ-P9-A',
      patient: { full_name: 'Pasien Rahasia Sembilan Satu', sex: 'F' }
    }
  });
  await api('/samples', {
    method: 'POST',
    role: 'admin',
    body: {
      sample_id: 'SYN-P9-0002',
      referral_code: 'RUJ-P9-B',
      patient: { full_name: 'Pasien Rahasia Sembilan Dua', sex: 'M' }
    }
  });
  await api('/samples', {
    method: 'POST',
    role: 'admin',
    body: {
      sample_id: 'SYN-P9-0003',
      referral_code: 'RUJ-P9-C',
      patient: { full_name: 'Pasien Rahasia Sembilan Tiga', sex: 'F' }
    }
  });

  // Trigger decision_needed on SYN-P9-0002
  await api('/samples/SYN-P9-0002/outcome', {
    method: 'POST',
    body: { outcome: 'error', notes: 'Error uji notifikasi' }
  });

  // Record 1 PASS and 1 FAIL QC evaluation -> 50.0% failure rate
  await api('/qc/evaluations', {
    method: 'POST',
    body: {
      sample_id: 'SYN-P9-0001',
      procedure_key: 'extraction',
      metrics: { dna_conc_ng_ul: 12.0, a260_280: 1.85, a260_230: 2.0 },
      feed_decision_gate: false
    }
  });
  await api('/qc/evaluations', {
    method: 'POST',
    body: {
      sample_id: 'SYN-P9-0003',
      procedure_key: 'extraction',
      metrics: { dna_conc_ng_ul: 0.2, a260_280: 1.2, a260_230: 0.9 },
      feed_decision_gate: false
    }
  });

  // Create a tiny 1x2 box and fill 2/2 slots (100% >= 80% -> near_full_box notification)
  const hier = await api('/storage/hierarchy');
  const shelfId = hier.body.freezers[0].shelves[0].shelf_id;
  await api('/storage/boxes', {
    method: 'POST',
    role: 'admin',
    body: { shelf_id: shelfId, box_code: 'BOX-P9-TINY', label: 'Kotak Uji Penuh', rows_count: 1, cols_count: 2 }
  });
  await api('/items', {
    method: 'POST',
    body: { sample_id: 'SYN-P9-0001', item_type: 'sputum', volume_ul: 1000, box_code: 'BOX-P9-TINY', grid_position: 'A1' }
  });
  await api('/items', {
    method: 'POST',
    body: { sample_id: 'SYN-P9-0002', item_type: 'sputum', volume_ul: 1000, box_code: 'BOX-P9-TINY', grid_position: 'A2' }
  });

  // Create 1 expired reagent and 1 overdue equipment
  await api('/inventory/reagents', {
    method: 'POST',
    role: 'lab_supervisor',
    body: {
      reagent_code: 'REG-P9-EXP',
      name: 'Reagen Uji Kedaluwarsa',
      lot_number: 'LOT-P9-1',
      expiry_date: dateOffsetIso(-5),
      quantity: 10,
      min_stock: 2
    }
  });
  await api('/equipment', {
    method: 'POST',
    role: 'lab_supervisor',
    body: {
      equipment_code: 'EQ-P9-OVR',
      name: 'Alat Uji Terlambat Kalibrasi',
      next_calibration_date: dateOffsetIso(-12)
    }
  });
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (pool) await pool.end();
});

test('1. Dashboard summary matches underlying PostgreSQL counts and in-app notifications cover all categories with masking & ack', async () => {
  const dash = await api('/dashboard/summary', { role: 'lab_supervisor' });
  assert.equal(dash.status, 200, JSON.stringify(dash.body));

  // Direct SQL verification for consistency
  const dbCount = await pool.query('SELECT COUNT(*)::int AS c FROM samples');
  const dbDec = await pool.query("SELECT COUNT(*)::int AS c FROM samples WHERE workflow_status = 'decision_needed'");
  const stageSum = dash.body.samples_per_stage.reduce((acc, s) => acc + s.sample_count, 0);

  assert.equal(dash.body.totals.total_samples, dbCount.rows[0].c);
  assert.equal(stageSum, dbCount.rows[0].c, 'Sum of samples_per_stage must equal total_samples');
  assert.equal(dash.body.totals.decision_queue_count, dbDec.rows[0].c);
  assert.equal(dash.body.qc.total_evaluations, 2);
  assert.equal(dash.body.qc.fail_count, 1);
  assert.equal(dash.body.qc.failure_rate_pct, 50);
  assert.ok(dash.body.freezer_capacity.near_full_boxes.some((b) => b.box_code === 'BOX-P9-TINY' && b.occupancy_pct === 100));
  assert.equal(dash.body.inventory_and_equipment.expired_reagents, 1);
  assert.equal(dash.body.inventory_and_equipment.calibration_overdue_equipment, 1);

  // Notifications for researcher must mask SYN-P9-* into RES-*
  const notifRes = await api('/notifications', { role: 'researcher', user: 'Peneliti Uji' });
  assert.equal(notifRes.status, 200);
  const categories = new Set(notifRes.body.items.map((i) => i.category));
  assert.ok(categories.has('decision_needed'));
  assert.ok(categories.has('near_full_box'));
  assert.ok(categories.has('reagent_warning'));
  assert.ok(categories.has('equipment_warning'));
  assert.equal(JSON.stringify(notifRes.body).includes('SYN-P9-'), false, 'Researcher notifications must never expose raw sample IDs');

  // Acknowledge one notification and confirm unread_count drops by 1
  const firstKey = notifRes.body.items[0].notif_key;
  const beforeUnread = notifRes.body.unread_count;
  const ackRes = await api('/notifications/ack', {
    method: 'POST',
    role: 'researcher',
    user: 'Peneliti Uji',
    body: { notif_key: firstKey }
  });
  assert.equal(ackRes.status, 200);
  const afterNotif = await api('/notifications', { role: 'researcher', user: 'Peneliti Uji' });
  assert.equal(afterNotif.body.unread_count, beforeUnread - 1);
});

test('2. Master search, saved views, column chooser, and CSV/Excel exports enforce strict UU PDP role masking and audit logging', async () => {
  // Admin sees patient_name and can search by patient name
  const adminSearch = await api('/master/samples?q=Sembilan+Satu', { role: 'admin' });
  assert.equal(adminSearch.status, 200);
  assert.equal(adminSearch.body.total, 1);
  assert.equal(adminSearch.body.rows[0].sample_id, 'SYN-P9-0001');
  assert.equal(adminSearch.body.rows[0].patient_name, 'Pasien Rahasia Sembilan Satu');

  // Researcher CANNOT search by patient name (0 results, preventing PII oracle)
  const resPiiSearch = await api('/master/samples?q=Sembilan+Satu', { role: 'researcher' });
  assert.equal(resPiiSearch.status, 200);
  assert.equal(resPiiSearch.body.total, 0);

  // Researcher master list masks sample_id and strips patient_name & referral_code
  const resAll = await api('/master/samples', { role: 'researcher' });
  assert.equal(resAll.status, 200);
  assert.equal(resAll.body.total, 3);
  assert.ok(resAll.body.rows.every((r) => /^RES-\d+/.test(r.sample_id)));
  assert.equal(resAll.body.rows.some((r) => r.patient_name !== undefined), false);
  assert.equal(resAll.body.rows.some((r) => r.referral_code !== undefined), false);

  // Saved views CRUD
  const svCreate = await api('/master/views', {
    method: 'POST',
    role: 'lab_technician',
    user: 'Petugas Uji',
    body: {
      name: 'Sampel QC Gagal',
      filters: { qc_status: 'FAIL' },
      columns: ['sample_id', 'current_stage_label', 'latest_qc_status']
    }
  });
  assert.equal(svCreate.status, 201);
  const svList = await api('/master/views', { role: 'lab_technician', user: 'Petugas Uji' });
  assert.ok(svList.body.views.some((v) => v.name === 'Sampel QC Gagal'));

  // Researcher CSV export even when explicitly requesting patient_name & referral_code MUST strip them and mask IDs
  const csvExp = await api('/master/export?format=csv&columns=sample_id,patient_name,referral_code,workflow_status', {
    role: 'researcher',
    user: 'Peneliti Ekspor'
  });
  assert.equal(csvExp.status, 200);
  assert.ok(csvExp.text.includes('ID Sampel,Status Workflow'));
  assert.equal(csvExp.text.includes('Nama Pasien'), false);
  assert.equal(csvExp.text.includes('Pasien Rahasia'), false);
  assert.equal(csvExp.text.includes('SYN-P9-'), false);
  assert.equal(csvExp.text.includes('RUJ-P9-'), false);
  assert.ok(csvExp.text.includes('RES-'));

  // Admin Excel (.xls SpreadsheetML) export includes Nama Pasien when requested
  const xlsExp = await api('/master/export?format=excel&columns=sample_id,patient_name,latest_qc_status', {
    role: 'admin',
    user: 'Admin Ekspor'
  });
  assert.equal(xlsExp.status, 200);
  assert.ok(xlsExp.headers.get('content-type').includes('application/vnd.ms-excel'));
  assert.ok(xlsExp.text.includes('<Workbook'));
  assert.ok(xlsExp.text.includes('Pasien Rahasia Sembilan Satu'));

  // Verify MASTER_EXPORT audit entries were written
  const auditRes = await api('/audit?limit=20', { role: 'admin' });
  const exportEvents = auditRes.body.events.filter((e) => e.action === 'MASTER_EXPORT');
  assert.ok(exportEvents.length >= 2, 'Expected at least 2 MASTER_EXPORT audit events');
});

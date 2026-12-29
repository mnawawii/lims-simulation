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
let seededBatchId = 'BATCH-INV-TST-01';
let seededSopExecId;

function dateOffsetIso(daysFromToday) {
  return new Date(Date.now() + daysFromToday * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

async function api(urlPath, { method = 'GET', role = 'lab_technician', user = 'Inv Test', body } = {}) {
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
  assert.ok(downAll.reverted.includes('007_inventory_and_equipment'), '007 DOWN must revert cleanly');
  const upAll = await runMigrations('up', TEST_DB_URL);
  assert.ok(upAll.executed.includes('007_inventory_and_equipment'), '007 UP must re-apply cleanly');

  pool = createPool(TEST_DB_URL);
  const app = createApp(pool);
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;

  // Seed a sequencing batch and SOP execution to verify linked usage tracking
  const bRes = await api('/batches', {
    method: 'POST',
    role: 'lab_technician',
    body: {
      batch_id: seededBatchId,
      platform_key: 'illumina',
      assay: 'wgs',
      plate_type: '96_well_plate',
      kit_name: 'Synthetic Test Kit',
      reagent_lot: 'LOT-TST-01'
    }
  });
  assert.equal(bRes.status, 201, JSON.stringify(bRes.body));

  const sRes = await api('/sops', {
    method: 'POST',
    role: 'lab_supervisor',
    body: {
      sop_code: 'SOP-INV-01',
      title: 'SOP Uji Inventaris',
      purpose: 'Uji tautan pemakaian reagen',
      steps: [{ title: 'Langkah 1', instructions: 'Gunakan reagen' }]
    }
  });
  assert.equal(sRes.status, 201, JSON.stringify(sRes.body));

  const eRes = await api('/sop-executions', {
    method: 'POST',
    role: 'lab_technician',
    body: { sop_id: sRes.body.sop.sop_id }
  });
  assert.equal(eRes.status, 201, JSON.stringify(eRes.body));
  seededSopExecId = eRes.body.execution.execution_id;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (pool) await pool.end();
});

test('1. Reagent stock decrements via linked usage, blocks negative stock, and fires EXPIRED_REAGENT & LOW_STOCK warnings', async () => {
  // Create healthy reagent (qty 12, min_stock 5)
  const r1 = await api('/inventory/reagents', {
    method: 'POST',
    role: 'lab_supervisor',
    body: {
      reagent_code: 'REG-TST-01',
      name: 'Kit Ekstraksi Uji',
      category: 'kit',
      lot_number: 'LOT-OK-01',
      expiry_date: dateOffsetIso(90),
      quantity: 12,
      unit: 'rxn',
      min_stock: 5,
      storage_location: 'Kulkas 4C'
    }
  });
  assert.equal(r1.status, 201, JSON.stringify(r1.body));
  assert.equal(r1.body.reagent.warnings.length, 0);

  // Use 8 rxn linked to batch & SOP execution -> remaining 4 <= min_stock 5 -> LOW_STOCK warning
  const u1 = await api('/inventory/reagents/REG-TST-01/use', {
    method: 'POST',
    role: 'lab_technician',
    body: {
      quantity_used: 8,
      linked_batch_id: seededBatchId,
      linked_sop_execution_id: seededSopExecId,
      notes: 'Dipakai untuk batch uji'
    }
  });
  assert.equal(u1.status, 201, JSON.stringify(u1.body));
  assert.equal(u1.body.reagent.quantity, 4);
  assert.equal(u1.body.usage.quantity_before, 12);
  assert.equal(u1.body.usage.quantity_after, 4);
  assert.equal(u1.body.usage.linked_batch_id, seededBatchId);
  assert.equal(Number(u1.body.usage.linked_sop_execution_id), Number(seededSopExecId));
  assert.ok(u1.body.warnings.some((w) => w.code === 'LOW_STOCK'), 'Expected LOW_STOCK warning');

  // Attempt to use 5 rxn when only 4 remain -> 400 negative stock blocked
  const uNeg = await api('/inventory/reagents/REG-TST-01/use', {
    method: 'POST',
    role: 'lab_technician',
    body: { quantity_used: 5 }
  });
  assert.equal(uNeg.status, 400, JSON.stringify(uNeg.body));

  // Create expired reagent and use 1 rxn -> EXPIRED_REAGENT warning fires & is persisted
  const rExp = await api('/inventory/reagents', {
    method: 'POST',
    role: 'lab_supervisor',
    body: {
      reagent_code: 'REG-TST-EXP',
      name: 'Master Mix Kedaluwarsa Uji',
      category: 'reagent',
      lot_number: 'LOT-OLD-99',
      expiry_date: dateOffsetIso(-15),
      quantity: 10,
      unit: 'rxn',
      min_stock: 2
    }
  });
  assert.equal(rExp.status, 201);
  assert.ok(rExp.body.reagent.warnings.some((w) => w.code === 'EXPIRED_REAGENT'));

  const uExp = await api('/inventory/reagents/REG-TST-EXP/use', {
    method: 'POST',
    role: 'lab_technician',
    body: { quantity_used: 1, notes: 'Uji peringatan kedaluwarsa' }
  });
  assert.equal(uExp.status, 201);
  assert.ok(uExp.body.warnings.some((w) => w.code === 'EXPIRED_REAGENT'));
  assert.ok(uExp.body.usage.warning_flags.includes('EXPIRED_REAGENT'));
});

test('2. Overdue equipment triggers CALIBRATION_OVERDUE warning on use, calibration clears it, and audit + RBAC are enforced', async () => {
  // Create equipment with overdue calibration
  const eq1 = await api('/equipment', {
    method: 'POST',
    role: 'lab_supervisor',
    body: {
      equipment_code: 'EQ-TST-01',
      name: 'PCR Cycler Uji',
      equipment_type: 'pcr_cycler',
      serial_number: 'SN-TST-01',
      location: 'Ruang PCR',
      last_calibration_date: dateOffsetIso(-400),
      next_calibration_date: dateOffsetIso(-10),
      calibration_interval_days: 365
    }
  });
  assert.equal(eq1.status, 201, JSON.stringify(eq1.body));
  assert.ok(eq1.body.equipment.warnings.some((w) => w.code === 'CALIBRATION_OVERDUE'));

  // Using overdue equipment fires CALIBRATION_OVERDUE warning
  const useEq = await api('/equipment/EQ-TST-01/log', {
    method: 'POST',
    role: 'lab_technician',
    body: {
      log_type: 'usage',
      linked_batch_id: seededBatchId,
      notes: 'Uji peringatan kalibrasi terlambat'
    }
  });
  assert.equal(useEq.status, 201, JSON.stringify(useEq.body));
  assert.ok(useEq.body.warnings.some((w) => w.code === 'CALIBRATION_OVERDUE'));
  assert.ok(useEq.body.log.warning_flags.includes('CALIBRATION_OVERDUE'));

  // Consolidated warnings endpoint reflects expired reagent, low stock, and overdue calibration
  const warnRes = await api('/inventory/warnings', { role: 'researcher' });
  assert.equal(warnRes.status, 200);
  assert.ok(warnRes.body.summary.expired_reagents >= 1);
  assert.ok(warnRes.body.summary.low_stock_reagents >= 1);
  assert.ok(warnRes.body.summary.calibration_overdue_equipment >= 1);

  // Record calibration -> updates next_calibration_date and clears CALIBRATION_OVERDUE
  const calRes = await api('/equipment/EQ-TST-01/log', {
    method: 'POST',
    role: 'lab_supervisor',
    body: {
      log_type: 'calibration',
      notes: 'Kalibrasi tahunan selesai'
    }
  });
  assert.equal(calRes.status, 201, JSON.stringify(calRes.body));
  assert.equal(calRes.body.equipment.warnings.some((w) => w.code === 'CALIBRATION_OVERDUE'), false);

  // Researcher cannot create/use reagents or log equipment events (403)
  const rBlock1 = await api('/inventory/reagents', {
    method: 'POST',
    role: 'researcher',
    body: { reagent_code: 'REG-DENY', name: 'X', lot_number: 'L', expiry_date: dateOffsetIso(30), quantity: 1 }
  });
  assert.equal(rBlock1.status, 403);

  const rBlock2 = await api('/inventory/reagents/REG-TST-01/use', {
    method: 'POST',
    role: 'researcher',
    body: { quantity_used: 1 }
  });
  assert.equal(rBlock2.status, 403);

  const rBlock3 = await api('/equipment/EQ-TST-01/log', {
    method: 'POST',
    role: 'researcher',
    body: { log_type: 'usage' }
  });
  assert.equal(rBlock3.status, 403);

  // Verify audit trail coverage for inventory & equipment actions
  const auditRes = await api('/audit?limit=50', { role: 'admin' });
  assert.equal(auditRes.status, 200);
  const actions = new Set(auditRes.body.events.map((e) => e.action));
  for (const required of ['REAGENT_CREATE', 'REAGENT_USE', 'EQUIPMENT_CREATE', 'EQUIPMENT_USAGE', 'EQUIPMENT_CALIBRATION']) {
    assert.ok(actions.has(required), `Missing audit event: ${required}`);
  }
});

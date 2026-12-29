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

async function api(path, { method = 'GET', role = 'lab_technician', user = 'Lab Test', body, raw = false } = {}) {
  const resp = await fetch(baseUrl + '/api/v1' + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      'x-lims-role': role,
      'x-lims-user': user
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  if (raw) {
    const buf = Buffer.from(await resp.arrayBuffer());
    return { status: resp.status, contentType: resp.headers.get('content-type'), buffer: buf };
  }
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, body: json };
}

test.before(async () => {
  // Ensure 001 + 002 are applied, then test 002 down -> up cleanly
  await runMigrations('up', TEST_DB_URL);
  const downAll = await runMigrations('down', TEST_DB_URL, { all: true });
  assert.ok(downAll.reverted.includes('002_lineage_and_storage'), '002 DOWN must revert cleanly');
  const upAll = await runMigrations('up', TEST_DB_URL);
  assert.ok(upAll.executed.includes('002_lineage_and_storage'), '002 UP must re-apply cleanly');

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

test('1. Bidirectional parent-child lineage: sputum -> A/B/C -> DNA -> PCR -> library', async () => {
  const sid = 'SYN-LIN-0001';
  const createS = await api('/samples', {
    method: 'POST',
    body: {
      sample_id: sid,
      specimen_type: 'Sputum',
      patient: { full_name: 'Pasien Rahasia Lineage Satu' }
    }
  });
  assert.equal(createS.status, 201, JSON.stringify(createS.body));

  // Root sputum
  const spt = await api('/items', {
    method: 'POST',
    body: { sample_id: sid, item_type: 'sputum', volume_ul: 3000, box_code: 'BOX-SPT-001' }
  });
  assert.equal(spt.status, 201);

  // Split into 3 screw tubes A, B, C
  const split = await api(`/items/${spt.body.item.item_id}/split-abc`, {
    method: 'POST',
    body: { box_code: 'BOX-DEC-001', volume_ul: 500 }
  });
  assert.equal(split.status, 201, JSON.stringify(split.body));
  assert.equal(split.body.tubes.length, 3);
  const tubeB = split.body.tubes.find((t) => t.item_type === 'tube_b');

  // DNA extract from Tube B
  const dna = await api('/items', {
    method: 'POST',
    body: { sample_id: sid, parent_item_id: tubeB.item_id, item_type: 'dna_extract', volume_ul: 100, box_code: 'BOX-DNA-001' }
  });
  assert.equal(dna.status, 201);

  // PCR product from DNA
  const pcr = await api('/items', {
    method: 'POST',
    body: { sample_id: sid, parent_item_id: dna.body.item.item_id, item_type: 'pcr_product', volume_ul: 50, box_code: 'BOX-LIB-001' }
  });
  assert.equal(pcr.status, 201);

  // Library from PCR
  const lib = await api('/items', {
    method: 'POST',
    body: { sample_id: sid, parent_item_id: pcr.body.item.item_id, item_type: 'library', volume_ul: 30, box_code: 'BOX-LIB-001' }
  });
  assert.equal(lib.status, 201);

  // Backward trace from Library -> must reach root Sputum (sputum -> tube_b -> dna -> pcr)
  const backTrace = await api(`/items/${lib.body.item.item_code}/lineage`);
  assert.equal(backTrace.status, 200);
  assert.deepEqual(
    backTrace.body.ancestors.map((a) => a.item_type),
    ['sputum', 'tube_b', 'dna_extract', 'pcr_product']
  );

  // Forward trace from Sputum -> must include all 6 derivatives (A, B, C, DNA, PCR, Library)
  const fwdTrace = await api(`/items/${spt.body.item.item_code}/lineage`);
  assert.equal(fwdTrace.status, 200);
  assert.equal(fwdTrace.body.descendants.length, 6);

  // Full sample lineage tree
  const treeRes = await api(`/samples/${sid}/lineage`);
  assert.equal(treeRes.status, 200);
  assert.equal(treeRes.body.total_items, 7);
  assert.equal(treeRes.body.tree.length, 1);
  assert.equal(treeRes.body.tree[0].children.length, 3);
});

test('2. Storage physical consistency: 1 item/slot, full box blocked, non-negative volume, freeze-thaw & event log', async () => {
  // Create configurable custom freezer -> shelf -> 2x2 tiny box (capacity 4)
  const fRes = await api('/storage/freezers', {
    method: 'POST',
    body: { freezer_code: 'FRZ-TST-01', name: 'Freezer Uji', temperature_c: -80, location: 'Lab Uji' }
  });
  assert.equal(fRes.status, 201);

  const shRes = await api('/storage/shelves', {
    method: 'POST',
    body: { freezer_id: fRes.body.freezer.freezer_id, shelf_code: 'S1', label: 'Rak Uji 1' }
  });
  assert.equal(shRes.status, 201);

  const bRes = await api('/storage/boxes', {
    method: 'POST',
    body: { shelf_id: shRes.body.shelf.shelf_id, box_code: 'BOX-TINY-01', label: 'Kotak 2x2', rows_count: 2, cols_count: 2 }
  });
  assert.equal(bRes.status, 201);

  const sid = 'SYN-STO-0001';
  await api('/samples', { method: 'POST', body: { sample_id: sid, patient: { full_name: 'Pasien Storage Uji' } } });

  // Negative volume rejected (400)
  const negVol = await api('/items', {
    method: 'POST',
    body: { sample_id: sid, item_type: 'dna_extract', volume_ul: -5, box_code: 'BOX-TINY-01', grid_position: 'A1' }
  });
  assert.equal(negVol.status, 400);

  // Place item 1 at A1
  const i1 = await api('/items', {
    method: 'POST',
    body: { sample_id: sid, item_type: 'dna_extract', volume_ul: 100, box_code: 'BOX-TINY-01', grid_position: 'A1' }
  });
  assert.equal(i1.status, 201);

  // Double-booking A1 rejected (409)
  const dupSlot = await api('/items', {
    method: 'POST',
    body: { sample_id: sid, item_type: 'dna_extract', volume_ul: 100, box_code: 'BOX-TINY-01', grid_position: 'A1' }
  });
  assert.equal(dupSlot.status, 409);

  // Fill remaining 3 slots (A2, B1, B2)
  for (let n = 0; n < 3; n++) {
    const r = await api('/items', {
      method: 'POST',
      body: { sample_id: sid, item_type: 'dna_extract', volume_ul: 50, box_code: 'BOX-TINY-01' }
    });
    assert.equal(r.status, 201);
  }

  // 5th item into full 2x2 box rejected (409)
  const fullBox = await api('/items', {
    method: 'POST',
    body: { sample_id: sid, item_type: 'dna_extract', volume_ul: 50, box_code: 'BOX-TINY-01' }
  });
  assert.equal(fullBox.status, 409);

  // Check-out item 1, reject return with volume_used > 100, then valid return (volume 100->60, ft 0->1)
  const co = await api(`/items/${i1.body.item.item_code}/checkout`, {
    method: 'POST',
    body: { reason: 'PCR uji' }
  });
  assert.equal(co.status, 200);
  assert.equal(co.body.item.status, 'checked_out');

  const overUse = await api(`/items/${i1.body.item.item_code}/return`, {
    method: 'POST',
    body: { volume_used_ul: 150 }
  });
  assert.equal(overUse.status, 400);

  const ret = await api(`/items/${i1.body.item.item_code}/return`, {
    method: 'POST',
    body: { volume_used_ul: 40, increment_freeze_thaw: true, reason: 'Kembali setelah PCR' }
  });
  assert.equal(ret.status, 200);
  assert.equal(ret.body.item.volume_ul, 60);
  assert.equal(ret.body.item.freeze_thaw_count, 1);
  assert.equal(ret.body.item.status, 'stored');

  // Verify storage_events logged check_in, check_out, return
  const lin = await api(`/items/${i1.body.item.item_code}/lineage`);
  const evTypes = lin.body.storage_events.map((e) => e.event_type);
  assert.ok(evTypes.includes('check_in'));
  assert.ok(evTypes.includes('check_out'));
  assert.ok(evTypes.includes('return'));
});

test('3. Printable PDF QR labels contain pseudonymous codes ONLY (zero patient PII) + scanner & researcher masking', async () => {
  const sid = 'SYN-LBL-0001';
  const secretName = 'Pasien Rahasia Label Sembilan';
  await api('/samples', {
    method: 'POST',
    body: { sample_id: sid, patient: { full_name: secretName } }
  });
  const spt = await api('/items', {
    method: 'POST',
    body: { sample_id: sid, item_type: 'sputum', volume_ul: 2000, box_code: 'BOX-SPT-001' }
  });
  const itemCode = spt.body.item.item_code;

  // Generate cryo-tube 38x19 PDF label
  const pdfRes = await api('/labels/pdf', {
    method: 'POST',
    raw: true,
    body: { preset: 'cryotube_38x19', item_codes: [itemCode], box_codes: ['BOX-SPT-001'] }
  });
  assert.equal(pdfRes.status, 200);
  assert.match(pdfRes.contentType, /application\/pdf/);
  const pdfRaw = pdfRes.buffer.toString('latin1');
  assert.ok(pdfRaw.startsWith('%PDF-'), 'Output must be a valid PDF binary');
  const btBlocks = pdfRaw.match(/BT[\s\S]*?ET/g) || [];
  const renderedText = btBlocks
    .map((blk) =>
      (blk.match(/<([0-9a-fA-F]+)>/g) || [])
        .map((hx) => Buffer.from(hx.slice(1, -1), 'hex').toString('utf8'))
        .join('')
    )
    .join('\n');
  assert.ok(renderedText.includes(itemCode), `PDF text must contain pseudonymous item_code (${renderedText})`);
  assert.ok(renderedText.includes('BOX-SPT-001'), 'PDF text must contain box_code');
  assert.equal(renderedText.includes(secretName), false, 'PDF label must NEVER contain patient identity/PII');
  assert.equal(pdfRaw.includes(secretName), false, 'Raw PDF bytes must NEVER contain patient identity/PII');

  // Scanner lookup for box & item
  const scanBox = await api('/items/scan/BOX-SPT-001');
  assert.equal(scanBox.status, 200);
  assert.equal(scanBox.body.kind, 'box');

  const scanItem = await api(`/items/scan/${itemCode}`);
  assert.equal(scanItem.status, 200);
  assert.equal(scanItem.body.kind, 'item');
  assert.equal(scanItem.body.item.item_code, itemCode);

  // Researcher box map & lineage masking (zero raw SYN-LBL-0001)
  const resMap = await api('/storage/boxes/BOX-SPT-001/map', { role: 'researcher' });
  assert.equal(resMap.status, 200);
  const mapJson = JSON.stringify(resMap.body);
  assert.equal(mapJson.includes(sid), false, 'Raw sample_id must never appear in researcher box map');
  assert.equal(mapJson.includes(secretName), false, 'Patient PII must never appear in researcher box map');
});

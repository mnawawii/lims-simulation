'use strict';

const { withTransaction } = require('./db.js');
const { recordAudit } = require('./audit.js');
const { canWriteWorkflow, isResearcher, maskFreeText } = require('./rbac.js');
const { ServiceError } = require('./workflow_service.js');

const VALID_ITEM_TYPES = Object.freeze([
  'sputum',
  'tube_a',
  'tube_b',
  'tube_c',
  'dna_extract',
  'pcr_product',
  'library',
  'sequencing_input'
]);

const ITEM_TYPE_LABELS = Object.freeze({
  sputum: 'Sputum Primer',
  tube_a: 'Tabung Ulir A',
  tube_b: 'Tabung Ulir B',
  tube_c: 'Tabung Ulir C',
  dna_extract: 'Ekstrak DNA',
  pcr_product: 'Produk PCR',
  library: 'Library Sequencing',
  sequencing_input: 'Input Sequencing'
});

const ROW_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

function parseGridPosition(pos, rowsCount, colsCount) {
  const s = String(pos || '').trim().toUpperCase();
  const m = s.match(/^([A-Z])(\d{1,2})$/);
  if (!m) return null;
  const rowIdx = ROW_LETTERS.indexOf(m[1]);
  const colNum = parseInt(m[2], 10);
  if (rowIdx < 0 || rowIdx >= rowsCount || colNum < 1 || colNum > colsCount) {
    return null;
  }
  return m[1] + String(colNum);
}

async function findFirstFreePositions(client, box, count = 1) {
  const { rows: occ } = await client.query(
    `SELECT grid_position FROM biospecimen_items
     WHERE box_id = $1 AND grid_position IS NOT NULL AND status IN ('stored', 'checked_out')`,
    [box.box_id]
  );
  const used = new Set(occ.map((r) => r.grid_position));
  const free = [];
  for (let r = 0; r < box.rows_count && free.length < count; r++) {
    for (let c = 1; c <= box.cols_count && free.length < count; c++) {
      const pos = ROW_LETTERS[r] + String(c);
      if (!used.has(pos)) free.push(pos);
    }
  }
  return free;
}

async function resolveBox(client, boxIdOrCode) {
  if (boxIdOrCode === null || boxIdOrCode === undefined || boxIdOrCode === '') return null;
  const isNum = /^\d+$/.test(String(boxIdOrCode));
  const { rows } = await client.query(
    isNum
      ? `SELECT b.*, sh.shelf_code, sh.label AS shelf_label, f.freezer_id, f.freezer_code, f.name AS freezer_name, f.temperature_c
         FROM storage_boxes b
         JOIN shelves sh ON sh.shelf_id = b.shelf_id
         JOIN freezers f ON f.freezer_id = sh.freezer_id
         WHERE b.box_id = $1`
      : `SELECT b.*, sh.shelf_code, sh.label AS shelf_label, f.freezer_id, f.freezer_code, f.name AS freezer_name, f.temperature_c
         FROM storage_boxes b
         JOIN shelves sh ON sh.shelf_id = b.shelf_id
         JOIN freezers f ON f.freezer_id = sh.freezer_id
         WHERE UPPER(b.box_code) = UPPER($1)`,
    [isNum ? Number(boxIdOrCode) : String(boxIdOrCode).trim()]
  );
  if (rows.length === 0) {
    throw new ServiceError(404, `Kotak penyimpanan "${boxIdOrCode}" tidak ditemukan.`);
  }
  return rows[0];
}

function maskItemCode(itemCode, sampleId, researchCode, role) {
  if (!isResearcher(role)) return itemCode;
  if (!sampleId || !researchCode) return itemCode;
  if (itemCode === sampleId) return researchCode;
  if (itemCode.startsWith(sampleId)) {
    return researchCode + itemCode.slice(sampleId.length);
  }
  return maskFreeText(itemCode, [{ raw: sampleId, masked: researchCode }], []);
}

function projectItem(row, role) {
  const masked = isResearcher(role);
  const resCode = row.research_code || 'RES-UNKNOWN';
  const maskPairs = masked && row.sample_id ? [{ raw: row.sample_id, masked: resCode }] : [];
  return {
    item_id: Number(row.item_id),
    item_code: maskItemCode(row.item_code, row.sample_id, resCode, role),
    sample_id: masked ? resCode : row.sample_id,
    parent_item_id: row.parent_item_id ? Number(row.parent_item_id) : null,
    item_type: row.item_type,
    item_type_label: ITEM_TYPE_LABELS[row.item_type] || row.item_type,
    volume_ul: Number(row.volume_ul),
    initial_volume_ul: Number(row.initial_volume_ul),
    unit: row.unit,
    status: row.status,
    freeze_thaw_count: Number(row.freeze_thaw_count),
    box_id: row.box_id ? Number(row.box_id) : null,
    box_code: row.box_code || null,
    grid_position: row.grid_position || null,
    freezer_code: row.freezer_code || null,
    shelf_code: row.shelf_code || null,
    notes: masked ? maskFreeText(row.notes, maskPairs, []) : row.notes,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

// ---- Configurable Storage Hierarchy ----

async function getStorageHierarchy(pool) {
  const { rows: freezers } = await pool.query(
    'SELECT * FROM freezers WHERE is_active = TRUE ORDER BY temperature_c ASC, freezer_code ASC'
  );
  const { rows: shelves } = await pool.query(
    'SELECT * FROM shelves ORDER BY freezer_id ASC, sort_order ASC, shelf_code ASC'
  );
  const { rows: boxes } = await pool.query(
    `SELECT b.*,
            COUNT(i.item_id) FILTER (WHERE i.status IN ('stored', 'checked_out'))::int AS occupied_count
     FROM storage_boxes b
     LEFT JOIN biospecimen_items i ON i.box_id = b.box_id
     WHERE b.is_active = TRUE
     GROUP BY b.box_id
     ORDER BY b.shelf_id ASC, b.box_code ASC`
  );

  const boxesByShelf = new Map();
  boxes.forEach((b) => {
    const capacity = b.rows_count * b.cols_count;
    const occupied = Number(b.occupied_count || 0);
    const enriched = {
      box_id: b.box_id,
      shelf_id: b.shelf_id,
      box_code: b.box_code,
      label: b.label,
      box_type: b.box_type,
      rows_count: b.rows_count,
      cols_count: b.cols_count,
      capacity,
      occupied_count: occupied,
      free_count: Math.max(0, capacity - occupied),
      pct_full: capacity > 0 ? Math.round((occupied / capacity) * 100) : 0
    };
    if (!boxesByShelf.has(b.shelf_id)) boxesByShelf.set(b.shelf_id, []);
    boxesByShelf.get(b.shelf_id).push(enriched);
  });

  const shelvesByFreezer = new Map();
  shelves.forEach((sh) => {
    const shObj = {
      shelf_id: sh.shelf_id,
      freezer_id: sh.freezer_id,
      shelf_code: sh.shelf_code,
      label: sh.label,
      sort_order: sh.sort_order,
      boxes: boxesByShelf.get(sh.shelf_id) || []
    };
    if (!shelvesByFreezer.has(sh.freezer_id)) shelvesByFreezer.set(sh.freezer_id, []);
    shelvesByFreezer.get(sh.freezer_id).push(shObj);
  });

  return {
    freezers: freezers.map((f) => ({
      freezer_id: f.freezer_id,
      freezer_code: f.freezer_code,
      name: f.name,
      temperature_c: Number(f.temperature_c),
      location: f.location,
      shelves: shelvesByFreezer.get(f.freezer_id) || []
    }))
  };
}

async function createFreezer(pool, actor, input) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, 'Peran Anda tidak diizinkan menambah freezer/kulkas.');
  }
  const code = String(input.freezer_code || '').trim().toUpperCase();
  const name = String(input.name || '').trim();
  const temp = Number(input.temperature_c);
  const location = String(input.location || '').trim();
  if (!/^[A-Za-z0-9_-]{2,32}$/.test(code)) {
    throw new ServiceError(400, 'freezer_code harus 2–32 karakter alfanumerik/garis bawah/tanda hubung.');
  }
  if (!name) throw new ServiceError(400, 'Nama freezer wajib diisi.');
  if (!Number.isFinite(temp)) throw new ServiceError(400, 'temperature_c harus berupa angka.');

  return withTransaction(pool, async (client) => {
    const dup = await client.query('SELECT 1 FROM freezers WHERE freezer_code = $1', [code]);
    if (dup.rows.length > 0) throw new ServiceError(409, `Freezer "${code}" sudah ada.`);
    const { rows } = await client.query(
      `INSERT INTO freezers (freezer_code, name, temperature_c, location)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [code, name, temp, location]
    );
    const created = { ...rows[0], temperature_c: Number(rows[0].temperature_c) };
    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'STORAGE_FREEZER_CREATE',
      entityType: 'freezer',
      entityId: code,
      after: created
    });
    return created;
  });
}

async function createShelf(pool, actor, input) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, 'Peran Anda tidak diizinkan menambah rak/shelf.');
  }
  const freezerId = Number(input.freezer_id);
  const shelfCode = String(input.shelf_code || '').trim().toUpperCase();
  const label = String(input.label || '').trim();
  const sortOrder = Number(input.sort_order || 1);
  if (!Number.isInteger(freezerId)) throw new ServiceError(400, 'freezer_id wajib valid.');
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(shelfCode)) throw new ServiceError(400, 'shelf_code tidak valid.');
  if (!label) throw new ServiceError(400, 'label rak wajib diisi.');

  return withTransaction(pool, async (client) => {
    const f = await client.query('SELECT freezer_code FROM freezers WHERE freezer_id = $1', [freezerId]);
    if (f.rows.length === 0) throw new ServiceError(404, `Freezer ID ${freezerId} tidak ditemukan.`);
    const { rows } = await client.query(
      `INSERT INTO shelves (freezer_id, shelf_code, label, sort_order)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [freezerId, shelfCode, label, sortOrder]
    );
    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'STORAGE_SHELF_CREATE',
      entityType: 'shelf',
      entityId: `${f.rows[0].freezer_code}/${shelfCode}`,
      after: rows[0]
    });
    return rows[0];
  });
}

async function createBox(pool, actor, input) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, 'Peran Anda tidak diizinkan menambah kotak penyimpanan.');
  }
  const shelfId = Number(input.shelf_id);
  const boxCode = String(input.box_code || '').trim().toUpperCase();
  const label = String(input.label || '').trim();
  const boxType = String(input.box_type || 'cryobox').trim();
  const rowsCount = Number(input.rows_count || 9);
  const colsCount = Number(input.cols_count || 9);
  if (!Number.isInteger(shelfId)) throw new ServiceError(400, 'shelf_id wajib valid.');
  if (!/^[A-Za-z0-9_-]{2,48}$/.test(boxCode)) throw new ServiceError(400, 'box_code tidak valid.');
  if (!label) throw new ServiceError(400, 'label kotak wajib diisi.');
  if (!Number.isInteger(rowsCount) || rowsCount < 1 || rowsCount > 26 || !Number.isInteger(colsCount) || colsCount < 1 || colsCount > 24) {
    throw new ServiceError(400, 'Dimensi kotak harus rows 1–26 dan cols 1–24.');
  }

  return withTransaction(pool, async (client) => {
    const sh = await client.query('SELECT shelf_id FROM shelves WHERE shelf_id = $1', [shelfId]);
    if (sh.rows.length === 0) throw new ServiceError(404, `Shelf ID ${shelfId} tidak ditemukan.`);
    const dup = await client.query('SELECT 1 FROM storage_boxes WHERE UPPER(box_code) = UPPER($1)', [boxCode]);
    if (dup.rows.length > 0) throw new ServiceError(409, `Kotak "${boxCode}" sudah ada.`);

    const { rows } = await client.query(
      `INSERT INTO storage_boxes (shelf_id, box_code, label, box_type, rows_count, cols_count)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [shelfId, boxCode, label, boxType, rowsCount, colsCount]
    );
    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'STORAGE_BOX_CREATE',
      entityType: 'storage_box',
      entityId: boxCode,
      after: rows[0]
    });
    return rows[0];
  });
}

async function getBoxMap(pool, actor, boxIdOrCode) {
  const client = await pool.connect();
  try {
    const box = await resolveBox(client, boxIdOrCode);
    const { rows: itemRows } = await client.query(
      `SELECT i.*, rp.research_code, b.box_code, sh.shelf_code, f.freezer_code
       FROM biospecimen_items i
       LEFT JOIN research_pseudonyms rp ON rp.sample_id = i.sample_id
       LEFT JOIN storage_boxes b ON b.box_id = i.box_id
       LEFT JOIN shelves sh ON sh.shelf_id = b.shelf_id
       LEFT JOIN freezers f ON f.freezer_id = sh.freezer_id
       WHERE i.box_id = $1 AND i.status IN ('stored', 'checked_out')
       ORDER BY i.grid_position ASC`,
      [box.box_id]
    );
    const slots = {};
    itemRows.forEach((row) => {
      if (row.grid_position) {
        slots[row.grid_position] = projectItem(row, actor.role);
      }
    });
    const capacity = box.rows_count * box.cols_count;
    return {
      box: {
        box_id: box.box_id,
        box_code: box.box_code,
        label: box.label,
        box_type: box.box_type,
        rows_count: box.rows_count,
        cols_count: box.cols_count,
        capacity,
        occupied_count: itemRows.length,
        free_count: Math.max(0, capacity - itemRows.length),
        freezer_code: box.freezer_code,
        freezer_name: box.freezer_name,
        temperature_c: Number(box.temperature_c),
        shelf_code: box.shelf_code,
        shelf_label: box.shelf_label
      },
      slots
    };
  } finally {
    client.release();
  }
}

// ---- Biospecimen Items & Parent-Child Lineage ----

async function fetchItemRow(client, itemIdOrCode, role = 'admin') {
  const raw = String(itemIdOrCode || '').trim();
  const isNum = /^\d+$/.test(raw);
  let sql = `SELECT i.*, rp.research_code, b.box_code, sh.shelf_code, f.freezer_code
             FROM biospecimen_items i
             LEFT JOIN research_pseudonyms rp ON rp.sample_id = i.sample_id
             LEFT JOIN storage_boxes b ON b.box_id = i.box_id
             LEFT JOIN shelves sh ON sh.shelf_id = b.shelf_id
             LEFT JOIN freezers f ON f.freezer_id = sh.freezer_id `;
  let params;
  if (isNum) {
    sql += 'WHERE i.item_id = $1';
    params = [Number(raw)];
  } else if (isResearcher(role) && /^RES-\d{4}/i.test(raw)) {
    const resPrefix = raw.slice(0, 8).toUpperCase();
    const suffix = raw.slice(8);
    const { rows: mRows } = await client.query(
      'SELECT sample_id FROM research_pseudonyms WHERE research_code = $1',
      [resPrefix]
    );
    if (mRows.length === 0) throw new ServiceError(404, `Item "${raw}" tidak ditemukan.`);
    sql += 'WHERE UPPER(i.item_code) = UPPER($1)';
    params = [mRows[0].sample_id + suffix];
  } else {
    sql += 'WHERE UPPER(i.item_code) = UPPER($1)';
    params = [raw];
  }
  const { rows } = await client.query(sql, params);
  if (rows.length === 0) {
    throw new ServiceError(404, `Item "${itemIdOrCode}" tidak ditemukan.`);
  }
  return rows[0];
}

async function createItem(pool, actor, input) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, 'Peran Anda tidak diizinkan membuat item spesimen.');
  }
  const sampleId = String(input.sample_id || '').trim();
  const itemType = String(input.item_type || '').trim();
  const volumeUl = input.volume_ul === undefined ? 0 : Number(input.volume_ul);
  const unit = String(input.unit || 'uL').trim();
  const notes = String(input.notes || '').trim();
  const parentItemId = input.parent_item_id ? Number(input.parent_item_id) : null;

  if (!sampleId) throw new ServiceError(400, 'sample_id wajib diisi.');
  if (!VALID_ITEM_TYPES.includes(itemType)) {
    throw new ServiceError(400, `item_type tidak valid. Pilihan: ${VALID_ITEM_TYPES.join(', ')}.`);
  }
  if (!Number.isFinite(volumeUl) || volumeUl < 0) {
    throw new ServiceError(400, 'volume_ul harus angka >= 0 (tidak boleh negatif).');
  }

  return withTransaction(pool, async (client) => {
    const sRes = await client.query('SELECT sample_id FROM samples WHERE sample_id = $1', [sampleId]);
    if (sRes.rows.length === 0) {
      throw new ServiceError(404, `Sampel "${sampleId}" tidak ditemukan.`);
    }

    if (parentItemId !== null) {
      const pRes = await client.query('SELECT item_id, sample_id FROM biospecimen_items WHERE item_id = $1', [parentItemId]);
      if (pRes.rows.length === 0) {
        throw new ServiceError(404, `Parent item ID ${parentItemId} tidak ditemukan.`);
      }
      if (pRes.rows[0].sample_id !== sampleId) {
        throw new ServiceError(400, 'Parent item harus berasal dari sample_id yang sama.');
      }
    }

    // Generate deterministic pseudonymous item_code if not provided
    let itemCode = input.item_code ? String(input.item_code).trim() : '';
    if (!itemCode) {
      const suffixMap = {
        sputum: 'SPT',
        tube_a: 'A',
        tube_b: 'B',
        tube_c: 'C',
        dna_extract: 'DNA',
        pcr_product: 'PCR',
        library: 'LIB',
        sequencing_input: 'SEQ'
      };
      const baseSuffix = suffixMap[itemType] || 'ITM';
      const { rows: cntRows } = await client.query(
        'SELECT COUNT(*)::int AS cnt FROM biospecimen_items WHERE sample_id = $1 AND item_type = $2',
        [sampleId, itemType]
      );
      const seqNum = (cntRows[0].cnt || 0) + 1;
      itemCode = ['sputum', 'tube_a', 'tube_b', 'tube_c'].includes(itemType) && seqNum === 1
        ? `${sampleId}-${baseSuffix}`
        : `${sampleId}-${baseSuffix}${seqNum}`;
    }

    let boxId = null;
    let gridPos = null;
    const boxRef = input.box_id || input.box_code;
    if (boxRef) {
      const box = await resolveBox(client, boxRef);
      boxId = box.box_id;
      if (input.grid_position) {
        gridPos = parseGridPosition(input.grid_position, box.rows_count, box.cols_count);
        if (!gridPos) {
          throw new ServiceError(400, `Posisi grid "${input.grid_position}" di luar dimensi kotak ${box.box_code} (${box.rows_count}×${box.cols_count}).`);
        }
        const occ = await client.query(
          `SELECT item_code FROM biospecimen_items
           WHERE box_id = $1 AND grid_position = $2 AND status IN ('stored', 'checked_out')`,
          [boxId, gridPos]
        );
        if (occ.rows.length > 0) {
          throw new ServiceError(409, `Posisi ${box.box_code} ${gridPos} sudah terisi oleh ${occ.rows[0].item_code}.`);
        }
      } else {
        const free = await findFirstFreePositions(client, box, 1);
        if (free.length === 0) {
          throw new ServiceError(409, `Kotak ${box.box_code} sudah penuh (${box.rows_count * box.cols_count} posisi terisi).`);
        }
        gridPos = free[0];
      }
    }

    let inserted;
    try {
      const { rows } = await client.query(
        `INSERT INTO biospecimen_items
          (item_code, sample_id, parent_item_id, item_type, volume_ul, initial_volume_ul, unit, status, freeze_thaw_count, box_id, grid_position, notes)
         VALUES ($1, $2, $3, $4, $5, $5, $6, 'stored', 0, $7, $8, $9)
         RETURNING *`,
        [itemCode, sampleId, parentItemId, itemType, volumeUl, unit, boxId, gridPos, notes]
      );
      inserted = rows[0];
    } catch (err) {
      if (err.code === '23505') {
        throw new ServiceError(409, `Duplikasi item_code atau slot kotak penyimpanan: ${err.detail || err.message}`);
      }
      throw err;
    }

    if (boxId) {
      await client.query(
        `INSERT INTO item_storage_events
          (item_id, event_type, to_box_id, to_position, volume_delta_ul, freeze_thaw_delta, operator, reason)
         VALUES ($1, 'check_in', $2, $3, $4, 0, $5, $6)`,
        [inserted.item_id, boxId, gridPos, volumeUl, actor.id, notes || 'Penempatan awal']
      );
    }

    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'ITEM_CREATE',
      entityType: 'biospecimen_item',
      entityId: itemCode,
      after: {
        item_id: Number(inserted.item_id),
        item_code: itemCode,
        sample_id: sampleId,
        parent_item_id: parentItemId,
        item_type: itemType,
        volume_ul: volumeUl,
        box_id: boxId,
        grid_position: gridPos
      }
    });

    const fullRow = await fetchItemRow(client, inserted.item_id, actor.role);
    return projectItem(fullRow, actor.role);
  });
}

async function splitDecontaminationABC(pool, actor, sputumItemIdOrCode, input = {}) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, 'Peran Anda tidak diizinkan membagi tabung dekontaminasi.');
  }
  const perTubeVol = input.volume_ul === undefined ? 500 : Number(input.volume_ul);
  if (!Number.isFinite(perTubeVol) || perTubeVol < 0) {
    throw new ServiceError(400, 'volume_ul per tabung harus >= 0.');
  }

  return withTransaction(pool, async (client) => {
    const parent = await fetchItemRow(client, sputumItemIdOrCode, actor.role);
    const boxRef = input.box_id || input.box_code || 'BOX-DEC-001';
    const box = await resolveBox(client, boxRef);
    const freeSlots = await findFirstFreePositions(client, box, 3);
    if (freeSlots.length < 3) {
      throw new ServiceError(409, `Kotak ${box.box_code} hanya memiliki ${freeSlots.length} slot kosong (butuh 3 slot untuk tabung A, B, C).`);
    }

    const types = [
      { type: 'tube_a', suffix: 'A', note: 'Tabung ulir A (Xpert MTB/RIF Ultra)' },
      { type: 'tube_b', suffix: 'B', note: 'Tabung ulir B (Ekstraksi DNA primer)' },
      { type: 'tube_c', suffix: 'C', note: 'Tabung ulir C (Cadangan / Ekstraksi ulang)' }
    ];

    const created = [];
    for (let i = 0; i < types.length; i++) {
      const t = types[i];
      const itemCode = `${parent.sample_id}-${t.suffix}`;
      const pos = freeSlots[i];
      const { rows } = await client.query(
        `INSERT INTO biospecimen_items
          (item_code, sample_id, parent_item_id, item_type, volume_ul, initial_volume_ul, unit, status, freeze_thaw_count, box_id, grid_position, notes)
         VALUES ($1, $2, $3, $4, $5, $5, 'uL', 'stored', 0, $6, $7, $8)
         RETURNING *`,
        [itemCode, parent.sample_id, parent.item_id, t.type, perTubeVol, box.box_id, pos, t.note]
      );
      await client.query(
        `INSERT INTO item_storage_events
          (item_id, event_type, to_box_id, to_position, volume_delta_ul, freeze_thaw_delta, operator, reason)
         VALUES ($1, 'check_in', $2, $3, $4, 0, $5, 'Pembagian dekontaminasi A/B/C')`,
        [rows[0].item_id, box.box_id, pos, perTubeVol, actor.id]
      );
      await recordAudit(client, {
        actorId: actor.id,
        actorRole: actor.role,
        action: 'ITEM_SPLIT_ABC',
        entityType: 'biospecimen_item',
        entityId: itemCode,
        after: { item_code: itemCode, parent_item_id: Number(parent.item_id), box_code: box.box_code, grid_position: pos, volume_ul: perTubeVol }
      });
      const full = await fetchItemRow(client, rows[0].item_id, actor.role);
      created.push(projectItem(full, actor.role));
    }

    return { parent_item_id: Number(parent.item_id), tubes: created };
  });
}

async function getSampleLineage(pool, actor, inputSampleId) {
  const client = await pool.connect();
  try {
    let realSampleId = inputSampleId;
    if (isResearcher(actor.role)) {
      const { rows } = await client.query(
        'SELECT sample_id FROM research_pseudonyms WHERE research_code = $1',
        [inputSampleId]
      );
      if (rows.length === 0) throw new ServiceError(404, `Sampel "${inputSampleId}" tidak ditemukan.`);
      realSampleId = rows[0].sample_id;
    }

    const { rows: itemRows } = await client.query(
      `SELECT i.*, rp.research_code, b.box_code, sh.shelf_code, f.freezer_code
       FROM biospecimen_items i
       LEFT JOIN research_pseudonyms rp ON rp.sample_id = i.sample_id
       LEFT JOIN storage_boxes b ON b.box_id = i.box_id
       LEFT JOIN shelves sh ON sh.shelf_id = b.shelf_id
       LEFT JOIN freezers f ON f.freezer_id = sh.freezer_id
       WHERE i.sample_id = $1
       ORDER BY i.item_id ASC`,
      [realSampleId]
    );

    const items = itemRows.map((r) => projectItem(r, actor.role));
    const byId = new Map(items.map((it) => [it.item_id, { ...it, children: [] }]));
    const roots = [];
    byId.forEach((node) => {
      if (node.parent_item_id && byId.has(node.parent_item_id)) {
        byId.get(node.parent_item_id).children.push(node);
      } else {
        roots.push(node);
      }
    });

    const displaySampleId = isResearcher(actor.role) && itemRows[0]
      ? itemRows[0].research_code
      : inputSampleId;

    return {
      sample_id: displaySampleId,
      total_items: items.length,
      items,
      tree: roots
    };
  } finally {
    client.release();
  }
}

async function getItemLineage(pool, actor, itemIdOrCode) {
  const client = await pool.connect();
  try {
    const focusRow = await fetchItemRow(client, itemIdOrCode, actor.role);

    // Backward trace: recursive CTE to root sputum
    const { rows: ancestorRows } = await client.query(
      `WITH RECURSIVE anc AS (
         SELECT item_id, parent_item_id, 0 AS depth
         FROM biospecimen_items WHERE item_id = $1
         UNION ALL
         SELECT p.item_id, p.parent_item_id, a.depth + 1
         FROM biospecimen_items p
         JOIN anc a ON p.item_id = a.parent_item_id
       )
       SELECT i.*, a.depth, rp.research_code, b.box_code, sh.shelf_code, f.freezer_code
       FROM anc a
       JOIN biospecimen_items i ON i.item_id = a.item_id
       LEFT JOIN research_pseudonyms rp ON rp.sample_id = i.sample_id
       LEFT JOIN storage_boxes b ON b.box_id = i.box_id
       LEFT JOIN shelves sh ON sh.shelf_id = b.shelf_id
       LEFT JOIN freezers f ON f.freezer_id = sh.freezer_id
       WHERE a.depth > 0
       ORDER BY a.depth DESC`,
      [focusRow.item_id]
    );

    // Forward trace: recursive CTE to all derivatives
    const { rows: descRows } = await client.query(
      `WITH RECURSIVE desc_tree AS (
         SELECT item_id, parent_item_id, 0 AS depth
         FROM biospecimen_items WHERE item_id = $1
         UNION ALL
         SELECT c.item_id, c.parent_item_id, d.depth + 1
         FROM biospecimen_items c
         JOIN desc_tree d ON c.parent_item_id = d.item_id
       )
       SELECT i.*, d.depth, rp.research_code, b.box_code, sh.shelf_code, f.freezer_code
       FROM desc_tree d
       JOIN biospecimen_items i ON i.item_id = d.item_id
       LEFT JOIN research_pseudonyms rp ON rp.sample_id = i.sample_id
       LEFT JOIN storage_boxes b ON b.box_id = i.box_id
       LEFT JOIN shelves sh ON sh.shelf_id = b.shelf_id
       LEFT JOIN freezers f ON f.freezer_id = sh.freezer_id
       WHERE d.depth > 0
       ORDER BY d.depth ASC, i.item_id ASC`,
      [focusRow.item_id]
    );

    const { rows: events } = await client.query(
      `SELECT e.*, fb.box_code AS from_box_code, tb.box_code AS to_box_code
       FROM item_storage_events e
       LEFT JOIN storage_boxes fb ON fb.box_id = e.from_box_id
       LEFT JOIN storage_boxes tb ON tb.box_id = e.to_box_id
       WHERE e.item_id = $1
       ORDER BY e.occurred_at DESC, e.storage_event_id DESC`,
      [focusRow.item_id]
    );

    return {
      item: projectItem(focusRow, actor.role),
      ancestors: ancestorRows.map((r) => projectItem(r, actor.role)),
      descendants: descRows.map((r) => projectItem(r, actor.role)),
      storage_events: events.map((e) => ({
        storage_event_id: Number(e.storage_event_id),
        event_type: e.event_type,
        from_location: e.from_box_code ? `${e.from_box_code} ${e.from_position || ''}`.trim() : null,
        to_location: e.to_box_code ? `${e.to_box_code} ${e.to_position || ''}`.trim() : null,
        volume_delta_ul: Number(e.volume_delta_ul),
        freeze_thaw_delta: Number(e.freeze_thaw_delta),
        operator: e.operator,
        reason: e.reason,
        occurred_at: e.occurred_at
      }))
    };
  } finally {
    client.release();
  }
}

// ---- Physical Operations: Check-Out, Return, Move/Place, Scan ----

async function checkoutItem(pool, actor, itemIdOrCode, input = {}) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, 'Peran Anda tidak diizinkan mengambil (check-out) item.');
  }
  const reason = String(input.reason || 'Pengambilan untuk pemrosesan lab').trim();
  const operator = String(input.operator || actor.id).trim();

  return withTransaction(pool, async (client) => {
    const item = await fetchItemRow(client, itemIdOrCode, actor.role);
    if (item.status !== 'stored') {
      throw new ServiceError(409, `Item "${item.item_code}" tidak dapat di-checkout karena berstatus "${item.status}".`);
    }
    const before = { status: item.status, box_id: item.box_id, grid_position: item.grid_position };

    await client.query(
      `UPDATE biospecimen_items SET status = 'checked_out', updated_at = NOW() WHERE item_id = $1`,
      [item.item_id]
    );
    await client.query(
      `INSERT INTO item_storage_events
        (item_id, event_type, from_box_id, from_position, volume_delta_ul, freeze_thaw_delta, operator, reason)
       VALUES ($1, 'check_out', $2, $3, 0, 0, $4, $5)`,
      [item.item_id, item.box_id, item.grid_position, operator, reason]
    );
    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'ITEM_CHECKOUT',
      entityType: 'biospecimen_item',
      entityId: item.item_code,
      before,
      after: { status: 'checked_out', reason }
    });

    const updated = await fetchItemRow(client, item.item_id, actor.role);
    return projectItem(updated, actor.role);
  });
}

async function returnItem(pool, actor, itemIdOrCode, input = {}) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, 'Peran Anda tidak diizinkan mengembalikan item.');
  }
  const volumeUsed = input.volume_used_ul === undefined ? 0 : Number(input.volume_used_ul);
  const incFt = input.increment_freeze_thaw === undefined ? true : Boolean(input.increment_freeze_thaw);
  const reason = String(input.reason || 'Pengembalian tabung').trim();
  const operator = String(input.operator || actor.id).trim();

  if (!Number.isFinite(volumeUsed) || volumeUsed < 0) {
    throw new ServiceError(400, 'volume_used_ul harus angka >= 0.');
  }

  return withTransaction(pool, async (client) => {
    const item = await fetchItemRow(client, itemIdOrCode, actor.role);
    if (item.status !== 'checked_out') {
      throw new ServiceError(409, `Item "${item.item_code}" tidak sedang diambil (status saat ini: "${item.status}").`);
    }
    const currentVol = Number(item.volume_ul);
    if (volumeUsed > currentVol) {
      throw new ServiceError(400, `Volume terpakai (${volumeUsed} uL) melebihi sisa volume (${currentVol} uL); volume tidak boleh negatif.`);
    }

    const newVol = Math.round((currentVol - volumeUsed) * 100) / 100;
    const ftDelta = incFt ? 1 : 0;
    const newFt = Number(item.freeze_thaw_count) + ftDelta;
    const newStatus = newVol === 0 ? 'consumed' : 'stored';

    let targetBoxId = item.box_id;
    let targetPos = item.grid_position;
    if (newStatus === 'consumed') {
      // Free the slot once tube is empty/consumed
      targetBoxId = null;
      targetPos = null;
    } else if (input.to_box_id || input.to_box_code) {
      const box = await resolveBox(client, input.to_box_id || input.to_box_code);
      targetBoxId = box.box_id;
      if (input.to_position) {
        const parsed = parseGridPosition(input.to_position, box.rows_count, box.cols_count);
        if (!parsed) throw new ServiceError(400, `Posisi "${input.to_position}" tidak valid untuk kotak ${box.box_code}.`);
        const occ = await client.query(
          `SELECT item_code FROM biospecimen_items
           WHERE box_id = $1 AND grid_position = $2 AND status IN ('stored', 'checked_out') AND item_id <> $3`,
          [box.box_id, parsed, item.item_id]
        );
        if (occ.rows.length > 0) {
          throw new ServiceError(409, `Posisi ${box.box_code} ${parsed} sudah terisi oleh ${occ.rows[0].item_code}.`);
        }
        targetPos = parsed;
      } else {
        const free = await findFirstFreePositions(client, box, 1);
        if (free.length === 0) throw new ServiceError(409, `Kotak ${box.box_code} sudah penuh.`);
        targetPos = free[0];
      }
    }

    const before = {
      status: item.status,
      volume_ul: currentVol,
      freeze_thaw_count: Number(item.freeze_thaw_count),
      box_id: item.box_id,
      grid_position: item.grid_position
    };

    await client.query(
      `UPDATE biospecimen_items
       SET status = $2, volume_ul = $3, freeze_thaw_count = $4, box_id = $5, grid_position = $6, updated_at = NOW()
       WHERE item_id = $1`,
      [item.item_id, newStatus, newVol, newFt, targetBoxId, targetPos]
    );
    await client.query(
      `INSERT INTO item_storage_events
        (item_id, event_type, from_box_id, from_position, to_box_id, to_position, volume_delta_ul, freeze_thaw_delta, operator, reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        item.item_id,
        newStatus === 'consumed' ? 'consume' : 'return',
        item.box_id,
        item.grid_position,
        targetBoxId,
        targetPos,
        -volumeUsed,
        ftDelta,
        operator,
        reason
      ]
    );
    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: newStatus === 'consumed' ? 'ITEM_CONSUMED' : 'ITEM_RETURN',
      entityType: 'biospecimen_item',
      entityId: item.item_code,
      before,
      after: { status: newStatus, volume_ul: newVol, freeze_thaw_count: newFt, box_id: targetBoxId, grid_position: targetPos }
    });

    const updated = await fetchItemRow(client, item.item_id, actor.role);
    return projectItem(updated, actor.role);
  });
}

async function placeOrMoveItem(pool, actor, itemIdOrCode, input = {}) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, 'Peran Anda tidak diizinkan memindahkan item.');
  }
  const boxRef = input.box_id || input.box_code;
  if (!boxRef) throw new ServiceError(400, 'box_id atau box_code tujuan wajib diisi.');
  const reason = String(input.reason || 'Pemindahan / penempatan posisi penyimpanan').trim();
  const operator = String(input.operator || actor.id).trim();

  return withTransaction(pool, async (client) => {
    const item = await fetchItemRow(client, itemIdOrCode, actor.role);
    if (item.status === 'consumed' || item.status === 'discarded') {
      throw new ServiceError(409, `Item "${item.item_code}" berstatus "${item.status}" dan tidak dapat ditempatkan.`);
    }
    const box = await resolveBox(client, boxRef);
    let targetPos;
    if (input.grid_position) {
      targetPos = parseGridPosition(input.grid_position, box.rows_count, box.cols_count);
      if (!targetPos) {
        throw new ServiceError(400, `Posisi "${input.grid_position}" di luar dimensi kotak ${box.box_code} (${box.rows_count}×${box.cols_count}).`);
      }
      const occ = await client.query(
        `SELECT item_code FROM biospecimen_items
         WHERE box_id = $1 AND grid_position = $2 AND status IN ('stored', 'checked_out') AND item_id <> $3`,
        [box.box_id, targetPos, item.item_id]
      );
      if (occ.rows.length > 0) {
        throw new ServiceError(409, `Posisi ${box.box_code} ${targetPos} sudah terisi oleh ${occ.rows[0].item_code}.`);
      }
    } else {
      const free = await findFirstFreePositions(client, box, 1);
      if (free.length === 0) {
        throw new ServiceError(409, `Kotak ${box.box_code} sudah penuh (${box.rows_count * box.cols_count} posisi terisi).`);
      }
      targetPos = free[0];
    }

    const before = { box_id: item.box_id, grid_position: item.grid_position, status: item.status };
    await client.query(
      `UPDATE biospecimen_items SET box_id = $2, grid_position = $3, status = 'stored', updated_at = NOW() WHERE item_id = $1`,
      [item.item_id, box.box_id, targetPos]
    );
    await client.query(
      `INSERT INTO item_storage_events
        (item_id, event_type, from_box_id, from_position, to_box_id, to_position, volume_delta_ul, freeze_thaw_delta, operator, reason)
       VALUES ($1, $2, $3, $4, $5, $6, 0, 0, $7, $8)`,
      [item.item_id, item.box_id ? 'move' : 'check_in', item.box_id, item.grid_position, box.box_id, targetPos, operator, reason]
    );
    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'ITEM_MOVE',
      entityType: 'biospecimen_item',
      entityId: item.item_code,
      before,
      after: { box_id: box.box_id, box_code: box.box_code, grid_position: targetPos, status: 'stored' }
    });

    const updated = await fetchItemRow(client, item.item_id, actor.role);
    return projectItem(updated, actor.role);
  });
}

async function scanCode(pool, actor, rawCode) {
  const code = String(rawCode || '').trim();
  if (!code) throw new ServiceError(400, 'Kode barcode/QR tidak boleh kosong.');
  const client = await pool.connect();
  try {
    // 1. Try storage box lookup
    const boxRes = await client.query('SELECT box_id FROM storage_boxes WHERE UPPER(box_code) = UPPER($1)', [code]);
    if (boxRes.rows.length > 0) {
      const map = await getBoxMap(pool, actor, boxRes.rows[0].box_id);
      return { kind: 'box', ...map };
    }
    // 2. Try biospecimen item lookup (supports RES-#### prefix for researcher)
    const itemRow = await fetchItemRow(client, code, actor.role);
    return { kind: 'item', item: projectItem(itemRow, actor.role) };
  } finally {
    client.release();
  }
}

module.exports = {
  VALID_ITEM_TYPES,
  ITEM_TYPE_LABELS,
  getStorageHierarchy,
  createFreezer,
  createShelf,
  createBox,
  getBoxMap,
  createItem,
  splitDecontaminationABC,
  getSampleLineage,
  getItemLineage,
  checkoutItem,
  returnItem,
  placeOrMoveItem,
  scanCode
};

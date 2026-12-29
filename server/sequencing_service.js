'use strict';

const contracts = require('../js/contracts.js');
const { withTransaction } = require('./db.js');
const { recordAudit } = require('./audit.js');
const { canConfigureStages, canWriteWorkflow, isResearcher, maskFreeText } = require('./rbac.js');
const { ServiceError } = require('./workflow_service.js');

const PIPELINE_COLUMNS = Object.freeze([
  'sample_id',
  'fastq_1',
  'fastq_2',
  'platform',
  'assay',
  'batch_id',
  'collection_date',
  'pdst_file'
]);

const VALID_ASSAYS = Object.freeze(['wgs', 'tngs_amplicon', 'targeted_panel']);
const VALID_PLATE_TYPES = Object.freeze(['96_well_plate', 'pool', 'flowcell']);
const VALID_RUN_STATUSES = Object.freeze(['planned', 'running', 'completed', 'failed', 'aborted']);
const RE_FASTQ = /^(https?:\/\/|ftp:\/\/|[^\s]+).+\.(fastq|fq)(\.gz)?$/;
const RE_COLLECTION_DATE = /^([0-9]{4}-(0[1-9]|1[0-2])(-(0[1-9]|[12][0-9]|3[01]))?)$/;
const RE_PDST_FILE = /^[^\s]+\.(csv|tsv)$/;

// ---- Configurable Sequencing Platforms ----

async function listPlatforms(pool, { includeInactive = false } = {}) {
  const sql = includeInactive
    ? 'SELECT * FROM sequencing_platforms ORDER BY platform_key ASC'
    : 'SELECT * FROM sequencing_platforms WHERE is_active = TRUE ORDER BY platform_key ASC';
  const { rows } = await pool.query(sql);
  return rows;
}

async function createPlatform(pool, actor, input) {
  if (!canConfigureStages(actor.role)) {
    throw new ServiceError(403, 'Hanya Administrator yang dapat menambah definisi platform sequencing.');
  }
  const key = String(input.platform_key || '').trim().toLowerCase();
  const displayName = String(input.display_name || '').trim();
  const vendor = String(input.vendor || '').trim();
  const readLayout = input.read_layout === 'single_end' ? 'single_end' : 'paired_end';
  const reqI7 = Boolean(input.requires_i7_index);
  const reqI5 = Boolean(input.requires_i5_index);
  const reqBarcode = Boolean(input.requires_barcode);
  const pipelineVal = String(input.pipeline_platform_value || key).trim().toLowerCase();
  const fmt = input.samplesheet_format_jsonb && typeof input.samplesheet_format_jsonb === 'object'
    ? input.samplesheet_format_jsonb
    : { section_header: '', columns: [{ header: 'sample_id', source: 'sample_id' }, { header: 'batch_id', source: 'batch_id' }] };

  if (!/^[a-z][a-z0-9_]{1,31}$/.test(key)) {
    throw new ServiceError(400, 'platform_key harus huruf kecil/angka/underscore (2–32 karakter).');
  }
  if (!displayName) throw new ServiceError(400, 'display_name platform wajib diisi.');

  return withTransaction(pool, async (client) => {
    const dup = await client.query('SELECT 1 FROM sequencing_platforms WHERE platform_key = $1', [key]);
    if (dup.rows.length > 0) throw new ServiceError(409, `Platform "${key}" sudah ada.`);
    const { rows } = await client.query(
      `INSERT INTO sequencing_platforms
        (platform_key, display_name, vendor, read_layout, requires_i7_index, requires_i5_index, requires_barcode, pipeline_platform_value, samplesheet_format_jsonb)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING *`,
      [key, displayName, vendor, readLayout, reqI7, reqI5, reqBarcode, pipelineVal, JSON.stringify(fmt)]
    );
    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'PLATFORM_CREATE',
      entityType: 'sequencing_platform',
      entityId: key,
      after: rows[0]
    });
    return rows[0];
  });
}

async function updatePlatform(pool, actor, platformKey, input) {
  if (!canConfigureStages(actor.role)) {
    throw new ServiceError(403, 'Hanya Administrator yang dapat mengubah definisi platform sequencing.');
  }
  return withTransaction(pool, async (client) => {
    const { rows: existing } = await client.query('SELECT * FROM sequencing_platforms WHERE platform_key = $1', [platformKey]);
    if (existing.length === 0) throw new ServiceError(404, `Platform "${platformKey}" tidak ditemukan.`);
    const before = existing[0];
    const displayName = input.display_name !== undefined ? String(input.display_name).trim() : before.display_name;
    const vendor = input.vendor !== undefined ? String(input.vendor).trim() : before.vendor;
    const readLayout = input.read_layout !== undefined ? input.read_layout : before.read_layout;
    const reqI7 = input.requires_i7_index !== undefined ? Boolean(input.requires_i7_index) : before.requires_i7_index;
    const reqI5 = input.requires_i5_index !== undefined ? Boolean(input.requires_i5_index) : before.requires_i5_index;
    const reqBarcode = input.requires_barcode !== undefined ? Boolean(input.requires_barcode) : before.requires_barcode;
    const pipelineVal = input.pipeline_platform_value !== undefined ? String(input.pipeline_platform_value).trim().toLowerCase() : before.pipeline_platform_value;
    const fmt = input.samplesheet_format_jsonb !== undefined ? input.samplesheet_format_jsonb : before.samplesheet_format_jsonb;
    const isActive = input.is_active !== undefined ? Boolean(input.is_active) : before.is_active;

    const { rows } = await client.query(
      `UPDATE sequencing_platforms
       SET display_name = $2, vendor = $3, read_layout = $4,
           requires_i7_index = $5, requires_i5_index = $6, requires_barcode = $7,
           pipeline_platform_value = $8, samplesheet_format_jsonb = $9, is_active = $10, updated_at = NOW()
       WHERE platform_key = $1
       RETURNING *`,
      [platformKey, displayName, vendor, readLayout, reqI7, reqI5, reqBarcode, pipelineVal, JSON.stringify(fmt), isActive]
    );
    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'PLATFORM_UPDATE',
      entityType: 'sequencing_platform',
      entityId: platformKey,
      before,
      after: rows[0]
    });
    return rows[0];
  });
}

// ---- Batches & Well/Index Assignments ----

async function listBatches(pool) {
  const { rows } = await pool.query(
    `SELECT b.*,
            p.display_name AS platform_name,
            p.read_layout,
            COUNT(DISTINCT bi.batch_item_id)::int AS item_count,
            COUNT(DISTINCT r.run_id)::int AS run_count
     FROM sequencing_batches b
     JOIN sequencing_platforms p ON p.platform_key = b.platform_key
     LEFT JOIN batch_items bi ON bi.batch_id = b.batch_id
     LEFT JOIN sequencing_runs r ON r.batch_id = b.batch_id
     GROUP BY b.batch_id, p.display_name, p.read_layout
     ORDER BY b.prep_date DESC, b.created_at DESC`
  );
  return rows.map((r) => ({
    ...r,
    item_count: Number(r.item_count),
    run_count: Number(r.run_count)
  }));
}

async function createBatch(pool, actor, input) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, 'Peran Anda tidak diizinkan membuat batch sequencing.');
  }
  const batchId = String(input.batch_id || '').trim();
  const idErrs = contracts.validateBatchId(batchId, 'batch_id');
  if (idErrs.length > 0) throw new ServiceError(400, idErrs.join('; '));

  const platformKey = String(input.platform_key || '').trim().toLowerCase();
  const assay = String(input.assay || 'wgs').trim();
  const plateType = String(input.plate_type || '96_well_plate').trim();
  const kitName = String(input.kit_name || '').trim();
  const reagentLot = String(input.reagent_lot || '').trim();
  const operator = String(input.operator || actor.id).trim();
  const prepDate = input.prep_date || new Date().toISOString().slice(0, 10);
  const notes = String(input.notes || '').trim();

  if (!VALID_ASSAYS.includes(assay)) throw new ServiceError(400, `assay harus salah satu dari: ${VALID_ASSAYS.join(', ')}.`);
  if (!VALID_PLATE_TYPES.includes(plateType)) throw new ServiceError(400, `plate_type harus salah satu dari: ${VALID_PLATE_TYPES.join(', ')}.`);

  return withTransaction(pool, async (client) => {
    const plat = await client.query('SELECT * FROM sequencing_platforms WHERE platform_key = $1 AND is_active = TRUE', [platformKey]);
    if (plat.rows.length === 0) throw new ServiceError(404, `Platform "${platformKey}" tidak ditemukan atau tidak aktif.`);
    const dup = await client.query('SELECT 1 FROM sequencing_batches WHERE batch_id = $1', [batchId]);
    if (dup.rows.length > 0) throw new ServiceError(409, `Batch "${batchId}" sudah ada.`);

    const { rows } = await client.query(
      `INSERT INTO sequencing_batches
        (batch_id, platform_key, assay, plate_type, kit_name, reagent_lot, operator, prep_date, status, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'draft', $9)
       RETURNING *`,
      [batchId, platformKey, assay, plateType, kitName, reagentLot, operator, prepDate, notes]
    );
    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'SEQ_BATCH_CREATE',
      entityType: 'sequencing_batch',
      entityId: batchId,
      after: rows[0]
    });
    return rows[0];
  });
}

async function getBatchDetail(pool, actor, batchId) {
  const { rows: bRows } = await pool.query(
    `SELECT b.*, p.display_name AS platform_name, p.vendor, p.read_layout,
            p.requires_i7_index, p.requires_i5_index, p.requires_barcode,
            p.pipeline_platform_value, p.samplesheet_format_jsonb
     FROM sequencing_batches b
     JOIN sequencing_platforms p ON p.platform_key = b.platform_key
     WHERE b.batch_id = $1`,
    [batchId]
  );
  if (bRows.length === 0) throw new ServiceError(404, `Batch "${batchId}" tidak ditemukan.`);
  const batch = bRows[0];

  const { rows: itemRows } = await pool.query(
    `SELECT bi.*, rp.research_code, it.item_code
     FROM batch_items bi
     LEFT JOIN research_pseudonyms rp ON rp.sample_id = bi.sample_id
     LEFT JOIN biospecimen_items it ON it.item_id = bi.item_id
     WHERE bi.batch_id = $1
     ORDER BY bi.well_position ASC, bi.batch_item_id ASC`,
    [batchId]
  );

  const { rows: runRows } = await pool.query(
    'SELECT * FROM sequencing_runs WHERE batch_id = $1 ORDER BY created_at DESC',
    [batchId]
  );

  const masked = isResearcher(actor.role);
  const items = itemRows.map((r) => {
    const resCode = r.research_code || 'RES-UNKNOWN';
    const pairs = masked ? [{ raw: r.sample_id, masked: resCode }] : [];
    return {
      batch_item_id: Number(r.batch_item_id),
      batch_id: r.batch_id,
      sample_id: masked ? resCode : r.sample_id,
      item_id: r.item_id ? Number(r.item_id) : null,
      item_code: masked && r.item_code ? maskFreeText(r.item_code, pairs, []) : (r.item_code || null),
      well_position: r.well_position,
      index_i7: r.index_i7,
      index_i5: r.index_i5,
      barcode_id: r.barcode_id,
      fastq_1: masked ? maskFreeText(r.fastq_1, pairs, []) : r.fastq_1,
      fastq_2: masked ? maskFreeText(r.fastq_2, pairs, []) : r.fastq_2,
      collection_date: r.collection_date,
      pdst_file: r.pdst_file,
      notes: masked ? maskFreeText(r.notes, pairs, []) : r.notes
    };
  });

  return { batch, items, runs: runRows };
}

async function addBatchItem(pool, actor, batchId, input) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, 'Peran Anda tidak diizinkan menambahkan sampel ke batch.');
  }
  const sampleId = String(input.sample_id || '').trim();
  const wellPosition = String(input.well_position || '').trim().toUpperCase();
  const indexI7 = String(input.index_i7 || '').trim();
  const indexI5 = String(input.index_i5 || '').trim();
  const barcodeId = String(input.barcode_id || '').trim();
  const fastq1 = String(input.fastq_1 || '').trim();
  const fastq2 = String(input.fastq_2 || '').trim();
  const collectionDate = String(input.collection_date || '').trim();
  const pdstFile = String(input.pdst_file || '').trim();
  const notes = String(input.notes || '').trim();
  const itemId = input.item_id ? Number(input.item_id) : null;

  if (!sampleId) throw new ServiceError(400, 'sample_id wajib diisi.');

  return withTransaction(pool, async (client) => {
    const bRes = await client.query('SELECT * FROM sequencing_batches WHERE batch_id = $1', [batchId]);
    if (bRes.rows.length === 0) throw new ServiceError(404, `Batch "${batchId}" tidak ditemukan.`);
    const sRes = await client.query('SELECT sample_id FROM samples WHERE sample_id = $1', [sampleId]);
    if (sRes.rows.length === 0) throw new ServiceError(404, `Sampel "${sampleId}" tidak ditemukan.`);

    try {
      const { rows } = await client.query(
        `INSERT INTO batch_items
          (batch_id, sample_id, item_id, well_position, index_i7, index_i5, barcode_id, fastq_1, fastq_2, collection_date, pdst_file, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING *`,
        [batchId, sampleId, itemId, wellPosition, indexI7, indexI5, barcodeId, fastq1, fastq2, collectionDate, pdstFile, notes]
      );
      await recordAudit(client, {
        actorId: actor.id,
        actorRole: actor.role,
        action: 'SEQ_BATCH_ITEM_ADD',
        entityType: 'sequencing_batch',
        entityId: batchId,
        after: { sample_id: sampleId, well_position: wellPosition, index_i7: indexI7, index_i5: indexI5, barcode_id: barcodeId }
      });
      return rows[0];
    } catch (err) {
      if (err.code === '23505') {
        throw new ServiceError(409, `Duplikasi sampel atau posisi well pada batch "${batchId}": ${err.detail || err.message}`);
      }
      throw err;
    }
  });
}

async function removeBatchItem(pool, actor, batchId, batchItemId) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, 'Peran Anda tidak diizinkan menghapus sampel dari batch.');
  }
  return withTransaction(pool, async (client) => {
    const { rows } = await client.query(
      'DELETE FROM batch_items WHERE batch_id = $1 AND batch_item_id = $2 RETURNING *',
      [batchId, Number(batchItemId)]
    );
    if (rows.length === 0) throw new ServiceError(404, 'Item batch tidak ditemukan.');
    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'SEQ_BATCH_ITEM_REMOVE',
      entityType: 'sequencing_batch',
      entityId: batchId,
      before: { sample_id: rows[0].sample_id, well_position: rows[0].well_position }
    });
    return { removed: true, sample_id: rows[0].sample_id };
  });
}

// ---- Platform-Driven Validation & Samplesheet Export ----

function validateBatchForExport(batch, platform, items, mode) {
  const errors = [];
  if (!items || items.length === 0) {
    errors.push(`Batch "${batch.batch_id}" belum memiliki sampel.`);
    return errors;
  }

  const seenSamples = new Set();
  const seenIndexPairs = new Set();
  const seenBarcodes = new Set();

  items.forEach((it, idx) => {
    const label = `row[${idx}] (${it.sample_id})`;
    errors.push(...contracts.validateSampleId(it.sample_id, `${label}.sample_id`));
    if (seenSamples.has(it.sample_id)) {
      errors.push(`${label}: duplikasi sample_id "${it.sample_id}"`);
    }
    seenSamples.add(it.sample_id);

    // Platform index / barcode rules driven from sequencing_platforms table
    if (platform.requires_i7_index && !it.index_i7) {
      errors.push(`${label}: platform "${platform.display_name}" mewajibkan index_i7`);
    }
    if (platform.requires_i5_index && !it.index_i5) {
      errors.push(`${label}: platform "${platform.display_name}" mewajibkan index_i5`);
    }
    if (platform.requires_barcode && !it.barcode_id) {
      errors.push(`${label}: platform "${platform.display_name}" mewajibkan barcode_id`);
    }

    // Collision detection
    if (it.index_i7 || it.index_i5) {
      const pairKey = `${it.index_i7}|${it.index_i5}`;
      if (seenIndexPairs.has(pairKey)) {
        errors.push(`${label}: tabrakan indeks (collision) untuk kombinasi i7="${it.index_i7}" / i5="${it.index_i5}"`);
      }
      seenIndexPairs.add(pairKey);
    }
    if (it.barcode_id) {
      if (seenBarcodes.has(it.barcode_id)) {
        errors.push(`${label}: tabrakan barcode "${it.barcode_id}" dalam batch yang sama`);
      }
      seenBarcodes.add(it.barcode_id);
    }

    // Pipeline CSV rules
    if (mode === 'pipeline') {
      if (!it.fastq_1 || !RE_FASTQ.test(it.fastq_1)) {
        errors.push(`${label}.fastq_1: harus jalur/URL .fastq/.fq(.gz) yang valid`);
      }
      if (platform.read_layout === 'paired_end') {
        if (!it.fastq_2 || !RE_FASTQ.test(it.fastq_2)) {
          errors.push(`${label}.fastq_2: platform paired-end (${platform.display_name}) mewajibkan fastq_2 yang valid`);
        } else if (it.fastq_1 && it.fastq_1 === it.fastq_2) {
          errors.push(`${label}: fastq_1 dan fastq_2 tidak boleh identik`);
        }
      } else if (platform.read_layout === 'single_end' && it.fastq_2) {
        errors.push(`${label}.fastq_2: platform single-end (${platform.display_name}) harus memiliki fastq_2 kosong`);
      }
      if (it.collection_date && !RE_COLLECTION_DATE.test(it.collection_date)) {
        errors.push(`${label}.collection_date: format harus YYYY-MM atau YYYY-MM-DD`);
      }
      if (it.pdst_file && !RE_PDST_FILE.test(it.pdst_file)) {
        errors.push(`${label}.pdst_file: harus berakhiran .csv atau .tsv tanpa spasi`);
      }
    }
  });

  return errors;
}

async function exportBatchSamplesheet(pool, actor, batchId, mode = 'pipeline') {
  if (isResearcher(actor.role)) {
    throw new ServiceError(403, 'Peran Peneliti tidak diizinkan mengekspor samplesheet (akses baca saja).');
  }
  const cleanMode = mode === 'platform' ? 'platform' : 'pipeline';

  const { rows: bRows } = await pool.query('SELECT * FROM sequencing_batches WHERE batch_id = $1', [batchId]);
  if (bRows.length === 0) throw new ServiceError(404, `Batch "${batchId}" tidak ditemukan.`);
  const batch = bRows[0];

  const { rows: pRows } = await pool.query('SELECT * FROM sequencing_platforms WHERE platform_key = $1', [batch.platform_key]);
  const platform = pRows[0];

  const { rows: items } = await pool.query(
    'SELECT * FROM batch_items WHERE batch_id = $1 ORDER BY well_position ASC, batch_item_id ASC',
    [batchId]
  );

  const errors = validateBatchForExport(batch, platform, items, cleanMode);
  if (errors.length > 0) {
    throw new ServiceError(422, `Validasi samplesheet gagal (${errors.length} kesalahan).`, errors);
  }

  let csv = '';
  let filename = '';

  if (cleanMode === 'pipeline') {
    const rows = items.map((it) => ({
      sample_id: it.sample_id,
      fastq_1: it.fastq_1,
      fastq_2: it.fastq_2,
      platform: platform.pipeline_platform_value,
      assay: batch.assay,
      batch_id: batch.batch_id,
      collection_date: it.collection_date || '',
      pdst_file: it.pdst_file || ''
    }));
    csv = contracts.formatCsv(PIPELINE_COLUMNS, rows);
    filename = `pipeline_samplesheet_${batch.batch_id}.v1.csv`;
  } else {
    const fmt = platform.samplesheet_format_jsonb || {};
    const cols = Array.isArray(fmt.columns) && fmt.columns.length > 0
      ? fmt.columns
      : [{ header: 'sample_id', source: 'sample_id' }, { header: 'batch_id', source: 'batch_id' }];
    const headers = cols.map((c) => c.header);
    const rows = items.map((it) => {
      const ctx = {
        sample_id: it.sample_id,
        well_position: it.well_position,
        index_i7: it.index_i7,
        index_i5: it.index_i5,
        barcode_id: it.barcode_id,
        batch_id: batch.batch_id,
        assay: batch.assay,
        kit_name: batch.kit_name,
        reagent_lot: batch.reagent_lot,
        fastq_1: it.fastq_1,
        fastq_2: it.fastq_2
      };
      const rowObj = {};
      cols.forEach((c) => {
        rowObj[c.header] = ctx[c.source] ?? '';
      });
      return rowObj;
    });
    const bodyCsv = contracts.formatCsv(headers, rows);
    csv = fmt.section_header ? `${fmt.section_header}\n${bodyCsv}` : bodyCsv;
    filename = `${platform.platform_key}_samplesheet_${batch.batch_id}.csv`;
  }

  // Append-only audit entry on every valid export
  const client = await pool.connect();
  try {
    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'SAMPLESHEET_EXPORT',
      entityType: 'sequencing_batch',
      entityId: batch.batch_id,
      after: {
        mode: cleanMode,
        platform_key: platform.platform_key,
        row_count: items.length,
        filename
      }
    });
  } finally {
    client.release();
  }

  return { filename, csv, rowCount: items.length, mode: cleanMode, platform: platform.platform_key };
}

// ---- Sequencing Runs ----

async function listRuns(pool) {
  const { rows } = await pool.query(
    `SELECT r.*, p.display_name AS platform_name, b.assay, b.kit_name, b.reagent_lot,
            COUNT(bi.batch_item_id)::int AS sample_count
     FROM sequencing_runs r
     JOIN sequencing_platforms p ON p.platform_key = r.platform_key
     JOIN sequencing_batches b ON b.batch_id = r.batch_id
     LEFT JOIN batch_items bi ON bi.batch_id = r.batch_id
     GROUP BY r.run_id, p.display_name, b.assay, b.kit_name, b.reagent_lot
     ORDER BY r.created_at DESC`
  );
  return rows.map((r) => ({ ...r, run_id: Number(r.run_id), sample_count: Number(r.sample_count) }));
}

async function createRun(pool, actor, input) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, 'Peran Anda tidak diizinkan membuat catatan sequencing run.');
  }
  const runCode = String(input.run_code || '').trim();
  const batchId = String(input.batch_id || '').trim();
  const instrumentName = String(input.instrument_name || '').trim();
  const flowcellId = String(input.flowcell_id || '').trim();
  const runStatus = String(input.run_status || 'planned').trim();
  const operator = String(input.operator || actor.id).trim();
  const notes = String(input.notes || '').trim();

  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/.test(runCode)) {
    throw new ServiceError(400, 'run_code tidak valid (2–64 karakter alfanumerik/.-_).');
  }
  if (!VALID_RUN_STATUSES.includes(runStatus)) {
    throw new ServiceError(400, `run_status tidak valid: ${runStatus}`);
  }

  return withTransaction(pool, async (client) => {
    const bRes = await client.query('SELECT * FROM sequencing_batches WHERE batch_id = $1', [batchId]);
    if (bRes.rows.length === 0) throw new ServiceError(404, `Batch "${batchId}" tidak ditemukan.`);
    const batch = bRes.rows[0];

    const dup = await client.query('SELECT 1 FROM sequencing_runs WHERE run_code = $1', [runCode]);
    if (dup.rows.length > 0) throw new ServiceError(409, `Run "${runCode}" sudah ada.`);

    const startedAt = runStatus === 'running' || runStatus === 'completed' ? (input.started_at || new Date().toISOString()) : null;
    const completedAt = runStatus === 'completed' ? (input.completed_at || new Date().toISOString()) : null;

    const { rows } = await client.query(
      `INSERT INTO sequencing_runs
        (run_code, batch_id, platform_key, instrument_name, flowcell_id, run_status, started_at, completed_at, operator, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [runCode, batchId, batch.platform_key, instrumentName, flowcellId, runStatus, startedAt, completedAt, operator, notes]
    );

    if (runStatus === 'running' || runStatus === 'completed') {
      await client.query(
        'UPDATE sequencing_batches SET status = $2, updated_at = NOW() WHERE batch_id = $1',
        [batchId, runStatus === 'completed' ? 'completed' : 'running']
      );
    }

    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'SEQ_RUN_CREATE',
      entityType: 'sequencing_run',
      entityId: runCode,
      after: { run_code: runCode, batch_id: batchId, platform_key: batch.platform_key, run_status: runStatus }
    });
    return { ...rows[0], run_id: Number(rows[0].run_id) };
  });
}

module.exports = {
  PIPELINE_COLUMNS,
  listPlatforms,
  createPlatform,
  updatePlatform,
  listBatches,
  createBatch,
  getBatchDetail,
  addBatchItem,
  removeBatchItem,
  validateBatchForExport,
  exportBatchSamplesheet,
  listRuns,
  createRun
};

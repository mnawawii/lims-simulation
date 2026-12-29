'use strict';

const crypto = require('node:crypto');
const contracts = require('../js/contracts.js');
const { withTransaction } = require('./db.js');
const { recordAudit } = require('./audit.js');
const { canWriteWorkflow, isResearcher, maskFreeText } = require('./rbac.js');
const { ServiceError } = require('./workflow_service.js');

const VALID_IMPORT_TYPES = Object.freeze(['xpert_csv', 'seq_qc_csv', 'pipeline_manifest_json']);

const XPERT_HEADER_ALIASES = Object.freeze({
  'sample id': 'sample_id',
  'sample_id': 'sample_id',
  'test result': 'test_result',
  'test_result': 'test_result',
  'mtb result': 'mtb_result',
  'mtb_result': 'mtb_result',
  'rif resistance': 'rif_resistance',
  'rif_resistance': 'rif_resistance',
  'spc ct': 'spc_ct',
  'spc_ct': 'spc_ct',
  'assay': 'assay',
  'test date': 'test_date',
  'test_date': 'test_date',
  'instrument sn': 'instrument_sn',
  'instrument_sn': 'instrument_sn'
});

const XPERT_MTB_ALLOWED = new Set([
  'mtb detected',
  'mtb detected high',
  'mtb detected medium',
  'mtb detected low',
  'mtb detected very low',
  'mtb trace detected',
  'mtb not detected',
  'error',
  'invalid',
  'no result'
]);

const XPERT_RIF_ALLOWED = new Set(['detected', 'not detected', 'indeterminate', 'n/a', '']);

const SEQ_QC_REQUIRED = Object.freeze([
  'sample_id',
  'batch_id',
  'run_code',
  'platform',
  'q30_pct',
  'mean_depth',
  'pct_mapped',
  'breadth_10x_pct',
  'contamination_pct',
  'qc_status',
  'qc_reasons'
]);

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text || '').trim(), 'utf8').digest('hex');
}

// ---- Strict Parser 1: Xpert MTB/RIF Ultra CSV ----
function parseXpertCsv(rawText) {
  const parsed = contracts.parseCsv(rawText);
  if (!parsed.ok) {
    return { ok: false, errors: [parsed.error], records: [] };
  }
  const colMap = {};
  parsed.headers.forEach((h) => {
    const norm = XPERT_HEADER_ALIASES[h.toLowerCase().trim()];
    if (norm) colMap[h] = norm;
  });
  const mappedHeaders = new Set(Object.values(colMap));
  const errors = [];
  for (const req of ['sample_id', 'mtb_result', 'rif_resistance']) {
    if (!mappedHeaders.has(req)) {
      errors.push(`Kolom wajib Xpert CSV tidak ditemukan: "${req}"`);
    }
  }
  if (errors.length > 0) return { ok: false, errors, records: [] };
  if (parsed.records.length === 0) return { ok: false, errors: ['Berkas Xpert CSV tidak memiliki baris data.'], records: [] };

  const seenIds = new Set();
  const records = [];

  parsed.records.forEach((rawRow, idx) => {
    const row = {};
    Object.keys(rawRow).forEach((k) => {
      const target = colMap[k];
      if (target) row[target] = rawRow[k];
    });
    const label = `row[${idx}] (${row.sample_id || ''})`;
    errors.push(...contracts.validateSampleId(row.sample_id, `${label}.sample_id`));
    if (row.sample_id) {
      if (seenIds.has(row.sample_id)) {
        errors.push(`${label}: duplikasi sample_id "${row.sample_id}" dalam satu berkas Xpert`);
      }
      seenIds.add(row.sample_id);
    }

    const mtbNorm = String(row.mtb_result || '').trim().toLowerCase();
    if (!XPERT_MTB_ALLOWED.has(mtbNorm)) {
      errors.push(`${label}.mtb_result: nilai "${row.mtb_result}" tidak dikenal`);
    }
    const rifNorm = String(row.rif_resistance || '').trim().toLowerCase();
    if (!XPERT_RIF_ALLOWED.has(rifNorm)) {
      errors.push(`${label}.rif_resistance: nilai "${row.rif_resistance}" tidak dikenal`);
    }

    let spcCt = null;
    if (row.spc_ct !== undefined && row.spc_ct !== '' && row.spc_ct !== 'N/A') {
      const n = Number(row.spc_ct);
      if (!Number.isFinite(n) || n < 0 || n > 50) {
        errors.push(`${label}.spc_ct: harus angka 0–50 (diterima "${row.spc_ct}")`);
      } else {
        spcCt = n;
      }
    }

    const isErr = ['error', 'invalid', 'no result'].includes(mtbNorm);
    const isWarn = mtbNorm === 'mtb trace detected' || rifNorm === 'indeterminate';
    const qcStatus = isErr ? 'FAIL' : isWarn ? 'WARN' : 'PASS';
    const mtbStatus = isErr
      ? 'error'
      : mtbNorm === 'mtb not detected'
        ? 'not_detected'
        : 'detected';

    records.push({
      row_index: idx,
      sample_id: row.sample_id,
      stage_key: 'xpert',
      result_type: 'xpert',
      batch_id: '',
      run_code: row.instrument_sn || '',
      qc_status: qcStatus,
      mtb_status: mtbStatus,
      report_path: '',
      summary: {
        test_result: row.test_result || `${row.mtb_result}; RIF ${row.rif_resistance}`,
        mtb_result: row.mtb_result,
        rif_resistance: row.rif_resistance || 'N/A',
        spc_ct: spcCt,
        assay: row.assay || 'Xpert MTB/RIF Ultra',
        test_date: row.test_date || '',
        instrument_sn: row.instrument_sn || ''
      },
      raw_payload: row
    });
  });

  return { ok: errors.length === 0, errors, records: errors.length === 0 ? records : [] };
}

// ---- Strict Parser 2: Sequencing Run QC Summary CSV ----
function parseSeqQcCsv(rawText) {
  const parsed = contracts.parseCsv(rawText);
  if (!parsed.ok) return { ok: false, errors: [parsed.error], records: [] };

  const errors = [];
  SEQ_QC_REQUIRED.forEach((col) => {
    if (!parsed.headers.includes(col)) {
      errors.push(`Kolom wajib Sequencing QC CSV tidak ditemukan: "${col}"`);
    }
  });
  if (errors.length > 0) return { ok: false, errors, records: [] };
  if (parsed.records.length === 0) return { ok: false, errors: ['Berkas Sequencing QC CSV tidak memiliki baris data.'], records: [] };

  const seenIds = new Set();
  const records = [];

  parsed.records.forEach((row, idx) => {
    const label = `row[${idx}] (${row.sample_id || ''})`;
    errors.push(...contracts.validateSampleId(row.sample_id, `${label}.sample_id`));
    if (row.sample_id) {
      if (seenIds.has(row.sample_id)) errors.push(`${label}: duplikasi sample_id "${row.sample_id}"`);
      seenIds.add(row.sample_id);
    }
    errors.push(...contracts.validateBatchId(row.batch_id, `${label}.batch_id`));

    const qcStatus = String(row.qc_status || '').trim().toUpperCase();
    if (!['PASS', 'WARN', 'FAIL'].includes(qcStatus)) {
      errors.push(`${label}.qc_status: harus PASS, WARN, atau FAIL`);
    }
    const reasons = row.qc_reasons ? row.qc_reasons.split(/[;|]/).map((s) => s.trim()).filter(Boolean) : [];
    if ((qcStatus === 'WARN' || qcStatus === 'FAIL') && reasons.length === 0) {
      errors.push(`${label}.qc_reasons: wajib diisi ketika qc_status=${qcStatus}`);
    }

    const nums = {};
    for (const key of ['q30_pct', 'pct_mapped', 'breadth_10x_pct', 'contamination_pct']) {
      const val = Number(row[key]);
      if (!Number.isFinite(val) || val < 0 || val > 100) {
        errors.push(`${label}.${key}: harus angka dalam rentang 0–100`);
      } else {
        nums[key] = val;
      }
    }
    const depth = Number(row.mean_depth);
    if (!Number.isFinite(depth) || depth < 0) {
      errors.push(`${label}.mean_depth: harus angka >= 0`);
    } else {
      nums.mean_depth = depth;
    }

    records.push({
      row_index: idx,
      sample_id: row.sample_id,
      stage_key: 'sequencing',
      result_type: 'seq_qc',
      batch_id: row.batch_id,
      run_code: row.run_code || '',
      qc_status: qcStatus,
      report_path: row.report_path || '',
      summary: {
        batch_id: row.batch_id,
        run_code: row.run_code,
        platform: row.platform,
        q30_pct: nums.q30_pct,
        mean_depth: nums.mean_depth,
        pct_mapped: nums.pct_mapped,
        breadth_10x_pct: nums.breadth_10x_pct,
        contamination_pct: nums.contamination_pct,
        qc_status: qcStatus,
        qc_reasons: reasons
      },
      raw_payload: row
    });
  });

  return { ok: errors.length === 0, errors, records: errors.length === 0 ? records : [] };
}

// ---- Strict Parser 3: TB Pipeline Results Manifest JSON ----
function parsePipelineManifestJson(rawText, filename) {
  const res = contracts.parseAndValidateManifestImport(rawText, filename || 'manifest.json');
  if (!res.ok) {
    return { ok: false, errors: res.errors, records: [] };
  }
  const records = res.records.map((rec, idx) => ({
    row_index: idx,
    sample_id: rec.sample_id,
    stage_key: 'analysis',
    result_type: 'genomics_manifest',
    batch_id: rec.batch_id,
    run_code: '',
    qc_status: rec.qc_status,
    report_path: rec.report_path || '',
    summary: {
      batch_id: rec.batch_id,
      platform: rec.platform,
      assay: rec.assay,
      pipeline_name: rec.pipeline_name,
      pipeline_version: rec.pipeline_version,
      qc_status: rec.qc_status,
      qc_reasons: rec.qc_reasons,
      qc_metrics: rec.qc_metrics,
      dr_type: rec.dr_type,
      resistant_drugs: rec.resistant_drugs,
      uncertain_drugs: rec.uncertain_drugs,
      resistance: rec.resistance,
      heteroresistance_flags: rec.heteroresistance_flags,
      het_flag_count: rec.het_flag_count,
      lineage: rec.lineage,
      cluster: rec.cluster,
      report_path: rec.report_path,
      batch_report_path: rec.batch_report_path
    },
    raw_payload: rec
  }));
  return { ok: true, errors: [], records, batchMeta: res.batchMeta };
}

function parseByType(importType, rawText, filename) {
  if (!VALID_IMPORT_TYPES.includes(importType)) {
    throw new ServiceError(400, `import_type harus salah satu dari: ${VALID_IMPORT_TYPES.join(', ')}.`);
  }
  if (!rawText || !String(rawText).trim()) {
    return { ok: false, errors: ['Isi berkas impor kosong.'], records: [] };
  }
  if (importType === 'xpert_csv') return parseXpertCsv(rawText);
  if (importType === 'seq_qc_csv') return parseSeqQcCsv(rawText);
  return parsePipelineManifestJson(rawText, filename);
}

// ---- Preview (Zero DB Writes) ----

async function previewImport(pool, actor, input) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, 'Peran Anda tidak diizinkan mengimpor hasil.');
  }
  const importType = String(input.import_type || '').trim();
  const filename = String(input.filename || '').trim();
  const rawText = String(input.raw_text || '');
  const hash = sha256Hex(rawText);

  const parsed = parseByType(importType, rawText, filename);
  if (!parsed.ok) {
    return {
      ok: false,
      import_type: importType,
      payload_sha256: hash,
      is_duplicate: false,
      errors: parsed.errors,
      matched: [],
      quarantined: []
    };
  }

  // Check SHA-256 idempotency
  const dupRes = await pool.query(
    `SELECT import_id, imported_at FROM result_import_jobs
     WHERE import_type = $1 AND payload_sha256 = $2 AND status = 'committed'`,
    [importType, hash]
  );
  const isDuplicate = dupRes.rows.length > 0;

  // Exact match against samples table — NEVER guess
  const candidateIds = parsed.records.map((r) => r.sample_id);
  const { rows: foundRows } = await pool.query(
    'SELECT sample_id FROM samples WHERE sample_id = ANY($1::text[])',
    [candidateIds]
  );
  const existingSet = new Set(foundRows.map((r) => r.sample_id));

  const matched = [];
  const quarantined = [];
  parsed.records.forEach((rec) => {
    if (existingSet.has(rec.sample_id)) {
      matched.push({
        row_index: rec.row_index,
        sample_id: rec.sample_id,
        stage_key: rec.stage_key,
        result_type: rec.result_type,
        qc_status: rec.qc_status,
        summary: rec.summary
      });
    } else {
      quarantined.push({
        row_index: rec.row_index,
        raw_sample_id: rec.sample_id,
        reason: `Sample ID "${rec.sample_id}" tidak ditemukan di LIMS (dikarantina — sistem tidak menebak kecocokan)`
      });
    }
  });

  return {
    ok: true,
    import_type: importType,
    filename,
    payload_sha256: hash,
    is_duplicate: isDuplicate,
    existing_import_id: isDuplicate ? Number(dupRes.rows[0].import_id) : null,
    total_rows: parsed.records.length,
    matched,
    quarantined,
    errors: []
  };
}

// ---- Commit (Idempotent, Versioned, Quarantined, Audited) ----

async function commitImport(pool, actor, input) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, 'Peran Anda tidak diizinkan mengimpor hasil.');
  }
  const importType = String(input.import_type || '').trim();
  const filename = String(input.filename || '').trim();
  const rawText = String(input.raw_text || '');
  const hash = sha256Hex(rawText);

  const parsed = parseByType(importType, rawText, filename);
  if (!parsed.ok) {
    throw new ServiceError(422, `Validasi berkas impor gagal (${parsed.errors.length} kesalahan).`, parsed.errors);
  }

  return withTransaction(pool, async (client) => {
    // 1. Strict idempotency check
    const dupRes = await client.query(
      `SELECT import_id, matched_count, quarantined_count, imported_at
       FROM result_import_jobs
       WHERE import_type = $1 AND payload_sha256 = $2 AND status = 'committed'`,
      [importType, hash]
    );
    if (dupRes.rows.length > 0) {
      const existing = dupRes.rows[0];
      await recordAudit(client, {
        actorId: actor.id,
        actorRole: actor.role,
        action: 'RESULT_IMPORT_DUPLICATE',
        entityType: 'result_import_job',
        entityId: String(existing.import_id),
        after: { import_type: importType, filename, payload_sha256: hash, status: 'duplicate_skipped' }
      });
      return {
        ok: true,
        status: 'duplicate_skipped',
        existing_import_id: Number(existing.import_id),
        payload_sha256: hash,
        matched_count: 0,
        quarantined_count: 0,
        message: 'Berkas identik sudah pernah diimpor sebelumnya (idempoten — tidak ada data duplikat dibuat).'
      };
    }

    // 2. Strict exact matching against samples
    const candidateIds = parsed.records.map((r) => r.sample_id);
    const { rows: foundRows } = await client.query(
      'SELECT sample_id FROM samples WHERE sample_id = ANY($1::text[])',
      [candidateIds]
    );
    const existingSet = new Set(foundRows.map((r) => r.sample_id));

    const matchedRecs = [];
    const quarantinedRecs = [];
    parsed.records.forEach((rec) => {
      if (existingSet.has(rec.sample_id)) matchedRecs.push(rec);
      else quarantinedRecs.push(rec);
    });

    // 3. Create import job row
    const { rows: jobRows } = await client.query(
      `INSERT INTO result_import_jobs
        (import_type, filename, payload_sha256, status, total_rows, matched_count, quarantined_count, summary_jsonb, imported_by, imported_role)
       VALUES ($1, $2, $3, 'committed', $4, $5, $6, $7, $8, $9)
       RETURNING *`,
      [
        importType,
        filename,
        hash,
        parsed.records.length,
        matchedRecs.length,
        quarantinedRecs.length,
        JSON.stringify({ matched_ids: matchedRecs.map((r) => r.sample_id) }),
        actor.id,
        actor.role
      ]
    );
    const job = jobRows[0];
    const importId = Number(job.import_id);

    // 4. Attach versioned results for matched samples
    const attached = [];
    for (const rec of matchedRecs) {
      const { rows: verRows } = await client.query(
        'SELECT COALESCE(MAX(version_no), 0)::int AS max_v FROM sample_results WHERE sample_id = $1 AND result_type = $2',
        [rec.sample_id, rec.result_type]
      );
      const nextVer = (verRows[0].max_v || 0) + 1;

      await client.query(
        'UPDATE sample_results SET is_latest = FALSE WHERE sample_id = $1 AND result_type = $2 AND is_latest = TRUE',
        [rec.sample_id, rec.result_type]
      );

      const { rows: insRows } = await client.query(
        `INSERT INTO sample_results
          (import_id, sample_id, stage_key, result_type, batch_id, run_code, version_no, is_latest, qc_status, summary_jsonb, raw_payload_jsonb, report_path)
         VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, $8, $9, $10, $11)
         RETURNING result_id, sample_id, result_type, version_no, qc_status`,
        [
          importId,
          rec.sample_id,
          rec.stage_key,
          rec.result_type,
          rec.batch_id,
          rec.run_code,
          nextVer,
          rec.qc_status,
          JSON.stringify(rec.summary),
          JSON.stringify(rec.raw_payload),
          rec.report_path
        ]
      );
      attached.push({
        result_id: Number(insRows[0].result_id),
        sample_id: rec.sample_id,
        result_type: rec.result_type,
        version_no: nextVer,
        qc_status: rec.qc_status
      });

      if (rec.result_type === 'xpert' && rec.mtb_status) {
        await client.query(
          'UPDATE samples SET mtb_status = $2, updated_at = NOW() WHERE sample_id = $1',
          [rec.sample_id, rec.mtb_status]
        );
      }
    }

    // 5. Quarantine unmatched rows
    const quarantinedOut = [];
    for (const rec of quarantinedRecs) {
      const reason = `Sample ID "${rec.sample_id}" tidak ditemukan di LIMS (dikarantina — tidak ditebak)`;
      const { rows: qRows } = await client.query(
        `INSERT INTO import_quarantine_rows (import_id, row_index, raw_sample_id, reason, raw_row_jsonb)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING quarantine_id, row_index, raw_sample_id, reason`,
        [importId, rec.row_index, rec.sample_id, reason, JSON.stringify(rec.raw_payload)]
      );
      quarantinedOut.push({ ...qRows[0], quarantine_id: Number(qRows[0].quarantine_id) });
    }

    // 6. Append-only audit log
    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'RESULT_IMPORT_COMMIT',
      entityType: 'result_import_job',
      entityId: String(importId),
      after: {
        import_id: importId,
        import_type: importType,
        filename,
        payload_sha256: hash,
        matched_count: attached.length,
        quarantined_count: quarantinedOut.length
      }
    });

    return {
      ok: true,
      status: 'committed',
      import_id: importId,
      import_type: importType,
      payload_sha256: hash,
      matched_count: attached.length,
      quarantined_count: quarantinedOut.length,
      attached,
      quarantined: quarantinedOut
    };
  });
}

// ---- Query Sample Results & Import History (Role-Masked) ----

async function getMaskPairs(pool) {
  const { rows } = await pool.query('SELECT sample_id, research_code FROM research_pseudonyms');
  const byId = new Map(rows.map((r) => [r.sample_id, r.research_code]));
  const pairs = rows
    .map((r) => ({ raw: r.sample_id, masked: r.research_code }))
    .sort((a, b) => b.raw.length - a.raw.length);
  return { byId, pairs };
}

async function getSampleResults(pool, actor, inputSampleId) {
  const masked = isResearcher(actor.role);
  let realSampleId = inputSampleId;
  if (masked) {
    const m = await pool.query('SELECT sample_id FROM research_pseudonyms WHERE research_code = $1', [inputSampleId]);
    if (m.rows.length === 0) throw new ServiceError(404, `Sampel "${inputSampleId}" tidak ditemukan.`);
    realSampleId = m.rows[0].sample_id;
  }

  const { rows } = await pool.query(
    `SELECT sr.*, j.filename, j.import_type, j.imported_by
     FROM sample_results sr
     JOIN result_import_jobs j ON j.import_id = sr.import_id
     WHERE sr.sample_id = $1
     ORDER BY sr.result_type ASC, sr.version_no DESC`,
    [realSampleId]
  );

  const { byId, pairs } = masked ? await getMaskPairs(pool) : { byId: new Map(), pairs: [] };
  const maskJson = (obj) => (masked && obj ? JSON.parse(maskFreeText(JSON.stringify(obj), pairs, [])) : obj);

  const results = rows.map((r) => ({
    result_id: Number(r.result_id),
    import_id: Number(r.import_id),
    sample_id: masked ? (byId.get(r.sample_id) || 'RES-UNKNOWN') : r.sample_id,
    stage_key: r.stage_key,
    result_type: r.result_type,
    batch_id: r.batch_id,
    run_code: r.run_code,
    version_no: r.version_no,
    is_latest: Boolean(r.is_latest),
    qc_status: r.qc_status,
    summary: maskJson(r.summary_jsonb),
    report_path: masked ? maskFreeText(r.report_path, pairs, []) : r.report_path,
    filename: r.filename,
    imported_by: r.imported_by,
    imported_at: r.imported_at
  }));

  const latestByType = {};
  results.forEach((r) => {
    if (r.is_latest) latestByType[r.result_type] = r;
  });

  return {
    sample_id: masked ? (byId.get(realSampleId) || inputSampleId) : realSampleId,
    latest: latestByType,
    all_versions: results
  };
}

async function listImportJobs(pool, actor, { limit = 50 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const masked = isResearcher(actor.role);
  const { rows: jobs } = await pool.query(
    'SELECT * FROM result_import_jobs ORDER BY imported_at DESC, import_id DESC LIMIT $1',
    [safeLimit]
  );
  const { rows: quarantine } = await pool.query(
    `SELECT q.*, j.import_type, j.filename
     FROM import_quarantine_rows q
     JOIN result_import_jobs j ON j.import_id = q.import_id
     ORDER BY q.created_at DESC
     LIMIT 100`
  );

  const { pairs } = masked ? await getMaskPairs(pool) : { pairs: [] };

  return {
    jobs: jobs.map((j) => ({
      import_id: Number(j.import_id),
      import_type: j.import_type,
      filename: j.filename,
      payload_sha256: j.payload_sha256,
      status: j.status,
      total_rows: j.total_rows,
      matched_count: j.matched_count,
      quarantined_count: j.quarantined_count,
      imported_by: j.imported_by,
      imported_role: j.imported_role,
      imported_at: j.imported_at
    })),
    quarantine: quarantine.map((q) => ({
      quarantine_id: Number(q.quarantine_id),
      import_id: Number(q.import_id),
      import_type: q.import_type,
      filename: q.filename,
      row_index: q.row_index,
      raw_sample_id: masked ? '[ID disamarkan]' : q.raw_sample_id,
      reason: masked ? maskFreeText(q.reason, pairs, []) : q.reason,
      status: q.status,
      created_at: q.created_at
    }))
  };
}

module.exports = {
  VALID_IMPORT_TYPES,
  parseXpertCsv,
  parseSeqQcCsv,
  parsePipelineManifestJson,
  previewImport,
  commitImport,
  getSampleResults,
  listImportJobs
};

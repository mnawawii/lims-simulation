'use strict';

const { withTransaction } = require('./db.js');
const { recordAudit } = require('./audit.js');
const { canViewPii, isResearcher } = require('./rbac.js');
const wf = require('./workflow_service.js');
const invSvc = require('./inventory_service.js');

const { ServiceError } = wf;

const MASTER_COLUMNS = Object.freeze([
  { key: 'sample_id', label: 'ID Sampel', defaultVisible: true, pii: false },
  { key: 'patient_name', label: 'Nama Pasien', defaultVisible: true, pii: true },
  { key: 'patient_sex', label: 'Jenis Kelamin', defaultVisible: false, pii: true },
  { key: 'referral_code', label: 'Kode Rujukan', defaultVisible: true, pii: false, hideForResearcher: true },
  { key: 'specimen_type', label: 'Jenis Spesimen', defaultVisible: true, pii: false },
  { key: 'current_stage_label', label: 'Tahap Saat Ini', defaultVisible: true, pii: false },
  { key: 'workflow_status', label: 'Status Workflow', defaultVisible: true, pii: false },
  { key: 'mtb_status', label: 'Status MTB', defaultVisible: true, pii: false },
  { key: 'received_at', label: 'Tanggal Diterima', defaultVisible: true, pii: false },
  { key: 'completed_at', label: 'Tanggal Selesai', defaultVisible: false, pii: false },
  { key: 'items_count', label: 'Jumlah Item Fisik', defaultVisible: true, pii: false },
  { key: 'latest_qc_status', label: 'Status QC Terakhir', defaultVisible: true, pii: false },
  { key: 'latest_platform', label: 'Platform Sequencing', defaultVisible: true, pii: false },
  { key: 'latest_batch_id', label: 'Batch Terakhir', defaultVisible: false, pii: false },
  { key: 'xpert_result', label: 'Hasil Xpert', defaultVisible: false, pii: false },
  { key: 'lineage', label: 'Lineage TB', defaultVisible: false, pii: false },
  { key: 'resistance_summary', label: 'Ringkasan Resistensi', defaultVisible: false, pii: false },
  { key: 'cluster_id', label: 'Cluster ID', defaultVisible: false, pii: false }
]);

function allowedColumnsForRole(role) {
  const showPii = canViewPii(role);
  const masked = isResearcher(role);
  return MASTER_COLUMNS.filter((col) => {
    if (col.pii && !showPii) return false;
    if (col.hideForResearcher && masked) return false;
    return true;
  });
}

async function getFreezerCapacity(pool) {
  const res = await pool.query(`
    SELECT f.freezer_id, f.freezer_code, f.name AS freezer_name, f.temperature_c,
           b.box_id, b.box_code, b.label AS box_label,
           (b.rows_count * b.cols_count)::int AS total_slots,
           COUNT(i.item_id)::int AS occupied_slots
      FROM freezers f
      LEFT JOIN shelves sh ON sh.freezer_id = f.freezer_id
      LEFT JOIN storage_boxes b ON b.shelf_id = sh.shelf_id AND b.is_active = TRUE
      LEFT JOIN biospecimen_items i
        ON i.box_id = b.box_id
       AND i.status IN ('stored', 'checked_out')
     WHERE f.is_active = TRUE
     GROUP BY f.freezer_id, f.freezer_code, f.name, f.temperature_c,
              b.box_id, b.box_code, b.label, b.rows_count, b.cols_count
     ORDER BY f.freezer_code ASC, b.box_code ASC
  `);

  const freezerMap = new Map();
  const nearFullBoxes = [];
  let totalSlots = 0;
  let occupiedSlots = 0;

  for (const row of res.rows) {
    if (!freezerMap.has(row.freezer_code)) {
      freezerMap.set(row.freezer_code, {
        freezer_code: row.freezer_code,
        freezer_name: row.freezer_name,
        temperature_c: Number(row.temperature_c),
        total_slots: 0,
        occupied_slots: 0,
        boxes_count: 0
      });
    }
    if (row.box_id) {
      const f = freezerMap.get(row.freezer_code);
      const t = Number(row.total_slots || 0);
      const o = Number(row.occupied_slots || 0);
      f.total_slots += t;
      f.occupied_slots += o;
      f.boxes_count += 1;
      totalSlots += t;
      occupiedSlots += o;

      const pct = t > 0 ? Number(((o / t) * 100).toFixed(1)) : 0;
      if (pct >= 80) {
        nearFullBoxes.push({
          freezer_code: row.freezer_code,
          box_code: row.box_code,
          box_label: row.box_label,
          occupied_slots: o,
          total_slots: t,
          occupancy_pct: pct
        });
      }
    }
  }

  const freezers = Array.from(freezerMap.values()).map((f) => ({
    ...f,
    occupancy_pct: f.total_slots > 0 ? Number(((f.occupied_slots / f.total_slots) * 100).toFixed(1)) : 0
  }));

  return {
    total_slots: totalSlots,
    occupied_slots: occupiedSlots,
    occupancy_pct: totalSlots > 0 ? Number(((occupiedSlots / totalSlots) * 100).toFixed(1)) : 0,
    freezers,
    near_full_boxes: nearFullBoxes
  };
}

async function getDashboardSummary(pool, actor) {
  const [
    stageRes,
    totalsRes,
    qcEvalRes,
    qcBatchRes,
    freezerCap,
    tatSummary,
    invWarnings
  ] = await Promise.all([
    pool.query(`
      SELECT ws.stage_key, ws.label, ws.sort_order, ws.is_terminal,
             COUNT(s.sample_id)::int AS sample_count
        FROM workflow_stages ws
        LEFT JOIN samples s ON s.current_stage_key = ws.stage_key
       WHERE ws.is_active = TRUE
       GROUP BY ws.stage_key, ws.label, ws.sort_order, ws.is_terminal
       ORDER BY ws.sort_order ASC
    `),
    pool.query(`
      SELECT COUNT(*)::int AS total_samples,
             COUNT(*) FILTER (WHERE workflow_status = 'in_progress')::int AS active_samples,
             COUNT(*) FILTER (WHERE workflow_status = 'decision_needed')::int AS decision_queue_count,
             COUNT(*) FILTER (WHERE workflow_status = 'completed')::int AS completed_samples,
             COUNT(*) FILTER (WHERE workflow_status = 'stopped')::int AS stopped_samples
        FROM samples
    `),
    pool.query(`
      SELECT COUNT(*)::int AS total_evaluations,
             COUNT(*) FILTER (WHERE status = 'PASS')::int AS pass_count,
             COUNT(*) FILTER (WHERE status = 'WARN')::int AS warn_count,
             COUNT(*) FILTER (WHERE status = 'FAIL')::int AS fail_count
        FROM qc_evaluations
    `),
    pool.query(`
      SELECT COUNT(*)::int AS total_batches,
             COUNT(*) FILTER (WHERE batch_status = 'flagged_control_fail')::int AS flagged_control_batches
        FROM qc_batches
    `),
    getFreezerCapacity(pool),
    wf.getTatSummary(pool, actor),
    invSvc.getInventoryWarnings(pool)
  ]);

  const totals = totalsRes.rows[0] || {
    total_samples: 0,
    active_samples: 0,
    decision_queue_count: 0,
    completed_samples: 0,
    stopped_samples: 0
  };
  const qcE = qcEvalRes.rows[0] || { total_evaluations: 0, pass_count: 0, warn_count: 0, fail_count: 0 };
  const qcB = qcBatchRes.rows[0] || { total_batches: 0, flagged_control_batches: 0 };
  const failRatePct =
    qcE.total_evaluations > 0
      ? Number(((qcE.fail_count / qcE.total_evaluations) * 100).toFixed(1))
      : 0;

  return {
    generated_at: new Date().toISOString(),
    totals: {
      total_samples: Number(totals.total_samples),
      active_samples: Number(totals.active_samples),
      decision_queue_count: Number(totals.decision_queue_count),
      stuck_samples_count: tatSummary.stuck_count,
      completed_samples: Number(totals.completed_samples),
      stopped_samples: Number(totals.stopped_samples)
    },
    samples_per_stage: stageRes.rows.map((r) => ({
      stage_key: r.stage_key,
      label: r.label,
      sort_order: Number(r.sort_order),
      is_terminal: Boolean(r.is_terminal),
      sample_count: Number(r.sample_count)
    })),
    turnaround_times: {
      per_stage: tatSummary.per_stage,
      end_to_end: {
        completed_samples: tatSummary.end_to_end_completed_count || 0,
        avg_days: tatSummary.end_to_end_avg_days || 0,
        avg_hours: tatSummary.end_to_end_avg_days ? Number((tatSummary.end_to_end_avg_days * 24).toFixed(1)) : 0
      }
    },
    qc: {
      total_evaluations: Number(qcE.total_evaluations),
      pass_count: Number(qcE.pass_count),
      warn_count: Number(qcE.warn_count),
      fail_count: Number(qcE.fail_count),
      failure_rate_pct: failRatePct,
      total_batches: Number(qcB.total_batches),
      flagged_control_batches: Number(qcB.flagged_control_batches)
    },
    freezer_capacity: freezerCap,
    inventory_and_equipment: invWarnings.summary
  };
}

async function listNotifications(pool, actor, { includeAcknowledged = false } = {}) {
  const [decisionQueue, tatSummary, freezerCap, invWarnings, ackRes] = await Promise.all([
    wf.getDecisionQueue(pool, actor),
    wf.getTatSummary(pool, actor),
    getFreezerCapacity(pool),
    invSvc.getInventoryWarnings(pool),
    pool.query(
      'SELECT notif_key, acknowledged_at FROM notification_acknowledgements WHERE actor_id = $1',
      [actor.id]
    )
  ]);

  const ackMap = new Map(ackRes.rows.map((r) => [r.notif_key, r.acknowledged_at]));
  const items = [];

  for (const d of decisionQueue) {
    const key = `decision:${d.sample_id}`;
    items.push({
      notif_key: key,
      category: 'decision_needed',
      severity: 'error',
      title: `Keputusan diperlukan: ${d.sample_id}`,
      message: `Tahap ${d.current_stage_label || d.current_stage_key} menunggu keputusan (lanjut / henti / ulang).`,
      entity_ref: d.sample_id,
      acknowledged: ackMap.has(key),
      acknowledged_at: ackMap.get(key) || null
    });
  }

  for (const s of tatSummary.stuck_samples || []) {
    const stKey = s.current_stage_key || s.stage_key || 'unknown';
    const stLabel = s.current_stage_label || s.stage_label || stKey;
    const elapsedDays = s.current_stage_elapsed_days ?? 0;
    const thresholdDays = s.stuck_threshold_days ?? 0;
    const key = `stuck:${s.sample_id}:${stKey}`;
    items.push({
      notif_key: key,
      category: 'stuck_sample',
      severity: 'warn',
      title: `Sampel tertahan: ${s.sample_id}`,
      message: `Di tahap ${stLabel} selama ${elapsedDays} hari (batas SLA ${thresholdDays} hari).`,
      entity_ref: s.sample_id,
      acknowledged: ackMap.has(key),
      acknowledged_at: ackMap.get(key) || null
    });
  }

  for (const b of freezerCap.near_full_boxes || []) {
    const key = `box_near_full:${b.box_code}`;
    items.push({
      notif_key: key,
      category: 'near_full_box',
      severity: b.occupancy_pct >= 95 ? 'error' : 'warn',
      title: `Kotak hampir penuh: ${b.box_code}`,
      message: `${b.box_label} (${b.freezer_code}) terisi ${b.occupied_slots}/${b.total_slots} slot (${b.occupancy_pct}%).`,
      entity_ref: b.box_code,
      acknowledged: ackMap.has(key),
      acknowledged_at: ackMap.get(key) || null
    });
  }

  for (const rw of invWarnings.reagent_warnings || []) {
    const key = `reagent:${rw.reagent_code}:${rw.code}`;
    items.push({
      notif_key: key,
      category: 'reagent_warning',
      severity: rw.severity || 'warn',
      title: `Reagen ${rw.reagent_code}: ${rw.code}`,
      message: rw.message,
      entity_ref: rw.reagent_code,
      acknowledged: ackMap.has(key),
      acknowledged_at: ackMap.get(key) || null
    });
  }

  for (const ew of invWarnings.equipment_warnings || []) {
    const key = `equipment:${ew.equipment_code}:${ew.code}`;
    items.push({
      notif_key: key,
      category: 'equipment_warning',
      severity: ew.severity || 'warn',
      title: `Peralatan ${ew.equipment_code}: ${ew.code}`,
      message: ew.message,
      entity_ref: ew.equipment_code,
      acknowledged: ackMap.has(key),
      acknowledged_at: ackMap.get(key) || null
    });
  }

  const unreadCount = items.filter((i) => !i.acknowledged).length;
  const visible = includeAcknowledged ? items : items.filter((i) => !i.acknowledged);

  return {
    generated_at: new Date().toISOString(),
    total: items.length,
    unread_count: unreadCount,
    items: visible
  };
}

async function acknowledgeNotification(pool, actor, notifKey) {
  const key = String(notifKey || '').trim();
  if (!key) {
    throw new ServiceError(400, 'notif_key wajib diisi.');
  }
  await pool.query(
    `INSERT INTO notification_acknowledgements (notif_key, actor_id, actor_role)
     VALUES ($1, $2, $3)
     ON CONFLICT (notif_key, actor_id) DO NOTHING`,
    [key, actor.id, actor.role]
  );
  return { acknowledged: true, notif_key: key };
}

function buildMasterFilterSql(actor, filters) {
  const showPii = canViewPii(actor.role);
  const masked = isResearcher(actor.role);
  const where = [];
  const params = [];

  const q = String(filters.q || '').trim();
  if (q) {
    params.push(`%${q}%`);
    const p = `$${params.length}`;
    if (masked) {
      // Researcher can ONLY search by pseudonymous research_code or specimen_type — never raw sample_id or patient PII
      where.push(`(rp.research_code ILIKE ${p} OR s.specimen_type ILIKE ${p})`);
    } else if (showPii) {
      where.push(`(s.sample_id ILIKE ${p} OR rp.research_code ILIKE ${p} OR s.referral_code ILIKE ${p} OR p.full_name ILIKE ${p})`);
    } else {
      where.push(`(s.sample_id ILIKE ${p} OR rp.research_code ILIKE ${p} OR s.referral_code ILIKE ${p})`);
    }
  }

  if (filters.stage_key) {
    params.push(String(filters.stage_key).trim());
    where.push(`s.current_stage_key = $${params.length}`);
  }
  if (filters.workflow_status) {
    params.push(String(filters.workflow_status).trim());
    where.push(`s.workflow_status = $${params.length}`);
  }
  if (filters.mtb_status) {
    params.push(String(filters.mtb_status).trim());
    where.push(`s.mtb_status = $${params.length}`);
  }
  if (filters.date_from) {
    params.push(String(filters.date_from).trim());
    where.push(`s.received_at >= $${params.length}::date`);
  }
  if (filters.date_to) {
    params.push(String(filters.date_to).trim());
    where.push(`s.received_at < ($${params.length}::date + INTERVAL '1 day')`);
  }
  if (filters.qc_status) {
    params.push(String(filters.qc_status).trim().toUpperCase());
    where.push(`COALESCE(lqc.status, '') = $${params.length}`);
  }
  if (filters.platform_key) {
    params.push(String(filters.platform_key).trim().toLowerCase());
    where.push(`COALESCE(lseq.platform_key, '') = $${params.length}`);
  }

  return {
    whereSql: where.length ? `WHERE ${where.join(' AND ')}` : '',
    params
  };
}

function projectMasterRow(row, actor) {
  const showPii = canViewPii(actor.role);
  const masked = isResearcher(actor.role);
  const out = {
    sample_id: masked ? (row.research_code || 'RES-UNKNOWN') : row.sample_id,
    specimen_type: row.specimen_type,
    current_stage_key: row.current_stage_key,
    current_stage_label: row.current_stage_label || row.current_stage_key,
    workflow_status: row.workflow_status,
    mtb_status: row.mtb_status,
    received_at: row.received_at instanceof Date ? row.received_at.toISOString() : row.received_at,
    completed_at: row.completed_at ? (row.completed_at instanceof Date ? row.completed_at.toISOString() : row.completed_at) : '',
    items_count: Number(row.items_count || 0),
    latest_qc_status: row.latest_qc_status || '',
    latest_platform: row.latest_platform || '',
    latest_batch_id: row.latest_batch_id || '',
    xpert_result: row.xpert_result || '',
    lineage: row.lineage || '',
    resistance_summary: row.resistance_summary || '',
    cluster_id: row.cluster_id || ''
  };

  if (!masked) {
    out.referral_code = row.referral_code || '';
  }
  if (showPii) {
    out.patient_name = row.full_name || '';
    out.patient_sex = row.sex || '';
  }
  return out;
}

const MASTER_FROM_SQL = `
  FROM samples s
  LEFT JOIN workflow_stages ws ON ws.stage_key = s.current_stage_key
  LEFT JOIN research_pseudonyms rp ON rp.sample_id = s.sample_id
  LEFT JOIN patients_pii p ON p.patient_uuid = s.patient_uuid
  LEFT JOIN LATERAL (
    SELECT COUNT(*)::int AS cnt FROM biospecimen_items bi WHERE bi.sample_id = s.sample_id
  ) ic ON TRUE
  LEFT JOIN LATERAL (
    SELECT qe.status
      FROM qc_evaluations qe
     WHERE qe.sample_id = s.sample_id
     ORDER BY qe.evaluated_at DESC, qe.evaluation_id DESC
     LIMIT 1
  ) lqc ON TRUE
  LEFT JOIN LATERAL (
    SELECT sb.platform_key, sb.batch_id
      FROM batch_items bi2
      JOIN sequencing_batches sb ON sb.batch_id = bi2.batch_id
     WHERE bi2.sample_id = s.sample_id
     ORDER BY bi2.created_at DESC, bi2.batch_item_id DESC
     LIMIT 1
  ) lseq ON TRUE
  LEFT JOIN LATERAL (
    SELECT sr.summary_jsonb
      FROM sample_results sr
     WHERE sr.sample_id = s.sample_id AND sr.result_type = 'xpert' AND sr.is_latest = TRUE
     ORDER BY sr.version_no DESC
     LIMIT 1
  ) lx ON TRUE
  LEFT JOIN LATERAL (
    SELECT sr.summary_jsonb
      FROM sample_results sr
     WHERE sr.sample_id = s.sample_id AND sr.result_type = 'genomics_manifest' AND sr.is_latest = TRUE
     ORDER BY sr.version_no DESC
     LIMIT 1
  ) lg ON TRUE
`;

async function searchMasterSamples(pool, actor, filters = {}, { forExport = false } = {}) {
  const page = Math.max(1, Number(filters.page || 1));
  const pageSize = forExport ? 20000 : Math.min(200, Math.max(1, Number(filters.page_size || 50)));
  const offset = forExport ? 0 : (page - 1) * pageSize;

  const { whereSql, params } = buildMasterFilterSql(actor, filters);
  const countSql = `SELECT COUNT(*)::int AS total ${MASTER_FROM_SQL} ${whereSql}`;

  const dataParams = params.concat([pageSize, offset]);
  const limitIdx = params.length + 1;
  const offsetIdx = params.length + 2;

  const dataSql = `
    SELECT s.sample_id, rp.research_code, s.referral_code, s.specimen_type,
           s.current_stage_key, ws.label AS current_stage_label,
           s.workflow_status, s.mtb_status, s.received_at, s.completed_at,
           p.full_name, p.sex,
           COALESCE(ic.cnt, 0) AS items_count,
           lqc.status AS latest_qc_status,
           lseq.platform_key AS latest_platform,
           lseq.batch_id AS latest_batch_id,
           COALESCE(lx.summary_jsonb->>'mtb_result', '') AS xpert_result,
           COALESCE(lg.summary_jsonb->>'lineage', '') AS lineage,
           COALESCE(lg.summary_jsonb->>'resistance_summary', '') AS resistance_summary,
           COALESCE(lg.summary_jsonb->>'cluster_id', '') AS cluster_id
      ${MASTER_FROM_SQL}
      ${whereSql}
     ORDER BY s.received_at DESC, s.sample_id ASC
     LIMIT $${limitIdx} OFFSET $${offsetIdx}
  `;

  const [countRes, rowsRes] = await Promise.all([
    pool.query(countSql, params),
    pool.query(dataSql, dataParams)
  ]);

  const total = Number(countRes.rows[0]?.total || 0);
  const rows = rowsRes.rows.map((r) => projectMasterRow(r, actor));

  return {
    total,
    page,
    page_size: pageSize,
    total_pages: Math.max(1, Math.ceil(total / pageSize)),
    masked: isResearcher(actor.role),
    available_columns: allowedColumnsForRole(actor.role),
    rows
  };
}

function escapeCsvCell(val) {
  const s = val === null || val === undefined ? '' : String(val);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function escapeXml(val) {
  return String(val === null || val === undefined ? '' : val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function exportMasterSamples(pool, actor, filters = {}) {
  const format = String(filters.format || 'csv').trim().toLowerCase();
  if (format !== 'csv' && format !== 'excel') {
    throw new ServiceError(400, `Format ekspor tidak valid: "${format}". Gunakan "csv" atau "excel".`);
  }

  const allowed = allowedColumnsForRole(actor.role);
  const allowedMap = new Map(allowed.map((c) => [c.key, c]));

  let requestedKeys = [];
  if (Array.isArray(filters.columns)) {
    requestedKeys = filters.columns.map((c) => String(c).trim()).filter(Boolean);
  } else if (typeof filters.columns === 'string' && filters.columns.trim()) {
    requestedKeys = filters.columns.split(',').map((c) => c.trim()).filter(Boolean);
  }

  // Strictly intersect with role-allowed columns (never allow researcher to request patient_name!)
  let selectedCols = requestedKeys
    .filter((k) => allowedMap.has(k))
    .map((k) => allowedMap.get(k));
  if (selectedCols.length === 0) {
    selectedCols = allowed.filter((c) => c.defaultVisible);
  }

  const data = await searchMasterSamples(pool, actor, filters, { forExport: true });

  let content = '';
  let contentType = 'text/csv; charset=utf-8';
  let ext = 'csv';

  if (format === 'csv') {
    const header = selectedCols.map((c) => escapeCsvCell(c.label)).join(',');
    const lines = data.rows.map((row) =>
      selectedCols.map((c) => escapeCsvCell(row[c.key])).join(',')
    );
    content = '\uFEFF' + [header, ...lines].join('\r\n') + '\r\n';
  } else {
    contentType = 'application/vnd.ms-excel; charset=utf-8';
    ext = 'xls';
    const headerRow = `<Row>${selectedCols
      .map((c) => `<Cell><Data ss:Type="String">${escapeXml(c.label)}</Data></Cell>`)
      .join('')}</Row>`;
    const bodyRows = data.rows
      .map(
        (row) =>
          `<Row>${selectedCols
            .map((c) => `<Cell><Data ss:Type="String">${escapeXml(row[c.key] ?? '')}</Data></Cell>`)
            .join('')}</Row>`
      )
      .join('\n');
    content = `<?xml version="1.0" encoding="UTF-8"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
 xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
 <Worksheet ss:Name="MasterSamples">
  <Table>
   ${headerRow}
   ${bodyRows}
  </Table>
 </Worksheet>
</Workbook>\n`;
  }

  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  const filename = `lims_master_${isResearcher(actor.role) ? 'masked_' : ''}${stamp}.${ext}`;

  await withTransaction(pool, async (client) => {
    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'MASTER_EXPORT',
      entityType: 'master_samples',
      entityId: filename,
      after: {
        format,
        filename,
        row_count: data.rows.length,
        columns: selectedCols.map((c) => c.key),
        masked: isResearcher(actor.role),
        filters: {
          q: filters.q || '',
          stage_key: filters.stage_key || '',
          workflow_status: filters.workflow_status || '',
          mtb_status: filters.mtb_status || '',
          qc_status: filters.qc_status || '',
          platform_key: filters.platform_key || ''
        }
      }
    });
  });

  return {
    filename,
    contentType,
    content,
    row_count: data.rows.length,
    columns: selectedCols.map((c) => c.key)
  };
}

async function listSavedViews(pool, actor) {
  const res = await pool.query(
    `SELECT * FROM saved_search_views
      WHERE (owner_role = $1 AND owner_user = $2) OR is_shared = TRUE
      ORDER BY created_at DESC, view_id DESC`,
    [actor.role, actor.id]
  );
  return res.rows;
}

async function createSavedView(pool, actor, payload) {
  const name = String(payload.name || '').trim();
  if (!name) {
    throw new ServiceError(400, 'Nama tampilan tersimpan wajib diisi.');
  }
  const filters = payload.filters && typeof payload.filters === 'object' ? payload.filters : {};
  const columns = Array.isArray(payload.columns) ? payload.columns.map(String) : [];
  const isShared = Boolean(payload.is_shared);

  return withTransaction(pool, async (client) => {
    const ins = await client.query(
      `INSERT INTO saved_search_views (name, owner_role, owner_user, filters_jsonb, columns_jsonb, is_shared)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6)
       RETURNING *`,
      [name, actor.role, actor.id, JSON.stringify(filters), JSON.stringify(columns), isShared]
    );
    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'SAVED_VIEW_CREATE',
      entityType: 'saved_search_views',
      entityId: String(ins.rows[0].view_id),
      after: ins.rows[0]
    });
    return ins.rows[0];
  });
}

async function deleteSavedView(pool, actor, viewId) {
  const id = Number(viewId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new ServiceError(400, 'view_id tidak valid.');
  }
  return withTransaction(pool, async (client) => {
    const ex = await client.query('SELECT * FROM saved_search_views WHERE view_id = $1', [id]);
    if (!ex.rows.length) {
      throw new ServiceError(404, `Tampilan #${id} tidak ditemukan.`);
    }
    const row = ex.rows[0];
    if (actor.role !== 'admin' && (row.owner_role !== actor.role || row.owner_user !== actor.id)) {
      throw new ServiceError(403, 'Anda hanya dapat menghapus tampilan milik sendiri.');
    }
    await client.query('DELETE FROM saved_search_views WHERE view_id = $1', [id]);
    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'SAVED_VIEW_DELETE',
      entityType: 'saved_search_views',
      entityId: String(id),
      before: row
    });
    return { deleted: true, view_id: id };
  });
}

module.exports = {
  MASTER_COLUMNS,
  allowedColumnsForRole,
  getDashboardSummary,
  listNotifications,
  acknowledgeNotification,
  searchMasterSamples,
  exportMasterSamples,
  listSavedViews,
  createSavedView,
  deleteSavedView
};

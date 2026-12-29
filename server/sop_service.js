'use strict';

const { withTransaction } = require('./db.js');
const { recordAudit } = require('./audit.js');
const { canWriteWorkflow, isResearcher, maskFreeText } = require('./rbac.js');
const { ServiceError } = require('./workflow_service.js');

function normalizeSteps(steps) {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new ServiceError(400, 'SOP wajib memiliki minimal 1 langkah (steps).');
  }
  return steps.map((st, idx) => {
    const title = String(st && st.title ? st.title : '').trim();
    if (!title) throw new ServiceError(400, `Langkah #${idx + 1} wajib memiliki judul (title).`);
    return {
      step_no: idx + 1,
      title,
      instructions: String(st.instructions || '').trim(),
      duration_min: st.duration_min !== undefined && st.duration_min !== null && st.duration_min !== '' ? Number(st.duration_min) : null,
      temperature_c: st.temperature_c !== undefined && st.temperature_c !== null && st.temperature_c !== '' ? Number(st.temperature_c) : null,
      reagent: String(st.reagent || '').trim(),
      checkpoint: Boolean(st.checkpoint)
    };
  });
}

function normalizeAttachments(attachments) {
  if (!Array.isArray(attachments)) return [];
  return attachments
    .map((a) => ({
      name: String((a && a.name) || '').trim(),
      url: String((a && a.url) || '').trim()
    }))
    .filter((a) => a.name);
}

async function resolveSop(client, sopIdOrCode) {
  const raw = String(sopIdOrCode || '').trim();
  const isNum = /^\d+$/.test(raw);
  const { rows } = await client.query(
    isNum
      ? 'SELECT * FROM sops WHERE sop_id = $1'
      : 'SELECT * FROM sops WHERE UPPER(sop_code) = UPPER($1)',
    [isNum ? Number(raw) : raw]
  );
  if (rows.length === 0) throw new ServiceError(404, `SOP "${sopIdOrCode}" tidak ditemukan.`);
  return rows[0];
}

// ---- SOP Library & Immutable Versioning ----

async function listSops(pool, { stageKey } = {}) {
  const params = [];
  let where = 'WHERE s.is_active = TRUE';
  if (stageKey) {
    params.push(stageKey);
    where += ` AND s.linked_stage_key = $${params.length}`;
  }
  const { rows } = await pool.query(
    `SELECT s.*,
            ws.label AS linked_stage_label,
            cv.version_id AS current_version_id,
            cv.version_no AS current_version_no,
            cv.approver AS current_approver,
            cv.approved_at AS current_approved_at,
            jsonb_array_length(cv.steps_jsonb) AS step_count,
            (SELECT COUNT(*)::int FROM sop_versions v WHERE v.sop_id = s.sop_id) AS version_count,
            (SELECT COUNT(*)::int FROM sop_executions e WHERE e.sop_id = s.sop_id) AS execution_count
     FROM sops s
     LEFT JOIN workflow_stages ws ON ws.stage_key = s.linked_stage_key
     LEFT JOIN sop_versions cv ON cv.sop_id = s.sop_id AND cv.is_current = TRUE
     ${where}
     ORDER BY s.sop_code ASC`,
    params
  );
  return rows.map((r) => ({
    sop_id: Number(r.sop_id),
    sop_code: r.sop_code,
    title: r.title,
    purpose: r.purpose,
    owner: r.owner,
    linked_stage_key: r.linked_stage_key,
    linked_stage_label: r.linked_stage_label || null,
    current_version_id: r.current_version_id ? Number(r.current_version_id) : null,
    current_version_no: Number(r.current_version_no || 0),
    current_approver: r.current_approver || '',
    current_approved_at: r.current_approved_at,
    step_count: Number(r.step_count || 0),
    version_count: Number(r.version_count || 0),
    execution_count: Number(r.execution_count || 0)
  }));
}

async function getSopDetail(pool, sopIdOrCode) {
  const client = await pool.connect();
  try {
    const sop = await resolveSop(client, sopIdOrCode);
    const { rows: versions } = await client.query(
      'SELECT * FROM sop_versions WHERE sop_id = $1 ORDER BY version_no DESC',
      [sop.sop_id]
    );
    return {
      sop: { ...sop, sop_id: Number(sop.sop_id) },
      versions: versions.map((v) => ({
        version_id: Number(v.version_id),
        sop_id: Number(v.sop_id),
        version_no: v.version_no,
        change_note: v.change_note,
        approver: v.approver,
        approved_at: v.approved_at,
        steps: v.steps_jsonb,
        attachments: v.attachments_jsonb,
        is_current: Boolean(v.is_current),
        created_by: v.created_by,
        created_at: v.created_at
      }))
    };
  } finally {
    client.release();
  }
}

async function createSop(pool, actor, input) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, 'Peran Anda tidak diizinkan membuat SOP.');
  }
  const sopCode = String(input.sop_code || '').trim().toUpperCase();
  const title = String(input.title || '').trim();
  const purpose = String(input.purpose || '').trim();
  const owner = String(input.owner || actor.id).trim();
  const linkedStageKey = input.linked_stage_key ? String(input.linked_stage_key).trim() : null;
  const approver = String(input.approver || actor.id).trim();
  const changeNote = String(input.change_note || 'Rilis awal v1').trim();
  const steps = normalizeSteps(input.steps);
  const attachments = normalizeAttachments(input.attachments);

  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,47}$/.test(sopCode)) {
    throw new ServiceError(400, 'sop_code harus 2–48 karakter alfanumerik/.-_.');
  }
  if (!title) throw new ServiceError(400, 'Judul SOP wajib diisi.');

  return withTransaction(pool, async (client) => {
    const dup = await client.query('SELECT 1 FROM sops WHERE UPPER(sop_code) = UPPER($1)', [sopCode]);
    if (dup.rows.length > 0) throw new ServiceError(409, `SOP "${sopCode}" sudah ada.`);

    if (linkedStageKey) {
      const st = await client.query('SELECT 1 FROM workflow_stages WHERE stage_key = $1', [linkedStageKey]);
      if (st.rows.length === 0) throw new ServiceError(404, `Tahapan "${linkedStageKey}" tidak ditemukan.`);
    }

    const { rows: sRows } = await client.query(
      `INSERT INTO sops (sop_code, title, purpose, owner, linked_stage_key)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [sopCode, title, purpose, owner, linkedStageKey]
    );
    const sop = sRows[0];

    const { rows: vRows } = await client.query(
      `INSERT INTO sop_versions (sop_id, version_no, change_note, approver, steps_jsonb, attachments_jsonb, is_current, created_by)
       VALUES ($1, 1, $2, $3, $4, $5, TRUE, $6)
       RETURNING *`,
      [sop.sop_id, changeNote, approver, JSON.stringify(steps), JSON.stringify(attachments), actor.id]
    );

    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'SOP_CREATE',
      entityType: 'sop',
      entityId: sopCode,
      after: { sop_code: sopCode, title, version_no: 1, linked_stage_key: linkedStageKey, step_count: steps.length }
    });

    return {
      sop: { ...sop, sop_id: Number(sop.sop_id) },
      version: { ...vRows[0], version_id: Number(vRows[0].version_id), steps }
    };
  });
}

async function publishNewVersion(pool, actor, sopIdOrCode, input) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, 'Peran Anda tidak diizinkan menerbitkan versi baru SOP.');
  }
  const changeNote = String(input.change_note || '').trim();
  const approver = String(input.approver || '').trim();
  if (changeNote.length < 3) throw new ServiceError(400, 'change_note wajib diisi minimal 3 karakter.');
  if (!approver) throw new ServiceError(400, 'approver wajib diisi saat menerbitkan versi baru SOP.');
  const steps = normalizeSteps(input.steps);
  const attachments = normalizeAttachments(input.attachments);

  return withTransaction(pool, async (client) => {
    const sop = await resolveSop(client, sopIdOrCode);
    const { rows: maxRows } = await client.query(
      'SELECT COALESCE(MAX(version_no), 0)::int AS max_v FROM sop_versions WHERE sop_id = $1',
      [sop.sop_id]
    );
    const nextVer = (maxRows[0].max_v || 0) + 1;

    // Only toggle is_current on previous versions (content remains immutable!)
    await client.query(
      'UPDATE sop_versions SET is_current = FALSE WHERE sop_id = $1 AND is_current = TRUE',
      [sop.sop_id]
    );

    const { rows: vRows } = await client.query(
      `INSERT INTO sop_versions (sop_id, version_no, change_note, approver, steps_jsonb, attachments_jsonb, is_current, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, TRUE, $7)
       RETURNING *`,
      [sop.sop_id, nextVer, changeNote, approver, JSON.stringify(steps), JSON.stringify(attachments), actor.id]
    );

    await client.query('UPDATE sops SET updated_at = NOW() WHERE sop_id = $1', [sop.sop_id]);

    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'SOP_VERSION_PUBLISH',
      entityType: 'sop',
      entityId: sop.sop_code,
      before: { version_no: nextVer - 1 },
      after: { version_no: nextVer, change_note: changeNote, approver, step_count: steps.length }
    });

    return {
      version: {
        ...vRows[0],
        version_id: Number(vRows[0].version_id),
        sop_id: Number(sop.sop_id),
        steps
      }
    };
  });
}

// ---- SOP Execution Records (Pinned to Exact Version Used) ----

async function getMaskHelpers(pool) {
  const { rows } = await pool.query('SELECT sample_id, research_code FROM research_pseudonyms');
  const byId = new Map(rows.map((r) => [r.sample_id, r.research_code]));
  const pairs = rows
    .map((r) => ({ raw: r.sample_id, masked: r.research_code }))
    .sort((a, b) => b.raw.length - a.raw.length);
  return { byId, pairs };
}

function projectExecution(row, masked, maskHelpers) {
  const sids = Array.isArray(row.linked_sample_ids) ? row.linked_sample_ids : [];
  const projectedSids = masked
    ? sids.map((id) => maskHelpers.byId.get(id) || maskFreeText(id, maskHelpers.pairs, []))
    : sids;

  return {
    execution_id: Number(row.execution_id),
    sop_id: Number(row.sop_id),
    sop_code: row.sop_code,
    sop_title: row.sop_title,
    version_id: Number(row.version_id),
    version_no: row.version_no_snapshot,
    version_is_current: Boolean(row.version_is_current),
    version_steps: row.steps_jsonb || [],
    executed_by: row.executed_by,
    executed_role: row.executed_role,
    linked_sample_ids: projectedSids,
    linked_batch_id: row.linked_batch_id,
    reagent_lots: row.reagent_lots_jsonb || [],
    step_completions: row.step_completions_jsonb || [],
    deviations: row.deviations_jsonb || [],
    status: row.status,
    signed_off_by: row.signed_off_by,
    signed_off_at: row.signed_off_at,
    notes: masked ? maskFreeText(row.notes, maskHelpers.pairs, []) : row.notes,
    started_at: row.started_at,
    completed_at: row.completed_at
  };
}

async function listExecutions(pool, actor, { sopId, limit = 50 } = {}) {
  const params = [];
  let where = '';
  if (sopId) {
    params.push(Number(sopId));
    where = 'WHERE e.sop_id = $1';
  }
  params.push(Math.min(Math.max(Number(limit) || 50, 1), 200));

  const { rows } = await pool.query(
    `SELECT e.*, s.sop_code, s.title AS sop_title, v.steps_jsonb, v.is_current AS version_is_current
     FROM sop_executions e
     JOIN sops s ON s.sop_id = e.sop_id
     JOIN sop_versions v ON v.version_id = e.version_id
     ${where}
     ORDER BY e.started_at DESC, e.execution_id DESC
     LIMIT $${params.length}`,
    params
  );

  const masked = isResearcher(actor.role);
  const helpers = masked ? await getMaskHelpers(pool) : { byId: new Map(), pairs: [] };
  return rows.map((r) => projectExecution(r, masked, helpers));
}

async function getExecutionDetail(pool, actor, execId) {
  const { rows } = await pool.query(
    `SELECT e.*, s.sop_code, s.title AS sop_title, v.steps_jsonb, v.is_current AS version_is_current
     FROM sop_executions e
     JOIN sops s ON s.sop_id = e.sop_id
     JOIN sop_versions v ON v.version_id = e.version_id
     WHERE e.execution_id = $1`,
    [Number(execId)]
  );
  if (rows.length === 0) throw new ServiceError(404, `Eksekusi SOP #${execId} tidak ditemukan.`);
  const masked = isResearcher(actor.role);
  const helpers = masked ? await getMaskHelpers(pool) : { byId: new Map(), pairs: [] };
  return projectExecution(rows[0], masked, helpers);
}

async function startExecution(pool, actor, input) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, 'Peran Anda tidak diizinkan menjalankan eksekusi SOP.');
  }
  const sopRef = input.sop_id || input.sop_code;
  if (!sopRef) throw new ServiceError(400, 'sop_id atau sop_code wajib diisi.');

  const linkedSampleIds = Array.isArray(input.linked_sample_ids)
    ? input.linked_sample_ids.map((s) => String(s).trim()).filter(Boolean)
    : [];
  const linkedBatchId = String(input.linked_batch_id || '').trim();
  const reagentLots = Array.isArray(input.reagent_lots) ? input.reagent_lots : [];
  const notes = String(input.notes || '').trim();

  return withTransaction(pool, async (client) => {
    const sop = await resolveSop(client, sopRef);
    const vRes = input.version_id
      ? await client.query('SELECT * FROM sop_versions WHERE sop_id = $1 AND version_id = $2', [sop.sop_id, Number(input.version_id)])
      : await client.query('SELECT * FROM sop_versions WHERE sop_id = $1 AND is_current = TRUE', [sop.sop_id]);
    if (vRes.rows.length === 0) throw new ServiceError(404, `Versi SOP aktif untuk "${sop.sop_code}" tidak ditemukan.`);
    const ver = vRes.rows[0];

    const initialCompletions = (ver.steps_jsonb || []).map((st) => ({
      step_no: st.step_no,
      completed: false,
      note: '',
      completed_at: null
    }));

    const { rows } = await client.query(
      `INSERT INTO sop_executions
        (sop_id, version_id, version_no_snapshot, executed_by, executed_role, linked_sample_ids, linked_batch_id, reagent_lots_jsonb, step_completions_jsonb, deviations_jsonb, status, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, '[]'::jsonb, 'in_progress', $10)
       RETURNING *`,
      [
        sop.sop_id,
        ver.version_id,
        ver.version_no,
        actor.id,
        actor.role,
        linkedSampleIds,
        linkedBatchId,
        JSON.stringify(reagentLots),
        JSON.stringify(initialCompletions),
        notes
      ]
    );

    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'SOP_EXECUTION_START',
      entityType: 'sop_execution',
      entityId: String(rows[0].execution_id),
      after: {
        sop_code: sop.sop_code,
        version_no: ver.version_no,
        linked_sample_ids: linkedSampleIds,
        linked_batch_id: linkedBatchId
      }
    });

    return Number(rows[0].execution_id);
  }).then((execId) => getExecutionDetail(pool, actor, execId));
}

async function updateExecution(pool, actor, execId, input) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, 'Peran Anda tidak diizinkan memperbarui eksekusi SOP.');
  }
  const id = Number(execId);

  return withTransaction(pool, async (client) => {
    const { rows: existing } = await client.query(
      'SELECT * FROM sop_executions WHERE execution_id = $1 FOR UPDATE',
      [id]
    );
    if (existing.length === 0) throw new ServiceError(404, `Eksekusi SOP #${id} tidak ditemukan.`);
    const cur = existing[0];
    if (cur.status === 'completed' || cur.status === 'aborted') {
      throw new ServiceError(409, `Eksekusi SOP #${id} sudah berstatus "${cur.status}" (terkunci setelah sign-off).`);
    }

    const stepCompletions = Array.isArray(input.step_completions)
      ? input.step_completions
      : cur.step_completions_jsonb;
    let deviations = Array.isArray(input.deviations) ? input.deviations : cur.deviations_jsonb;
    if (input.add_deviation && typeof input.add_deviation === 'object') {
      const desc = String(input.add_deviation.description || '').trim();
      if (desc.length < 3) throw new ServiceError(400, 'Deskripsi deviasi minimal 3 karakter.');
      deviations = [
        ...(Array.isArray(deviations) ? deviations : []),
        {
          step_no: Number(input.add_deviation.step_no) || 0,
          description: desc,
          severity: String(input.add_deviation.severity || 'minor'),
          recorded_by: actor.id,
          recorded_at: new Date().toISOString()
        }
      ];
    }

    const reagentLots = Array.isArray(input.reagent_lots) ? input.reagent_lots : cur.reagent_lots_jsonb;
    const notes = input.notes !== undefined ? String(input.notes).trim() : cur.notes;

    let status = cur.status;
    let signedOffBy = cur.signed_off_by;
    let signedOffAt = cur.signed_off_at;
    let completedAt = cur.completed_at;
    let action = 'SOP_EXECUTION_UPDATE';

    if (input.sign_off === true) {
      status = 'completed';
      signedOffBy = String(input.signed_off_by || actor.id).trim();
      signedOffAt = new Date().toISOString();
      completedAt = signedOffAt;
      action = 'SOP_EXECUTION_SIGNOFF';
    } else if (input.status === 'aborted') {
      status = 'aborted';
      completedAt = new Date().toISOString();
      action = 'SOP_EXECUTION_ABORT';
    }

    await client.query(
      `UPDATE sop_executions
       SET step_completions_jsonb = $2,
           deviations_jsonb = $3,
           reagent_lots_jsonb = $4,
           status = $5,
           signed_off_by = $6,
           signed_off_at = $7,
           completed_at = $8,
           notes = $9
       WHERE execution_id = $1`,
      [
        id,
        JSON.stringify(stepCompletions),
        JSON.stringify(deviations),
        JSON.stringify(reagentLots),
        status,
        signedOffBy,
        signedOffAt,
        completedAt,
        notes
      ]
    );

    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action,
      entityType: 'sop_execution',
      entityId: String(id),
      before: { status: cur.status, deviation_count: (cur.deviations_jsonb || []).length },
      after: { status, signed_off_by: signedOffBy, deviation_count: (deviations || []).length }
    });
  }).then(() => getExecutionDetail(pool, actor, id));
}

module.exports = {
  listSops,
  getSopDetail,
  createSop,
  publishNewVersion,
  listExecutions,
  getExecutionDetail,
  startExecution,
  updateExecution
};

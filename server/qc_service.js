'use strict';

const { withTransaction } = require('./db.js');
const { recordAudit } = require('./audit.js');
const { canConfigureStages, canWriteWorkflow, isResearcher, maskFreeText } = require('./rbac.js');
const wf = require('./workflow_service.js');

const { ServiceError } = wf;

const VALID_RULE_TYPES = Object.freeze(['range', 'min', 'max', 'boolean_pass']);
const VALID_CONTROL_TYPES = Object.freeze(['internal', 'positive', 'negative', 'ntc']);
const VALID_QC_STATUSES = Object.freeze(['PASS', 'WARN', 'FAIL']);

function toNumOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function normalizeRuleRow(r) {
  return {
    rule_id: Number(r.rule_id),
    procedure_key: r.procedure_key,
    metric_key: r.metric_key,
    label: r.label,
    unit: r.unit,
    rule_type: r.rule_type,
    pass_min: toNumOrNull(r.pass_min),
    pass_max: toNumOrNull(r.pass_max),
    warn_min: toNumOrNull(r.warn_min),
    warn_max: toNumOrNull(r.warn_max),
    is_placeholder: Boolean(r.is_placeholder),
    is_active: Boolean(r.is_active),
    notes: r.notes,
    updated_at: r.updated_at
  };
}

/**
 * Pure DB-driven QC evaluator. Zero hard-coded thresholds.
 */
function evaluateMetricsAgainstRules(rules, metrics = {}) {
  const activeRules = (rules || []).filter((r) => r.is_active);
  const perMetric = [];
  const reasons = [];
  let worstRank = 0; // 0 = PASS, 1 = WARN, 2 = FAIL

  for (const rule of activeRules) {
    const rawVal = metrics[rule.metric_key];
    if (rawVal === undefined || rawVal === null || rawVal === '') continue;

    let status = 'PASS';
    let detail = '';

    if (rule.rule_type === 'boolean_pass') {
      const ok = rawVal === true || rawVal === 1 || String(rawVal).toLowerCase() === 'true' || String(rawVal).toLowerCase() === 'pass';
      if (!ok) {
        status = 'FAIL';
        detail = `${rule.label}: gagal (${String(rawVal)})`;
      }
    } else {
      const val = Number(rawVal);
      if (!Number.isFinite(val)) {
        status = 'FAIL';
        detail = `${rule.label}: nilai bukan angka valid ("${String(rawVal)}")`;
      } else if (rule.rule_type === 'min') {
        if (rule.pass_min !== null && val >= rule.pass_min) {
          status = 'PASS';
        } else if (rule.warn_min !== null && val >= rule.warn_min) {
          status = 'WARN';
          detail = `${rule.label}: ${val} ${rule.unit} di bawah ambang PASS (${rule.pass_min}) namun dalam rentang WARN (>= ${rule.warn_min})`;
        } else {
          status = 'FAIL';
          detail = `${rule.label}: ${val} ${rule.unit} di bawah ambang minimum (${rule.warn_min !== null ? rule.warn_min : rule.pass_min} ${rule.unit})`;
        }
      } else if (rule.rule_type === 'max') {
        if (rule.pass_max !== null && val <= rule.pass_max) {
          status = 'PASS';
        } else if (rule.warn_max !== null && val <= rule.warn_max) {
          status = 'WARN';
          detail = `${rule.label}: ${val} ${rule.unit} melebihi ambang PASS (${rule.pass_max}) namun dalam rentang WARN (<= ${rule.warn_max})`;
        } else {
          status = 'FAIL';
          detail = `${rule.label}: ${val} ${rule.unit} melebihi batas maksimum (${rule.warn_max !== null ? rule.warn_max : rule.pass_max} ${rule.unit})`;
        }
      } else if (rule.rule_type === 'range') {
        const inPass = (rule.pass_min === null || val >= rule.pass_min) && (rule.pass_max === null || val <= rule.pass_max);
        const hasWarnBounds = rule.warn_min !== null || rule.warn_max !== null;
        const inWarn = hasWarnBounds &&
          (rule.warn_min === null || val >= rule.warn_min) &&
          (rule.warn_max === null || val <= rule.warn_max);
        if (inPass) {
          status = 'PASS';
        } else if (inWarn) {
          status = 'WARN';
          detail = `${rule.label}: ${val} ${rule.unit} di luar rentang PASS [${rule.pass_min}–${rule.pass_max}] namun dalam rentang WARN [${rule.warn_min}–${rule.warn_max}]`;
        } else {
          status = 'FAIL';
          detail = `${rule.label}: ${val} ${rule.unit} di luar rentang yang diterima [${rule.warn_min ?? rule.pass_min}–${rule.warn_max ?? rule.pass_max}]`;
        }
      }
    }

    const rank = status === 'FAIL' ? 2 : status === 'WARN' ? 1 : 0;
    if (rank > worstRank) worstRank = rank;
    if (detail) reasons.push(detail);
    perMetric.push({
      metric_key: rule.metric_key,
      label: rule.label,
      unit: rule.unit,
      value: rawVal,
      status,
      reason: detail || 'Memenuhi ambang PASS'
    });
  }

  if (perMetric.length === 0) {
    throw new ServiceError(400, 'Minimal satu metrik QC yang sesuai dengan aturan aktif wajib diisi.');
  }

  const overall = worstRank === 2 ? 'FAIL' : worstRank === 1 ? 'WARN' : 'PASS';
  return {
    status: overall,
    reasons,
    per_metric: perMetric,
    rule_snapshot: activeRules.map((r) => ({
      rule_id: r.rule_id,
      metric_key: r.metric_key,
      rule_type: r.rule_type,
      pass_min: r.pass_min,
      pass_max: r.pass_max,
      warn_min: r.warn_min,
      warn_max: r.warn_max,
      is_placeholder: r.is_placeholder
    }))
  };
}

// ---- Configurable QC Rules (Admin CRUD) ----

async function listRules(pool, { procedureKey, includeInactive = false } = {}) {
  const conds = [];
  const params = [];
  if (procedureKey) {
    params.push(procedureKey);
    conds.push(`procedure_key = $${params.length}`);
  }
  if (!includeInactive) {
    conds.push('is_active = TRUE');
  }
  const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
  const { rows } = await pool.query(
    `SELECT * FROM qc_rules ${where} ORDER BY procedure_key ASC, rule_id ASC`,
    params
  );
  return rows.map(normalizeRuleRow);
}

async function createRule(pool, actor, input) {
  if (!canConfigureStages(actor.role)) {
    throw new ServiceError(403, 'Hanya Administrator yang dapat menambah aturan QC.');
  }
  const procedureKey = String(input.procedure_key || '').trim().toLowerCase();
  const metricKey = String(input.metric_key || '').trim().toLowerCase();
  const label = String(input.label || '').trim();
  const unit = String(input.unit || '').trim();
  const ruleType = String(input.rule_type || 'range').trim();
  const passMin = toNumOrNull(input.pass_min);
  const passMax = toNumOrNull(input.pass_max);
  const warnMin = toNumOrNull(input.warn_min);
  const warnMax = toNumOrNull(input.warn_max);
  const isPlaceholder = input.is_placeholder === undefined ? false : Boolean(input.is_placeholder);
  const notes = String(input.notes || '').trim();

  if (!procedureKey) throw new ServiceError(400, 'procedure_key wajib diisi.');
  if (!/^[a-z][a-z0-9_]{1,63}$/.test(metricKey)) {
    throw new ServiceError(400, 'metric_key harus huruf kecil/angka/underscore (2–64 karakter).');
  }
  if (!label) throw new ServiceError(400, 'label aturan QC wajib diisi.');
  if (!VALID_RULE_TYPES.includes(ruleType)) {
    throw new ServiceError(400, `rule_type harus salah satu dari: ${VALID_RULE_TYPES.join(', ')}.`);
  }

  return withTransaction(pool, async (client) => {
    const st = await client.query('SELECT 1 FROM workflow_stages WHERE stage_key = $1', [procedureKey]);
    if (st.rows.length === 0) {
      throw new ServiceError(404, `Prosedur/tahapan "${procedureKey}" tidak ditemukan.`);
    }
    const { rows } = await client.query(
      `INSERT INTO qc_rules
        (procedure_key, metric_key, label, unit, rule_type, pass_min, pass_max, warn_min, warn_max, is_placeholder, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING *`,
      [procedureKey, metricKey, label, unit, ruleType, passMin, passMax, warnMin, warnMax, isPlaceholder, notes]
    );
    const created = normalizeRuleRow(rows[0]);
    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'QC_RULE_CREATE',
      entityType: 'qc_rule',
      entityId: `${procedureKey}:${metricKey}`,
      after: created
    });
    return created;
  });
}

async function updateRule(pool, actor, ruleId, input) {
  if (!canConfigureStages(actor.role)) {
    throw new ServiceError(403, 'Hanya Administrator yang dapat mengubah aturan QC.');
  }
  const id = Number(ruleId);
  if (!Number.isInteger(id)) throw new ServiceError(400, 'rule_id tidak valid.');

  return withTransaction(pool, async (client) => {
    const { rows: existing } = await client.query('SELECT * FROM qc_rules WHERE rule_id = $1', [id]);
    if (existing.length === 0) throw new ServiceError(404, `Aturan QC #${id} tidak ditemukan.`);
    const before = normalizeRuleRow(existing[0]);

    const label = input.label !== undefined ? String(input.label).trim() : before.label;
    const unit = input.unit !== undefined ? String(input.unit).trim() : before.unit;
    const ruleType = input.rule_type !== undefined ? String(input.rule_type).trim() : before.rule_type;
    const passMin = input.pass_min !== undefined ? toNumOrNull(input.pass_min) : before.pass_min;
    const passMax = input.pass_max !== undefined ? toNumOrNull(input.pass_max) : before.pass_max;
    const warnMin = input.warn_min !== undefined ? toNumOrNull(input.warn_min) : before.warn_min;
    const warnMax = input.warn_max !== undefined ? toNumOrNull(input.warn_max) : before.warn_max;
    const isPlaceholder = input.is_placeholder !== undefined ? Boolean(input.is_placeholder) : before.is_placeholder;
    const isActive = input.is_active !== undefined ? Boolean(input.is_active) : before.is_active;
    const notes = input.notes !== undefined ? String(input.notes).trim() : before.notes;

    if (!label) throw new ServiceError(400, 'label aturan QC tidak boleh kosong.');
    if (!VALID_RULE_TYPES.includes(ruleType)) {
      throw new ServiceError(400, `rule_type tidak valid: "${ruleType}".`);
    }

    const { rows } = await client.query(
      `UPDATE qc_rules
       SET label = $2, unit = $3, rule_type = $4,
           pass_min = $5, pass_max = $6, warn_min = $7, warn_max = $8,
           is_placeholder = $9, is_active = $10, notes = $11, updated_at = NOW()
       WHERE rule_id = $1
       RETURNING *`,
      [id, label, unit, ruleType, passMin, passMax, warnMin, warnMax, isPlaceholder, isActive, notes]
    );
    const after = normalizeRuleRow(rows[0]);
    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'QC_RULE_UPDATE',
      entityType: 'qc_rule',
      entityId: `${after.procedure_key}:${after.metric_key}`,
      before,
      after
    });
    return after;
  });
}

// ---- Sample QC Preview & Evaluation (feeds Phase 2 Decision Gate on FAIL) ----

async function previewEvaluation(pool, procedureKey, metrics) {
  const rules = await listRules(pool, { procedureKey, includeInactive: false });
  if (rules.length === 0) {
    throw new ServiceError(404, `Tidak ada aturan QC aktif untuk prosedur "${procedureKey}".`);
  }
  return evaluateMetricsAgainstRules(rules, metrics);
}

async function recordEvaluation(pool, actor, input) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, 'Peran Anda tidak diizinkan mencatat hasil evaluasi QC.');
  }
  const sampleId = String(input.sample_id || '').trim();
  const procedureKey = String(input.procedure_key || '').trim().toLowerCase();
  const metrics = input.metrics && typeof input.metrics === 'object' ? input.metrics : {};
  const operator = String(input.operator || actor.id).trim();
  const notes = String(input.notes || '').trim();
  const feedDecisionGate = input.feed_decision_gate === undefined ? true : Boolean(input.feed_decision_gate);
  const itemId = input.item_id ? Number(input.item_id) : null;
  let qcBatchId = input.qc_batch_id ? Number(input.qc_batch_id) : null;

  if (!sampleId) throw new ServiceError(400, 'sample_id wajib diisi.');
  if (!procedureKey) throw new ServiceError(400, 'procedure_key wajib diisi.');

  const rules = await listRules(pool, { procedureKey, includeInactive: false });
  if (rules.length === 0) {
    throw new ServiceError(404, `Tidak ada aturan QC aktif untuk prosedur "${procedureKey}".`);
  }
  const evalResult = evaluateMetricsAgainstRules(rules, metrics);

  const saved = await withTransaction(pool, async (client) => {
    const sRes = await client.query('SELECT sample_id, current_stage_key, workflow_status FROM samples WHERE sample_id = $1', [sampleId]);
    if (sRes.rows.length === 0) throw new ServiceError(404, `Sampel "${sampleId}" tidak ditemukan.`);
    const sampleRow = sRes.rows[0];

    if (!qcBatchId && input.batch_code) {
      const bRes = await client.query('SELECT qc_batch_id FROM qc_batches WHERE UPPER(batch_code) = UPPER($1)', [String(input.batch_code).trim()]);
      if (bRes.rows.length === 0) throw new ServiceError(404, `Batch QC "${input.batch_code}" tidak ditemukan.`);
      qcBatchId = bRes.rows[0].qc_batch_id;
    }

    const { rows } = await client.query(
      `INSERT INTO qc_evaluations
        (sample_id, item_id, qc_batch_id, procedure_key, metrics_jsonb, status, reasons, rule_snapshot_jsonb, triggered_decision_gate, operator, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, FALSE, $9, $10)
       RETURNING *`,
      [
        sampleId,
        itemId,
        qcBatchId,
        procedureKey,
        JSON.stringify(metrics),
        evalResult.status,
        evalResult.reasons,
        JSON.stringify(evalResult.rule_snapshot),
        operator,
        notes
      ]
    );
    const created = rows[0];

    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'QC_EVALUATION_RECORDED',
      entityType: 'qc_evaluation',
      entityId: `${sampleId}:${procedureKey}`,
      after: {
        evaluation_id: Number(created.evaluation_id),
        sample_id: sampleId,
        procedure_key: procedureKey,
        status: evalResult.status,
        reasons: evalResult.reasons
      }
    });

    return { created, sampleRow };
  });

  // Feed Phase 2 decision gate if FAIL and sample is currently in_progress
  let triggeredGate = false;
  if (evalResult.status === 'FAIL' && feedDecisionGate && saved.sampleRow.workflow_status === 'in_progress') {
    const failNote = `QC ${procedureKey} FAIL: ${evalResult.reasons.join('; ')}${notes ? ' | ' + notes : ''}`;
    await wf.recordStageOutcome(pool, actor, sampleId, {
      outcome: 'qc_fail',
      operator,
      notes: failNote
    });
    triggeredGate = true;
    await pool.query(
      'UPDATE qc_evaluations SET triggered_decision_gate = TRUE WHERE evaluation_id = $1',
      [saved.created.evaluation_id]
    );
  }

  return {
    evaluation: {
      evaluation_id: Number(saved.created.evaluation_id),
      sample_id: sampleId,
      procedure_key: procedureKey,
      qc_batch_id: qcBatchId,
      metrics,
      status: evalResult.status,
      reasons: evalResult.reasons,
      per_metric: evalResult.per_metric,
      triggered_decision_gate: triggeredGate,
      operator,
      notes,
      evaluated_at: saved.created.evaluated_at
    }
  };
}

async function listEvaluations(pool, actor, { sampleId, procedureKey, limit = 100 } = {}) {
  const conds = [];
  const params = [];
  const masked = isResearcher(actor.role);

  if (sampleId) {
    let realId = sampleId;
    if (masked) {
      const m = await pool.query('SELECT sample_id FROM research_pseudonyms WHERE research_code = $1', [sampleId]);
      if (m.rows.length === 0) return [];
      realId = m.rows[0].sample_id;
    }
    params.push(realId);
    conds.push(`e.sample_id = $${params.length}`);
  }
  if (procedureKey) {
    params.push(procedureKey);
    conds.push(`e.procedure_key = $${params.length}`);
  }
  params.push(Math.min(Math.max(Number(limit) || 100, 1), 500));
  const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';

  const { rows } = await pool.query(
    `SELECT e.*, rp.research_code, b.batch_code, b.batch_status
     FROM qc_evaluations e
     LEFT JOIN research_pseudonyms rp ON rp.sample_id = e.sample_id
     LEFT JOIN qc_batches b ON b.qc_batch_id = e.qc_batch_id
     ${where}
     ORDER BY e.evaluated_at DESC, e.evaluation_id DESC
     LIMIT $${params.length}`,
    params
  );

  return rows.map((r) => {
    const resCode = r.research_code || 'RES-UNKNOWN';
    const pairs = masked ? [{ raw: r.sample_id, masked: resCode }] : [];
    return {
      evaluation_id: Number(r.evaluation_id),
      sample_id: masked ? resCode : r.sample_id,
      procedure_key: r.procedure_key,
      qc_batch_id: r.qc_batch_id ? Number(r.qc_batch_id) : null,
      batch_code: r.batch_code || null,
      batch_status: r.batch_status || null,
      metrics: r.metrics_jsonb,
      status: r.status,
      reasons: r.reasons || [],
      triggered_decision_gate: Boolean(r.triggered_decision_gate),
      operator: r.operator,
      notes: masked ? maskFreeText(r.notes, pairs, []) : r.notes,
      evaluated_at: r.evaluated_at
    };
  });
}

// ---- Control Batches & Control Samples ----

async function listBatches(pool, { procedureKey } = {}) {
  const params = [];
  let where = '';
  if (procedureKey) {
    params.push(procedureKey);
    where = 'WHERE b.procedure_key = $1';
  }
  const { rows } = await pool.query(
    `SELECT b.*,
            ws.label AS procedure_label,
            COUNT(DISTINCT c.control_id)::int AS total_controls,
            COUNT(DISTINCT c.control_id) FILTER (WHERE c.status = 'FAIL')::int AS failed_controls,
            COUNT(DISTINCT c.control_id) FILTER (WHERE c.status = 'PASS')::int AS passed_controls,
            COUNT(DISTINCT e.evaluation_id)::int AS sample_eval_count
     FROM qc_batches b
     JOIN workflow_stages ws ON ws.stage_key = b.procedure_key
     LEFT JOIN qc_control_samples c ON c.qc_batch_id = b.qc_batch_id
     LEFT JOIN qc_evaluations e ON e.qc_batch_id = b.qc_batch_id
     ${where}
     GROUP BY b.qc_batch_id, ws.label
     ORDER BY b.created_at DESC, b.qc_batch_id DESC`,
    params
  );
  return rows.map((r) => ({
    qc_batch_id: Number(r.qc_batch_id),
    batch_code: r.batch_code,
    procedure_key: r.procedure_key,
    procedure_label: r.procedure_label,
    batch_status: r.batch_status,
    control_flag_reason: r.control_flag_reason,
    operator: r.operator,
    notes: r.notes,
    total_controls: Number(r.total_controls),
    failed_controls: Number(r.failed_controls),
    passed_controls: Number(r.passed_controls),
    sample_eval_count: Number(r.sample_eval_count),
    created_at: r.created_at
  }));
}

async function createBatch(pool, actor, input) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, 'Peran Anda tidak diizinkan membuat batch QC.');
  }
  const batchCode = String(input.batch_code || '').trim();
  const procedureKey = String(input.procedure_key || '').trim().toLowerCase();
  const operator = String(input.operator || actor.id).trim();
  const notes = String(input.notes || '').trim();

  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/.test(batchCode)) {
    throw new ServiceError(400, 'batch_code tidak valid (2–64 karakter alfanumerik/.-_).');
  }
  if (!procedureKey) throw new ServiceError(400, 'procedure_key wajib diisi.');

  return withTransaction(pool, async (client) => {
    const st = await client.query('SELECT 1 FROM workflow_stages WHERE stage_key = $1', [procedureKey]);
    if (st.rows.length === 0) throw new ServiceError(404, `Prosedur "${procedureKey}" tidak ditemukan.`);
    const dup = await client.query('SELECT 1 FROM qc_batches WHERE UPPER(batch_code) = UPPER($1)', [batchCode]);
    if (dup.rows.length > 0) throw new ServiceError(409, `Batch QC "${batchCode}" sudah ada.`);

    const { rows } = await client.query(
      `INSERT INTO qc_batches (batch_code, procedure_key, batch_status, operator, notes)
       VALUES ($1, $2, 'open', $3, $4)
       RETURNING *`,
      [batchCode, procedureKey, operator, notes]
    );
    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'QC_BATCH_CREATE',
      entityType: 'qc_batch',
      entityId: batchCode,
      after: rows[0]
    });
    return rows[0];
  });
}

async function resolveBatch(client, batchIdOrCode) {
  const raw = String(batchIdOrCode || '').trim();
  const isNum = /^\d+$/.test(raw);
  const { rows } = await client.query(
    isNum
      ? 'SELECT * FROM qc_batches WHERE qc_batch_id = $1'
      : 'SELECT * FROM qc_batches WHERE UPPER(batch_code) = UPPER($1)',
    [isNum ? Number(raw) : raw]
  );
  if (rows.length === 0) throw new ServiceError(404, `Batch QC "${batchIdOrCode}" tidak ditemukan.`);
  return rows[0];
}

async function getBatchDetail(pool, actor, batchIdOrCode) {
  const client = await pool.connect();
  try {
    const batch = await resolveBatch(client, batchIdOrCode);
    const { rows: controls } = await client.query(
      'SELECT * FROM qc_control_samples WHERE qc_batch_id = $1 ORDER BY recorded_at ASC, control_id ASC',
      [batch.qc_batch_id]
    );
    const evaluations = await listEvaluations(pool, actor, { limit: 200 });
    const batchEvals = evaluations.filter((e) => e.qc_batch_id === Number(batch.qc_batch_id));
    return {
      batch,
      controls: controls.map((c) => ({
        control_id: Number(c.control_id),
        control_code: c.control_code,
        control_type: c.control_type,
        expected_outcome: c.expected_outcome,
        measured_metrics: c.measured_metrics_jsonb,
        status: c.status,
        reasons: c.reasons || [],
        operator: c.operator,
        notes: c.notes,
        recorded_at: c.recorded_at
      })),
      evaluations: batchEvals
    };
  } finally {
    client.release();
  }
}

async function recordControlSample(pool, actor, batchIdOrCode, input) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, 'Peran Anda tidak diizinkan mencatat sampel kontrol.');
  }
  const controlCode = String(input.control_code || '').trim();
  const controlType = String(input.control_type || '').trim().toLowerCase();
  const expectedOutcome = String(input.expected_outcome || '').trim();
  const measuredMetrics = input.measured_metrics && typeof input.measured_metrics === 'object' ? input.measured_metrics : {};
  const operator = String(input.operator || actor.id).trim();
  const notes = String(input.notes || '').trim();
  let status = input.status ? String(input.status).trim().toUpperCase() : '';
  let reasons = Array.isArray(input.reasons) ? input.reasons.map((x) => String(x).trim()).filter(Boolean) : [];

  if (!controlCode) throw new ServiceError(400, 'control_code wajib diisi.');
  if (!VALID_CONTROL_TYPES.includes(controlType)) {
    throw new ServiceError(400, `control_type harus salah satu dari: ${VALID_CONTROL_TYPES.join(', ')}.`);
  }

  return withTransaction(pool, async (client) => {
    const batch = await resolveBatch(client, batchIdOrCode);

    if (!status) {
      // Auto-evaluate against active rules if metrics provided
      const { rows: ruleRows } = await client.query(
        'SELECT * FROM qc_rules WHERE procedure_key = $1 AND is_active = TRUE',
        [batch.procedure_key]
      );
      if (ruleRows.length > 0 && Object.keys(measuredMetrics).length > 0) {
        const evaluated = evaluateMetricsAgainstRules(ruleRows.map(normalizeRuleRow), measuredMetrics);
        status = evaluated.status;
        reasons = reasons.length ? reasons : evaluated.reasons;
      } else {
        throw new ServiceError(400, 'status (PASS/WARN/FAIL) wajib diisi jika metrik tidak dievaluasi otomatis.');
      }
    }

    if (!VALID_QC_STATUSES.includes(status)) {
      throw new ServiceError(400, `status kontrol harus PASS, WARN, atau FAIL.`);
    }
    if (status === 'FAIL' && reasons.length === 0) {
      reasons = [notes || `Kontrol ${controlType.toUpperCase()} (${controlCode}) gagal`];
    }

    const { rows: cRows } = await client.query(
      `INSERT INTO qc_control_samples
        (qc_batch_id, control_code, control_type, expected_outcome, measured_metrics_jsonb, status, reasons, operator, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING *`,
      [batch.qc_batch_id, controlCode, controlType, expectedOutcome, JSON.stringify(measuredMetrics), status, reasons, operator, notes]
    );
    const control = cRows[0];

    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'QC_CONTROL_RECORDED',
      entityType: 'qc_control_sample',
      entityId: `${batch.batch_code}:${controlCode}`,
      after: { control_code: controlCode, control_type: controlType, status, reasons }
    });

    // Recompute batch status: ANY failed control flags the batch as a whole!
    const { rows: allControls } = await client.query(
      'SELECT control_code, control_type, status, reasons FROM qc_control_samples WHERE qc_batch_id = $1',
      [batch.qc_batch_id]
    );
    const failed = allControls.filter((c) => c.status === 'FAIL');
    const beforeBatchStatus = batch.batch_status;
    let newBatchStatus = batch.batch_status;
    let flagReason = batch.control_flag_reason;

    if (failed.length > 0) {
      newBatchStatus = 'flagged_control_fail';
      flagReason = failed
        .map((f) => `${f.control_code} (${f.control_type.toUpperCase()}): ${(f.reasons || []).join(', ') || 'FAIL'}`)
        .join(' | ');
    } else if (allControls.length > 0 && batch.batch_status === 'open') {
      newBatchStatus = 'passed';
      flagReason = '';
    }

    const { rows: updatedBatchRows } = await client.query(
      `UPDATE qc_batches
       SET batch_status = $2, control_flag_reason = $3, updated_at = NOW()
       WHERE qc_batch_id = $1
       RETURNING *`,
      [batch.qc_batch_id, newBatchStatus, flagReason]
    );

    if (newBatchStatus === 'flagged_control_fail') {
      await recordAudit(client, {
        actorId: actor.id,
        actorRole: actor.role,
        action: 'QC_BATCH_FLAGGED',
        entityType: 'qc_batch',
        entityId: batch.batch_code,
        before: { batch_status: beforeBatchStatus },
        after: { batch_status: newBatchStatus, control_flag_reason: flagReason }
      });
    }

    return {
      control,
      batch: updatedBatchRows[0]
    };
  });
}

module.exports = {
  VALID_RULE_TYPES,
  VALID_CONTROL_TYPES,
  evaluateMetricsAgainstRules,
  listRules,
  createRule,
  updateRule,
  previewEvaluation,
  recordEvaluation,
  listEvaluations,
  listBatches,
  createBatch,
  getBatchDetail,
  recordControlSample
};

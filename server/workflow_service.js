'use strict';

const contracts = require('../js/contracts.js');
const { withTransaction } = require('./db.js');
const { recordAudit } = require('./audit.js');
const { encryptJson, getKeyVersion } = require('./crypto_pii.js');
const {
  canViewPii,
  canWriteWorkflow,
  canRecordDecision,
  canConfigureStages,
  isResearcher,
  maskFreeText,
  projectSampleForRole
} = require('./rbac.js');

const VALID_OUTCOMES = Object.freeze([
  'pending',
  'pass',
  'warn',
  'qc_fail',
  'error',
  'mtb_detected',
  'mtb_not_detected',
  'completed',
  'stopped'
]);

const VALID_DECISIONS = Object.freeze(['continue', 'stop', 'repeat']);

class ServiceError extends Error {
  constructor(status, message, details = null) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

function round2(num) {
  return Math.round(num * 100) / 100;
}

function diffHours(startIso, endIso) {
  const s = new Date(startIso).getTime();
  const e = new Date(endIso).getTime();
  if (Number.isNaN(s) || Number.isNaN(e)) return 0;
  return Math.max(0, (e - s) / (1000 * 60 * 60));
}

function computeSampleTat(sample, historyRows, stageMap, nowDate = new Date()) {
  const nowIso = nowDate instanceof Date ? nowDate.toISOString() : new Date(nowDate).toISOString();
  const stageEntries = historyRows.map((h) => {
    const endTime = h.processed_at || nowIso;
    const hours = diffHours(h.received_at, endTime);
    return {
      history_id: Number(h.history_id),
      stage_key: h.stage_key,
      attempt_no: h.attempt_no,
      received_at: h.received_at,
      processed_at: h.processed_at,
      duration_hours: round2(hours),
      duration_days: round2(hours / 24),
      outcome: h.outcome
    };
  });

  const endToEndEnd = sample.completed_at || nowIso;
  const e2eHours = diffHours(sample.received_at, endToEndEnd);

  const currentStage = stageMap.get(sample.current_stage_key);
  const latestForCurrent = [...historyRows]
    .reverse()
    .find((h) => h.stage_key === sample.current_stage_key) || historyRows[historyRows.length - 1];

  const currentStageStart = latestForCurrent ? latestForCurrent.received_at : sample.received_at;
  const currentElapsedHours = currentStage && currentStage.is_terminal
    ? 0
    : diffHours(currentStageStart, nowIso);
  const currentElapsedDays = round2(currentElapsedHours / 24);
  const thresholdDays = currentStage ? Number(currentStage.stuck_threshold_days) : 0;
  const isStuck = Boolean(
    currentStage &&
    !currentStage.is_terminal &&
    thresholdDays > 0 &&
    currentElapsedDays > thresholdDays
  );

  return {
    end_to_end_hours: round2(e2eHours),
    end_to_end_days: round2(e2eHours / 24),
    current_stage_elapsed_hours: round2(currentElapsedHours),
    current_stage_elapsed_days: currentElapsedDays,
    stuck_threshold_days: thresholdDays,
    is_stuck: isStuck,
    per_stage: stageEntries
  };
}

async function getStageMap(client) {
  const { rows } = await client.query(
    'SELECT * FROM workflow_stages ORDER BY sort_order ASC, stage_key ASC'
  );
  const map = new Map();
  rows.forEach((r) => map.set(r.stage_key, r));
  return { rows, map };
}

async function resolveSampleIdForRole(client, inputId, role) {
  if (!isResearcher(role)) {
    return inputId;
  }
  const { rows } = await client.query(
    'SELECT sample_id FROM research_pseudonyms WHERE research_code = $1',
    [inputId]
  );
  if (rows.length === 0) {
    throw new ServiceError(404, `Sample "${inputId}" tidak ditemukan.`);
  }
  return rows[0].sample_id;
}

async function ensureResearchPseudonym(client, sampleId) {
  const existing = await client.query(
    'SELECT research_code FROM research_pseudonyms WHERE sample_id = $1',
    [sampleId]
  );
  if (existing.rows.length > 0) return existing.rows[0].research_code;

  const { rows: countRows } = await client.query('SELECT COUNT(*)::int AS cnt FROM research_pseudonyms');
  let nextNum = (countRows[0].cnt || 0) + 1;
  let code = 'RES-' + String(nextNum).padStart(4, '0');
  // Avoid collision if rows were deleted in tests
  while (true) {
    const clash = await client.query(
      'SELECT 1 FROM research_pseudonyms WHERE research_code = $1',
      [code]
    );
    if (clash.rows.length === 0) break;
    nextNum++;
    code = 'RES-' + String(nextNum).padStart(4, '0');
  }

  await client.query(
    'INSERT INTO research_pseudonyms (sample_id, research_code) VALUES ($1, $2)',
    [sampleId, code]
  );
  return code;
}

async function listStages(pool, { includeInactive = false } = {}) {
  const sql = includeInactive
    ? 'SELECT * FROM workflow_stages ORDER BY sort_order ASC, stage_key ASC'
    : 'SELECT * FROM workflow_stages WHERE is_active = TRUE ORDER BY sort_order ASC, stage_key ASC';
  const { rows } = await pool.query(sql);
  return rows.map((r) => ({
    ...r,
    stuck_threshold_days: Number(r.stuck_threshold_days)
  }));
}

async function createStage(pool, actor, input) {
  if (!canConfigureStages(actor.role)) {
    throw new ServiceError(403, 'Hanya admin yang dapat menambah tahapan workflow.');
  }
  const stageKey = String(input.stage_key || '').trim().toLowerCase();
  const label = String(input.label || '').trim();
  const description = String(input.description || '').trim();
  const sortOrder = Number(input.sort_order);
  const isTerminal = Boolean(input.is_terminal);
  const isActive = input.is_active === undefined ? true : Boolean(input.is_active);
  const stuckThreshold = input.stuck_threshold_days === undefined ? 7 : Number(input.stuck_threshold_days);
  const triggers = Array.isArray(input.decision_trigger_outcomes)
    ? input.decision_trigger_outcomes.map((x) => String(x).trim())
    : ['error', 'qc_fail'];

  if (!/^[a-z][a-z0-9_]{1,47}$/.test(stageKey)) {
    throw new ServiceError(400, 'stage_key harus huruf kecil, angka, atau underscore (2–48 karakter).');
  }
  if (!label) {
    throw new ServiceError(400, 'label tahapan wajib diisi.');
  }
  if (!Number.isInteger(sortOrder)) {
    throw new ServiceError(400, 'sort_order harus bilangan bulat.');
  }
  if (!Number.isFinite(stuckThreshold) || stuckThreshold < 0) {
    throw new ServiceError(400, 'stuck_threshold_days harus >= 0.');
  }
  for (const t of triggers) {
    if (!VALID_OUTCOMES.includes(t)) {
      throw new ServiceError(400, `Outcome pemicu keputusan tidak valid: "${t}".`);
    }
  }

  return withTransaction(pool, async (client) => {
    const dup = await client.query('SELECT 1 FROM workflow_stages WHERE stage_key = $1', [stageKey]);
    if (dup.rows.length > 0) {
      throw new ServiceError(409, `Tahapan "${stageKey}" sudah ada.`);
    }
    const { rows } = await client.query(
      `INSERT INTO workflow_stages
        (stage_key, label, description, sort_order, is_terminal, is_active, stuck_threshold_days, decision_trigger_outcomes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [stageKey, label, description, sortOrder, isTerminal, isActive, stuckThreshold, triggers]
    );
    const created = { ...rows[0], stuck_threshold_days: Number(rows[0].stuck_threshold_days) };
    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'STAGE_CREATE',
      entityType: 'workflow_stage',
      entityId: stageKey,
      before: null,
      after: created
    });
    return created;
  });
}

async function updateStage(pool, actor, stageKey, input) {
  if (!canConfigureStages(actor.role)) {
    throw new ServiceError(403, 'Hanya admin yang dapat mengubah konfigurasi tahapan workflow.');
  }
  return withTransaction(pool, async (client) => {
    const { rows: existingRows } = await client.query(
      'SELECT * FROM workflow_stages WHERE stage_key = $1',
      [stageKey]
    );
    if (existingRows.length === 0) {
      throw new ServiceError(404, `Tahapan "${stageKey}" tidak ditemukan.`);
    }
    const before = {
      ...existingRows[0],
      stuck_threshold_days: Number(existingRows[0].stuck_threshold_days)
    };

    const label = input.label !== undefined ? String(input.label).trim() : before.label;
    const description = input.description !== undefined ? String(input.description).trim() : before.description;
    const sortOrder = input.sort_order !== undefined ? Number(input.sort_order) : before.sort_order;
    const isTerminal = input.is_terminal !== undefined ? Boolean(input.is_terminal) : before.is_terminal;
    const isActive = input.is_active !== undefined ? Boolean(input.is_active) : before.is_active;
    const stuckThreshold = input.stuck_threshold_days !== undefined
      ? Number(input.stuck_threshold_days)
      : before.stuck_threshold_days;
    const triggers = input.decision_trigger_outcomes !== undefined
      ? input.decision_trigger_outcomes.map((x) => String(x).trim())
      : before.decision_trigger_outcomes;

    if (!label) throw new ServiceError(400, 'label tahapan tidak boleh kosong.');
    if (!Number.isInteger(sortOrder)) throw new ServiceError(400, 'sort_order harus bilangan bulat.');
    if (!Number.isFinite(stuckThreshold) || stuckThreshold < 0) {
      throw new ServiceError(400, 'stuck_threshold_days harus >= 0.');
    }
    for (const t of triggers) {
      if (!VALID_OUTCOMES.includes(t)) {
        throw new ServiceError(400, `Outcome pemicu keputusan tidak valid: "${t}".`);
      }
    }

    const { rows } = await client.query(
      `UPDATE workflow_stages
       SET label = $2,
           description = $3,
           sort_order = $4,
           is_terminal = $5,
           is_active = $6,
           stuck_threshold_days = $7,
           decision_trigger_outcomes = $8,
           updated_at = NOW()
       WHERE stage_key = $1
       RETURNING *`,
      [stageKey, label, description, sortOrder, isTerminal, isActive, stuckThreshold, triggers]
    );
    const after = { ...rows[0], stuck_threshold_days: Number(rows[0].stuck_threshold_days) };
    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'STAGE_UPDATE',
      entityType: 'workflow_stage',
      entityId: stageKey,
      before,
      after
    });
    return after;
  });
}

async function createSample(pool, actor, input) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, 'Peran Anda tidak diizinkan mendaftarkan sampel.');
  }
  const sampleId = String(input.sample_id || '').trim();
  const idErrors = contracts.validateSampleId(sampleId, 'sample_id');
  if (idErrors.length > 0) {
    throw new ServiceError(400, idErrors.join('; '));
  }

  const specimenType = String(input.specimen_type || 'Sputum').trim();
  const referralCode = String(input.referral_code || '').trim();
  const receivedAt = input.received_at ? new Date(input.received_at) : new Date();
  if (Number.isNaN(receivedAt.getTime())) {
    throw new ServiceError(400, 'received_at harus format tanggal/waktu valid.');
  }

  const patient = input.patient || {};
  const patientName = String(patient.full_name || input.patient_name || 'Pasien Sintetis').trim();
  const initialStageKey = input.initial_stage_key ? String(input.initial_stage_key).trim() : null;

  return withTransaction(pool, async (client) => {
    const dup = await client.query('SELECT 1 FROM samples WHERE sample_id = $1', [sampleId]);
    if (dup.rows.length > 0) {
      throw new ServiceError(409, `Sample ID "${sampleId}" sudah terdaftar.`);
    }

    const { rows: stages, map: stageMap } = await getStageMap(client);
    const activeStages = stages.filter((s) => s.is_active && !s.is_terminal);
    const startStage = initialStageKey ? stageMap.get(initialStageKey) : activeStages[0];
    if (!startStage || !startStage.is_active) {
      throw new ServiceError(400, `Tahapan awal "${initialStageKey || 'default'}" tidak aktif atau tidak ditemukan.`);
    }

    const piiEnc = encryptJson({
      full_name: patientName,
      date_of_birth: patient.date_of_birth || null,
      address: patient.address || null
    });
    const { rows: piiRows } = await client.query(
      `INSERT INTO patients_pii (full_name, date_of_birth, sex, address, external_ref, pii_encrypted_payload, pii_key_version)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING patient_uuid, full_name, date_of_birth, sex, address`,
      [
        patientName,
        patient.date_of_birth || null,
        patient.sex || null,
        patient.address || null,
        patient.external_ref || null,
        piiEnc,
        getKeyVersion()
      ]
    );
    const patientUuid = piiRows[0].patient_uuid;

    const { rows: sampleRows } = await client.query(
      `INSERT INTO samples
        (sample_id, patient_uuid, specimen_type, referral_code, current_stage_key, workflow_status, mtb_status, received_at)
       VALUES ($1, $2, $3, $4, $5, 'in_progress', 'pending', $6)
       RETURNING *`,
      [sampleId, patientUuid, specimenType, referralCode, startStage.stage_key, receivedAt.toISOString()]
    );

    const researchCode = await ensureResearchPseudonym(client, sampleId);

    const { rows: histRows } = await client.query(
      `INSERT INTO sample_stage_history
        (sample_id, stage_key, attempt_no, received_at, operator, outcome, notes)
       VALUES ($1, $2, 1, $3, $4, 'pending', $5)
       RETURNING *`,
      [sampleId, startStage.stage_key, receivedAt.toISOString(), actor.id, String(input.notes || '')]
    );

    // Log pseudonymous sample creation (never log PII full_name in audit_events)
    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'SAMPLE_CREATE',
      entityType: 'sample',
      entityId: sampleId,
      before: null,
      after: {
        sample_id: sampleId,
        specimen_type: specimenType,
        current_stage_key: startStage.stage_key,
        workflow_status: 'in_progress',
        received_at: receivedAt.toISOString()
      }
    });

    const combined = {
      ...sampleRows[0],
      ...piiRows[0],
      current_stage_label: startStage.label,
      research_code: researchCode
    };
    return {
      sample: projectSampleForRole(combined, actor.role),
      initial_history: histRows[0]
    };
  });
}

function findNextActiveStage(stages, currentStageKey) {
  const active = stages.filter((s) => s.is_active && s.stage_key !== 'stopped');
  const idx = active.findIndex((s) => s.stage_key === currentStageKey);
  if (idx === -1 || idx + 1 >= active.length) return null;
  return active[idx + 1];
}

async function recordStageOutcome(pool, actor, sampleId, input) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, 'Peran Anda tidak diizinkan memperbarui tahapan sampel.');
  }
  const outcome = String(input.outcome || '').trim();
  if (!VALID_OUTCOMES.includes(outcome) || outcome === 'pending') {
    throw new ServiceError(400, `Outcome tidak valid: "${outcome}".`);
  }
  const operator = String(input.operator || actor.id).trim();
  const notes = String(input.notes || '').trim();
  const processedAt = input.processed_at ? new Date(input.processed_at) : new Date();
  if (Number.isNaN(processedAt.getTime())) {
    throw new ServiceError(400, 'processed_at harus format tanggal/waktu valid.');
  }

  return withTransaction(pool, async (client) => {
    const { rows: sRows } = await client.query(
      'SELECT * FROM samples WHERE sample_id = $1 FOR UPDATE',
      [sampleId]
    );
    if (sRows.length === 0) {
      throw new ServiceError(404, `Sampel "${sampleId}" tidak ditemukan.`);
    }
    const sample = sRows[0];
    const { rows: stages, map: stageMap } = await getStageMap(client);
    const currentStage = stageMap.get(sample.current_stage_key);

    if (sample.workflow_status === 'completed' || sample.workflow_status === 'stopped' || (currentStage && currentStage.is_terminal)) {
      throw new ServiceError(409, `Transisi tidak valid: sampel "${sampleId}" sudah berada pada status terminal (${sample.workflow_status}).`);
    }
    if (sample.workflow_status === 'decision_needed') {
      throw new ServiceError(409, `Transisi tidak valid: sampel "${sampleId}" menunggu keputusan manusia (continue/stop/repeat) terlebih dahulu.`);
    }

    // Fetch latest open history row for current stage
    const { rows: hRows } = await client.query(
      `SELECT * FROM sample_stage_history
       WHERE sample_id = $1 AND stage_key = $2
       ORDER BY attempt_no DESC, history_id DESC
       LIMIT 1`,
      [sampleId, sample.current_stage_key]
    );
    let currentHist = hRows[0];
    if (!currentHist) {
      const inserted = await client.query(
        `INSERT INTO sample_stage_history (sample_id, stage_key, attempt_no, received_at, operator, outcome, notes)
         VALUES ($1, $2, 1, $3, $4, 'pending', '')
         RETURNING *`,
        [sampleId, sample.current_stage_key, sample.received_at, operator]
      );
      currentHist = inserted.rows[0];
    }

    if (processedAt.getTime() < new Date(currentHist.received_at).getTime()) {
      throw new ServiceError(400, 'processed_at tidak boleh lebih awal dari received_at tahapan.');
    }

    const beforeSnapshot = {
      current_stage_key: sample.current_stage_key,
      workflow_status: sample.workflow_status,
      mtb_status: sample.mtb_status
    };

    // Update current history row
    const { rows: updatedHistRows } = await client.query(
      `UPDATE sample_stage_history
       SET processed_at = $2, operator = $3, outcome = $4, notes = $5, updated_at = NOW()
       WHERE history_id = $1
       RETURNING *`,
      [currentHist.history_id, processedAt.toISOString(), operator, outcome, notes]
    );

    // Derive mtb_status if provided or implied by Xpert outcome
    let newMtbStatus = sample.mtb_status;
    if (input.mtb_status) {
      newMtbStatus = String(input.mtb_status).trim();
    } else if (outcome === 'mtb_detected') {
      newMtbStatus = 'detected';
    } else if (outcome === 'mtb_not_detected') {
      newMtbStatus = 'not_detected';
    } else if (sample.current_stage_key === 'xpert' && outcome === 'error') {
      newMtbStatus = 'error';
    }

    const triggers = (currentStage && currentStage.decision_trigger_outcomes) || ['error', 'qc_fail'];
    let newStageKey = sample.current_stage_key;
    let newWorkflowStatus = 'in_progress';
    let completedAt = sample.completed_at;
    let nextHistory = null;

    if (triggers.includes(outcome)) {
      // Enter human decision gate — do NOT auto-stop or auto-advance
      newWorkflowStatus = 'decision_needed';
    } else if (input.stay_in_stage) {
      newWorkflowStatus = 'in_progress';
    } else {
      const targetStage = input.next_stage_key
        ? stageMap.get(String(input.next_stage_key).trim())
        : findNextActiveStage(stages, sample.current_stage_key);

      if (!targetStage || !targetStage.is_active) {
        throw new ServiceError(400, `Tahapan tujuan "${input.next_stage_key || 'berikutnya'}" tidak valid atau tidak aktif.`);
      }
      if (targetStage.stage_key === sample.current_stage_key) {
        throw new ServiceError(400, 'Tahapan tujuan tidak boleh sama dengan tahapan saat ini; gunakan keputusan repeat jika ingin mengulang.');
      }

      newStageKey = targetStage.stage_key;
      const nextReceivedAt = input.next_received_at ? new Date(input.next_received_at) : processedAt;
      if (Number.isNaN(nextReceivedAt.getTime())) {
        throw new ServiceError(400, 'next_received_at harus format tanggal/waktu valid.');
      }

      if (targetStage.is_terminal) {
        newWorkflowStatus = targetStage.stage_key === 'stopped' ? 'stopped' : 'completed';
        completedAt = processedAt.toISOString();
        const { rows: nh } = await client.query(
          `INSERT INTO sample_stage_history (sample_id, stage_key, attempt_no, received_at, processed_at, operator, outcome, notes)
           VALUES ($1, $2, 1, $3, $3, $4, $5, $6)
           RETURNING *`,
          [sampleId, targetStage.stage_key, completedAt, operator, newWorkflowStatus, notes]
        );
        nextHistory = nh[0];
      } else {
        const { rows: attemptRows } = await client.query(
          'SELECT COALESCE(MAX(attempt_no), 0)::int AS max_att FROM sample_stage_history WHERE sample_id = $1 AND stage_key = $2',
          [sampleId, targetStage.stage_key]
        );
        const nextAttempt = (attemptRows[0].max_att || 0) + 1;
        const { rows: nh } = await client.query(
          `INSERT INTO sample_stage_history (sample_id, stage_key, attempt_no, received_at, operator, outcome, notes)
           VALUES ($1, $2, $3, $4, '', 'pending', '')
           RETURNING *`,
          [sampleId, targetStage.stage_key, nextAttempt, nextReceivedAt.toISOString()]
        );
        nextHistory = nh[0];
      }
    }

    const { rows: updatedSampleRows } = await client.query(
      `UPDATE samples
       SET current_stage_key = $2,
           workflow_status = $3,
           mtb_status = $4,
           completed_at = $5,
           updated_at = NOW()
       WHERE sample_id = $1
       RETURNING *`,
      [sampleId, newStageKey, newWorkflowStatus, newMtbStatus, completedAt]
    );

    const afterSnapshot = {
      current_stage_key: newStageKey,
      workflow_status: newWorkflowStatus,
      mtb_status: newMtbStatus,
      recorded_outcome: outcome
    };

    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: newWorkflowStatus === 'decision_needed' ? 'DECISION_GATE_TRIGGERED' : 'STAGE_TRANSITION',
      entityType: 'sample',
      entityId: sampleId,
      before: beforeSnapshot,
      after: afterSnapshot,
      metadata: {
        history_id: Number(updatedHistRows[0].history_id),
        operator,
        notes
      }
    });

    return {
      sample: updatedSampleRows[0],
      completed_history: updatedHistRows[0],
      next_history: nextHistory
    };
  });
}

async function recordDecision(pool, actor, sampleId, input) {
  if (!canRecordDecision(actor.role)) {
    throw new ServiceError(403, 'Peran Anda tidak diizinkan mencatat keputusan workflow.');
  }
  const decision = String(input.decision || '').trim().toLowerCase();
  const reason = String(input.reason || '').trim();
  if (!VALID_DECISIONS.includes(decision)) {
    throw new ServiceError(400, `Keputusan harus salah satu dari: ${VALID_DECISIONS.join(', ')}.`);
  }
  if (reason.length < 3) {
    throw new ServiceError(400, 'Alasan keputusan (reason) wajib diisi minimal 3 karakter.');
  }

  return withTransaction(pool, async (client) => {
    const { rows: sRows } = await client.query(
      'SELECT * FROM samples WHERE sample_id = $1 FOR UPDATE',
      [sampleId]
    );
    if (sRows.length === 0) {
      throw new ServiceError(404, `Sampel "${sampleId}" tidak ditemukan.`);
    }
    const sample = sRows[0];
    const { rows: stages, map: stageMap } = await getStageMap(client);
    const currentStage = stageMap.get(sample.current_stage_key);

    if (sample.workflow_status === 'completed' || sample.workflow_status === 'stopped' || (currentStage && currentStage.is_terminal)) {
      throw new ServiceError(409, `Keputusan tidak valid: sampel "${sampleId}" sudah pada status terminal (${sample.workflow_status}).`);
    }

    if ((decision === 'continue' || decision === 'repeat') && sample.workflow_status !== 'decision_needed') {
      throw new ServiceError(409, `Keputusan "${decision}" hanya dapat dicatat ketika sampel berstatus decision_needed.`);
    }

    const { rows: latestHistRows } = await client.query(
      `SELECT * FROM sample_stage_history
       WHERE sample_id = $1 AND stage_key = $2
       ORDER BY attempt_no DESC, history_id DESC
       LIMIT 1`,
      [sampleId, sample.current_stage_key]
    );
    const latestHist = latestHistRows[0] || null;

    const beforeSnapshot = {
      current_stage_key: sample.current_stage_key,
      workflow_status: sample.workflow_status
    };

    let targetStageKey = null;
    let newWorkflowStatus = 'in_progress';
    let completedAt = null;
    let nextHistory = null;

    if (decision === 'stop') {
      const stopStage = stageMap.get('stopped');
      if (!stopStage) {
        throw new ServiceError(500, 'Tahapan terminal "stopped" tidak ditemukan di konfigurasi.');
      }
      targetStageKey = 'stopped';
      newWorkflowStatus = 'stopped';
      completedAt = new Date().toISOString();

      const { rows: nh } = await client.query(
        `INSERT INTO sample_stage_history (sample_id, stage_key, attempt_no, received_at, processed_at, operator, outcome, notes)
         VALUES ($1, 'stopped', 1, $2, $2, $3, 'stopped', $4)
         RETURNING *`,
        [sampleId, completedAt, actor.id, `Dihentikan: ${reason}`]
      );
      nextHistory = nh[0];
    } else if (decision === 'repeat') {
      const repeatKey = input.target_stage_key ? String(input.target_stage_key).trim() : sample.current_stage_key;
      const repeatStage = stageMap.get(repeatKey);
      if (!repeatStage || !repeatStage.is_active || repeatStage.is_terminal) {
        throw new ServiceError(400, `Tahapan pengulangan "${repeatKey}" tidak valid.`);
      }
      targetStageKey = repeatKey;
      newWorkflowStatus = 'in_progress';

      const { rows: attRows } = await client.query(
        'SELECT COALESCE(MAX(attempt_no), 0)::int AS max_att FROM sample_stage_history WHERE sample_id = $1 AND stage_key = $2',
        [sampleId, repeatKey]
      );
      const nextAttempt = (attRows[0].max_att || 0) + 1;
      const { rows: nh } = await client.query(
        `INSERT INTO sample_stage_history (sample_id, stage_key, attempt_no, received_at, operator, outcome, notes)
         VALUES ($1, $2, $3, NOW(), '', 'pending', $4)
         RETURNING *`,
        [sampleId, repeatKey, nextAttempt, `Pengulangan ke-${nextAttempt}: ${reason}`]
      );
      nextHistory = nh[0];
    } else if (decision === 'continue') {
      const nextStage = input.target_stage_key
        ? stageMap.get(String(input.target_stage_key).trim())
        : findNextActiveStage(stages, sample.current_stage_key);
      if (!nextStage || !nextStage.is_active) {
        throw new ServiceError(400, `Tahapan lanjutan "${input.target_stage_key || 'berikutnya'}" tidak valid atau tidak aktif.`);
      }
      targetStageKey = nextStage.stage_key;
      if (nextStage.is_terminal) {
        newWorkflowStatus = nextStage.stage_key === 'stopped' ? 'stopped' : 'completed';
        completedAt = new Date().toISOString();
        const { rows: nh } = await client.query(
          `INSERT INTO sample_stage_history (sample_id, stage_key, attempt_no, received_at, processed_at, operator, outcome, notes)
           VALUES ($1, $2, 1, $3, $3, $4, $5, $6)
           RETURNING *`,
          [sampleId, targetStageKey, completedAt, actor.id, newWorkflowStatus, `Dilanjutkan: ${reason}`]
        );
        nextHistory = nh[0];
      } else {
        const { rows: attRows } = await client.query(
          'SELECT COALESCE(MAX(attempt_no), 0)::int AS max_att FROM sample_stage_history WHERE sample_id = $1 AND stage_key = $2',
          [sampleId, targetStageKey]
        );
        const nextAttempt = (attRows[0].max_att || 0) + 1;
        const { rows: nh } = await client.query(
          `INSERT INTO sample_stage_history (sample_id, stage_key, attempt_no, received_at, operator, outcome, notes)
           VALUES ($1, $2, $3, NOW(), '', 'pending', $4)
           RETURNING *`,
          [sampleId, targetStageKey, nextAttempt, `Dilanjutkan setelah keputusan: ${reason}`]
        );
        nextHistory = nh[0];
      }
    }

    const { rows: decRows } = await client.query(
      `INSERT INTO stage_decisions
        (sample_id, history_id, stage_key, decision, reason, target_stage_key, decided_by, decided_role)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING *`,
      [
        sampleId,
        latestHist ? latestHist.history_id : null,
        sample.current_stage_key,
        decision,
        reason,
        targetStageKey,
        actor.id,
        actor.role
      ]
    );

    const { rows: updatedSampleRows } = await client.query(
      `UPDATE samples
       SET current_stage_key = $2,
           workflow_status = $3,
           completed_at = COALESCE($4, completed_at),
           updated_at = NOW()
       WHERE sample_id = $1
       RETURNING *`,
      [sampleId, targetStageKey, newWorkflowStatus, completedAt]
    );

    const afterSnapshot = {
      current_stage_key: targetStageKey,
      workflow_status: newWorkflowStatus,
      decision,
      reason
    };

    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'DECISION_RECORDED',
      entityType: 'sample',
      entityId: sampleId,
      before: beforeSnapshot,
      after: afterSnapshot,
      metadata: {
        decision_id: Number(decRows[0].decision_id),
        from_stage: sample.current_stage_key,
        target_stage_key: targetStageKey
      }
    });

    return {
      sample: updatedSampleRows[0],
      decision: decRows[0],
      next_history: nextHistory
    };
  });
}

async function fetchSamplesWithRelations(pool) {
  const { rows: stages, map: stageMap } = await getStageMap(pool);
  const { rows: samples } = await pool.query(
    `SELECT s.*,
            ws.label AS current_stage_label,
            rp.research_code,
            p.full_name, p.date_of_birth, p.sex, p.address
     FROM samples s
     JOIN workflow_stages ws ON ws.stage_key = s.current_stage_key
     LEFT JOIN research_pseudonyms rp ON rp.sample_id = s.sample_id
     LEFT JOIN patients_pii p ON p.patient_uuid = s.patient_uuid
     ORDER BY s.received_at DESC, s.sample_id ASC`
  );
  const { rows: historyRows } = await pool.query(
    `SELECT h.*, ws.label AS stage_label
     FROM sample_stage_history h
     JOIN workflow_stages ws ON ws.stage_key = h.stage_key
     ORDER BY h.received_at ASC, h.history_id ASC`
  );
  const historyBySample = new Map();
  historyRows.forEach((h) => {
    if (!historyBySample.has(h.sample_id)) historyBySample.set(h.sample_id, []);
    historyBySample.get(h.sample_id).push(h);
  });
  return { stages, stageMap, samples, historyBySample };
}

async function getStatusBoard(pool, actor) {
  const { stages, stageMap, samples, historyBySample } = await fetchSamplesWithRelations(pool);
  const now = new Date();

  const projectedSamples = samples.map((s) => {
    const hist = historyBySample.get(s.sample_id) || [];
    const tat = computeSampleTat(s, hist, stageMap, now);
    const base = projectSampleForRole(s, actor.role);
    return {
      ...base,
      tat: {
        end_to_end_days: tat.end_to_end_days,
        current_stage_elapsed_days: tat.current_stage_elapsed_days,
        stuck_threshold_days: tat.stuck_threshold_days,
        is_stuck: tat.is_stuck
      }
    };
  });

  const activeStages = stages.filter((st) => st.is_active);
  const columns = activeStages.map((st) => {
    const items = projectedSamples.filter((s) => s.current_stage_key === st.stage_key);
    return {
      stage_key: st.stage_key,
      label: st.label,
      sort_order: st.sort_order,
      is_terminal: st.is_terminal,
      stuck_threshold_days: Number(st.stuck_threshold_days),
      count: items.length,
      stuck_count: items.filter((i) => i.tat.is_stuck).length,
      decision_needed_count: items.filter((i) => i.workflow_status === 'decision_needed').length,
      samples: items
    };
  });

  return {
    summary: {
      total_samples: projectedSamples.length,
      in_progress: projectedSamples.filter((s) => s.workflow_status === 'in_progress').length,
      decision_needed: projectedSamples.filter((s) => s.workflow_status === 'decision_needed').length,
      completed: projectedSamples.filter((s) => s.workflow_status === 'completed').length,
      stopped: projectedSamples.filter((s) => s.workflow_status === 'stopped').length,
      stuck_samples: projectedSamples.filter((s) => s.tat.is_stuck).length
    },
    columns
  };
}

async function getDecisionQueue(pool, actor) {
  const { stageMap, samples, historyBySample } = await fetchSamplesWithRelations(pool);
  const now = new Date();
  const pending = samples.filter((s) => s.workflow_status === 'decision_needed');

  return pending.map((s) => {
    const hist = historyBySample.get(s.sample_id) || [];
    const latest = hist[hist.length - 1] || null;
    const tat = computeSampleTat(s, hist, stageMap, now);
    const projected = projectSampleForRole(s, actor.role);
    return {
      ...projected,
      latest_attempt: latest
        ? {
            history_id: Number(latest.history_id),
            stage_key: latest.stage_key,
            stage_label: latest.stage_label,
            attempt_no: latest.attempt_no,
            received_at: latest.received_at,
            processed_at: latest.processed_at,
            operator: latest.operator,
            outcome: latest.outcome,
            notes: latest.notes
          }
        : null,
      tat: {
        end_to_end_days: tat.end_to_end_days,
        current_stage_elapsed_days: tat.current_stage_elapsed_days,
        stuck_threshold_days: tat.stuck_threshold_days,
        is_stuck: tat.is_stuck
      }
    };
  });
}

async function getSampleTimeline(pool, actor, inputSampleId) {
  const client = await pool.connect();
  try {
    const realSampleId = await resolveSampleIdForRole(client, inputSampleId, actor.role);
    const { map: stageMap } = await getStageMap(client);

    const { rows: sRows } = await client.query(
      `SELECT s.*,
              ws.label AS current_stage_label,
              rp.research_code,
              p.full_name, p.date_of_birth, p.sex, p.address
       FROM samples s
       JOIN workflow_stages ws ON ws.stage_key = s.current_stage_key
       LEFT JOIN research_pseudonyms rp ON rp.sample_id = s.sample_id
       LEFT JOIN patients_pii p ON p.patient_uuid = s.patient_uuid
       WHERE s.sample_id = $1`,
      [realSampleId]
    );
    if (sRows.length === 0) {
      throw new ServiceError(404, `Sampel "${inputSampleId}" tidak ditemukan.`);
    }
    const sample = sRows[0];

    const { rows: history } = await client.query(
      `SELECT h.*, ws.label AS stage_label
       FROM sample_stage_history h
       JOIN workflow_stages ws ON ws.stage_key = h.stage_key
       WHERE h.sample_id = $1
       ORDER BY h.received_at ASC, h.history_id ASC`,
      [realSampleId]
    );

    const { rows: decisions } = await client.query(
      `SELECT d.*, ws.label AS stage_label, tws.label AS target_stage_label
       FROM stage_decisions d
       JOIN workflow_stages ws ON ws.stage_key = d.stage_key
       LEFT JOIN workflow_stages tws ON tws.stage_key = d.target_stage_key
       WHERE d.sample_id = $1
       ORDER BY d.decided_at ASC, d.decision_id ASC`,
      [realSampleId]
    );

    const { rows: audits } = await client.query(
      `SELECT event_id, occurred_at_utc, actor_id, actor_role, action, entity_type, entity_id, before_json, after_json, metadata_json
       FROM audit_events
       WHERE entity_type = 'sample' AND entity_id = $1
       ORDER BY occurred_at_utc DESC, event_id DESC`,
      [realSampleId]
    );

    const tat = computeSampleTat(sample, history, stageMap, new Date());
    const projectedSample = projectSampleForRole(sample, actor.role);
    const masked = isResearcher(actor.role);
    const maskPairs = masked ? [{ raw: sample.sample_id, masked: sample.research_code }] : [];
    const piiNames = masked && sample.full_name ? [sample.full_name] : [];

    return {
      sample: projectedSample,
      tat,
      history: history.map((h) => ({
        history_id: Number(h.history_id),
        stage_key: h.stage_key,
        stage_label: h.stage_label,
        attempt_no: h.attempt_no,
        received_at: h.received_at,
        processed_at: h.processed_at,
        operator: h.operator,
        outcome: h.outcome,
        notes: masked ? maskFreeText(h.notes, maskPairs, piiNames) : h.notes
      })),
      decisions: decisions.map((d) => ({
        decision_id: Number(d.decision_id),
        stage_key: d.stage_key,
        stage_label: d.stage_label,
        decision: d.decision,
        reason: masked ? maskFreeText(d.reason, maskPairs, piiNames) : d.reason,
        target_stage_key: d.target_stage_key,
        target_stage_label: d.target_stage_label,
        decided_by: d.decided_by,
        decided_role: d.decided_role,
        decided_at: d.decided_at
      })),
      audit: audits.map((a) => ({
        event_id: Number(a.event_id),
        occurred_at_utc: a.occurred_at_utc,
        actor_id: a.actor_id,
        actor_role: a.actor_role,
        action: a.action,
        entity_type: a.entity_type,
        entity_id: masked ? sample.research_code : a.entity_id,
        before_json: masked && a.before_json
          ? JSON.parse(maskFreeText(JSON.stringify(a.before_json), maskPairs, piiNames))
          : a.before_json,
        after_json: masked && a.after_json
          ? JSON.parse(maskFreeText(JSON.stringify(a.after_json), maskPairs, piiNames))
          : a.after_json
      }))
    };
  } finally {
    client.release();
  }
}

async function getTatSummary(pool, actor) {
  const { stages, stageMap, samples, historyBySample } = await fetchSamplesWithRelations(pool);
  const now = new Date();
  const stageAccum = new Map();
  stages.forEach((st) => {
    stageAccum.set(st.stage_key, {
      stage_key: st.stage_key,
      label: st.label,
      stuck_threshold_days: Number(st.stuck_threshold_days),
      completed_entries: 0,
      total_hours: 0,
      stuck_samples: 0
    });
  });

  let e2eCompletedCount = 0;
  let e2eTotalHours = 0;
  const stuckList = [];

  samples.forEach((s) => {
    const hist = historyBySample.get(s.sample_id) || [];
    const tat = computeSampleTat(s, hist, stageMap, now);
    if (s.completed_at) {
      e2eCompletedCount++;
      e2eTotalHours += tat.end_to_end_hours;
    }
    tat.per_stage.forEach((entry) => {
      if (entry.processed_at && stageAccum.has(entry.stage_key)) {
        const acc = stageAccum.get(entry.stage_key);
        acc.completed_entries++;
        acc.total_hours += entry.duration_hours;
      }
    });
    if (tat.is_stuck) {
      if (stageAccum.has(s.current_stage_key)) {
        stageAccum.get(s.current_stage_key).stuck_samples++;
      }
      stuckList.push({
        ...projectSampleForRole(s, actor.role),
        current_stage_elapsed_days: tat.current_stage_elapsed_days,
        stuck_threshold_days: tat.stuck_threshold_days
      });
    }
  });

  const perStage = Array.from(stageAccum.values()).map((acc) => ({
    stage_key: acc.stage_key,
    label: acc.label,
    stuck_threshold_days: acc.stuck_threshold_days,
    completed_entries: acc.completed_entries,
    avg_hours: acc.completed_entries > 0 ? round2(acc.total_hours / acc.completed_entries) : 0,
    avg_days: acc.completed_entries > 0 ? round2((acc.total_hours / acc.completed_entries) / 24) : 0,
    stuck_samples: acc.stuck_samples
  }));

  return {
    end_to_end_completed_count: e2eCompletedCount,
    end_to_end_avg_days: e2eCompletedCount > 0 ? round2((e2eTotalHours / e2eCompletedCount) / 24) : 0,
    stuck_count: stuckList.length,
    stuck_samples: stuckList,
    per_stage: perStage
  };
}

async function listAuditEvents(pool, actor, { limit = 100 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const { rows } = await pool.query(
    `SELECT event_id, occurred_at_utc, actor_id, actor_role, action, entity_type, entity_id, before_json, after_json
     FROM audit_events
     ORDER BY occurred_at_utc DESC, event_id DESC
     LIMIT $1`,
    [safeLimit]
  );

  if (!isResearcher(actor.role)) {
    return rows.map((r) => ({ ...r, event_id: Number(r.event_id) }));
  }

  const { rows: mapRows } = await pool.query('SELECT sample_id, research_code FROM research_pseudonyms');
  const mapById = new Map(mapRows.map((r) => [r.sample_id, r.research_code]));
  const maskPairs = mapRows
    .map((r) => ({ raw: r.sample_id, masked: r.research_code }))
    .sort((a, b) => b.raw.length - a.raw.length);

  return rows.map((r) => ({
    event_id: Number(r.event_id),
    occurred_at_utc: r.occurred_at_utc,
    actor_id: r.actor_id,
    actor_role: r.actor_role,
    action: r.action,
    entity_type: r.entity_type,
    entity_id: mapById.get(r.entity_id) || maskFreeText(r.entity_id, maskPairs, []),
    before_json: r.before_json ? JSON.parse(maskFreeText(JSON.stringify(r.before_json), maskPairs, [])) : null,
    after_json: r.after_json ? JSON.parse(maskFreeText(JSON.stringify(r.after_json), maskPairs, [])) : null
  }));
}

module.exports = {
  VALID_OUTCOMES,
  VALID_DECISIONS,
  ServiceError,
  computeSampleTat,
  listStages,
  createStage,
  updateStage,
  createSample,
  recordStageOutcome,
  recordDecision,
  getStatusBoard,
  getDecisionQueue,
  getSampleTimeline,
  getTatSummary,
  listAuditEvents
};

'use strict';

const { withTransaction } = require('./db.js');
const { recordAudit } = require('./audit.js');
const { canWriteWorkflow } = require('./rbac.js');
const { ServiceError } = require('./workflow_service.js');

const VALID_REAGENT_STATUSES = new Set(['active', 'depleted', 'quarantined', 'retired']);
const VALID_EQUIPMENT_STATUSES = new Set(['operational', 'maintenance', 'out_of_service', 'retired']);
const VALID_EQUIPMENT_LOG_TYPES = new Set(['usage', 'calibration', 'maintenance', 'repair']);

function todayUtcIso() {
  return new Date().toISOString().slice(0, 10);
}

function normalizeDateIso(val) {
  if (!val) return null;
  if (val instanceof Date) return val.toISOString().slice(0, 10);
  const s = String(val).trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

function diffDaysUtc(targetIso, baseIso) {
  if (!targetIso || !baseIso) return null;
  const t = Date.parse(`${targetIso}T00:00:00Z`);
  const b = Date.parse(`${baseIso}T00:00:00Z`);
  if (Number.isNaN(t) || Number.isNaN(b)) return null;
  return Math.round((t - b) / 86400000);
}

function addDaysIso(baseIso, days) {
  const b = Date.parse(`${baseIso}T00:00:00Z`);
  if (Number.isNaN(b)) return null;
  return new Date(b + days * 86400000).toISOString().slice(0, 10);
}

function evaluateReagentWarnings(row, todayIso = todayUtcIso()) {
  const warnings = [];
  const expiryIso = normalizeDateIso(row.expiry_date);
  const daysUntilExpiry = diffDaysUtc(expiryIso, todayIso);
  const warnWindow = Number(row.expiry_warn_days ?? 30);
  const qty = Number(row.quantity);
  const minStock = Number(row.min_stock);

  if (daysUntilExpiry !== null && daysUntilExpiry < 0) {
    warnings.push({
      code: 'EXPIRED_REAGENT',
      severity: 'error',
      message: `Reagen ${row.reagent_code} (Lot ${row.lot_number}) telah kedaluwarsa ${Math.abs(daysUntilExpiry)} hari lalu (${expiryIso}).`
    });
  } else if (daysUntilExpiry !== null && daysUntilExpiry <= warnWindow) {
    warnings.push({
      code: 'EXPIRING_SOON',
      severity: 'warn',
      message: `Reagen ${row.reagent_code} (Lot ${row.lot_number}) akan kedaluwarsa dalam ${daysUntilExpiry} hari (${expiryIso}).`
    });
  }

  if (qty <= 0) {
    warnings.push({
      code: 'DEPLETED',
      severity: 'error',
      message: `Stok reagen ${row.reagent_code} habis (0 ${row.unit}).`
    });
  } else if (qty <= minStock) {
    warnings.push({
      code: 'LOW_STOCK',
      severity: 'warn',
      message: `Stok reagen ${row.reagent_code} rendah (${qty} ${row.unit} <= batas minimum ${minStock} ${row.unit}).`
    });
  }

  if (row.status === 'quarantined' || row.status === 'retired') {
    warnings.push({
      code: 'STATUS_RESTRICTED',
      severity: 'error',
      message: `Reagen ${row.reagent_code} berstatus "${row.status}".`
    });
  }

  return {
    days_until_expiry: daysUntilExpiry,
    warnings
  };
}

function projectReagent(row, todayIso = todayUtcIso()) {
  const { days_until_expiry, warnings } = evaluateReagentWarnings(row, todayIso);
  return {
    reagent_id: row.reagent_id,
    reagent_code: row.reagent_code,
    name: row.name,
    category: row.category,
    lot_number: row.lot_number,
    expiry_date: normalizeDateIso(row.expiry_date),
    quantity: Number(row.quantity),
    unit: row.unit,
    min_stock: Number(row.min_stock),
    storage_location: row.storage_location,
    expiry_warn_days: Number(row.expiry_warn_days),
    status: row.status,
    notes: row.notes,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    days_until_expiry,
    warnings,
    usage_count: row.usage_count !== undefined ? Number(row.usage_count) : undefined
  };
}

function evaluateEquipmentWarnings(row, todayIso = todayUtcIso()) {
  const warnings = [];
  const nextCalIso = normalizeDateIso(row.next_calibration_date);
  const nextMaintIso = normalizeDateIso(row.next_maintenance_date);
  const daysUntilCal = diffDaysUtc(nextCalIso, todayIso);
  const daysUntilMaint = diffDaysUtc(nextMaintIso, todayIso);

  if (daysUntilCal !== null && daysUntilCal < 0) {
    warnings.push({
      code: 'CALIBRATION_OVERDUE',
      severity: 'error',
      message: `Kalibrasi alat ${row.equipment_code} (${row.name}) terlambat ${Math.abs(daysUntilCal)} hari (jatuh tempo ${nextCalIso}).`
    });
  } else if (daysUntilCal !== null && daysUntilCal <= 14) {
    warnings.push({
      code: 'CALIBRATION_DUE_SOON',
      severity: 'warn',
      message: `Kalibrasi alat ${row.equipment_code} jatuh tempo dalam ${daysUntilCal} hari (${nextCalIso}).`
    });
  }

  if (daysUntilMaint !== null && daysUntilMaint < 0) {
    warnings.push({
      code: 'MAINTENANCE_OVERDUE',
      severity: 'error',
      message: `Perawatan alat ${row.equipment_code} (${row.name}) terlambat ${Math.abs(daysUntilMaint)} hari (jatuh tempo ${nextMaintIso}).`
    });
  }

  if (row.status === 'out_of_service' || row.status === 'retired') {
    warnings.push({
      code: 'OUT_OF_SERVICE',
      severity: 'error',
      message: `Alat ${row.equipment_code} berstatus "${row.status}".`
    });
  } else if (row.status === 'maintenance') {
    warnings.push({
      code: 'IN_MAINTENANCE',
      severity: 'warn',
      message: `Alat ${row.equipment_code} sedang dalam status perawatan.`
    });
  }

  return {
    days_until_calibration: daysUntilCal,
    days_until_maintenance: daysUntilMaint,
    warnings
  };
}

function projectEquipment(row, todayIso = todayUtcIso()) {
  const { days_until_calibration, days_until_maintenance, warnings } = evaluateEquipmentWarnings(row, todayIso);
  return {
    equipment_id: row.equipment_id,
    equipment_code: row.equipment_code,
    name: row.name,
    equipment_type: row.equipment_type,
    serial_number: row.serial_number,
    location: row.location,
    status: row.status,
    last_calibration_date: normalizeDateIso(row.last_calibration_date),
    next_calibration_date: normalizeDateIso(row.next_calibration_date),
    last_maintenance_date: normalizeDateIso(row.last_maintenance_date),
    next_maintenance_date: normalizeDateIso(row.next_maintenance_date),
    calibration_interval_days: row.calibration_interval_days !== null ? Number(row.calibration_interval_days) : null,
    notes: row.notes,
    created_by: row.created_by,
    created_at: row.created_at,
    updated_at: row.updated_at,
    days_until_calibration,
    days_until_maintenance,
    warnings,
    log_count: row.log_count !== undefined ? Number(row.log_count) : undefined
  };
}

async function resolveReagent(client, reagentRef, { forUpdate = false } = {}) {
  const isNumeric = /^\d+$/.test(String(reagentRef));
  const lockSql = forUpdate ? ' FOR UPDATE' : '';
  const sql = isNumeric
    ? `SELECT * FROM reagent_inventory WHERE reagent_id = $1${lockSql}`
    : `SELECT * FROM reagent_inventory WHERE reagent_code = $1${lockSql}`;
  const res = await client.query(sql, [isNumeric ? Number(reagentRef) : String(reagentRef).trim()]);
  if (!res.rows.length) {
    throw new ServiceError(404, `Reagen "${reagentRef}" tidak ditemukan.`);
  }
  return res.rows[0];
}

async function resolveEquipment(client, equipmentRef, { forUpdate = false } = {}) {
  const isNumeric = /^\d+$/.test(String(equipmentRef));
  const lockSql = forUpdate ? ' FOR UPDATE' : '';
  const sql = isNumeric
    ? `SELECT * FROM equipment_registry WHERE equipment_id = $1${lockSql}`
    : `SELECT * FROM equipment_registry WHERE equipment_code = $1${lockSql}`;
  const res = await client.query(sql, [isNumeric ? Number(equipmentRef) : String(equipmentRef).trim()]);
  if (!res.rows.length) {
    throw new ServiceError(404, `Peralatan "${equipmentRef}" tidak ditemukan.`);
  }
  return res.rows[0];
}

async function listReagents(pool, { category, status } = {}) {
  const conditions = [];
  const params = [];
  if (category) {
    params.push(String(category).trim());
    conditions.push(`r.category = $${params.length}`);
  }
  if (status) {
    params.push(String(status).trim());
    conditions.push(`r.status = $${params.length}`);
  }
  const whereSql = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const res = await pool.query(
    `SELECT r.*,
            (SELECT COUNT(*) FROM reagent_usage_logs u WHERE u.reagent_id = r.reagent_id) AS usage_count
       FROM reagent_inventory r
       ${whereSql}
      ORDER BY r.expiry_date ASC, r.reagent_code ASC`,
    params
  );
  const todayIso = todayUtcIso();
  return res.rows.map((r) => projectReagent(r, todayIso));
}

async function getReagentDetail(pool, reagentRef) {
  const row = await resolveReagent(pool, reagentRef);
  const logsRes = await pool.query(
    `SELECT * FROM reagent_usage_logs
      WHERE reagent_id = $1
      ORDER BY used_at DESC, usage_id DESC
      LIMIT 50`,
    [row.reagent_id]
  );
  return {
    reagent: projectReagent(row),
    usage_logs: logsRes.rows.map((u) => ({
      ...u,
      quantity_used: Number(u.quantity_used),
      quantity_before: Number(u.quantity_before),
      quantity_after: Number(u.quantity_after)
    }))
  };
}

async function createReagent(pool, actor, payload) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, `Peran "${actor.role}" tidak memiliki izin mengelola inventaris reagen.`);
  }
  const reagentCode = String(payload.reagent_code || '').trim();
  const name = String(payload.name || '').trim();
  const lotNumber = String(payload.lot_number || '').trim();
  const expiryDate = normalizeDateIso(payload.expiry_date);
  const quantity = Number(payload.quantity);
  const minStock = payload.min_stock !== undefined ? Number(payload.min_stock) : 0;
  const expiryWarnDays = payload.expiry_warn_days !== undefined ? Number(payload.expiry_warn_days) : 30;
  const category = String(payload.category || 'reagent').trim();
  const unit = String(payload.unit || 'rxn').trim();
  const storageLocation = String(payload.storage_location || '').trim();
  const status = String(payload.status || (quantity === 0 ? 'depleted' : 'active')).trim();
  const notes = String(payload.notes || '').trim();

  if (!reagentCode || !name || !lotNumber || !expiryDate) {
    throw new ServiceError(400, 'reagent_code, name, lot_number, dan expiry_date (YYYY-MM-DD) wajib diisi.');
  }
  if (!Number.isFinite(quantity) || quantity < 0) {
    throw new ServiceError(400, 'quantity harus berupa angka >= 0.');
  }
  if (!Number.isFinite(minStock) || minStock < 0) {
    throw new ServiceError(400, 'min_stock harus berupa angka >= 0.');
  }
  if (!VALID_REAGENT_STATUSES.has(status)) {
    throw new ServiceError(400, `status tidak valid: ${status}`);
  }

  return withTransaction(pool, async (client) => {
    try {
      const ins = await client.query(
        `INSERT INTO reagent_inventory
           (reagent_code, name, category, lot_number, expiry_date, quantity, unit, min_stock,
            storage_location, expiry_warn_days, status, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         RETURNING *`,
        [
          reagentCode, name, category, lotNumber, expiryDate, quantity, unit, minStock,
          storageLocation, expiryWarnDays, status, notes, actor.id
        ]
      );
      const projected = projectReagent(ins.rows[0]);
      await recordAudit(client, {
        actorId: actor.id,
        actorRole: actor.role,
        action: 'REAGENT_CREATE',
        entityType: 'reagent_inventory',
        entityId: projected.reagent_code,
        after: projected
      });
      return projected;
    } catch (err) {
      if (err.code === '23505') {
        throw new ServiceError(409, `Kode reagen "${reagentCode}" sudah terdaftar.`);
      }
      throw err;
    }
  });
}

async function updateReagent(pool, actor, reagentRef, payload) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, `Peran "${actor.role}" tidak memiliki izin mengubah inventaris reagen.`);
  }

  return withTransaction(pool, async (client) => {
    const existing = await resolveReagent(client, reagentRef, { forUpdate: true });
    const nextQty = payload.quantity !== undefined ? Number(payload.quantity) : Number(existing.quantity);
    const nextMin = payload.min_stock !== undefined ? Number(payload.min_stock) : Number(existing.min_stock);
    const nextStatus = payload.status !== undefined ? String(payload.status).trim() : existing.status;
    const nextLoc = payload.storage_location !== undefined ? String(payload.storage_location).trim() : existing.storage_location;
    const nextWarnDays = payload.expiry_warn_days !== undefined ? Number(payload.expiry_warn_days) : Number(existing.expiry_warn_days);
    const nextNotes = payload.notes !== undefined ? String(payload.notes).trim() : existing.notes;

    if (!Number.isFinite(nextQty) || nextQty < 0) {
      throw new ServiceError(400, 'quantity harus berupa angka >= 0.');
    }
    if (!Number.isFinite(nextMin) || nextMin < 0) {
      throw new ServiceError(400, 'min_stock harus berupa angka >= 0.');
    }
    if (!VALID_REAGENT_STATUSES.has(nextStatus)) {
      throw new ServiceError(400, `status tidak valid: ${nextStatus}`);
    }

    const upd = await client.query(
      `UPDATE reagent_inventory
          SET quantity = $1,
              min_stock = $2,
              status = $3,
              storage_location = $4,
              expiry_warn_days = $5,
              notes = $6,
              updated_at = NOW()
        WHERE reagent_id = $7
        RETURNING *`,
      [nextQty, nextMin, nextStatus, nextLoc, nextWarnDays, nextNotes, existing.reagent_id]
    );
    const before = projectReagent(existing);
    const after = projectReagent(upd.rows[0]);
    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'REAGENT_UPDATE',
      entityType: 'reagent_inventory',
      entityId: after.reagent_code,
      before,
      after
    });
    return after;
  });
}

async function recordReagentUsage(pool, actor, reagentRef, payload) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, `Peran "${actor.role}" tidak memiliki izin mencatat pemakaian reagen.`);
  }
  const qtyUsed = Number(payload.quantity_used);
  if (!Number.isFinite(qtyUsed) || qtyUsed <= 0) {
    throw new ServiceError(400, 'quantity_used harus berupa angka > 0.');
  }
  const linkedBatchId = payload.linked_batch_id ? String(payload.linked_batch_id).trim() : null;
  const linkedSopExecutionId =
    payload.linked_sop_execution_id !== undefined && payload.linked_sop_execution_id !== null && String(payload.linked_sop_execution_id).trim() !== ''
      ? Number(payload.linked_sop_execution_id)
      : null;
  const notes = String(payload.notes || '').trim();

  if (linkedSopExecutionId !== null && (!Number.isInteger(linkedSopExecutionId) || linkedSopExecutionId <= 0)) {
    throw new ServiceError(400, 'linked_sop_execution_id harus berupa integer positif.');
  }

  return withTransaction(pool, async (client) => {
    const existing = await resolveReagent(client, reagentRef, { forUpdate: true });

    if (linkedBatchId) {
      const bRes = await client.query('SELECT batch_id FROM sequencing_batches WHERE batch_id = $1', [linkedBatchId]);
      if (!bRes.rows.length) {
        throw new ServiceError(404, `Batch "${linkedBatchId}" tidak ditemukan.`);
      }
    }
    if (linkedSopExecutionId !== null) {
      const eRes = await client.query('SELECT execution_id FROM sop_executions WHERE execution_id = $1', [linkedSopExecutionId]);
      if (!eRes.rows.length) {
        throw new ServiceError(404, `Eksekusi SOP #${linkedSopExecutionId} tidak ditemukan.`);
      }
    }

    const qtyBefore = Number(existing.quantity);
    const qtyAfter = Number((qtyBefore - qtyUsed).toFixed(3));
    if (qtyAfter < 0) {
      throw new ServiceError(
        400,
        `Stok reagen ${existing.reagent_code} tidak mencukupi (tersedia ${qtyBefore} ${existing.unit}, diminta ${qtyUsed} ${existing.unit}).`
      );
    }

    const nextStatus = qtyAfter === 0 && existing.status === 'active' ? 'depleted' : existing.status;
    const upd = await client.query(
      `UPDATE reagent_inventory
          SET quantity = $1,
              status = $2,
              updated_at = NOW()
        WHERE reagent_id = $3
        RETURNING *`,
      [qtyAfter, nextStatus, existing.reagent_id]
    );

    const updatedReagent = projectReagent(upd.rows[0]);
    const warningCodes = updatedReagent.warnings.map((w) => w.code);

    const logIns = await client.query(
      `INSERT INTO reagent_usage_logs
         (reagent_id, quantity_used, quantity_before, quantity_after,
          linked_batch_id, linked_sop_execution_id, used_by, warning_flags, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)
       RETURNING *`,
      [
        existing.reagent_id,
        qtyUsed,
        qtyBefore,
        qtyAfter,
        linkedBatchId,
        linkedSopExecutionId,
        actor.id,
        JSON.stringify(warningCodes),
        notes
      ]
    );

    const usage = {
      ...logIns.rows[0],
      quantity_used: Number(logIns.rows[0].quantity_used),
      quantity_before: Number(logIns.rows[0].quantity_before),
      quantity_after: Number(logIns.rows[0].quantity_after)
    };

    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'REAGENT_USE',
      entityType: 'reagent_inventory',
      entityId: updatedReagent.reagent_code,
      before: { quantity: qtyBefore, status: existing.status },
      after: {
        quantity: qtyAfter,
        status: nextStatus,
        quantity_used: qtyUsed,
        linked_batch_id: linkedBatchId,
        linked_sop_execution_id: linkedSopExecutionId,
        warning_flags: warningCodes
      },
      reason: notes || null
    });

    return {
      usage,
      reagent: updatedReagent,
      warnings: updatedReagent.warnings
    };
  });
}

async function listEquipment(pool, { status, equipmentType } = {}) {
  const conditions = [];
  const params = [];
  if (status) {
    params.push(String(status).trim());
    conditions.push(`e.status = $${params.length}`);
  }
  if (equipmentType) {
    params.push(String(equipmentType).trim());
    conditions.push(`e.equipment_type = $${params.length}`);
  }
  const whereSql = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const res = await pool.query(
    `SELECT e.*,
            (SELECT COUNT(*) FROM equipment_usage_logs l WHERE l.equipment_id = e.equipment_id) AS log_count
       FROM equipment_registry e
       ${whereSql}
      ORDER BY e.next_calibration_date ASC NULLS LAST, e.equipment_code ASC`,
    params
  );
  const todayIso = todayUtcIso();
  return res.rows.map((row) => projectEquipment(row, todayIso));
}

async function getEquipmentDetail(pool, equipmentRef) {
  const row = await resolveEquipment(pool, equipmentRef);
  const logsRes = await pool.query(
    `SELECT * FROM equipment_usage_logs
      WHERE equipment_id = $1
      ORDER BY performed_at DESC, log_id DESC
      LIMIT 50`,
    [row.equipment_id]
  );
  return {
    equipment: projectEquipment(row),
    logs: logsRes.rows
  };
}

async function createEquipment(pool, actor, payload) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, `Peran "${actor.role}" tidak memiliki izin mendaftarkan peralatan.`);
  }
  const equipmentCode = String(payload.equipment_code || '').trim();
  const name = String(payload.name || '').trim();
  const equipmentType = String(payload.equipment_type || 'instrument').trim();
  const serialNumber = String(payload.serial_number || '').trim();
  const location = String(payload.location || '').trim();
  const status = String(payload.status || 'operational').trim();
  const lastCal = normalizeDateIso(payload.last_calibration_date);
  const nextCal = normalizeDateIso(payload.next_calibration_date);
  const lastMaint = normalizeDateIso(payload.last_maintenance_date);
  const nextMaint = normalizeDateIso(payload.next_maintenance_date);
  const calInterval =
    payload.calibration_interval_days !== undefined && payload.calibration_interval_days !== null && payload.calibration_interval_days !== ''
      ? Number(payload.calibration_interval_days)
      : null;
  const notes = String(payload.notes || '').trim();

  if (!equipmentCode || !name) {
    throw new ServiceError(400, 'equipment_code dan name wajib diisi.');
  }
  if (!VALID_EQUIPMENT_STATUSES.has(status)) {
    throw new ServiceError(400, `status peralatan tidak valid: ${status}`);
  }
  if (calInterval !== null && (!Number.isInteger(calInterval) || calInterval <= 0)) {
    throw new ServiceError(400, 'calibration_interval_days harus berupa integer > 0.');
  }

  return withTransaction(pool, async (client) => {
    try {
      const ins = await client.query(
        `INSERT INTO equipment_registry
           (equipment_code, name, equipment_type, serial_number, location, status,
            last_calibration_date, next_calibration_date, last_maintenance_date, next_maintenance_date,
            calibration_interval_days, notes, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         RETURNING *`,
        [
          equipmentCode, name, equipmentType, serialNumber, location, status,
          lastCal, nextCal, lastMaint, nextMaint, calInterval, notes, actor.id
        ]
      );
      const projected = projectEquipment(ins.rows[0]);
      await recordAudit(client, {
        actorId: actor.id,
        actorRole: actor.role,
        action: 'EQUIPMENT_CREATE',
        entityType: 'equipment_registry',
        entityId: projected.equipment_code,
        after: projected
      });
      return projected;
    } catch (err) {
      if (err.code === '23505') {
        throw new ServiceError(409, `Kode peralatan "${equipmentCode}" sudah terdaftar.`);
      }
      throw err;
    }
  });
}

async function updateEquipment(pool, actor, equipmentRef, payload) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, `Peran "${actor.role}" tidak memiliki izin mengubah data peralatan.`);
  }
  return withTransaction(pool, async (client) => {
    const existing = await resolveEquipment(client, equipmentRef, { forUpdate: true });
    const nextStatus = payload.status !== undefined ? String(payload.status).trim() : existing.status;
    if (!VALID_EQUIPMENT_STATUSES.has(nextStatus)) {
      throw new ServiceError(400, `status peralatan tidak valid: ${nextStatus}`);
    }
    const nextLoc = payload.location !== undefined ? String(payload.location).trim() : existing.location;
    const nextCal = payload.next_calibration_date !== undefined ? normalizeDateIso(payload.next_calibration_date) : normalizeDateIso(existing.next_calibration_date);
    const nextMaint = payload.next_maintenance_date !== undefined ? normalizeDateIso(payload.next_maintenance_date) : normalizeDateIso(existing.next_maintenance_date);
    const nextNotes = payload.notes !== undefined ? String(payload.notes).trim() : existing.notes;

    const upd = await client.query(
      `UPDATE equipment_registry
          SET status = $1,
              location = $2,
              next_calibration_date = $3,
              next_maintenance_date = $4,
              notes = $5,
              updated_at = NOW()
        WHERE equipment_id = $6
        RETURNING *`,
      [nextStatus, nextLoc, nextCal, nextMaint, nextNotes, existing.equipment_id]
    );
    const before = projectEquipment(existing);
    const after = projectEquipment(upd.rows[0]);
    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'EQUIPMENT_UPDATE',
      entityType: 'equipment_registry',
      entityId: after.equipment_code,
      before,
      after
    });
    return after;
  });
}

async function logEquipmentEvent(pool, actor, equipmentRef, payload) {
  if (!canWriteWorkflow(actor.role)) {
    throw new ServiceError(403, `Peran "${actor.role}" tidak memiliki izin mencatat aktivitas peralatan.`);
  }
  const logType = String(payload.log_type || 'usage').trim().toLowerCase();
  if (!VALID_EQUIPMENT_LOG_TYPES.has(logType)) {
    throw new ServiceError(400, `log_type tidak valid: ${logType}. Gunakan: usage, calibration, maintenance, repair.`);
  }
  const linkedBatchId = payload.linked_batch_id ? String(payload.linked_batch_id).trim() : null;
  const linkedSopExecutionId =
    payload.linked_sop_execution_id !== undefined && payload.linked_sop_execution_id !== null && String(payload.linked_sop_execution_id).trim() !== ''
      ? Number(payload.linked_sop_execution_id)
      : null;
  const nextDueDate = normalizeDateIso(payload.next_due_date);
  const notes = String(payload.notes || '').trim();

  return withTransaction(pool, async (client) => {
    const existing = await resolveEquipment(client, equipmentRef, { forUpdate: true });

    if (linkedBatchId) {
      const bRes = await client.query('SELECT batch_id FROM sequencing_batches WHERE batch_id = $1', [linkedBatchId]);
      if (!bRes.rows.length) {
        throw new ServiceError(404, `Batch "${linkedBatchId}" tidak ditemukan.`);
      }
    }
    if (linkedSopExecutionId !== null) {
      const eRes = await client.query('SELECT execution_id FROM sop_executions WHERE execution_id = $1', [linkedSopExecutionId]);
      if (!eRes.rows.length) {
        throw new ServiceError(404, `Eksekusi SOP #${linkedSopExecutionId} tidak ditemukan.`);
      }
    }

    const todayIso = todayUtcIso();
    const preCheck = evaluateEquipmentWarnings(existing, todayIso);
    const warningsTriggered = logType === 'usage' ? preCheck.warnings : [];
    const warningCodes = warningsTriggered.map((w) => w.code);

    let updatedRow = existing;
    let computedNextDue = nextDueDate;

    if (logType === 'calibration') {
      if (!computedNextDue && existing.calibration_interval_days) {
        computedNextDue = addDaysIso(todayIso, Number(existing.calibration_interval_days));
      }
      const upd = await client.query(
        `UPDATE equipment_registry
            SET last_calibration_date = $1,
                next_calibration_date = COALESCE($2, next_calibration_date),
                updated_at = NOW()
          WHERE equipment_id = $3
          RETURNING *`,
        [todayIso, computedNextDue, existing.equipment_id]
      );
      updatedRow = upd.rows[0];
    } else if (logType === 'maintenance') {
      const upd = await client.query(
        `UPDATE equipment_registry
            SET last_maintenance_date = $1,
                next_maintenance_date = COALESCE($2, next_maintenance_date),
                status = CASE WHEN status = 'maintenance' THEN 'operational' ELSE status END,
                updated_at = NOW()
          WHERE equipment_id = $3
          RETURNING *`,
        [todayIso, computedNextDue, existing.equipment_id]
      );
      updatedRow = upd.rows[0];
    }

    const logIns = await client.query(
      `INSERT INTO equipment_usage_logs
         (equipment_id, log_type, linked_batch_id, linked_sop_execution_id,
          performed_by, next_due_date, warning_flags, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8)
       RETURNING *`,
      [
        existing.equipment_id,
        logType,
        linkedBatchId,
        linkedSopExecutionId,
        actor.id,
        computedNextDue,
        JSON.stringify(warningCodes),
        notes
      ]
    );

    const projectedEquipment = projectEquipment(updatedRow, todayIso);
    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: `EQUIPMENT_${logType.toUpperCase()}`,
      entityType: 'equipment_registry',
      entityId: projectedEquipment.equipment_code,
      before: {
        status: existing.status,
        next_calibration_date: normalizeDateIso(existing.next_calibration_date),
        next_maintenance_date: normalizeDateIso(existing.next_maintenance_date)
      },
      after: {
        log_id: logIns.rows[0].log_id,
        log_type: logType,
        status: projectedEquipment.status,
        next_calibration_date: projectedEquipment.next_calibration_date,
        next_maintenance_date: projectedEquipment.next_maintenance_date,
        warning_flags: warningCodes
      },
      reason: notes || null
    });

    return {
      log: logIns.rows[0],
      equipment: projectedEquipment,
      warnings: warningsTriggered
    };
  });
}

async function getInventoryWarnings(pool) {
  const [reagents, equipment] = await Promise.all([listReagents(pool), listEquipment(pool)]);
  const reagentWarnings = [];
  const equipmentWarnings = [];

  let expiredReagents = 0;
  let expiringSoonReagents = 0;
  let lowStockReagents = 0;
  let calibrationOverdue = 0;
  let maintenanceOverdue = 0;

  for (const r of reagents) {
    if (!r.warnings.length) continue;
    for (const w of r.warnings) {
      if (w.code === 'EXPIRED_REAGENT') expiredReagents += 1;
      if (w.code === 'EXPIRING_SOON') expiringSoonReagents += 1;
      if (w.code === 'LOW_STOCK' || w.code === 'DEPLETED') lowStockReagents += 1;
      reagentWarnings.push({
        reagent_id: r.reagent_id,
        reagent_code: r.reagent_code,
        name: r.name,
        lot_number: r.lot_number,
        expiry_date: r.expiry_date,
        quantity: r.quantity,
        unit: r.unit,
        ...w
      });
    }
  }

  for (const e of equipment) {
    if (!e.warnings.length) continue;
    for (const w of e.warnings) {
      if (w.code === 'CALIBRATION_OVERDUE') calibrationOverdue += 1;
      if (w.code === 'MAINTENANCE_OVERDUE') maintenanceOverdue += 1;
      equipmentWarnings.push({
        equipment_id: e.equipment_id,
        equipment_code: e.equipment_code,
        name: e.name,
        status: e.status,
        next_calibration_date: e.next_calibration_date,
        next_maintenance_date: e.next_maintenance_date,
        ...w
      });
    }
  }

  return {
    generated_at: new Date().toISOString(),
    summary: {
      expired_reagents: expiredReagents,
      expiring_soon_reagents: expiringSoonReagents,
      low_stock_reagents: lowStockReagents,
      calibration_overdue_equipment: calibrationOverdue,
      maintenance_overdue_equipment: maintenanceOverdue,
      total_warnings: reagentWarnings.length + equipmentWarnings.length
    },
    reagent_warnings: reagentWarnings,
    equipment_warnings: equipmentWarnings
  };
}

module.exports = {
  listReagents,
  getReagentDetail,
  createReagent,
  updateReagent,
  recordReagentUsage,
  listEquipment,
  getEquipmentDetail,
  createEquipment,
  updateEquipment,
  logEquipmentEvent,
  getInventoryWarnings
};

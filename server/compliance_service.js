'use strict';

const { withTransaction } = require('./db.js');
const { recordAudit } = require('./audit.js');
const { canViewPii } = require('./rbac.js');
const { ServiceError } = require('./workflow_service.js');
const { encryptJson, decryptJson, getKeyVersion } = require('./crypto_pii.js');

const VALID_CONSENT_STATUSES = new Set(['granted', 'withdrawn', 'pending', 'expired']);

async function logPiiRead(pool, actor, { endpoint, entityId = 'patients_pii', count = 1, details = {} }) {
  if (!actor || !canViewPii(actor.role)) return;
  try {
    await withTransaction(pool, async (client) => {
      await recordAudit(client, {
        actorId: actor.id,
        actorRole: actor.role,
        action: 'PII_READ',
        entityType: 'patients_pii',
        entityId: String(entityId),
        after: { endpoint, count, ...details }
      });
    });
  } catch (err) {
    // Non-fatal in case of read-only test edge cases, but log loudly
    console.error('[PII_READ audit warning]', err.message);
  }
}

async function encryptExistingPiiRows(pool) {
  const res = await pool.query(
    `SELECT patient_uuid, full_name, date_of_birth, address
       FROM patients_pii
      WHERE pii_encrypted_payload IS NULL AND anonymized_at IS NULL`
  );
  let encrypted = 0;
  const keyVer = getKeyVersion();
  for (const row of res.rows) {
    const payload = encryptJson({
      full_name: row.full_name,
      date_of_birth: row.date_of_birth instanceof Date ? row.date_of_birth.toISOString().slice(0, 10) : row.date_of_birth,
      address: row.address
    });
    await pool.query(
      `UPDATE patients_pii
          SET pii_encrypted_payload = $1,
              pii_key_version = $2,
              updated_at = NOW()
        WHERE patient_uuid = $3`,
      [payload, keyVer, row.patient_uuid]
    );
    encrypted += 1;
  }
  return { encrypted };
}

async function listPatientsCompliance(pool, actor, { limit = 100 } = {}) {
  if (!canViewPii(actor.role)) {
    throw new ServiceError(403, `Peran "${actor.role}" tidak memiliki izin mengakses data identitas pasien (UU PDP).`);
  }
  const safeLimit = Math.min(200, Math.max(1, Number(limit) || 100));
  const res = await pool.query(
    `SELECT p.patient_uuid, p.full_name, p.date_of_birth, p.sex, p.address,
            p.pii_encrypted_payload, p.pii_key_version,
            p.consent_status, p.consent_scope, p.consent_recorded_at,
            p.retention_until, p.anonymized_at,
            (SELECT COUNT(*)::int FROM samples s WHERE s.patient_uuid = p.patient_uuid) AS sample_count
       FROM patients_pii p
      ORDER BY p.created_at DESC
      LIMIT $1`,
    [safeLimit]
  );

  const patients = res.rows.map((row) => {
    let dec = null;
    if (row.pii_encrypted_payload) {
      try {
        dec = decryptJson(row.pii_encrypted_payload);
      } catch {
        dec = null;
      }
    }
    return {
      patient_uuid: row.patient_uuid,
      full_name: dec ? dec.full_name : row.full_name,
      date_of_birth: dec ? dec.date_of_birth : row.date_of_birth,
      sex: row.sex,
      address: dec ? dec.address : row.address,
      is_encrypted_at_rest: Boolean(row.pii_encrypted_payload),
      pii_key_version: row.pii_key_version,
      consent_status: row.consent_status,
      consent_scope: row.consent_scope,
      consent_recorded_at: row.consent_recorded_at,
      retention_until: row.retention_until instanceof Date ? row.retention_until.toISOString().slice(0, 10) : row.retention_until,
      anonymized_at: row.anonymized_at,
      sample_count: Number(row.sample_count || 0)
    };
  });

  await logPiiRead(pool, actor, {
    endpoint: 'GET /api/v1/compliance/patients',
    entityId: 'patients_pii:list',
    count: patients.length
  });

  return patients;
}

async function updatePatientConsent(pool, actor, patientUuid, payload) {
  if (!canViewPii(actor.role)) {
    throw new ServiceError(403, 'Hanya Administrator atau Petugas Klinis yang dapat mengubah persetujuan/retensi pasien.');
  }
  const consentStatus = payload.consent_status ? String(payload.consent_status).trim().toLowerCase() : undefined;
  if (consentStatus && !VALID_CONSENT_STATUSES.has(consentStatus)) {
    throw new ServiceError(400, `consent_status tidak valid: ${consentStatus}`);
  }
  const consentScope = payload.consent_scope !== undefined ? String(payload.consent_scope).trim() : undefined;
  const retentionUntil = payload.retention_until !== undefined ? (payload.retention_until || null) : undefined;

  return withTransaction(pool, async (client) => {
    const ex = await client.query('SELECT * FROM patients_pii WHERE patient_uuid = $1 FOR UPDATE', [patientUuid]);
    if (!ex.rows.length) {
      throw new ServiceError(404, `Pasien "${patientUuid}" tidak ditemukan.`);
    }
    const prev = ex.rows[0];
    const nextStatus = consentStatus || prev.consent_status;
    const nextScope = consentScope !== undefined ? consentScope : prev.consent_scope;
    const nextRet = retentionUntil !== undefined ? retentionUntil : prev.retention_until;

    const upd = await client.query(
      `UPDATE patients_pii
          SET consent_status = $1,
              consent_scope = $2,
              consent_recorded_at = NOW(),
              retention_until = $3,
              updated_at = NOW()
        WHERE patient_uuid = $4
        RETURNING patient_uuid, consent_status, consent_scope, consent_recorded_at, retention_until, anonymized_at`,
      [nextStatus, nextScope, nextRet, patientUuid]
    );
    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'PII_CONSENT_UPDATE',
      entityType: 'patients_pii',
      entityId: String(patientUuid),
      before: {
        consent_status: prev.consent_status,
        consent_scope: prev.consent_scope,
        retention_until: prev.retention_until
      },
      after: upd.rows[0]
    });
    return upd.rows[0];
  });
}

async function listDeletionRequests(pool, actor) {
  if (!canViewPii(actor.role)) {
    throw new ServiceError(403, 'Hanya Administrator atau Petugas Klinis yang dapat melihat permintaan anonimisasi.');
  }
  const res = await pool.query(
    `SELECT r.*, p.consent_status, p.anonymized_at
       FROM pii_deletion_requests r
       JOIN patients_pii p ON p.patient_uuid = r.patient_uuid
      ORDER BY r.requested_at DESC, r.request_id DESC
      LIMIT 100`
  );
  return res.rows;
}

async function createDeletionRequest(pool, actor, payload) {
  if (!canViewPii(actor.role)) {
    throw new ServiceError(403, 'Hanya Administrator atau Petugas Klinis yang dapat mengajukan permintaan anonimisasi.');
  }
  const patientUuid = String(payload.patient_uuid || '').trim();
  const reason = String(payload.reason || '').trim();
  if (!patientUuid || reason.length < 5) {
    throw new ServiceError(400, 'patient_uuid dan alasan (minimal 5 karakter) wajib diisi.');
  }

  return withTransaction(pool, async (client) => {
    const pRes = await client.query('SELECT patient_uuid, anonymized_at FROM patients_pii WHERE patient_uuid = $1', [patientUuid]);
    if (!pRes.rows.length) {
      throw new ServiceError(404, `Pasien "${patientUuid}" tidak ditemukan.`);
    }
    if (pRes.rows[0].anonymized_at) {
      throw new ServiceError(409, 'Data identitas pasien ini sudah dianonimisasi sebelumnya.');
    }

    const ins = await client.query(
      `INSERT INTO pii_deletion_requests (patient_uuid, request_type, reason, requested_by, requested_role)
       VALUES ($1, 'anonymize', $2, $3, $4)
       RETURNING *`,
      [patientUuid, reason, actor.id, actor.role]
    );
    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'PII_DELETION_REQUESTED',
      entityType: 'pii_deletion_requests',
      entityId: String(ins.rows[0].request_id),
      after: { request_id: ins.rows[0].request_id, patient_uuid: patientUuid, reason }
    });
    return ins.rows[0];
  });
}

async function decideDeletionRequest(pool, actor, requestId, payload) {
  if (!canViewPii(actor.role)) {
    throw new ServiceError(403, 'Hanya Administrator atau Petugas Klinis yang dapat memproses persetujuan anonimisasi.');
  }
  const id = Number(requestId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new ServiceError(400, 'request_id tidak valid.');
  }
  const decision = String(payload.decision || 'approve').trim().toLowerCase();
  if (decision !== 'approve' && decision !== 'reject') {
    throw new ServiceError(400, 'decision harus "approve" atau "reject".');
  }
  const decisionNote = String(payload.decision_note || '').trim();

  return withTransaction(pool, async (client) => {
    const rRes = await client.query('SELECT * FROM pii_deletion_requests WHERE request_id = $1 FOR UPDATE', [id]);
    if (!rRes.rows.length) {
      throw new ServiceError(404, `Permintaan anonimisasi #${id} tidak ditemukan.`);
    }
    const reqRow = rRes.rows[0];
    if (reqRow.status !== 'pending') {
      throw new ServiceError(409, `Permintaan #${id} sudah berstatus "${reqRow.status}".`);
    }

    // Strict two-person approval check
    if (reqRow.requested_by === actor.id) {
      throw new ServiceError(
        403,
        'Persetujuan dua orang (two-person approval) wajib: pemohon tidak dapat menyetujui atau menolak permintaannya sendiri.'
      );
    }

    if (decision === 'reject') {
      const upd = await client.query(
        `UPDATE pii_deletion_requests
            SET status = 'rejected',
                approved_by = $1,
                approved_role = $2,
                decision_note = $3,
                approved_at = NOW()
          WHERE request_id = $4
          RETURNING *`,
        [actor.id, actor.role, decisionNote, id]
      );
      await recordAudit(client, {
        actorId: actor.id,
        actorRole: actor.role,
        action: 'PII_DELETION_REJECTED',
        entityType: 'pii_deletion_requests',
        entityId: String(id),
        after: { status: 'rejected', decision_note: decisionNote }
      });
      return upd.rows[0];
    }

    // Execute controlled anonymization while preserving pseudonymous research samples & lineage
    await client.query(
      `UPDATE patients_pii
          SET full_name = '[ANONYMIZED]',
              date_of_birth = NULL,
              sex = '',
              address = '',
              pii_encrypted_payload = NULL,
              consent_status = 'withdrawn',
              anonymized_at = NOW(),
              updated_at = NOW()
        WHERE patient_uuid = $1`,
      [reqRow.patient_uuid]
    );

    const upd = await client.query(
      `UPDATE pii_deletion_requests
          SET status = 'executed',
              approved_by = $1,
              approved_role = $2,
              decision_note = $3,
              approved_at = NOW(),
              executed_at = NOW()
        WHERE request_id = $4
        RETURNING *`,
      [actor.id, actor.role, decisionNote, id]
    );

    await recordAudit(client, {
      actorId: actor.id,
      actorRole: actor.role,
      action: 'PII_ANONYMIZED',
      entityType: 'patients_pii',
      entityId: String(reqRow.patient_uuid),
      after: {
        request_id: id,
        requested_by: reqRow.requested_by,
        approved_by: actor.id,
        decision_note: decisionNote,
        anonymized: true
      }
    });

    return upd.rows[0];
  });
}

async function getAccessReviewReport(pool, actor) {
  if (actor.role !== 'admin') {
    throw new ServiceError(403, 'Laporan Tinjauan Akses PII hanya dapat diakses oleh Administrator.');
  }
  const [usersRes, recentReadsRes, countsRes, encRes] = await Promise.all([
    pool.query(
      `SELECT user_id, username, display_name, role, mfa_enabled, is_active, created_at
         FROM users
        WHERE role IN ('admin', 'clinical_officer')
        ORDER BY role ASC, username ASC`
    ),
    pool.query(
      `SELECT event_id, occurred_at_utc, actor_id, actor_role, entity_id, after_json
         FROM audit_events
        WHERE action = 'PII_READ'
        ORDER BY occurred_at_utc DESC, event_id DESC
        LIMIT 50`
    ),
    pool.query(
      `SELECT actor_id, actor_role, COUNT(*)::int AS read_count, MAX(occurred_at_utc) AS last_read_at
         FROM audit_events
        WHERE action = 'PII_READ'
        GROUP BY actor_id, actor_role
        ORDER BY read_count DESC`
    ),
    pool.query(
      `SELECT COUNT(*)::int AS total_patients,
              COUNT(*) FILTER (WHERE pii_encrypted_payload IS NOT NULL)::int AS encrypted_patients,
              COUNT(*) FILTER (WHERE anonymized_at IS NOT NULL)::int AS anonymized_patients
         FROM patients_pii`
    )
  ]);

  return {
    generated_at: new Date().toISOString(),
    pii_capable_roles: ['admin', 'clinical_officer'],
    users_with_pii_access: usersRes.rows,
    encryption_coverage: {
      total_patients: Number(encRes.rows[0]?.total_patients || 0),
      encrypted_patients: Number(encRes.rows[0]?.encrypted_patients || 0),
      anonymized_patients: Number(encRes.rows[0]?.anonymized_patients || 0),
      active_key_version: getKeyVersion()
    },
    pii_read_summary_by_actor: countsRes.rows,
    recent_pii_reads: recentReadsRes.rows
  };
}

module.exports = {
  logPiiRead,
  encryptExistingPiiRows,
  listPatientsCompliance,
  updatePatientConsent,
  listDeletionRequests,
  createDeletionRequest,
  decideDeletionRequest,
  getAccessReviewReport
};

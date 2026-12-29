'use strict';

const VALID_ROLES = Object.freeze([
  'admin',
  'lab_supervisor',
  'lab_technician',
  'clinical_officer',
  'researcher'
]);

const ROLE_LABELS = Object.freeze({
  admin: 'Administrator',
  lab_supervisor: 'Supervisor Lab',
  lab_technician: 'Petugas Lab',
  clinical_officer: 'Petugas Klinis',
  researcher: 'Peneliti'
});

function canViewPii(role) {
  return role === 'admin' || role === 'clinical_officer';
}

function canWriteWorkflow(role) {
  return role === 'admin' || role === 'lab_supervisor' || role === 'lab_technician';
}

function canRecordDecision(role) {
  return role === 'admin' || role === 'lab_supervisor' || role === 'lab_technician';
}

function canConfigureStages(role) {
  return role === 'admin';
}

function isResearcher(role) {
  return role === 'researcher';
}

function actorMiddleware(req, res, next) {
  const rawRole = String(req.headers['x-lims-role'] || 'lab_technician').trim().toLowerCase();
  const role = VALID_ROLES.includes(rawRole) ? rawRole : null;
  if (!role) {
    return res.status(400).json({
      error: `Invalid role "${rawRole}". Allowed: ${VALID_ROLES.join(', ')}`
    });
  }
  const actorId = String(req.headers['x-lims-user'] || ROLE_LABELS[role] || role).trim().slice(0, 120);
  req.actor = {
    id: actorId || role,
    role
  };
  return next();
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function maskFreeText(text, maskPairs, piiNames) {
  let out = String(text || '');
  if (!out) return out;
  for (const pair of maskPairs) {
    if (!pair.raw) continue;
    out = out.replace(new RegExp(escapeRegExp(pair.raw), 'g'), pair.masked);
  }
  for (const name of piiNames) {
    if (!name || name.length < 3) continue;
    out = out.replace(new RegExp(escapeRegExp(name), 'gi'), '[identitas disembunyikan]');
  }
  return out;
}

function projectSampleForRole(sampleRow, role) {
  const masked = isResearcher(role);
  const base = {
    sample_id: masked ? (sampleRow.research_code || 'RES-UNKNOWN') : sampleRow.sample_id,
    specimen_type: sampleRow.specimen_type,
    referral_code: masked ? '' : sampleRow.referral_code,
    current_stage_key: sampleRow.current_stage_key,
    current_stage_label: sampleRow.current_stage_label || sampleRow.current_stage_key,
    workflow_status: sampleRow.workflow_status,
    mtb_status: sampleRow.mtb_status,
    received_at: sampleRow.received_at,
    completed_at: sampleRow.completed_at,
    updated_at: sampleRow.updated_at
  };

  if (canViewPii(role)) {
    base.patient = sampleRow.patient_uuid
      ? {
          patient_uuid: sampleRow.patient_uuid,
          full_name: sampleRow.full_name,
          date_of_birth: sampleRow.date_of_birth,
          sex: sampleRow.sex,
          address: sampleRow.address
        }
      : null;
  } else {
    base.patient = null;
  }

  return base;
}

module.exports = {
  VALID_ROLES,
  ROLE_LABELS,
  canViewPii,
  canWriteWorkflow,
  canRecordDecision,
  canConfigureStages,
  isResearcher,
  actorMiddleware,
  maskFreeText,
  projectSampleForRole
};

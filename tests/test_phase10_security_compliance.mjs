import 'dotenv/config';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { runMigrations } from '../scripts/migrate.mjs';

const require = createRequire(import.meta.url);
const { createPool } = require('../server/db.js');
const { createApp } = require('../server/app.js');
const cryptoPii = require('../server/crypto_pii.js');

const TEST_DB_URL = process.env.TEST_DATABASE_URL || 'postgres://lims_app:lims_dev_password@127.0.0.1:5432/lims_target_test';

let pool;
let server;
let baseUrl;

async function api(urlPath, { method = 'GET', role, user, cookie, bearer, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (role) headers['x-lims-role'] = role;
  if (user) headers['x-lims-user'] = user;
  if (cookie) headers['Cookie'] = cookie;
  if (bearer) headers['Authorization'] = `Bearer ${bearer}`;
  const resp = await fetch(baseUrl + '/api/v1' + urlPath, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, body: json, headers: resp.headers };
}

test.before(async () => {
  await runMigrations('up', TEST_DB_URL);
  const downAll = await runMigrations('down', TEST_DB_URL, { all: true });
  assert.ok(downAll.reverted.includes('009_security_compliance'), '009 DOWN must revert cleanly');
  const upAll = await runMigrations('up', TEST_DB_URL);
  assert.ok(upAll.executed.includes('009_security_compliance'), '009 UP must re-apply cleanly');

  pool = createPool(TEST_DB_URL);
  const app = createApp(pool, { authRateLimit: 100 });
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (pool) await pool.end();
});

test('1. Password policy, lockout, real session login, TOTP MFA enrollment/challenge, and security headers', async () => {
  // Security headers present & X-Powered-By removed
  const health = await api('/health');
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('x-powered-by'), null);
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(health.headers.get('x-frame-options'), 'DENY');
  assert.ok(health.headers.get('content-security-policy').includes("default-src 'self'"));

  // Weak password rejected by policy
  const weakRes = await api('/auth/users', {
    method: 'POST',
    role: 'admin',
    user: 'bootstrap_admin',
    body: { username: 'weak_u', display_name: 'Weak', role: 'lab_technician', password: 'short' }
  });
  assert.equal(weakRes.status, 400);

  // Create valid admin and clinical officer accounts
  const u1 = await api('/auth/users', {
    method: 'POST',
    role: 'admin',
    user: 'bootstrap_admin',
    body: { username: 'admin_test', display_name: 'Admin Uji', role: 'admin', password: 'StrongAdmin#2026!' }
  });
  assert.equal(u1.status, 201, JSON.stringify(u1.body));

  const u2 = await api('/auth/users', {
    method: 'POST',
    role: 'admin',
    user: 'bootstrap_admin',
    body: { username: 'clin_test', display_name: 'Klinis Uji', role: 'clinical_officer', password: 'StrongClinic#2026!' }
  });
  assert.equal(u2.status, 201);

  // Real session login
  const login1 = await api('/auth/login', {
    method: 'POST',
    body: { username: 'admin_test', password: 'StrongAdmin#2026!' }
  });
  assert.equal(login1.status, 200, JSON.stringify(login1.body));
  assert.equal(login1.body.mfa_required, false);
  assert.ok(login1.body.token);
  const setCookie = login1.headers.get('set-cookie') || '';
  assert.ok(setCookie.includes('HttpOnly'));
  assert.ok(setCookie.includes('SameSite=Lax'));

  // Setup & enable TOTP MFA using real session token
  const mfaSetup = await api('/auth/mfa/setup', {
    method: 'POST',
    bearer: login1.body.token
  });
  assert.equal(mfaSetup.status, 200, JSON.stringify(mfaSetup.body));
  assert.ok(mfaSetup.body.secret_base32);
  assert.ok(mfaSetup.body.qr_data_url.startsWith('data:image/png;base64,'));

  const validCode = cryptoPii.generateTotpCode(mfaSetup.body.secret_base32);
  const mfaVer = await api('/auth/mfa/verify', {
    method: 'POST',
    bearer: login1.body.token,
    body: { totp_code: validCode }
  });
  assert.equal(mfaVer.status, 200);
  assert.equal(mfaVer.body.mfa_enabled, true);

  // Subsequent login without TOTP code prompts mfa_required: true
  const loginChallenge = await api('/auth/login', {
    method: 'POST',
    body: { username: 'admin_test', password: 'StrongAdmin#2026!' }
  });
  assert.equal(loginChallenge.status, 200);
  assert.equal(loginChallenge.body.mfa_required, true);

  // Wrong TOTP code rejected (401)
  const loginBadTotp = await api('/auth/login', {
    method: 'POST',
    body: { username: 'admin_test', password: 'StrongAdmin#2026!', totp_code: '000000' }
  });
  assert.equal(loginBadTotp.status, 401);

  // Correct TOTP code succeeds
  const loginGoodTotp = await api('/auth/login', {
    method: 'POST',
    body: { username: 'admin_test', password: 'StrongAdmin#2026!', totp_code: cryptoPii.generateTotpCode(mfaSetup.body.secret_base32) }
  });
  assert.equal(loginGoodTotp.status, 200);
  assert.equal(loginGoodTotp.body.mfa_required, false);
  assert.ok(loginGoodTotp.body.token);

  // 5 failed password attempts trigger 423 lockout on clin_test
  for (let i = 0; i < 4; i++) {
    const fail = await api('/auth/login', {
      method: 'POST',
      body: { username: 'clin_test', password: 'WrongPassword#123!' }
    });
    assert.equal(fail.status, 401);
  }
  const locked = await api('/auth/login', {
    method: 'POST',
    body: { username: 'clin_test', password: 'WrongPassword#123!' }
  });
  assert.equal(locked.status, 423);
});

test('2. AES-256-GCM PII encryption at rest, PII_READ audit logging, Access Review report, and two-person anonymization', async () => {
  // Create sample with synthetic PII -> verify pii_encrypted_payload stored & decrypts cleanly
  const sRes = await api('/samples', {
    method: 'POST',
    role: 'admin',
    user: 'admin_one',
    body: {
      sample_id: 'SYN-P10-0001',
      patient: { full_name: 'Pasien Enkripsi Sepuluh', date_of_birth: '1988-05-12', sex: 'F', address: 'Jl. Sintetis 10' }
    }
  });
  assert.equal(sRes.status, 201, JSON.stringify(sRes.body));
  const patientUuid = sRes.body.sample.patient.patient_uuid;

  const dbRow = await pool.query('SELECT pii_encrypted_payload, pii_key_version FROM patients_pii WHERE patient_uuid = $1', [patientUuid]);
  assert.ok(dbRow.rows[0].pii_encrypted_payload, 'pii_encrypted_payload must be populated');
  assert.equal(dbRow.rows[0].pii_encrypted_payload.includes('Pasien Enkripsi'), false, 'Ciphertext must not contain plaintext');
  const decrypted = cryptoPii.decryptJson(dbRow.rows[0].pii_encrypted_payload);
  assert.equal(decrypted.full_name, 'Pasien Enkripsi Sepuluh');

  // Researcher is blocked from compliance PII endpoints (403)
  const rBlock = await api('/compliance/patients', { role: 'researcher', user: 'res_one' });
  assert.equal(rBlock.status, 403);
  const rReviewBlock = await api('/compliance/access-review', { role: 'researcher', user: 'res_one' });
  assert.equal(rReviewBlock.status, 403);

  // Admin reads PII -> logged as PII_READ
  const listRes = await api('/compliance/patients', { role: 'admin', user: 'admin_one' });
  assert.equal(listRes.status, 200);
  assert.ok(listRes.body.patients.some((p) => p.patient_uuid === patientUuid && p.is_encrypted_at_rest === true));

  // Update consent & retention
  const consRes = await api(`/compliance/patients/${patientUuid}/consent`, {
    method: 'PATCH',
    role: 'clinical_officer',
    user: 'clin_two',
    body: { consent_status: 'granted', consent_scope: 'tb_wgs_study_2026', retention_until: '2031-12-31' }
  });
  assert.equal(consRes.status, 200);
  assert.equal(consRes.body.patient.consent_scope, 'tb_wgs_study_2026');

  // Two-person anonymization: admin_one requests -> admin_one CANNOT self-approve (403)
  const delReq = await api('/compliance/deletion-requests', {
    method: 'POST',
    role: 'admin',
    user: 'admin_one',
    body: { patient_uuid: patientUuid, reason: 'Pasien menarik persetujuan (uji UU PDP)' }
  });
  assert.equal(delReq.status, 201, JSON.stringify(delReq.body));
  const reqId = delReq.body.request.request_id;

  const selfApprove = await api(`/compliance/deletion-requests/${reqId}/decide`, {
    method: 'POST',
    role: 'admin',
    user: 'admin_one',
    body: { decision: 'approve' }
  });
  assert.equal(selfApprove.status, 403, 'Self-approval must be blocked');

  // Second distinct person (clin_two) approves -> PII anonymized, sample preserved
  const secondApprove = await api(`/compliance/deletion-requests/${reqId}/decide`, {
    method: 'POST',
    role: 'clinical_officer',
    user: 'clin_two',
    body: { decision: 'approve', decision_note: 'Disetujui oleh petugas kedua' }
  });
  assert.equal(secondApprove.status, 200, JSON.stringify(secondApprove.body));
  assert.equal(secondApprove.body.request.status, 'executed');

  const afterPii = await pool.query('SELECT full_name, pii_encrypted_payload, anonymized_at FROM patients_pii WHERE patient_uuid = $1', [patientUuid]);
  assert.equal(afterPii.rows[0].full_name, '[ANONYMIZED]');
  assert.equal(afterPii.rows[0].pii_encrypted_payload, null);
  assert.ok(afterPii.rows[0].anonymized_at);

  const sampleStillThere = await pool.query("SELECT sample_id FROM samples WHERE sample_id = 'SYN-P10-0001'");
  assert.equal(sampleStillThere.rows.length, 1, 'Pseudonymous research sample must remain intact after PII anonymization');

  // Admin Access Review report lists PII-capable users, encryption coverage, and PII_READ events
  const reviewRes = await api('/compliance/access-review', { role: 'admin', user: 'admin_one' });
  assert.equal(reviewRes.status, 200);
  assert.ok(reviewRes.body.users_with_pii_access.length >= 2);
  assert.ok(reviewRes.body.recent_pii_reads.length >= 1);
  assert.equal(reviewRes.body.encryption_coverage.anonymized_patients, 1);
});

test('3. Production mode disables header auth (401) and rate limiter returns 429 when exceeded', async () => {
  const strictApp = createApp(pool, { allowHeaderAuth: false, authRateLimit: 2 });
  const strictSrv = http.createServer(strictApp);
  await new Promise((resolve) => strictSrv.listen(0, '127.0.0.1', resolve));
  const strictUrl = `http://127.0.0.1:${strictSrv.address().port}`;
  try {
    // Header auth rejected with 401 when allowHeaderAuth=false
    const unauth = await fetch(strictUrl + '/api/v1/stages', {
      headers: { 'x-lims-role': 'admin' }
    });
    assert.equal(unauth.status, 401);

    // Auth rate limiter trips 429 on 3rd request
    const r1 = await fetch(strictUrl + '/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const r2 = await fetch(strictUrl + '/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const r3 = await fetch(strictUrl + '/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(r1.status, 400);
    assert.equal(r2.status, 400);
    assert.equal(r3.status, 429);
  } finally {
    await new Promise((resolve) => strictSrv.close(resolve));
  }
});

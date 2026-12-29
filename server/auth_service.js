'use strict';

const crypto = require('node:crypto');
const QRCode = require('qrcode');
const { withTransaction } = require('./db.js');
const { recordAudit } = require('./audit.js');
const { VALID_ROLES } = require('./rbac.js');
const { ServiceError } = require('./workflow_service.js');
const {
  encryptJson,
  decryptJson,
  generateTotpSecret,
  verifyTotpCode,
  buildOtpAuthUri
} = require('./crypto_pii.js');

const SESSION_COOKIE_NAME = 'lims_session';
const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_MINUTES = 15;

function sessionTtlHours() {
  const n = Number(process.env.SESSION_TTL_HOURS || 8);
  return Number.isFinite(n) && n > 0 ? n : 8;
}

function validatePasswordPolicy(password) {
  const p = String(password || '');
  const errors = [];
  if (p.length < 12) errors.push('minimal 12 karakter');
  if (!/[A-Z]/.test(p)) errors.push('minimal 1 huruf besar');
  if (!/[a-z]/.test(p)) errors.push('minimal 1 huruf kecil');
  if (!/[0-9]/.test(p)) errors.push('minimal 1 angka');
  if (!/[^A-Za-z0-9]/.test(p)) errors.push('minimal 1 simbol');
  return errors;
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return `scrypt$16384$8$1$${salt}$${derived}`;
}

function verifyPassword(password, storedHash) {
  const parts = String(storedHash || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, nStr, rStr, pStr, salt, expectedHex] = parts;
  const derived = crypto.scryptSync(String(password), salt, 64, {
    N: Number(nStr),
    r: Number(rStr),
    p: Number(pStr)
  });
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function sha256Hex(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex');
}

async function createUser(pool, actor, payload, { bypassAuth = false } = {}) {
  if (!bypassAuth && (!actor || actor.role !== 'admin')) {
    throw new ServiceError(403, 'Hanya Administrator yang dapat membuat akun pengguna.');
  }
  const username = String(payload.username || '').trim().toLowerCase();
  const displayName = String(payload.display_name || '').trim();
  const role = String(payload.role || '').trim().toLowerCase();
  const password = String(payload.password || '');

  if (!/^[a-z0-9._-]{3,64}$/.test(username)) {
    throw new ServiceError(400, 'username harus 3–64 karakter huruf kecil, angka, titik, garis bawah, atau tanda hubung.');
  }
  if (!displayName) {
    throw new ServiceError(400, 'display_name wajib diisi.');
  }
  if (!VALID_ROLES.includes(role)) {
    throw new ServiceError(400, `role tidak valid: ${role}`);
  }
  const pwErrors = validatePasswordPolicy(password);
  if (pwErrors.length) {
    throw new ServiceError(400, `Kebijakan kata sandi tidak terpenuhi: ${pwErrors.join(', ')}.`);
  }

  const passwordHash = hashPassword(password);
  return withTransaction(pool, async (client) => {
    try {
      const ins = await client.query(
        `INSERT INTO users (username, display_name, role, password_hash)
         VALUES ($1, $2, $3, $4)
         RETURNING user_id, username, display_name, role, mfa_enabled, is_active, created_at`,
        [username, displayName, role, passwordHash]
      );
      const user = ins.rows[0];
      await recordAudit(client, {
        actorId: actor ? actor.id : 'system-seed',
        actorRole: actor ? actor.role : 'admin',
        action: 'USER_CREATE',
        entityType: 'users',
        entityId: user.username,
        after: { user_id: user.user_id, username: user.username, role: user.role }
      });
      return user;
    } catch (err) {
      if (err.code === '23505') {
        throw new ServiceError(409, `Username "${username}" sudah terdaftar.`);
      }
      throw err;
    }
  });
}

async function login(pool, { username, password, totp_code, ip_address = '', user_agent = '' }) {
  const uname = String(username || '').trim().toLowerCase();
  const pw = String(password || '');
  if (!uname || !pw) {
    throw new ServiceError(400, 'Username dan kata sandi wajib diisi.');
  }

  const res = await pool.query('SELECT * FROM users WHERE username = $1', [uname]);
  if (!res.rows.length || !res.rows[0].is_active) {
    throw new ServiceError(401, 'Username atau kata sandi salah.');
  }
  const user = res.rows[0];

  if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
    throw new ServiceError(423, `Akun terkunci sementara hingga ${new Date(user.locked_until).toISOString()} karena terlalu banyak percobaan gagal.`);
  }

  const pwOk = verifyPassword(pw, user.password_hash);
  if (!pwOk) {
    const nextAttempts = Number(user.failed_login_attempts || 0) + 1;
    const lockUntil =
      nextAttempts >= MAX_FAILED_ATTEMPTS
        ? new Date(Date.now() + LOCKOUT_MINUTES * 60000)
        : null;

    await withTransaction(pool, async (client) => {
      await client.query(
        `UPDATE users
            SET failed_login_attempts = $1,
                locked_until = $2,
                updated_at = NOW()
          WHERE user_id = $3`,
        [nextAttempts, lockUntil, user.user_id]
      );
      await recordAudit(client, {
        actorId: user.username,
        actorRole: user.role,
        action: lockUntil ? 'AUTH_LOCKOUT' : 'AUTH_LOGIN_FAILED',
        entityType: 'users',
        entityId: user.username,
        after: { failed_attempts: nextAttempts, locked_until: lockUntil }
      });
    });

    if (lockUntil) {
      throw new ServiceError(423, `Akun terkunci selama ${LOCKOUT_MINUTES} menit setelah ${MAX_FAILED_ATTEMPTS} percobaan gagal.`);
    }
    throw new ServiceError(401, 'Username atau kata sandi salah.');
  }

  // Check TOTP MFA if enabled
  let mfaVerified = false;
  if (user.mfa_enabled) {
    if (!totp_code) {
      return {
        mfa_required: true,
        username: user.username,
        message: 'Masukkan kode TOTP 6 digit dari aplikasi autentikator Anda.'
      };
    }
    const secretObj = decryptJson(user.mfa_secret_enc);
    if (!secretObj || !verifyTotpCode(secretObj.secret, totp_code)) {
      await withTransaction(pool, async (client) => {
        await recordAudit(client, {
          actorId: user.username,
          actorRole: user.role,
          action: 'AUTH_MFA_FAILED',
          entityType: 'users',
          entityId: user.username,
          after: { ip_address }
        });
      });
      throw new ServiceError(401, 'Kode TOTP MFA tidak valid atau kedaluwarsa.');
    }
    mfaVerified = true;
  }

  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = sha256Hex(rawToken);
  const expiresAt = new Date(Date.now() + sessionTtlHours() * 3600000);

  await withTransaction(pool, async (client) => {
    await client.query(
      `UPDATE users
          SET failed_login_attempts = 0,
              locked_until = NULL,
              updated_at = NOW()
        WHERE user_id = $1`,
      [user.user_id]
    );
    await client.query(
      `INSERT INTO user_sessions (token_hash, user_id, ip_address, user_agent, mfa_verified, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [tokenHash, user.user_id, String(ip_address).slice(0, 64), String(user_agent).slice(0, 255), mfaVerified, expiresAt]
    );
    await recordAudit(client, {
      actorId: user.username,
      actorRole: user.role,
      action: 'AUTH_LOGIN_SUCCESS',
      entityType: 'users',
      entityId: user.username,
      after: { mfa_verified: mfaVerified, expires_at: expiresAt.toISOString() }
    });
  });

  return {
    mfa_required: false,
    token: rawToken,
    expires_at: expiresAt.toISOString(),
    user: {
      user_id: user.user_id,
      username: user.username,
      display_name: user.display_name,
      role: user.role,
      mfa_enabled: Boolean(user.mfa_enabled)
    }
  };
}

async function resolveSession(pool, rawToken) {
  if (!rawToken) return null;
  const tokenHash = sha256Hex(rawToken);
  const res = await pool.query(
    `SELECT s.session_id, s.expires_at, s.revoked_at, s.mfa_verified,
            u.user_id, u.username, u.display_name, u.role, u.mfa_enabled, u.is_active
       FROM user_sessions s
       JOIN users u ON u.user_id = s.user_id
      WHERE s.token_hash = $1`,
    [tokenHash]
  );
  if (!res.rows.length) return null;
  const row = res.rows[0];
  if (!row.is_active || row.revoked_at || new Date(row.expires_at).getTime() <= Date.now()) {
    return null;
  }
  await pool.query('UPDATE user_sessions SET last_seen_at = NOW() WHERE session_id = $1', [row.session_id]);
  return {
    session_id: row.session_id,
    user_id: row.user_id,
    username: row.username,
    display_name: row.display_name,
    role: row.role,
    mfa_enabled: Boolean(row.mfa_enabled),
    mfa_verified: Boolean(row.mfa_verified)
  };
}

async function logout(pool, rawToken) {
  if (!rawToken) return { ok: true };
  const tokenHash = sha256Hex(rawToken);
  await withTransaction(pool, async (client) => {
    const res = await client.query(
      `UPDATE user_sessions
          SET revoked_at = NOW()
        WHERE token_hash = $1 AND revoked_at IS NULL
        RETURNING user_id`,
      [tokenHash]
    );
    if (res.rows.length) {
      const uRes = await client.query('SELECT username, role FROM users WHERE user_id = $1', [res.rows[0].user_id]);
      if (uRes.rows.length) {
        await recordAudit(client, {
          actorId: uRes.rows[0].username,
          actorRole: uRes.rows[0].role,
          action: 'AUTH_LOGOUT',
          entityType: 'users',
          entityId: uRes.rows[0].username,
          after: { revoked: true }
        });
      }
    }
  });
  return { ok: true };
}

async function setupMfa(pool, actor) {
  if (!actor || !actor.user_id) {
    throw new ServiceError(401, 'Silakan login dengan akun terdaftar untuk mengaktifkan MFA.');
  }
  const secret = generateTotpSecret();
  const enc = encryptJson({ secret });
  await pool.query(
    `UPDATE users SET mfa_secret_enc = $1, mfa_enabled = FALSE, updated_at = NOW() WHERE user_id = $2`,
    [enc, actor.user_id]
  );
  const otpauthUri = buildOtpAuthUri(actor.username || actor.id, secret);
  const qrDataUrl = await QRCode.toDataURL(otpauthUri, { width: 200, margin: 1 });
  return {
    username: actor.username || actor.id,
    secret_base32: secret,
    otpauth_uri: otpauthUri,
    qr_data_url: qrDataUrl
  };
}

async function verifyAndEnableMfa(pool, actor, totpCode) {
  if (!actor || !actor.user_id) {
    throw new ServiceError(401, 'Silakan login dengan akun terdaftar untuk memverifikasi MFA.');
  }
  const res = await pool.query('SELECT username, role, mfa_secret_enc FROM users WHERE user_id = $1', [actor.user_id]);
  if (!res.rows.length || !res.rows[0].mfa_secret_enc) {
    throw new ServiceError(400, 'Inisialisasi MFA belum dilakukan. Jalankan setup MFA terlebih dahulu.');
  }
  const secretObj = decryptJson(res.rows[0].mfa_secret_enc);
  if (!secretObj || !verifyTotpCode(secretObj.secret, totpCode)) {
    throw new ServiceError(400, 'Kode TOTP 6 digit tidak valid.');
  }
  await withTransaction(pool, async (client) => {
    await client.query('UPDATE users SET mfa_enabled = TRUE, updated_at = NOW() WHERE user_id = $1', [actor.user_id]);
    await recordAudit(client, {
      actorId: res.rows[0].username,
      actorRole: res.rows[0].role,
      action: 'AUTH_MFA_ENABLED',
      entityType: 'users',
      entityId: res.rows[0].username,
      after: { mfa_enabled: true }
    });
  });
  return { mfa_enabled: true, username: res.rows[0].username };
}

module.exports = {
  SESSION_COOKIE_NAME,
  validatePasswordPolicy,
  hashPassword,
  verifyPassword,
  createUser,
  login,
  resolveSession,
  logout,
  setupMfa,
  verifyAndEnableMfa
};

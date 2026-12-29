'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');

const DEV_FALLBACK_KEY_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function getKeyVersion() {
  return String(process.env.LIMS_PII_KEY_VERSION || 'v1').trim() || 'v1';
}

function loadMasterKey() {
  let rawHex = '';
  const keyFile = process.env.LIMS_PII_MASTER_KEY_FILE;
  if (keyFile && fs.existsSync(keyFile)) {
    rawHex = fs.readFileSync(keyFile, 'utf8').trim();
  } else if (process.env.LIMS_PII_MASTER_KEY) {
    rawHex = String(process.env.LIMS_PII_MASTER_KEY).trim();
  } else if (process.env.NODE_ENV === 'production') {
    throw new Error('LIMS_PII_MASTER_KEY or LIMS_PII_MASTER_KEY_FILE is required in production.');
  } else {
    rawHex = DEV_FALLBACK_KEY_HEX;
  }

  if (!/^[0-9a-fA-F]{64}$/.test(rawHex)) {
    throw new Error('LIMS_PII_MASTER_KEY must be a 64-character hex string (32 bytes / 256 bits).');
  }
  return Buffer.from(rawHex, 'hex');
}

function encryptJson(obj) {
  const key = loadMasterKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(obj), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${getKeyVersion()}:${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

function decryptJson(payload) {
  if (!payload || typeof payload !== 'string') return null;
  const parts = payload.split(':');
  if (parts.length !== 4) {
    throw new Error('Invalid encrypted PII payload format.');
  }
  const [, ivB64, tagB64, ctB64] = parts;
  const key = loadMasterKey();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(ctB64, 'base64')),
    decipher.final()
  ]);
  return JSON.parse(decrypted.toString('utf8'));
}

// ---- RFC 6238 TOTP (HMAC-SHA1, 6 digits, 30s period) ----
function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function base32Decode(str) {
  const clean = String(str || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function generateTotpSecret() {
  return base32Encode(crypto.randomBytes(20));
}

function generateTotpCode(secretBase32, timeMs = Date.now(), stepSec = 30) {
  const counter = Math.floor(timeMs / 1000 / stepSec);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  counterBuf.writeUInt32BE(counter >>> 0, 4);

  const key = base32Decode(secretBase32);
  const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const codeInt =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(codeInt % 1000000).padStart(6, '0');
}

function verifyTotpCode(secretBase32, inputCode, timeMs = Date.now(), windowSteps = 1) {
  const clean = String(inputCode || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(clean)) return false;
  const inputBuf = Buffer.from(clean, 'utf8');
  for (let delta = -windowSteps; delta <= windowSteps; delta += 1) {
    const expected = generateTotpCode(secretBase32, timeMs + delta * 30000);
    const expBuf = Buffer.from(expected, 'utf8');
    if (crypto.timingSafeEqual(inputBuf, expBuf)) {
      return true;
    }
  }
  return false;
}

function buildOtpAuthUri(username, secretBase32, issuer = 'LIMS-Target-TB') {
  const label = encodeURIComponent(`${issuer}:${username}`);
  return `otpauth://totp/${label}?secret=${encodeURIComponent(secretBase32)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

module.exports = {
  getKeyVersion,
  encryptJson,
  decryptJson,
  generateTotpSecret,
  generateTotpCode,
  verifyTotpCode,
  buildOtpAuthUri
};

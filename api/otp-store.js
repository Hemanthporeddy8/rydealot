// /api/otp-store.js — Shared OTP store, DB pool guard, CORS, JWT secret & scrypt helpers
const crypto = require('crypto');
const { Pool } = require('pg');

const EPHEMERAL_JWT_SECRET = crypto.randomBytes(32).toString('hex');
const OTP_TTL_MS = 5 * 60 * 1000;
const OTP_COOLDOWN_MS = 30 * 1000;
const OTP_MAX_ATTEMPTS = 5;

const memoryOtpStore = new Map(); // email -> { codeHash, expiresAt, createdAt, attempts, consumed }

let pool = null;
let poolInitialized = false;

function getJwtSecret() {
  const envSecret = (process.env.JWT_SECRET || '').trim();
  return envSecret || EPHEMERAL_JWT_SECRET;
}

function getPool() {
  if (poolInitialized) return pool;
  poolInitialized = true;
  if (!process.env.DATABASE_URL) return null;
  try {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      connectionTimeoutMillis: 2000,
    });
    pool.on('error', (err) => {
      console.warn('[DB Pool] Idle client error (handled safely):', err && err.message ? err.message : err);
    });
  } catch (err) {
    console.warn('[DB Pool] Initialization failed — using in-memory OTP store');
    pool = null;
  }
  return pool;
}

function hashCode(code) {
  return crypto.createHash('sha256').update(String(code)).digest('hex');
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function cleanupExpiredMemoryOtps() {
  const now = Date.now();
  for (const [email, rec] of memoryOtpStore.entries()) {
    if (now > rec.expiresAt + 60 * 1000) {
      memoryOtpStore.delete(email);
    }
  }
}

function checkMemoryCooldown(email) {
  const rec = memoryOtpStore.get(email);
  if (!rec || rec.consumed) return false;
  return Date.now() - rec.createdAt < OTP_COOLDOWN_MS;
}

function storeMemoryOtp(email, codeHash) {
  cleanupExpiredMemoryOtps();
  const now = Date.now();
  memoryOtpStore.set(email, {
    codeHash,
    createdAt: now,
    expiresAt: now + OTP_TTL_MS,
    attempts: 0,
    consumed: false,
  });
}

function verifyAndConsumeMemoryOtp(email, candidateCode) {
  cleanupExpiredMemoryOtps();
  const rec = memoryOtpStore.get(email);
  if (!rec) {
    return { ok: false, status: 400, error: 'No code found. Please request a new one.' };
  }
  if (rec.consumed) {
    return { ok: false, status: 400, error: 'This code was already used. Please request a new one.' };
  }
  if (Date.now() > rec.expiresAt) {
    return { ok: false, status: 400, error: 'This code has expired. Please request a new one.' };
  }
  if (rec.attempts >= OTP_MAX_ATTEMPTS) {
    return { ok: false, status: 429, error: 'Too many incorrect attempts. Please request a new code.' };
  }

  const candidateHash = hashCode(String(candidateCode).trim());
  if (!timingSafeEqualHex(candidateHash, rec.codeHash)) {
    rec.attempts += 1;
    return { ok: false, status: 400, error: 'Incorrect code. Please try again.' };
  }

  rec.consumed = true;
  return { ok: true };
}

function setCorsHeaders(req, res) {
  const origin = req.headers && req.headers.origin;
  const host = (req.headers && (req.headers['x-forwarded-host'] || req.headers.host)) || '';
  if (origin && host) {
    try {
      const parsedOrigin = new URL(origin);
      const allowedHost = host.split(',')[0].trim().toLowerCase();
      if (parsedOrigin.host.toLowerCase() === allowedHost) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Vary', 'Origin');
      }
    } catch (e) {}
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,PATCH,DELETE,POST,PUT');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Requested-With');
}

function hashPasscodeScrypt(passcode) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(passcode), salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

function verifyPasscodeScrypt(passcode, stored) {
  if (typeof passcode !== 'string' || typeof stored !== 'string') return false;
  const parts = stored.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const derivedHex = crypto.scryptSync(passcode, salt, 64).toString('hex');
    return timingSafeEqualHex(derivedHex, expectedHex);
  } catch (e) {
    return false;
  }
}

module.exports = {
  OTP_TTL_MS,
  OTP_COOLDOWN_MS,
  OTP_MAX_ATTEMPTS,
  getJwtSecret,
  getPool,
  hashCode,
  timingSafeEqualHex,
  checkMemoryCooldown,
  storeMemoryOtp,
  verifyAndConsumeMemoryOtp,
  setCorsHeaders,
  hashPasscodeScrypt,
  verifyPasscodeScrypt,
};

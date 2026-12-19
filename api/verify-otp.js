// /api/verify-otp.js — Strictly verifies OTP code against SHA-256 hash in Postgres or in-memory fallback,
// using timing-safe comparison, attempt limits, expiry, and single-use consumption before issuing JWT.

const jwt = require('jsonwebtoken');
const {
  OTP_MAX_ATTEMPTS,
  getJwtSecret,
  getPool,
  hashCode,
  timingSafeEqualHex,
  verifyAndConsumeMemoryOtp,
  setCorsHeaders,
} = require('./otp-store');

module.exports = async (req, res) => {
  setCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { email, code } = req.body && typeof req.body === 'object' ? req.body : {};
  if (typeof email !== 'string' || typeof code !== 'string' || !email.trim() || !code.trim()) {
    return res.status(400).json({ error: 'Email and code are required.' });
  }

  const cleanEmail = email.trim().toLowerCase();
  const cleanCode = code.trim();

  if (!/^\d{6}$/.test(cleanCode)) {
    return res.status(400).json({ error: 'Enter a valid 6-digit verification code.' });
  }

  try {
    let verified = false;
    const pool = getPool();

    if (pool) {
      try {
        const { rows } = await pool.query(
          `select id, code_hash, attempts, expires_at, consumed
           from otp_codes
           where email = $1
           order by created_at desc
           limit 1`,
          [cleanEmail]
        );

        if (!rows || rows.length === 0) {
          return res.status(400).json({ error: 'No code found. Please request a new one.' });
        }

        const row = rows[0];

        if (row.consumed) {
          return res.status(400).json({ error: 'This code was already used. Please request a new one.' });
        }
        if (new Date(row.expires_at) < new Date()) {
          return res.status(400).json({ error: 'This code has expired. Please request a new one.' });
        }
        if (row.attempts >= OTP_MAX_ATTEMPTS) {
          return res.status(429).json({ error: 'Too many incorrect attempts. Please request a new code.' });
        }

        const candidateHash = hashCode(cleanCode);
        if (!timingSafeEqualHex(candidateHash, row.code_hash)) {
          await pool.query(`update otp_codes set attempts = attempts + 1 where id = $1`, [row.id]);
          return res.status(400).json({ error: 'Incorrect code. Please try again.' });
        }

        await pool.query(`update otp_codes set consumed = true where id = $1`, [row.id]);
        await pool.query(
          `insert into app_users (email, last_login_at) values ($1, now())
           on conflict (email) do update set last_login_at = now()`,
          [cleanEmail]
        );
        verified = true;
      } catch (dbErr) {
        console.warn('[OTP] Database unavailable — verifying against strict in-memory OTP store:', dbErr.message);
      }
    }

    if (!verified) {
      const memResult = verifyAndConsumeMemoryOtp(cleanEmail, cleanCode);
      if (!memResult.ok) {
        return res.status(memResult.status).json({ error: memResult.error });
      }
      verified = true;
    }

    const token = jwt.sign(
      { email: cleanEmail, role: 'customer' },
      getJwtSecret(),
      { expiresIn: '30d' }
    );

    return res.status(200).json({
      ok: true,
      token,
      user: {
        email: cleanEmail,
        name: cleanEmail.split('@')[0],
      },
    });
  } catch (err) {
    console.error('verify-otp error:', err.message);
    return res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
};

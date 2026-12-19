// /api/send-otp.js — Generates a 6-digit OTP, stores its SHA-256 hash in Postgres or in-memory fallback,
// enforces 30s cooldown, and emails the code via SMTP using Nodemailer.

const crypto = require('crypto');
const nodemailer = require('nodemailer');
const {
  OTP_TTL_MS,
  getPool,
  hashCode,
  checkMemoryCooldown,
  storeMemoryOtp,
  setCorsHeaders,
} = require('./otp-store');

function getTransporter() {
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'smtp.gmail.com',
    port: Number(process.env.SMTP_PORT || 465),
    secure: Number(process.env.SMTP_PORT || 465) === 465,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  });
}

function isValidEmail(v) {
  return typeof v === 'string' && v.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
}

module.exports = async (req, res) => {
  setCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const { email } = req.body && typeof req.body === 'object' ? req.body : {};
  if (!isValidEmail(email)) {
    return res.status(400).json({ error: 'Enter a valid email address.' });
  }

  const cleanEmail = email.trim().toLowerCase();

  try {
    const code = String(crypto.randomInt(100000, 1000000)); // 6-digit OTP (100000–999999)
    const codeHash = hashCode(code);
    const expiresAt = new Date(Date.now() + OTP_TTL_MS);

    let storedInDb = false;
    const pool = getPool();

    if (pool) {
      try {
        const recent = await pool.query(
          `select created_at from otp_codes
           where email = $1 and consumed = false and created_at > now() - interval '30 seconds'
           order by created_at desc limit 1`,
          [cleanEmail]
        );
        if (recent.rows && recent.rows.length > 0) {
          return res.status(429).json({ error: 'Please wait before requesting another code.' });
        }

        await pool.query(
          `insert into otp_codes (email, code_hash, expires_at) values ($1, $2, $3)`,
          [cleanEmail, codeHash, expiresAt]
        );
        storedInDb = true;
      } catch (dbErr) {
        console.warn('[OTP] Database unavailable — using strict in-memory OTP store:', dbErr.message);
      }
    }

    if (!storedInDb) {
      if (checkMemoryCooldown(cleanEmail)) {
        return res.status(429).json({ error: 'Please wait before requesting another code.' });
      }
      storeMemoryOtp(cleanEmail, codeHash);
    }

    if (process.env.SMTP_USER && process.env.SMTP_PASS) {
      try {
        const transporter = getTransporter();
        await transporter.sendMail({
          from: `"Rydealot" <${process.env.SMTP_USER}>`,
          to: cleanEmail,
          subject: 'Your Rydealot verification code',
          text: `Your Rydealot verification code is ${code}. It expires in 5 minutes.`,
          html: `
            <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:24px;border:1px solid #e2e8f0;border-radius:12px;">
              <h2 style="color:#0f172a;margin-top:0;">Rydealot Verification</h2>
              <p style="color:#475569;font-size:15px;">Use the 6-digit verification code below to complete your sign in:</p>
              <div style="background:#f8fafc;padding:16px;border-radius:8px;text-align:center;margin:20px 0;">
                <span style="font-size:32px;font-weight:bold;letter-spacing:6px;color:#2563eb;font-family:monospace;">${code}</span>
              </div>
              <p style="color:#64748b;font-size:13px;margin-bottom:0;">This code expires in 5 minutes. If you did not request this code, you can safely ignore this email.</p>
            </div>
          `,
        });
      } catch (smtpErr) {
        console.error('[OTP] Email delivery failed:', smtpErr.message);
        return res.status(502).json({ error: 'Could not deliver verification email. Please try again later.' });
      }
    } else if (process.env.NODE_ENV === 'production') {
      return res.status(503).json({ error: 'Email verification service is not configured.' });
    } else {
      console.warn('[OTP] SMTP not configured; OTP generated and stored for verification (dev mode).');
    }

    return res.status(200).json({ ok: true, message: 'Verification code sent.' });
  } catch (err) {
    console.error('send-otp error:', err.message);
    return res.status(500).json({ error: 'Could not send the code. Please try again.' });
  }
};

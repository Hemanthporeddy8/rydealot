const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ALLOWED_SERVICES = new Set(['sage', 'goodz', 'rentals', 'escort', 'alongwith', 'rides', 'carpool']);

let cachedRidesKeyId = null;

function readRidesPublishableKey() {
  if (cachedRidesKeyId !== null) return cachedRidesKeyId;
  try {
    const appJsPath = path.resolve(__dirname, '..', 'app.js');
    const source = fs.readFileSync(appJsPath, 'utf8');
    const match = source.match(/commCfg\.rzpKey\s*\|\|\s*['"](rzp_(?:test|live)_[A-Za-z0-9]+)['"]/);
    cachedRidesKeyId = match ? match[1] : '';
  } catch (e) {
    cachedRidesKeyId = '';
  }
  return cachedRidesKeyId;
}

function sanitizeShortText(value, maxLen) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n\t<>]/g, ' ').trim().slice(0, maxLen);
}

function getPaymentConfig(req, res) {
  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
  const hasSecret = Boolean((process.env.RAZORPAY_KEY_SECRET || '').trim());
  const ridesKeyId = readRidesPublishableKey();
  res.setHeader('Cache-Control', 'no-store');
  return res.status(200).json({
    razorpayKeyId: keyId,
    ridesKeyId,
    serverOrderEnabled: Boolean(keyId && hasSecret),
  });
}

async function createOrder(req, res, opts = {}) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const service = typeof body.service === 'string' ? body.service.trim().toLowerCase() : '';
  if (!ALLOWED_SERVICES.has(service)) {
    return res.status(400).json({ error: 'Unsupported payment service.' });
  }

  let amountInr = Number(body.amountInr);
  const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';

  // For carpool match fees, always compute the authoritative amount on the server
  if (service === 'carpool') {
    if (typeof opts.resolveCarpoolAmount !== 'function' || !requestId) {
      return res.status(400).json({ error: 'Valid carpool requestId is required for payment.' });
    }
    const serverFee = opts.resolveCarpoolAmount(requestId);
    if (!serverFee || !Number.isFinite(serverFee.amountInr) || serverFee.amountInr < 1) {
      return res.status(400).json({ error: (serverFee && serverFee.error) || 'Invalid carpool match fee request.' });
    }
    amountInr = serverFee.amountInr;
  }

  if (!Number.isFinite(amountInr) || amountInr < 1 || amountInr > 250000) {
    return res.status(400).json({ error: 'Invalid payment amount.' });
  }

  if (!keyId || !keySecret) {
    return res.status(200).json({
      fallback: true,
      key_id: keyId,
      amount: Math.round(amountInr * 100),
    });
  }

  const amountPaise = Math.round(amountInr * 100);
  const receipt = sanitizeShortText(`ryd_${service}_${Date.now()}`, 40);
  const description = sanitizeShortText(body.description || '', 120);

  try {
    const authHeader = 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');
    const rzpRes = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        Authorization: authHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: amountPaise,
        currency: 'INR',
        receipt,
        notes: {
          service,
          requestId: sanitizeShortText(requestId, 64),
          description,
        },
      }),
    });

    const data = await rzpRes.json().catch(() => ({}));
    if (!rzpRes.ok || !data.id) {
      return res.status(502).json({
        error: (data.error && data.error.description) || 'Unable to create Razorpay order.',
      });
    }

    return res.status(200).json({
      order_id: data.id,
      amount: data.amount,
      currency: data.currency || 'INR',
      key_id: keyId,
    });
  } catch (err) {
    return res.status(502).json({ error: 'Payment gateway could not be reached.' });
  }
}

function verifySignature(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
  if (!keySecret) {
    return res.status(400).json({ verified: false, error: 'Server verification key is not configured.' });
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const orderId = typeof body.razorpay_order_id === 'string' ? body.razorpay_order_id.trim() : '';
  const paymentId = typeof body.razorpay_payment_id === 'string' ? body.razorpay_payment_id.trim() : '';
  const signature = typeof body.razorpay_signature === 'string' ? body.razorpay_signature.trim() : '';

  if (!orderId || !paymentId || !signature || signature.length > 256) {
    return res.status(400).json({ verified: false, error: 'Missing Razorpay verification fields.' });
  }

  const expected = crypto
    .createHmac('sha256', keySecret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');

  const expectedBuf = Buffer.from(expected, 'utf8');
  const receivedBuf = Buffer.from(signature, 'utf8');
  const isValid =
    expectedBuf.length === receivedBuf.length &&
    crypto.timingSafeEqual(expectedBuf, receivedBuf);

  if (!isValid) {
    return res.status(400).json({ verified: false, error: 'Invalid payment signature.' });
  }

  return res.status(200).json({
    verified: true,
    razorpay_order_id: orderId,
    razorpay_payment_id: paymentId,
  });
}

module.exports = {
  getPaymentConfig,
  createOrder,
  verifySignature,
};

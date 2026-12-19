const express = require('express');
const path = require('path');

const jwt = require('jsonwebtoken');
const {
  getJwtSecret,
  timingSafeEqualHex,
  hashPasscodeScrypt,
  verifyPasscodeScrypt,
} = require('./api/otp-store');
const sendOtpHandler = require('./api/send-otp');
const verifyOtpHandler = require('./api/verify-otp');
const razorpayApi = require('./api/razorpay');

const fs = require('fs');
const os = require('os');
const net = require('net');
const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

// API routes (migrated from Vercel serverless functions)
app.all('/api/send-otp', (req, res) => sendOtpHandler(req, res));
app.all('/api/verify-otp', (req, res) => verifyOtpHandler(req, res));
app.get('/api/payment-config', (req, res) => razorpayApi.getPaymentConfig(req, res));
app.post('/api/razorpay/create-order', (req, res) =>
  razorpayApi.createOrder(req, res, { resolveCarpoolAmount: resolveServerCarpoolFee })
);
app.post('/api/razorpay/verify', (req, res) => razorpayApi.verifySignature(req, res));

// Strictly allowlisted same-origin proxies to Rydealot's Cloudflare Workers
// Prevents Indian ISP *.workers.dev TLS resets and CORS preflight failures in the browser.
const D1_UPSTREAM_ORIGIN = 'https://rydealot-api.rydealotoffical.workers.dev';
const D1_ALLOWED_PREFIXES = ['/rest/v1/', '/api/track/', '/api/chat/', '/api/account/', '/api/auth/'];
const D1_ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS']);

const SUPERMAPS_UPSTREAM_ORIGIN = 'https://rydealot-supermaps-api.rydealotmaps.workers.dev';
const SUPERMAPS_ALLOWED_PREFIXES = [
  '/api/v1/pmtiles/',
  '/api/v1/tiles/',
  '/route/v1/',
  '/api/v1/roads',
  '/api/v1/buildings',
  '/api/v1/shops',
  '/api/v1/shortcuts',
  '/api/v1/feedback',
  '/api/v1/admin/'
];
const SUPERMAPS_ALLOWED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PATCH', 'DELETE', 'OPTIONS']);

function createStrictWorkerProxy(upstreamOrigin, allowedPrefixes, allowedMethods) {
  return async (req, res) => {
    if (!allowedMethods.has(req.method)) {
      return res.status(405).json({ error: 'Method not allowed' });
    }
    if (req.method === 'OPTIONS') {
      return res.sendStatus(204);
    }

    const relUrl = req.url || '/';
    const pathOnly = relUrl.split('?')[0];
    const lowerPath = pathOnly.toLowerCase();
    if (
      !relUrl.startsWith('/') ||
      relUrl.startsWith('//') ||
      pathOnly.includes('..') ||
      pathOnly.includes('\\') ||
      pathOnly.includes('@') ||
      lowerPath.includes('%2e') ||
      lowerPath.includes('%5c') ||
      !allowedPrefixes.some((prefix) => pathOnly === prefix || pathOnly.startsWith(prefix))
    ) {
      return res.status(403).json({ error: 'Path not allowed' });
    }

    let targetUrl;
    try {
      targetUrl = new URL(relUrl, upstreamOrigin);
      if (targetUrl.origin !== upstreamOrigin) {
        return res.status(403).json({ error: 'Invalid target origin' });
      }
    } catch (e) {
      return res.status(400).json({ error: 'Invalid request path' });
    }

    const forwardHeaders = {};
    const safeHeaderNames = [
      'accept',
      'content-type',
      'authorization',
      'apikey',
      'prefer',
      'x-admin-key',
      'x-supermaps-key',
      'range',
      'if-match',
      'if-range'
    ];
    for (const h of safeHeaderNames) {
      if (typeof req.headers[h] === 'string' && req.headers[h].length < 4096) {
        forwardHeaders[h] = req.headers[h];
      }
    }

    const fetchOpts = {
      method: req.method,
      headers: forwardHeaders,
      redirect: 'manual',
      signal: AbortSignal.timeout(12000)
    };

    if (req.method !== 'GET' && req.method !== 'HEAD' && req.body !== undefined) {
      if (typeof req.body === 'string') {
        fetchOpts.body = req.body;
      } else if (Array.isArray(req.body) || (req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0)) {
        fetchOpts.body = JSON.stringify(req.body);
        if (!fetchOpts.headers['content-type']) {
          fetchOpts.headers['content-type'] = 'application/json';
        }
      }
    }

    try {
      const upstreamRes = await fetch(targetUrl.toString(), fetchOpts);
      const passthroughHeaders = [
        'content-type',
        'content-range',
        'accept-ranges',
        'etag',
        'cache-control',
        'last-modified'
      ];
      for (const h of passthroughHeaders) {
        const val = upstreamRes.headers.get(h);
        if (val) res.setHeader(h, val);
      }
      if (req.method === 'HEAD') {
        const cl = upstreamRes.headers.get('content-length');
        if (cl) res.setHeader('content-length', cl);
      }
      res.status(upstreamRes.status);
      if (req.method === 'HEAD' || upstreamRes.status === 204 || upstreamRes.status === 304) {
        return res.end();
      }
      const buf = Buffer.from(await upstreamRes.arrayBuffer());
      return res.send(buf);
    } catch (err) {
      return res.status(502).json({ error: 'Upstream service temporarily unavailable' });
    }
  };
}

const { PMTiles, SharedPromiseCache } = require('pmtiles');
const INDIA_PMTILES_URL = `${SUPERMAPS_UPSTREAM_ORIGIN}/api/v1/pmtiles/india.pmtiles`;
let indiaPmtilesArchive = new PMTiles(INDIA_PMTILES_URL, new SharedPromiseCache(256));
const VECTOR_TILE_CACHE = new Map();
const VECTOR_TILE_CACHE_MAX = 500;

function cacheVectorTile(key, buf) {
  if (VECTOR_TILE_CACHE.size >= VECTOR_TILE_CACHE_MAX) {
    const oldestKey = VECTOR_TILE_CACHE.keys().next().value;
    VECTOR_TILE_CACHE.delete(oldestKey);
  }
  VECTOR_TILE_CACHE.set(key, buf);
}

app.get('/api/supermaps/vector/:z/:x/:y.pbf', async (req, res) => {
  const z = Number(req.params.z);
  const x = Number(req.params.x);
  const y = Number(req.params.y);
  const maxCoord = (Number.isInteger(z) && z >= 0 && z <= 14) ? (1 << z) : 0;
  if (
    !Number.isInteger(z) || !Number.isInteger(x) || !Number.isInteger(y) ||
    z < 0 || z > 14 || x < 0 || x >= maxCoord || y < 0 || y >= maxCoord
  ) {
    return res.status(400).send('Invalid tile coordinates');
  }

  const cacheKey = `${z}/${x}/${y}`;
  if (VECTOR_TILE_CACHE.has(cacheKey)) {
    const cached = VECTOR_TILE_CACHE.get(cacheKey);
    VECTOR_TILE_CACHE.delete(cacheKey);
    VECTOR_TILE_CACHE.set(cacheKey, cached);
    if (!cached || cached.length === 0) {
      return res.status(204).end();
    }
    res.setHeader('Content-Type', 'application/x-protobuf');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.status(200).send(cached);
  }

  try {
    const tile = await indiaPmtilesArchive.getZxy(z, x, y);
    if (!tile || !tile.data || tile.data.byteLength === 0) {
      cacheVectorTile(cacheKey, Buffer.alloc(0));
      return res.status(204).end();
    }
    const buf = Buffer.from(tile.data);
    cacheVectorTile(cacheKey, buf);
    res.setHeader('Content-Type', 'application/x-protobuf');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.status(200).send(buf);
  } catch (err) {
    try {
      indiaPmtilesArchive = new PMTiles(INDIA_PMTILES_URL, new SharedPromiseCache(256));
      const retry = await indiaPmtilesArchive.getZxy(z, x, y);
      if (!retry || !retry.data || retry.data.byteLength === 0) {
        cacheVectorTile(cacheKey, Buffer.alloc(0));
        return res.status(204).end();
      }
      const buf = Buffer.from(retry.data);
      cacheVectorTile(cacheKey, buf);
      res.setHeader('Content-Type', 'application/x-protobuf');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.status(200).send(buf);
    } catch (retryErr) {
      return res.status(502).send('Tile temporarily unavailable');
    }
  }
});

app.use('/api/d1', createStrictWorkerProxy(D1_UPSTREAM_ORIGIN, D1_ALLOWED_PREFIXES, D1_ALLOWED_METHODS));
app.use('/api/supermaps', createStrictWorkerProxy(SUPERMAPS_UPSTREAM_ORIGIN, SUPERMAPS_ALLOWED_PREFIXES, SUPERMAPS_ALLOWED_METHODS));

// Same-origin approximate IP geolocation & Nominatim geocoding helpers
// Prevents browser 429/CORS preflight TypeError: Failed to fetch from ipapi.co and nominatim.
function extractPublicClientIp(req) {
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  const raw = xff || String(req.ip || '').replace(/^::ffff:/i, '');
  const ipVersion = net.isIP(raw);
  if (!ipVersion) return '';
  if (ipVersion === 4) {
    if (
      raw.startsWith('10.') ||
      raw.startsWith('127.') ||
      raw.startsWith('192.168.') ||
      raw.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(raw)
    ) {
      return '';
    }
    return raw;
  }
  const lower = raw.toLowerCase();
  if (lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80:')) {
    return '';
  }
  return raw;
}

app.get('/api/geo/ip', async (req, res) => {
  const fallback = { latitude: 17.3850, longitude: 78.4867, city: 'Hyderabad', region: 'Telangana', approx: true, isFallback: true };
  try {
    const clientIp = extractPublicClientIp(req);
    const ipUrl = clientIp
      ? `https://ipapi.co/${encodeURIComponent(clientIp)}/json/`
      : 'https://ipapi.co/json/';
    const upstream = await fetch(ipUrl, {
      headers: { 'Accept': 'application/json', 'User-Agent': 'RydealotApp/1.0' },
      redirect: 'manual',
      signal: AbortSignal.timeout(2500)
    });
    if (upstream.ok) {
      const data = await upstream.json();
      if (data && typeof data.latitude === 'number' && typeof data.longitude === 'number') {
        return res.json({
          latitude: data.latitude,
          longitude: data.longitude,
          city: String(data.city || ''),
          region: String(data.region || ''),
          approx: true,
          isFallback: false
        });
      }
    }
  } catch (e) {}
  return res.json(fallback);
});

app.get('/api/geo/reverse', async (req, res) => {
  const lat = Number(req.query.lat);
  const lon = Number(req.query.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    return res.status(400).json({ error: 'Invalid coordinates' });
  }
  try {
    const target = new URL('https://nominatim.openstreetmap.org/reverse');
    target.searchParams.set('format', 'json');
    target.searchParams.set('lat', String(lat));
    target.searchParams.set('lon', String(lon));
    target.searchParams.set('zoom', '18');
    target.searchParams.set('addressdetails', '1');
    const upstream = await fetch(target.toString(), {
      headers: { 'Accept-Language': 'en', 'User-Agent': 'RydealotApp/1.0 (https://rydealot.com)' },
      redirect: 'manual',
      signal: AbortSignal.timeout(4000)
    });
    if (upstream.ok) {
      const data = await upstream.json();
      return res.json(data || {});
    }
  } catch (e) {}
  return res.json({ display_name: '' });
});

app.get('/api/geo/search', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 200);
  if (q.length < 2) return res.json([]);
  const limit = Math.min(10, Math.max(1, parseInt(req.query.limit, 10) || 6));
  const viewbox = typeof req.query.viewbox === 'string' && /^-?\d+(\.\d+)?,-?\d+(\.\d+)?,-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(req.query.viewbox)
    ? req.query.viewbox
    : '';
  try {
    const target = new URL('https://nominatim.openstreetmap.org/search');
    target.searchParams.set('format', 'json');
    target.searchParams.set('q', q);
    target.searchParams.set('countrycodes', 'in');
    target.searchParams.set('limit', String(limit));
    target.searchParams.set('addressdetails', '1');
    if (viewbox) {
      target.searchParams.set('viewbox', viewbox);
      target.searchParams.set('bounded', '0');
    }
    const upstream = await fetch(target.toString(), {
      headers: { 'Accept-Language': 'en', 'User-Agent': 'RydealotApp/1.0 (https://rydealot.com)' },
      redirect: 'manual',
      signal: AbortSignal.timeout(4000)
    });
    if (upstream.ok) {
      const data = await upstream.json();
      return res.json(Array.isArray(data) ? data : []);
    }
  } catch (e) {}
  return res.json([]);
});

app.get('/api/geo/photon', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 200);
  if (q.length < 2) return res.json({ features: [] });
  const limit = Math.min(10, Math.max(1, parseInt(req.query.limit, 10) || 8));
  const bbox = typeof req.query.bbox === 'string' && /^-?\d+(\.\d+)?,-?\d+(\.\d+)?,-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(req.query.bbox)
    ? req.query.bbox
    : '68.1,7.9,97.4,35.5';
  const lat = req.query.lat !== undefined ? Number(req.query.lat) : NaN;
  const lon = req.query.lon !== undefined ? Number(req.query.lon) : NaN;
  const hasBias = Number.isFinite(lat) && Number.isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
  try {
    const target = new URL('https://photon.komoot.io/api/');
    target.searchParams.set('q', q);
    target.searchParams.set('bbox', bbox);
    target.searchParams.set('limit', String(limit));
    target.searchParams.set('lang', 'en');
    if (hasBias) {
      target.searchParams.set('lat', String(lat));
      target.searchParams.set('lon', String(lon));
      target.searchParams.set('location_bias_scale', '0.35');
    }
    const upstream = await fetch(target.toString(), {
      headers: { 'Accept': 'application/json', 'User-Agent': 'RydealotSupermaps/1.0 (https://rydealot.com)' },
      redirect: 'manual',
      signal: AbortSignal.timeout(4000)
    });
    if (upstream.ok) {
      const data = await upstream.json();
      return res.json(data && Array.isArray(data.features) ? data : { features: [] });
    }
  } catch (e) {}
  return res.json({ features: [] });
});

const crypto = require('crypto');

// Persistent carpool & server-side admin credential store (blocked from static serving)
const CARPOOL_STORE_FILE = process.env.CARPOOL_STORE_PATH
  ? path.resolve(process.env.CARPOOL_STORE_PATH)
  : path.resolve(__dirname, 'data', 'rydealot_carpool_store.json');

const DEFAULT_CARPOOL_CONFIG = {
  maxDailyRides: 4,
  maxRatePerKm: 5,
  matchFeeEnabled: false,
  matchFee: 25,
  penaltyEnabled: true,
  cooldownHours: 24,
  penaltyPoints: 20
};

function normalizeCarpoolPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

function sanitizeCarpoolConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    maxDailyRides: Math.min(10, Math.max(1, parseInt(src.maxDailyRides, 10) || DEFAULT_CARPOOL_CONFIG.maxDailyRides)),
    maxRatePerKm: Math.min(15, Math.max(2, Number(src.maxRatePerKm) || DEFAULT_CARPOOL_CONFIG.maxRatePerKm)),
    matchFeeEnabled: typeof src.matchFeeEnabled === 'boolean' ? src.matchFeeEnabled : DEFAULT_CARPOOL_CONFIG.matchFeeEnabled,
    matchFee: Math.min(200, Math.max(0, Math.round(Number(src.matchFee !== undefined ? src.matchFee : DEFAULT_CARPOOL_CONFIG.matchFee) || 0))),
    penaltyEnabled: typeof src.penaltyEnabled === 'boolean' ? src.penaltyEnabled : DEFAULT_CARPOOL_CONFIG.penaltyEnabled,
    cooldownHours: Math.min(168, Math.max(1, parseInt(src.cooldownHours, 10) || DEFAULT_CARPOOL_CONFIG.cooldownHours)),
    penaltyPoints: Math.min(50, Math.max(5, parseInt(src.penaltyPoints, 10) || DEFAULT_CARPOOL_CONFIG.penaltyPoints))
  };
}

function readCarpoolStore() {
  try {
    if (fs.existsSync(CARPOOL_STORE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CARPOOL_STORE_FILE, 'utf8'));
      return {
        rides: Array.isArray(parsed.rides) ? parsed.rides : [],
        requests: Array.isArray(parsed.requests) ? parsed.requests : [],
        drivers: parsed.drivers && typeof parsed.drivers === 'object' && !Array.isArray(parsed.drivers) ? parsed.drivers : {},
        config: sanitizeCarpoolConfig(parsed.config),
        adminPassHash: typeof parsed.adminPassHash === 'string' ? parsed.adminPassHash : ''
      };
    }
  } catch (e) {}
  return {
    rides: [],
    requests: [],
    drivers: {},
    config: { ...DEFAULT_CARPOOL_CONFIG },
    adminPassHash: ''
  };
}

function writeCarpoolStore(store) {
  try {
    const dir = path.dirname(CARPOOL_STORE_FILE);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(CARPOOL_STORE_FILE, JSON.stringify(store), 'utf8');
  } catch (e) {
    console.warn('[Carpool Store] Failed to persist store:', e.message);
  }
}

function resolveServerCarpoolFee(requestId) {
  const store = readCarpoolStore();
  const rq = store.requests.find((item) => item.id === requestId);
  if (!rq) return { error: 'Carpool request not found.' };
  if (rq.status !== 'approved') {
    return { error: 'Match fee can only be paid after seat approval.' };
  }
  const due = Math.max(0, Number(rq.matchFeeDue) || 0);
  if (due < 1) return { error: 'No match fee is due for this request.' };
  return { amountInr: due };
}

function getConfiguredAdminEnvPass() {
  return (process.env.ADMIN_PASSCODE || '').trim();
}

function isAdminTokenValid(req) {
  const authHeader = String(req.headers.authorization || '');
  if (!authHeader.startsWith('Bearer ')) return false;
  const token = authHeader.slice(7).trim();
  if (!token) return false;
  try {
    const decoded = jwt.verify(token, getJwtSecret());
    return Boolean(decoded && decoded.role === 'admin');
  } catch (e) {
    return false;
  }
}

function requireAdmin(req, res, next) {
  if (!isAdminTokenValid(req)) {
    return res.status(401).json({ error: 'Admin authentication required.' });
  }
  next();
}

app.get('/api/admin/status', (req, res) => {
  const envConfigured = Boolean(getConfiguredAdminEnvPass());
  const store = readCarpoolStore();
  res.json({
    configured: envConfigured || Boolean(store.adminPassHash),
    source: envConfigured ? 'env' : (store.adminPassHash ? 'claimed' : 'none')
  });
});

app.post('/api/admin/setup', (req, res) => {
  const envPass = getConfiguredAdminEnvPass();
  if (envPass) {
    return res.status(403).json({ error: 'Admin passcode is already managed by server environment.' });
  }
  const store = readCarpoolStore();
  if (store.adminPassHash) {
    return res.status(403).json({ error: 'Admin passcode has already been claimed.' });
  }
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const passcode = typeof body.passcode === 'string' ? body.passcode.trim() : '';
  if (passcode.length < 6 || passcode.length > 128) {
    return res.status(400).json({ error: 'Choose an admin passcode between 6 and 128 characters.' });
  }
  store.adminPassHash = hashPasscodeScrypt(passcode);
  writeCarpoolStore(store);
  const token = jwt.sign({ role: 'admin' }, getJwtSecret(), { expiresIn: '12h' });
  return res.status(201).json({ ok: true, token });
});

app.post('/api/admin/login', (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const passcode = typeof body.passcode === 'string' ? body.passcode.trim() : '';
  if (!passcode) {
    return res.status(400).json({ error: 'Admin passcode is required.' });
  }
  const envPass = getConfiguredAdminEnvPass();
  if (envPass) {
    if (!timingSafeEqualHex(passcode, envPass)) {
      return res.status(401).json({ error: 'Invalid admin passcode.' });
    }
    const token = jwt.sign({ role: 'admin' }, getJwtSecret(), { expiresIn: '12h' });
    return res.json({ ok: true, token });
  }
  const store = readCarpoolStore();
  if (!store.adminPassHash) {
    return res.status(403).json({ error: 'Admin passcode is not set up yet. Complete first-run setup.', needsSetup: true });
  }
  if (!verifyPasscodeScrypt(passcode, store.adminPassHash)) {
    return res.status(401).json({ error: 'Invalid admin passcode.' });
  }
  const token = jwt.sign({ role: 'admin' }, getJwtSecret(), { expiresIn: '12h' });
  return res.json({ ok: true, token });
});

function getOrInitDriverProfile(store, phone, name) {
  const key = normalizeCarpoolPhone(phone);
  if (!key) return null;
  if (!store.drivers[key]) {
    store.drivers[key] = {
      phone: key,
      name: String(name || 'Car Owner').trim().slice(0, 60),
      reliabilityScore: 100,
      confirmedCancels: 0,
      completedTrips: 0,
      cooldownUntil: null,
      lastCancelAt: null,
      lastCancelRoute: ''
    };
  } else if (name && !store.drivers[key].name) {
    store.drivers[key].name = String(name).trim().slice(0, 60);
  }
  return store.drivers[key];
}

function applyDriverCancelPenalty(store, phone, name, routeLabel) {
  const cfg = store.config;
  if (!cfg.penaltyEnabled) return null;
  const profile = getOrInitDriverProfile(store, phone, name);
  if (!profile) return null;

  const now = Date.now();
  const penalty = cfg.penaltyPoints || 20;
  const cooldownMs = (cfg.cooldownHours || 24) * 60 * 60 * 1000;

  profile.confirmedCancels = (profile.confirmedCancels || 0) + 1;
  profile.reliabilityScore = Math.max(0, (typeof profile.reliabilityScore === 'number' ? profile.reliabilityScore : 100) - penalty);
  profile.cooldownUntil = new Date(now + cooldownMs).toISOString();
  profile.lastCancelAt = new Date(now).toISOString();
  profile.lastCancelRoute = String(routeLabel || '').slice(0, 120);
  return profile;
}

function getActiveCooldownRemainingMs(profile) {
  if (!profile || !profile.cooldownUntil) return 0;
  const untilMs = new Date(profile.cooldownUntil).getTime();
  if (!Number.isFinite(untilMs)) return 0;
  return Math.max(0, untilMs - Date.now());
}

function maskRequestForClient(rq, viewerRole) {
  const out = { ...rq };
  const needsPayment = out.status === 'approved' && (Number(out.matchFeeDue) || 0) > 0 && out.matchFeeStatus !== 'paid';
  if (needsPayment && viewerRole !== 'admin') {
    out.contactLocked = true;
    out.driverPhone = '';
    out.pin = 'LOCKED';
  } else {
    out.contactLocked = false;
  }
  return out;
}

app.get('/api/carpool/config', (req, res) => {
  const store = readCarpoolStore();
  res.json(store.config);
});

app.post('/api/carpool/config', requireAdmin, (req, res) => {
  const store = readCarpoolStore();
  store.config = sanitizeCarpoolConfig({ ...store.config, ...(req.body && typeof req.body === 'object' ? req.body : {}) });
  writeCarpoolStore(store);
  res.json(store.config);
});

app.get('/api/carpool/data', (req, res) => {
  const store = readCarpoolStore();
  const wantsAdmin = req.query.role === 'admin';
  const isAdmin = isAdminTokenValid(req);
  if (wantsAdmin && !isAdmin) {
    return res.status(401).json({ error: 'Admin authentication required.' });
  }
  const rides = store.rides.map((r) => {
    const key = normalizeCarpoolPhone(r.driverPhone);
    const prof = key ? store.drivers[key] : null;
    const base = {
      ...r,
      driverReliabilityScore: prof && typeof prof.reliabilityScore === 'number' ? prof.reliabilityScore : 100,
      driverConfirmedCancels: prof ? (prof.confirmedCancels || 0) : 0
    };
    if (!isAdmin) {
      base.driverPhone = '';
    }
    return base;
  });
  const requests = store.requests.map((rq) => maskRequestForClient(rq, isAdmin ? 'admin' : 'user'));
  res.json({
    rides,
    requests,
    drivers: isAdmin ? store.drivers : {},
    config: store.config
  });
});

app.post('/api/carpool/drivers/:phone/clear-cooldown', requireAdmin, (req, res) => {
  const store = readCarpoolStore();
  const key = normalizeCarpoolPhone(req.params.phone);
  if (!key || !store.drivers[key]) {
    return res.status(404).json({ error: 'Driver record not found' });
  }
  store.drivers[key].cooldownUntil = null;
  if (req.body && req.body.resetScore) {
    store.drivers[key].reliabilityScore = 100;
    store.drivers[key].confirmedCancels = 0;
  }
  writeCarpoolStore(store);
  res.json({ ok: true, driver: store.drivers[key] });
});

app.post('/api/carpool/rides', (req, res) => {
  const body = req.body || {};
  if (!body.from || !body.to || !body.driverName || !body.driverPhone) {
    return res.status(400).json({ error: 'Missing required ride fields' });
  }
  const store = readCarpoolStore();
  const driverKey = normalizeCarpoolPhone(body.driverPhone);
  const driverProfile = getOrInitDriverProfile(store, body.driverPhone, body.driverName);

  // Enforce Reliability Cooldown when Admin toggle is ON
  if (store.config.penaltyEnabled && driverProfile) {
    const remainingMs = getActiveCooldownRemainingMs(driverProfile);
    if (remainingMs > 0) {
      const hrsLeft = Math.max(1, Math.ceil(remainingMs / (60 * 60 * 1000)));
      return res.status(403).json({
        error: `Posting cooldown active (${hrsLeft}h left) due to a recent confirmed ride cancellation. This protects festival & family commuters.`,
        code: 'DRIVER_COOLDOWN',
        cooldownUntil: driverProfile.cooldownUntil,
        hoursLeft: hrsLeft,
        reliabilityScore: driverProfile.reliabilityScore
      });
    }
  }

  // Enforce server-side non-commercial daily ride cap
  const dateStr = String(body.date || '').slice(0, 20);
  const todayCount = store.rides.filter((r) =>
    normalizeCarpoolPhone(r.driverPhone) === driverKey && r.date === dateStr && r.status !== 'cancelled'
  ).length;
  if (todayCount >= store.config.maxDailyRides) {
    return res.status(400).json({
      error: `Daily limit reached: max ${store.config.maxDailyRides} carpool rides/day allowed per car owner.`
    });
  }

  const distanceKm = Math.max(1, Number(body.distanceKm) || 20);
  const pricePerSeat = Math.max(10, Math.round(Number(body.pricePerSeat) || 50));
  const maxAllowed = Math.max(30, Math.round(distanceKm * store.config.maxRatePerKm));
  if (pricePerSeat > maxAllowed) {
    return res.status(400).json({
      error: `Fuel share exceeds cap. Max ₹${maxAllowed}/seat for ${distanceKm} km (₹${store.config.maxRatePerKm}/km).`
    });
  }

  const ride = {
    id: body.id || ('cp_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7)),
    from: String(body.from).trim().slice(0, 120),
    to: String(body.to).trim().slice(0, 120),
    distanceKm,
    date: dateStr,
    time: String(body.time || '').slice(0, 15),
    carModel: String(body.carModel || 'Private Car').trim().slice(0, 60),
    carPlate: String(body.carPlate || '').trim().toUpperCase().slice(0, 24),
    totalSeats: Math.min(6, Math.max(1, parseInt(body.totalSeats, 10) || 3)),
    seatsLeft: Math.min(6, Math.max(1, parseInt(body.seatsLeft || body.totalSeats, 10) || 3)),
    pricePerSeat,
    womenOnly: Boolean(body.womenOnly),
    ac: body.ac !== false,
    idVerified: Boolean(body.idVerified),
    driverName: String(body.driverName).trim().slice(0, 60),
    driverPhone: String(body.driverPhone).trim().slice(0, 20),
    driverReliabilityScore: driverProfile ? driverProfile.reliabilityScore : 100,
    driverConfirmedCancels: driverProfile ? (driverProfile.confirmedCancels || 0) : 0,
    note: String(body.note || '').trim().slice(0, 240),
    status: 'active',
    createdAt: new Date().toISOString()
  };
  store.rides.unshift(ride);
  writeCarpoolStore(store);
  res.status(201).json(ride);
});

app.patch('/api/carpool/rides/:id', (req, res) => {
  const store = readCarpoolStore();
  const ride = store.rides.find((r) => r.id === req.params.id);
  if (!ride) return res.status(404).json({ error: 'Ride not found' });
  const body = req.body && typeof req.body === 'object' ? req.body : {};

  let penaltyApplied = null;

  if (body.status && ['active', 'completed', 'cancelled'].includes(body.status)) {
    const prevStatus = ride.status;
    ride.status = body.status;

    if (ride.status === 'cancelled' && prevStatus !== 'cancelled') {
      const affected = store.requests.filter((rq) => rq.rideId === ride.id && (rq.status === 'approved' || rq.status === 'pending'));
      const hadApprovedPassengers = affected.some((rq) => rq.status === 'approved');

      affected.forEach((rq) => {
        rq.status = 'cancelled_by_driver';
        if (rq.matchFeeStatus === 'paid' && (Number(rq.matchFeePaid) || 0) > 0) {
          rq.matchFeeStatus = 'paid_non_refundable';
          rq.refundAmount = 0;
          rq.refundNote = 'Contact-unlock fee is non-refundable once driver phone & PIN are revealed. Car owner penalized with cooldown.';
        } else if (rq.matchFeeStatus === 'awaiting_payment' || rq.matchFeeStatus === 'pending_approval') {
          rq.matchFeeStatus = 'waived';
          rq.refundNote = 'Car owner cancelled before payment — ₹0 charged.';
        }
      });

      // Apply reliability penalty & cooldown ONLY when cancelling a ride with confirmed/approved passengers
      if (hadApprovedPassengers && store.config.penaltyEnabled) {
        penaltyApplied = applyDriverCancelPenalty(
          store,
          ride.driverPhone,
          ride.driverName,
          `${ride.from} → ${ride.to}`
        );
      }
    } else if (ride.status === 'completed' && prevStatus !== 'completed') {
      const prof = getOrInitDriverProfile(store, ride.driverPhone, ride.driverName);
      if (prof) {
        prof.completedTrips = (prof.completedTrips || 0) + 1;
        prof.reliabilityScore = Math.min(100, (prof.reliabilityScore || 100) + 5);
      }
    }
  }

  if (typeof body.seatsLeft === 'number') {
    ride.seatsLeft = Math.max(0, Math.min(ride.totalSeats, body.seatsLeft));
  }
  writeCarpoolStore(store);
  res.json({
    ride,
    penaltyApplied
  });
});

app.delete('/api/carpool/rides/:id', requireAdmin, (req, res) => {
  const store = readCarpoolStore();
  store.rides = store.rides.filter((r) => r.id !== req.params.id);
  store.requests = store.requests.filter((rq) => rq.rideId !== req.params.id);
  writeCarpoolStore(store);
  res.json({ ok: true });
});

app.post('/api/carpool/requests', (req, res) => {
  const body = req.body || {};
  if (!body.rideId || !body.passengerName || !body.passengerPhone) {
    return res.status(400).json({ error: 'Missing required request fields' });
  }
  const store = readCarpoolStore();
  const ride = store.rides.find((r) => r.id === body.rideId && r.status === 'active');
  if (!ride) return res.status(404).json({ error: 'Active ride not found' });
  const seats = Math.max(1, parseInt(body.seats, 10) || 1);
  if (seats > ride.seatsLeft) return res.status(400).json({ error: 'Not enough seats left' });

  const feePerSeat = store.config.matchFeeEnabled ? (Number(store.config.matchFee) || 0) : 0;
  const matchFeeDue = feePerSeat > 0 ? seats * feePerSeat : 0;

  const rq = {
    id: body.id || ('cpr_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7)),
    rideId: ride.id,
    route: ride.from + ' → ' + ride.to,
    date: ride.date,
    time: ride.time,
    driverName: ride.driverName,
    driverPhone: ride.driverPhone,
    carModel: ride.carModel,
    carPlate: ride.carPlate,
    pricePerSeat: ride.pricePerSeat,
    passengerName: String(body.passengerName).trim().slice(0, 60),
    passengerPhone: String(body.passengerPhone).trim().slice(0, 20),
    seats,
    totalShare: seats * ride.pricePerSeat,
    matchFeePerSeat: feePerSeat,
    matchFeeDue,
    matchFeePaid: 0,
    matchFeeStatus: matchFeeDue > 0 ? 'pending_approval' : 'free',
    paymentId: '',
    refundAmount: 0,
    refundNote: '',
    pickupNote: String(body.pickupNote || '').trim().slice(0, 160),
    pin: String(Math.floor(1000 + Math.random() * 9000)),
    status: 'pending',
    createdAt: new Date().toISOString()
  };
  store.requests.unshift(rq);
  writeCarpoolStore(store);
  res.status(201).json(maskRequestForClient(rq, 'user'));
});

app.patch('/api/carpool/requests/:id', (req, res) => {
  const store = readCarpoolStore();
  const rq = store.requests.find((item) => item.id === req.params.id);
  if (!rq) return res.status(404).json({ error: 'Request not found' });
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const nextStatus = body.status;
  if (!['pending', 'approved', 'declined', 'cancelled'].includes(nextStatus)) {
    return res.status(400).json({ error: 'Invalid status' });
  }
  const ride = store.rides.find((r) => r.id === rq.rideId);
  const prevStatus = rq.status;
  let penaltyApplied = null;

  if (nextStatus === 'approved' && prevStatus !== 'approved') {
    if (!ride || ride.seatsLeft < rq.seats) {
      return res.status(400).json({ error: 'Not enough seats available' });
    }
    ride.seatsLeft = Math.max(0, ride.seatsLeft - rq.seats);
    // Recalculate match fee based on current live Admin switch when approving
    const liveFeePerSeat = store.config.matchFeeEnabled ? (Number(store.config.matchFee) || 0) : 0;
    rq.matchFeePerSeat = liveFeePerSeat;
    rq.matchFeeDue = liveFeePerSeat > 0 ? rq.seats * liveFeePerSeat : 0;
    if (rq.matchFeeDue > 0) {
      rq.matchFeeStatus = 'awaiting_payment';
    } else {
      rq.matchFeeStatus = 'free';
    }
  } else if (nextStatus === 'declined' && prevStatus !== 'declined') {
    if (prevStatus === 'approved' && ride) {
      ride.seatsLeft = Math.min(ride.totalSeats, ride.seatsLeft + rq.seats);
      if (store.config.penaltyEnabled) {
        penaltyApplied = applyDriverCancelPenalty(store, rq.driverPhone, rq.driverName, rq.route);
      }
    }
    if (rq.matchFeeStatus === 'paid' && (Number(rq.matchFeePaid) || 0) > 0) {
      rq.matchFeeStatus = 'paid_non_refundable';
      rq.refundAmount = 0;
      rq.refundNote = 'Contact-unlock fee is non-refundable once driver phone & PIN are revealed.';
    } else {
      rq.matchFeeStatus = 'waived';
    }
  } else if (nextStatus === 'cancelled' && prevStatus !== 'cancelled') {
    if (prevStatus === 'approved' && ride) {
      ride.seatsLeft = Math.min(ride.totalSeats, ride.seatsLeft + rq.seats);
    }
    // Option A: Strictly non-refundable once contact details are unlocked
    if (rq.matchFeeStatus === 'paid' && (Number(rq.matchFeePaid) || 0) > 0) {
      rq.matchFeeStatus = 'paid_non_refundable';
      rq.refundAmount = 0;
      rq.refundNote = 'Contact-unlock fee is non-refundable once driver phone & PIN are revealed.';
    } else {
      rq.matchFeeStatus = 'waived';
      rq.refundNote = 'Cancelled before payment — ₹0 charged.';
    }
  }

  rq.status = nextStatus;
  writeCarpoolStore(store);
  res.json({
    request: maskRequestForClient(rq, 'user'),
    ride: ride || null,
    penaltyApplied
  });
});

app.post('/api/carpool/requests/:id/pay-match-fee', (req, res) => {
  const store = readCarpoolStore();
  const rq = store.requests.find((item) => item.id === req.params.id);
  if (!rq) return res.status(404).json({ error: 'Request not found' });
  if (rq.status !== 'approved') {
    return res.status(400).json({ error: 'Match fee can only be paid after the car owner approves your seat.' });
  }
  if (rq.matchFeeStatus === 'paid') {
    return res.json({ ok: true, request: maskRequestForClient(rq, 'user') });
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
  const orderId = typeof body.razorpay_order_id === 'string' ? body.razorpay_order_id.trim() : '';
  const paymentId = typeof body.razorpay_payment_id === 'string' ? body.razorpay_payment_id.trim() : '';
  const signature = typeof body.razorpay_signature === 'string' ? body.razorpay_signature.trim() : '';

  const feeToRecord = Math.max(0, Number(rq.matchFeeDue) || 0);

  // Enforce server-side Razorpay HMAC verification whenever a fee is due
  if (feeToRecord > 0) {
    if (!keySecret) {
      return res.status(503).json({ error: 'Online payment verification is not configured on the server.' });
    }
    if (!orderId || !paymentId || !signature || signature.length > 256) {
      return res.status(400).json({ error: 'Verified Razorpay payment signature is required.' });
    }
    const expected = crypto.createHmac('sha256', keySecret).update(`${orderId}|${paymentId}`).digest('hex');
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(signature, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(400).json({ error: 'Invalid payment signature.' });
    }
  }

  rq.matchFeePaid = feeToRecord;
  rq.matchFeeStatus = feeToRecord > 0 ? 'paid' : 'free';
  rq.paymentId = paymentId || '';
  rq.paidAt = new Date().toISOString();
  rq.refundNote = '';
  writeCarpoolStore(store);

  res.json({
    ok: true,
    request: maskRequestForClient(rq, 'user')
  });
});

// Serve local Three.js ES module files (zero external CDN dependency)
app.get('/vendor/three/three.module.js', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.resolve(__dirname, 'node_modules/three/build/three.module.js'));
});
app.get('/vendor/three/three.core.js', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.resolve(__dirname, 'node_modules/three/build/three.core.js'));
});
app.get('/vendor/three/RoomEnvironment.js', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.resolve(__dirname, 'node_modules/three/examples/jsm/environments/RoomEnvironment.js'));
});

// Expose Android App Links metadata explicitly while keeping dotfiles blocked elsewhere
app.use('/.well-known', express.static(path.resolve(__dirname, '.well-known')));

// Block direct static access to server/config/build/private files
const BLOCKED_PREFIXES = [
  '/api/',
  '/data/',
  '/workers/',
  '/android/',
  '/node_modules/',
  '/supermaps/scripts/',
  '/.git',
  '/.github',
  '/.env',
  '/.aistudio'
];
const BLOCKED_FILES = new Set([
  '/server.js',
  '/package.json',
  '/package-lock.json',
  '/bun.lock',
  '/rydealot.apk'
]);

app.use((req, res, next) => {
  const reqPath = req.path.toLowerCase();
  if (
    BLOCKED_FILES.has(reqPath) ||
    reqPath.endsWith('.sql') ||
    BLOCKED_PREFIXES.some((prefix) => reqPath === prefix || reqPath.startsWith(prefix))
  ) {
    return res.status(404).send('Not found');
  }
  next();
});

// Serve static site files (index.html, login.html, supermaps/, assets/, models/, etc.)
app.use(
  express.static(path.resolve(__dirname), {
    dotfiles: 'ignore',
    extensions: ['html'],
  })
);

// Graceful empty protobuf fallback for unused Unicode glyph blocks in offline font folder
app.get(/^\/supermaps\/vendor\/fonts\/.+\.pbf$/, (req, res) => {
  res.setHeader('Content-Type', 'application/x-protobuf');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.status(200).send(Buffer.alloc(0));
});

app.listen(PORT, HOST, () => {
  console.log(`Rydealot server running at http://${HOST}:${PORT}`);
});

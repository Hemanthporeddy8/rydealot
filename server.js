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
const D1_ALLOWED_PREFIXES = ['/rest/v1/', '/api/track/', '/api/chat/', '/api/account/', '/api/auth/', '/api/carpool/'];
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
      'x-carpool-phone',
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
const supermapsProxy = createStrictWorkerProxy(SUPERMAPS_UPSTREAM_ORIGIN, SUPERMAPS_ALLOWED_PREFIXES, SUPERMAPS_ALLOWED_METHODS);
app.use('/api/supermaps', (req, res, next) => {
  const p = (req.url || '').split('?')[0];
  if (p === '/hazards' || p.startsWith('/hazards/') || p === '/admin/hazards' || p.startsWith('/admin/hazards/')) {
    return next();
  }
  return supermapsProxy(req, res, next);
});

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

const zlib = require('zlib');
const HF_INDIA_TOWNS_URL = 'https://huggingface.co/datasets/RydealotMaps/rydealot-maps/resolve/main/packs/india-towns-v1.json.gz';
let _hfTownsCache = null;
let _hfTownsPromise = null;

async function getSelfHostedIndiaTowns() {
  if (_hfTownsCache) return _hfTownsCache;
  if (_hfTownsPromise) return _hfTownsPromise;
  _hfTownsPromise = (async () => {
    try {
      const resp = await fetch(HF_INDIA_TOWNS_URL, { signal: AbortSignal.timeout(20000) });
      if (!resp.ok) return [];
      const gzBuf = Buffer.from(await resp.arrayBuffer());
      const raw = zlib.gunzipSync(gzBuf);
      const parsed = JSON.parse(raw.toString('utf8'));
      if (parsed && Array.isArray(parsed.places)) {
        _hfTownsCache = parsed.places;
        return _hfTownsCache;
      }
    } catch (e) {
      console.warn('[geo] Failed to load self-hosted india-towns index:', e.message);
    } finally {
      _hfTownsPromise = null;
    }
    return [];
  })();
  return _hfTownsPromise;
}

function searchSelfHostedTowns(places, rawQuery, limit, biasLat, biasLon) {
  const cleanQ = String(rawQuery || '').toLowerCase().replace(/,\s*india\s*$/i, '').replace(/,\s*telangana\s*$/i, '').trim();
  const tokens = cleanQ.split(/[\s,]+/).filter((t) => t.length >= 2);
  if (tokens.length === 0 || !places.length) return [];
  const hasBias = Number.isFinite(biasLat) && Number.isFinite(biasLon);
  const hits = [];
  for (let i = 0; i < places.length; i++) {
    const p = places[i];
    const nl = p.n.toLowerCase();
    const al = (p.a || '').toLowerCase();
    if (!nl.includes(tokens[0]) && !al.includes(tokens[0])) continue;
    const tl = (p.t || '').toLowerCase();
    const hay = `${nl} ${al} ${tl}`;
    let ok = true;
    for (let t = 1; t < tokens.length; t++) {
      if (!hay.includes(tokens[t])) { ok = false; break; }
    }
    if (!ok) continue;
    let score = nl === cleanQ ? 140 : (nl.startsWith(tokens[0]) ? 100 : 60);
    if (tl === 'city') score += 35;
    else if (tl === 'town' || tl === 'municipality') score += 28;
    else if (tl === 'suburb' || tl === 'neighbourhood' || tl === 'quarter') score += 20;
    else if (tl === 'village' || tl === 'hamlet') score += 12;
    else if (tl === 'station' || tl === 'aerodrome' || tl === 'halt' || tl === 'bus_stop') score -= 18;
    if (hasBias) {
      const dx = p.lng - biasLon;
      const dy = p.lat - biasLat;
      score -= Math.min(25, (dx * dx + dy * dy) * 20);
    }
    hits.push({ p, score });
  }
  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, limit).map((h) => h.p);
}

let _srvCityAnchors = null;
let _srvTownAnchors = null;
let _srvAnchorsRef = null;

function getServerNearestAnchorLabel(places, lat, lng, excludeName) {
  if (!Array.isArray(places) || !places.length) return '';
  if (_srvAnchorsRef !== places || !_srvCityAnchors) {
    _srvCityAnchors = [];
    _srvTownAnchors = [];
    for (let i = 0; i < places.length; i++) {
      const p = places[i];
      const tl = (p.t || '').toLowerCase();
      if (tl === 'city') _srvCityAnchors.push(p);
      else if (tl === 'town') _srvTownAnchors.push(p);
    }
    _srvAnchorsRef = places;
  }
  const excl = String(excludeName || '').toLowerCase().trim();
  const cosLat = Math.cos((lat * Math.PI) / 180);
  let bestCity = null;
  let bestCitySq = Infinity;
  for (let i = 0; i < _srvCityAnchors.length; i++) {
    const c = _srvCityAnchors[i];
    if (c.n.toLowerCase() === excl) continue;
    const dy = c.lat - lat;
    const dx = (c.lng - lng) * cosLat;
    const dSq = dx * dx + dy * dy;
    if (dSq < bestCitySq) { bestCitySq = dSq; bestCity = c; }
  }
  const cityKm = bestCity ? Math.round(haversineKm(lat, lng, bestCity.lat, bestCity.lng)) : Infinity;
  let bestTown = null;
  let bestTownSq = Infinity;
  if (_srvTownAnchors.length && cityKm > 12) {
    for (let i = 0; i < _srvTownAnchors.length; i++) {
      const t = _srvTownAnchors[i];
      if (t.n.toLowerCase() === excl) continue;
      const dy = t.lat - lat;
      const dx = (t.lng - lng) * cosLat;
      const dSq = dx * dx + dy * dy;
      if (dSq < bestTownSq) { bestTownSq = dSq; bestTown = t; }
    }
  }
  const townKm = bestTown ? Math.round(haversineKm(lat, lng, bestTown.lat, bestTown.lng)) : Infinity;
  if (bestTown && bestCity && townKm < 25 && townKm + 5 < cityKm && bestTown.n.toLowerCase() !== bestCity.n.toLowerCase()) {
    return `near ${bestTown.n}, ${bestCity.n} (${townKm} km)`;
  }
  if (bestCity && cityKm < 250) {
    return cityKm <= 2 ? `in ${bestCity.n}` : `near ${bestCity.n} (${cityKm} km)`;
  }
  if (bestTown && townKm < 150) {
    return townKm <= 2 ? `in ${bestTown.n}` : `near ${bestTown.n} (${townKm} km)`;
  }
  return '';
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function resolveSelfHostedCityMatch(places, rawName) {
  const q = String(rawName || '').trim();
  if (q.length < 2 || !Array.isArray(places) || !places.length) return null;
  const hits = searchSelfHostedTowns(places, q, 3);
  if (!hits.length) return null;
  const cleanQ = q.toLowerCase().replace(/,\s*india\s*$/i, '').split(',')[0].trim();
  const top = hits[0];
  const topName = String(top.n || '').toLowerCase();
  if (topName === cleanQ || topName.startsWith(cleanQ) || cleanQ.startsWith(topName)) {
    return top;
  }
  return null;
}

app.get('/api/geo/reverse', async (req, res) => {
  const lat = Number(req.query.lat);
  const lon = Number(req.query.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    return res.status(400).json({ error: 'Invalid coordinates' });
  }
  const places = await getSelfHostedIndiaTowns();
  let best = null;
  let bestSq = 0.25 * 0.25;
  for (let i = 0; i < places.length; i++) {
    const p = places[i];
    const dx = p.lng - lon;
    const dy = p.lat - lat;
    const dSq = dx * dx + dy * dy;
    if (dSq < bestSq) {
      bestSq = dSq;
      best = p;
    }
  }
  if (!best) {
    return res.json({ display_name: '' });
  }
  const displayName = [best.n, best.a, 'India'].filter((v, i, a) => v && a.indexOf(v) === i).join(', ');
  return res.json({
    lat: String(best.lat),
    lon: String(best.lng),
    display_name: displayName,
    address: { city: best.n, state: best.a || 'India', country: 'India' }
  });
});

app.get('/api/geo/search', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 200);
  if (q.length < 2) return res.json([]);
  const limit = Math.min(10, Math.max(1, parseInt(req.query.limit, 10) || 6));
  const places = await getSelfHostedIndiaTowns();
  let biasLat = Number(req.query.lat);
  let biasLon = Number(req.query.lon);
  if ((!Number.isFinite(biasLat) || !Number.isFinite(biasLon)) && typeof req.query.viewbox === 'string' && /^-?\d+(\.\d+)?,-?\d+(\.\d+)?,-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(req.query.viewbox)) {
    const [x1, y1, x2, y2] = req.query.viewbox.split(',').map(Number);
    biasLon = (x1 + x2) / 2;
    biasLat = (y1 + y2) / 2;
  }
  const matched = searchSelfHostedTowns(places, q, limit, biasLat, biasLon);
  return res.json(matched.map((p) => {
    const hasArea = p.a && String(p.a).trim() && String(p.a).trim().toLowerCase() !== 'india';
    const anchor = hasArea ? '' : getServerNearestAnchorLabel(places, p.lat, p.lng, p.n);
    const displayName = anchor
      ? `${p.n}, ${anchor}`
      : [p.n, p.a, 'India'].filter((v, i, a) => v && a.indexOf(v) === i).join(', ');
    return {
      lat: String(p.lat),
      lon: String(p.lng),
      display_name: displayName,
      type: p.t || 'place',
      class: 'place'
    };
  }));
});

app.get('/api/geo/photon', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 200);
  if (q.length < 2) return res.json({ type: 'FeatureCollection', features: [] });
  const limit = Math.min(10, Math.max(1, parseInt(req.query.limit, 10) || 8));
  const lat = req.query.lat !== undefined ? Number(req.query.lat) : NaN;
  const lon = req.query.lon !== undefined ? Number(req.query.lon) : NaN;
  const places = await getSelfHostedIndiaTowns();
  const matched = searchSelfHostedTowns(places, q, limit, lat, lon);
  return res.json({
    type: 'FeatureCollection',
    features: matched.map((p) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [p.lng, p.lat] },
      properties: { name: p.n, city: p.n, state: p.a || 'India', osm_value: p.t || 'place', country: 'India' }
    }))
  });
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

function computeRideExpiresAt(dateStr, timeStr, createdAtIso) {
  const cleanDate = String(dateStr || '').trim();
  const cleanTime = String(timeStr || '23:59').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
    const safeTime = /^\d{2}:\d{2}$/.test(cleanTime) ? cleanTime : '23:59';
    // Treat schedule inputs as IST (+05:30) with a 1-hour grace window after departure
    const depMs = Date.parse(`${cleanDate}T${safeTime}:00+05:30`);
    if (Number.isFinite(depMs)) {
      return new Date(depMs + 60 * 60 * 1000).toISOString();
    }
  }
  const baseMs = Date.parse(createdAtIso || '') || Date.now();
  return new Date(baseMs + 24 * 60 * 60 * 1000).toISOString();
}

function getRideExpiryMs(ride) {
  if (!ride) return 0;
  const iso = ride.expiresAt || computeRideExpiresAt(ride.date, ride.time, ride.createdAt);
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function pruneExpiredCarpoolRides(store) {
  const now = Date.now();
  const expiredRideIds = new Set();
  const nextRides = [];
  for (const r of store.rides) {
    const expMs = getRideExpiryMs(r);
    if (!r.expiresAt && expMs > 0) {
      r.expiresAt = new Date(expMs).toISOString();
    }
    if (expMs > 0 && expMs <= now) {
      expiredRideIds.add(r.id);
    } else {
      nextRides.push(r);
    }
  }
  if (expiredRideIds.size === 0) return false;
  store.rides = nextRides;
  store.requests = store.requests.filter((rq) => !expiredRideIds.has(rq.rideId));
  return true;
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

setInterval(() => {
  try {
    const store = readCarpoolStore();
    if (pruneExpiredCarpoolRides(store)) {
      writeCarpoolStore(store);
    }
  } catch (e) {}
}, 15 * 60 * 1000).unref();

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
  if (pruneExpiredCarpoolRides(store)) {
    writeCarpoolStore(store);
  }
  const wantsAdmin = req.query.role === 'admin';
  const isAdmin = isAdminTokenValid(req);
  if (wantsAdmin && !isAdmin) {
    return res.status(401).json({ error: 'Admin authentication required.' });
  }
  const viewerPhone = normalizeCarpoolPhone(req.query.viewerPhone || req.headers['x-carpool-phone'] || '');
  const rides = store.rides.map((r) => {
    const key = normalizeCarpoolPhone(r.driverPhone);
    const prof = key ? store.drivers[key] : null;
    const isOwner = Boolean(viewerPhone && key && viewerPhone === key);
    const expiresAt = r.expiresAt || computeRideExpiresAt(r.date, r.time, r.createdAt);
    const base = {
      ...r,
      expiresAt,
      isOwner,
      driverReliabilityScore: prof && typeof prof.reliabilityScore === 'number' ? prof.reliabilityScore : 100,
      driverConfirmedCancels: prof ? (prof.confirmedCancels || 0) : 0
    };
    if (!isAdmin && !isOwner) {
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

app.post('/api/carpool/rides', async (req, res) => {
  const body = req.body || {};
  if (!body.from || !body.to || !body.driverName || !body.driverPhone) {
    return res.status(400).json({ error: 'Missing required ride fields' });
  }
  const store = readCarpoolStore();
  pruneExpiredCarpoolRides(store);
  const driverKey = normalizeCarpoolPhone(body.driverPhone);
  const driverProfile = getOrInitDriverProfile(store, body.driverPhone, body.driverName);

  const createdAt = new Date().toISOString();
  const expiresAt = computeRideExpiresAt(body.date, body.time, createdAt);
  if (Date.parse(expiresAt) <= Date.now()) {
    return res.status(400).json({ error: 'Departure date and time have already passed.' });
  }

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

  let distanceKm = Math.max(1, Math.min(2500, Math.round(Number(body.distanceKm) || 20)));
  let distanceSource = ['supermaps_backbone', 'supermaps_estimate', 'manual'].includes(body.distanceSource)
    ? body.distanceSource
    : 'manual';
  let fromLat = Number.isFinite(Number(body.fromLat)) ? Number(body.fromLat) : null;
  let fromLng = Number.isFinite(Number(body.fromLng)) ? Number(body.fromLng) : null;
  let toLat = Number.isFinite(Number(body.toLat)) ? Number(body.toLat) : null;
  let toLng = Number.isFinite(Number(body.toLng)) ? Number(body.toLng) : null;

  // Cross-check distance against self-hosted india-towns index to prevent fake inflated km
  try {
    const places = await getSelfHostedIndiaTowns();
    const fromHit = resolveSelfHostedCityMatch(places, body.from);
    const toHit = resolveSelfHostedCityMatch(places, body.to);
    if (fromHit && toHit) {
      fromLat = fromHit.lat;
      fromLng = fromHit.lng;
      toLat = toHit.lat;
      toLng = toHit.lng;
      const straightKm = haversineKm(fromHit.lat, fromHit.lng, toHit.lat, toHit.lng);
      if (straightKm >= 1) {
        const estRoadKm = Math.max(2, Math.round(straightKm * 1.24));
        const maxPlausibleKm = Math.max(12, Math.round(straightKm * 1.45));
        const minPlausibleKm = Math.max(2, Math.round(straightKm * 0.85));
        if (distanceKm > maxPlausibleKm || distanceKm < minPlausibleKm) {
          distanceKm = estRoadKm;
          distanceSource = 'supermaps_estimate';
        } else if (distanceSource === 'manual') {
          distanceSource = 'supermaps_estimate';
        }
      }
    }
  } catch (e) {}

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
    fromLat,
    fromLng,
    toLat,
    toLng,
    distanceKm,
    distanceSource,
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
    createdAt,
    expiresAt,
    isOwner: true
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
  if (pruneExpiredCarpoolRides(store)) {
    writeCarpoolStore(store);
  }
  const ride = store.rides.find((r) => r.id === body.rideId && r.status === 'active');
  if (!ride) return res.status(404).json({ error: 'Active ride not found or has expired.' });
  if (getRideExpiryMs(ride) <= Date.now()) {
    return res.status(400).json({ error: 'This ride has expired.' });
  }
  if (normalizeCarpoolPhone(body.passengerPhone) && normalizeCarpoolPhone(body.passengerPhone) === normalizeCarpoolPhone(ride.driverPhone)) {
    return res.status(400).json({ error: 'You cannot request a seat on your own ride.' });
  }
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

// ── SUPERMAPS ALL-INDIA ROAD HAZARDS & LIVE OVERLAY (Low-Write Batched Store) ──
const HAZARDS_STORE_FILE = process.env.HAZARDS_STORE_PATH
  ? path.resolve(process.env.HAZARDS_STORE_PATH)
  : path.resolve(__dirname, 'data', 'supermaps_hazards_store.json');

const HAZARD_TYPES = {
  closed:       { label: 'Road Closed',       ttlMs: 7 * 24 * 60 * 60 * 1000, autoConfirm: true,  penalty: 25.0, radiusM: 90 },
  construction: { label: 'Construction',      ttlMs: 7 * 24 * 60 * 60 * 1000, autoConfirm: true,  penalty: 4.0,  radiusM: 110 },
  waterlogging: { label: 'Waterlogging',      ttlMs: 6 * 60 * 60 * 1000,      autoConfirm: true,  penalty: 8.0,  radiusM: 110 },
  traffic:      { label: 'Heavy Traffic',     ttlMs: 4 * 60 * 60 * 1000,      autoConfirm: true,  penalty: 2.5,  radiusM: 140 },
  wrong_turn:   { label: 'Wrong Turn / 1-Way',ttlMs: 30 * 24 * 60 * 60 * 1000,autoConfirm: false, penalty: 1.0,  radiusM: 60 },
  missing_road: { label: 'Missing Road',      ttlMs: 30 * 24 * 60 * 60 * 1000,autoConfirm: false, penalty: 1.0,  radiusM: 60 }
};
const HAZARD_CONFIRM_COUNT = 3;
const HAZARD_BATCH_LIMIT = 20;
const _hazardRateMap = new Map(); // ip -> { count, resetAt }
let _hazardsCache = null;
let _hazardsDirtyCount = 0;
let _hazardsFlushTimer = null;

function readHazardsStore() {
  if (_hazardsCache) return _hazardsCache;
  try {
    if (fs.existsSync(HAZARDS_STORE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(HAZARDS_STORE_FILE, 'utf8'));
      if (Array.isArray(parsed.hazards)) {
        _hazardsCache = parsed.hazards;
        return _hazardsCache;
      }
    }
  } catch (e) {}
  _hazardsCache = [];
  return _hazardsCache;
}

function flushHazardsStore(force) {
  if (_hazardsFlushTimer) {
    clearTimeout(_hazardsFlushTimer);
    _hazardsFlushTimer = null;
  }
  if (!force && _hazardsDirtyCount === 0) return;
  try {
    const list = readHazardsStore();
    fs.mkdirSync(path.dirname(HAZARDS_STORE_FILE), { recursive: true });
    fs.writeFileSync(HAZARDS_STORE_FILE, JSON.stringify({ hazards: list, updatedAt: new Date().toISOString() }, null, 2));
    _hazardsDirtyCount = 0;
  } catch (e) {
    console.warn('[hazards] Store write failed:', e.message);
  }
}

function scheduleHazardsFlush(immediate) {
  _hazardsDirtyCount += 1;
  if (immediate || _hazardsDirtyCount >= HAZARD_BATCH_LIMIT) {
    flushHazardsStore(true);
    return;
  }
  if (!_hazardsFlushTimer) {
    _hazardsFlushTimer = setTimeout(() => flushHazardsStore(true), 30000);
  }
}

function pruneExpiredHazards(list) {
  const now = Date.now();
  let removed = false;
  for (let i = list.length - 1; i >= 0; i--) {
    const h = list[i];
    if (!h || (h.expiresAt && Date.parse(h.expiresAt) <= now) || h.status === 'cleared' || h.status === 'rejected') {
      if (h && (h.status === 'cleared' || h.status === 'rejected')) {
        if (Date.now() - Date.parse(h.updatedAt || h.createdAt || 0) < 7 * 24 * 60 * 60 * 1000) continue;
      }
      list.splice(i, 1);
      removed = true;
    }
  }
  if (removed) scheduleHazardsFlush(false);
  return list;
}

function publicHazardDto(h) {
  const cfg = HAZARD_TYPES[h.type] || HAZARD_TYPES.closed;
  return {
    id: h.id,
    type: h.type,
    label: cfg.label,
    lat: h.lat,
    lng: h.lng,
    radiusM: h.radiusM || cfg.radiusM,
    penalty: h.penalty || cfg.penalty,
    status: h.status,
    reportCount: h.reportCount || 1,
    note: h.note || '',
    updatedAt: h.updatedAt,
    expiresAt: h.expiresAt
  };
}

// Public: fetch active confirmed road hazards (cached 60s)
app.get('/api/supermaps/hazards', (req, res) => {
  const list = pruneExpiredHazards(readHazardsStore());
  const now = Date.now();
  const active = list
    .filter((h) => h.status === 'active' && (!h.expiresAt || Date.parse(h.expiresAt) > now))
    .map(publicHazardDto);
  res.setHeader('Cache-Control', 'public, max-age=60');
  res.json({
    ok: true,
    count: active.length,
    hazards: active,
    updatedAt: new Date().toISOString()
  });
});

// Public: submit a rider road report (deduplicated per device, 3-report auto-confirm, batched writes)
app.post('/api/supermaps/hazards/report', (req, res) => {
  const ipKey = String(req.ip || 'anon').slice(0, 64);
  const now = Date.now();
  const rate = _hazardRateMap.get(ipKey) || { count: 0, resetAt: now + 60000 };
  if (now > rate.resetAt) {
    rate.count = 0;
    rate.resetAt = now + 60000;
  }
  rate.count += 1;
  _hazardRateMap.set(ipKey, rate);
  if (rate.count > 20) {
    return res.status(429).json({ error: 'Too many reports right now. Please wait a minute.' });
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const lat = Number(body.lat);
  const lng = Number(body.lng);
  const type = String(body.type || '').trim().toLowerCase();
  const note = String(body.note || '').replace(/[<>]/g, '').trim().slice(0, 240);
  const rawReporter = String(body.reporterId || ipKey).slice(0, 128);
  const reporterHash = crypto.createHash('sha256').update(rawReporter).digest('hex').slice(0, 16);

  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return res.status(400).json({ error: 'Valid latitude and longitude are required.' });
  }
  const cfg = HAZARD_TYPES[type];
  if (!cfg) {
    return res.status(400).json({ error: 'Unsupported hazard type.' });
  }

  const cellKey = `${lat.toFixed(3)},${lng.toFixed(3)}:${type}`;
  const list = pruneExpiredHazards(readHazardsStore());
  let existing = list.find((h) => h.cellKey === cellKey && h.status !== 'cleared' && h.status !== 'rejected');
  const nowIso = new Date(now).toISOString();
  const expiresIso = new Date(now + cfg.ttlMs).toISOString();
  let duplicate = false;
  let becameActive = false;

  if (existing) {
    const reporters = Array.isArray(existing.reporters) ? existing.reporters : [];
    if (reporters.includes(reporterHash)) {
      duplicate = true;
    } else {
      reporters.push(reporterHash);
      existing.reporters = reporters.slice(-50);
      existing.reportCount = (existing.reportCount || 1) + 1;
      existing.updatedAt = nowIso;
      existing.expiresAt = expiresIso;
      if (note && !existing.note) existing.note = note;
      if (cfg.autoConfirm && existing.status === 'pending' && existing.reportCount >= HAZARD_CONFIRM_COUNT) {
        existing.status = 'active';
        becameActive = true;
      }
      scheduleHazardsFlush(becameActive || existing.reportCount >= HAZARD_CONFIRM_COUNT);
    }
  } else {
    existing = {
      id: 'hz_' + crypto.randomBytes(6).toString('hex'),
      cellKey,
      type,
      lat: Number(lat.toFixed(5)),
      lng: Number(lng.toFixed(5)),
      radiusM: cfg.radiusM,
      penalty: cfg.penalty,
      note,
      status: cfg.autoConfirm ? 'pending' : 'pending_review',
      reportCount: 1,
      reporters: [reporterHash],
      createdAt: nowIso,
      updatedAt: nowIso,
      expiresAt: expiresIso
    };
    list.unshift(existing);
    if (list.length > 5000) list.length = 5000;
    scheduleHazardsFlush(false);
  }

  return res.json({
    ok: true,
    duplicate,
    confirmThreshold: HAZARD_CONFIRM_COUNT,
    hazard: publicHazardDto(existing),
    message: existing.status === 'active'
      ? `${cfg.label} is now live and rerouting active.`
      : cfg.autoConfirm
        ? `${cfg.label} reported (${existing.reportCount}/${HAZARD_CONFIRM_COUNT} needed to go live).`
        : `${cfg.label} submitted for admin review.`
  });
});

// Admin: view all hazard reports (pending, pending_review, active, cleared)
app.get('/api/supermaps/admin/hazards', requireAdmin, (req, res) => {
  const list = pruneExpiredHazards(readHazardsStore());
  const rows = list.slice(0, 300).map((h) => ({
    ...publicHazardDto(h),
    createdAt: h.createdAt
  }));
  res.json({
    ok: true,
    counts: {
      active: rows.filter((r) => r.status === 'active').length,
      pending: rows.filter((r) => r.status === 'pending').length,
      pending_review: rows.filter((r) => r.status === 'pending_review').length
    },
    hazards: rows
  });
});

// Admin: approve, clear, or reject a road hazard report
app.patch('/api/supermaps/admin/hazards/:id', requireAdmin, (req, res) => {
  const hazardId = String(req.params.id || '').trim();
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const action = String(body.action || '').trim().toLowerCase();
  if (!['approve', 'clear', 'reject'].includes(action)) {
    return res.status(400).json({ error: 'Action must be approve, clear, or reject.' });
  }
  const list = readHazardsStore();
  const target = list.find((h) => h.id === hazardId);
  if (!target) {
    return res.status(404).json({ error: 'Hazard report not found.' });
  }
  const cfg = HAZARD_TYPES[target.type] || HAZARD_TYPES.closed;
  if (action === 'approve') {
    target.status = 'active';
    target.expiresAt = new Date(Date.now() + cfg.ttlMs).toISOString();
  } else if (action === 'clear') {
    target.status = 'cleared';
  } else {
    target.status = 'rejected';
  }
  target.updatedAt = new Date().toISOString();
  scheduleHazardsFlush(true);
  res.json({ ok: true, hazard: publicHazardDto(target) });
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

// Optional Cloudflare R2 image upload endpoint (AWS SigV4 PUT, zero hardcoded keys)
// Activates automatically once R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY,
// R2_BUCKET_NAME, and R2_PUBLIC_BASE_URL are set in the server environment.
const ALLOWED_R2_MIMES = new Map([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp']
]);
const MAX_R2_UPLOAD_BYTES = 5 * 1024 * 1024;
const _r2UploadRate = new Map();

function hmacSha256(key, msg) {
  return crypto.createHmac('sha256', key).update(msg).digest();
}

function sha256HexBuf(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

app.post('/api/uploads/r2', async (req, res) => {
  const accountId = (process.env.R2_ACCOUNT_ID || '').trim();
  const accessKeyId = (process.env.R2_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = (process.env.R2_SECRET_ACCESS_KEY || '').trim();
  const bucket = (process.env.R2_BUCKET_NAME || '').trim();
  const publicBase = (process.env.R2_PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');

  if (!accountId || !accessKeyId || !secretAccessKey || !bucket || !publicBase) {
    return res.status(503).json({
      ok: false,
      configured: false,
      error: 'Cloudflare R2 upload storage is not configured on this server.'
    });
  }

  const ipKey = String(req.ip || 'anon').slice(0, 64);
  const nowMs = Date.now();
  const rate = _r2UploadRate.get(ipKey) || { count: 0, resetAt: nowMs + 60000 };
  if (nowMs > rate.resetAt) {
    rate.count = 0;
    rate.resetAt = nowMs + 60000;
  }
  rate.count += 1;
  _r2UploadRate.set(ipKey, rate);
  if (rate.count > 15) {
    return res.status(429).json({ error: 'Too many uploads. Please wait a minute.' });
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const dataUrl = typeof body.dataUrl === 'string' ? body.dataUrl.trim() : '';
  const m = dataUrl.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/);
  if (!m) {
    return res.status(400).json({ error: 'Only base64 JPG, PNG, or WebP images are allowed.' });
  }
  const mime = m[1];
  const ext = ALLOWED_R2_MIMES.get(mime);
  const fileBuf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  if (!fileBuf.length || fileBuf.length > MAX_R2_UPLOAD_BYTES) {
    return res.status(400).json({ error: 'Image must be between 1 byte and 5 MB.' });
  }

  const folderRaw = String(body.folder || 'uploads').toLowerCase().replace(/[^a-z0-9/_-]/g, '').replace(/\.+/g, '').replace(/^\/+|\/+$/g, '');
  const safeFolder = folderRaw.slice(0, 64) || 'uploads';
  const hash = crypto.createHash('sha256').update(fileBuf).digest('hex').slice(0, 16);
  const objectKey = `${safeFolder}/${nowMs}_${hash}.${ext}`;

  try {
    const host = `${accountId}.r2.cloudflarestorage.com`;
    const canonicalUri = `/${bucket}/${objectKey}`.split('/').map(encodeURIComponent).join('/').replace(/%2F/g, '/');
    const endpoint = `https://${host}${canonicalUri}`;
    const payloadHash = sha256HexBuf(fileBuf);
    const nowIso = new Date(nowMs).toISOString();
    const amzDate = nowIso.replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const region = 'auto';
    const service = 's3';

    const canonicalHeaders =
      `content-type:${mime}\n` +
      `host:${host}\n` +
      `x-amz-content-sha256:${payloadHash}\n` +
      `x-amz-date:${amzDate}\n`;
    const signedHeaders = 'content-type;host;x-amz-content-sha256;x-amz-date';
    const canonicalRequest = ['PUT', canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
    const scope = `${dateStamp}/${region}/${service}/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256HexBuf(canonicalRequest)].join('\n');

    const kDate = hmacSha256('AWS4' + secretAccessKey, dateStamp);
    const kRegion = hmacSha256(kDate, region);
    const kService = hmacSha256(kRegion, service);
    const kSigning = hmacSha256(kService, 'aws4_request');
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
    const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const putRes = await fetch(endpoint, {
      method: 'PUT',
      headers: {
        'Content-Type': mime,
        'Cache-Control': 'public, max-age=31536000, immutable',
        'x-amz-content-sha256': payloadHash,
        'x-amz-date': amzDate,
        'Authorization': authorization
      },
      body: fileBuf
    });

    if (!putRes.ok) {
      return res.status(502).json({ error: `R2 upload failed (${putRes.status}).` });
    }
    return res.json({ ok: true, url: `${publicBase}/${objectKey}`, key: objectKey });
  } catch (err) {
    return res.status(502).json({ error: 'R2 upload error.' });
  }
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
    setHeaders: (res, filePath) => {
      if (/[\/\\]supermaps[\/\\]packs[\/\\].*-v\d+\.(?:pmtiles|json\.gz|bin\.gz)$/i.test(filePath)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else if (/[\/\\]supermaps[\/\\]packs[\/\\]cities-manifest\.json$/i.test(filePath)) {
        res.setHeader('Cache-Control', 'public, max-age=300');
      }
    }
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

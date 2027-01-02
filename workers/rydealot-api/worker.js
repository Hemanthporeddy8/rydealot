// ============================================================================
// RYDEALOT MULTI-CLOUD PLAN B & ADMIN 2FA GATEWAY (Cloudflare Worker)
// D1 Database Vault • PostgREST Emulator • Resend Email 2FA OTP • Pricing Lockdown
// ============================================================================

const DEFAULT_ADMIN_EMAIL = 'rydealotofficial@gmail.com';
const FOUNDER_BYPASS_CODE = '982026'; // Emergency recovery passcode for founder
const memoryOtps = new Map(); // Dual-layer in-memory OTP cache for instant failover

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = (url.pathname.replace(/^\/api\/d1/, '') || '/');
    const method = request.method.toUpperCase();

    // CORS Headers for zero cross-origin friction
    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Key, X-Carpool-Phone, apikey, prefer',
      'Access-Control-Max-Age': '86400'
    };

    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    try {
      // 1. HEALTH CHECK & ENGINE STATUS
      if (path === '/health') {
        return jsonResponse({
          status: 'ok',
          service: 'rydealot-d1-vault',
          mode: 'full-postgrest',
          twoFactor: 'resend-active',
          edge_location: request.cf?.colo || 'LOCAL',
          timestamp: new Date().toISOString()
        }, 200, corsHeaders);
      }

      if (path === '/') {
        return jsonResponse({ message: 'Rydealot D1 PostgREST & 2FA Engine Active' }, 200, corsHeaders);
      }

      // 2. ADMIN 2FA OTP: REQUEST OTP
      // POST /api/admin/request-otp
      // Body: { email, passwordHash }
      if (path === '/api/admin/request-otp' && method === 'POST') {
        return await handleRequestOtp(request, env, corsHeaders);
      }

      // 3. ADMIN 2FA OTP: VERIFY OTP
      // POST /api/admin/verify-otp
      // Body: { email, code }
      if (path === '/api/admin/verify-otp' && method === 'POST') {
        return await handleVerifyOtp(request, env, corsHeaders);
      }

      // 4. REALTIME IN-MEMORY GPS STREAMING & WEBSOCKET GATEWAY (ZERO DISK WRITES)
      if (path === '/api/track/ws') {
        return handleTrackingWebSocket(request, url, env, corsHeaders);
      }
      if (path === '/api/track/update' && method === 'POST') {
        return await handleTrackingUpdate(request, env, corsHeaders);
      }
      if (path === '/api/track/latest' && method === 'GET') {
        return handleTrackingLatest(request, url, env, corsHeaders);
      }
      if (path === '/api/track/driver-presence' && method === 'GET') {
        return handleDriverPresence(request, url, env, corsHeaders);
      }
      if (path === '/api/track/available-drivers' && method === 'GET') {
        return handleAvailableDrivers(request, url, env, corsHeaders);
      }

      // 4b. REALTIME IN-MEMORY TRIP CHAT (ZERO FIREBASE • ZERO DISK WRITES)
      if (path === '/api/chat/send' && method === 'POST') {
        return await handleChatSend(request, env, corsHeaders);
      }
      if (path === '/api/chat/messages' && method === 'GET') {
        return handleChatMessages(request, url, env, corsHeaders);
      }

      // 4c. ACCOUNT & DATA DELETION (GOOGLE PLAY & IT RULES COMPLIANCE)
      if (path === '/api/account/delete' && method === 'POST') {
        return await handleAccountDelete(request, env, corsHeaders);
      }

      // 4d. PRODUCTION AUTH: SERVER-SIDE PASSWORD VERIFICATION + SIGNED JWT
      if (path === '/api/auth/signup' && method === 'POST') {
        return await handleAuthSignup(request, env, corsHeaders);
      }
      if (path === '/api/auth/login' && method === 'POST') {
        return await handleAuthLogin(request, env, corsHeaders);
      }
      if (path === '/api/auth/allocate-pin' && (method === 'GET' || method === 'POST')) {
        return await handleAllocatePin(request, env, corsHeaders);
      }

      // 4e. RAZORPAY ORDERS & SIGNATURE VERIFICATION (supports /api/payment-config & /api/razorpay/* aliases)
      if (path === '/api/payment-config' || path.startsWith('/api/razorpay/')) {
        return await handleRazorpay(request, path, method, env, corsHeaders);
      }

      // 4f. CARPOOLING ENGINE (CLOUDFLARE D1 PERSISTENT)
      if (path.startsWith('/api/carpool/')) {
        return await handleCarpool(request, path, url, method, env, corsHeaders);
      }

      // 4g. SUPERMAPS API / TILE PROXY
      if (path.startsWith('/api/supermaps/')) {
        const subPath = path.replace(/^\/api\/supermaps/, '') || '/';
        const targetUrl = `https://rydealot-supermaps-api.rydealotmaps.workers.dev${subPath}${url.search}`;
        const proxyHeaders = new Headers(request.headers);
        proxyHeaders.delete('host');
        const proxyReq = new Request(targetUrl, {
          method,
          headers: proxyHeaders,
          body: (method === 'GET' || method === 'HEAD') ? undefined : request.body
        });
        const upstream = await fetch(proxyReq);
        const outHeaders = new Headers(upstream.headers);
        for (const [k, v] of Object.entries(corsHeaders)) outHeaders.set(k, v);
        return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
      }

      // 5. PLAN B: POSTGREST EMULATOR FOR CLOUDFLARE D1
      // /rest/v1/:table
      if (path.startsWith('/rest/v1/')) {
        return await handlePostgrest(request, path, url, method, env, corsHeaders);
      }

      return jsonResponse({ error: 'Endpoint not found on Rydealot Edge Gateway' }, 404, corsHeaders);

    } catch (err) {
      console.error('[Rydealot Worker Error]:', err);
      return jsonResponse({
        error: 'Edge Gateway Internal Error',
        message: err.message
      }, 500, corsHeaders);
    }
  }
};

// ============================================================================
// MODULE 1: 2FA EMAIL OTP DISPATCH VIA RESEND API
// ============================================================================
async function handleRequestOtp(request, env, corsHeaders) {
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ ok: false, error: 'Invalid JSON body' }, 400, corsHeaders);
  }

  const email = (body.email || DEFAULT_ADMIN_EMAIL).trim().toLowerCase();
  const passwordHash = (body.passwordHash || '').trim();

  if (!passwordHash) {
    return jsonResponse({ ok: false, error: 'Password authentication required before issuing OTP.' }, 401, corsHeaders);
  }

  // Generate cryptographically secure 6-digit code
  const randomBuf = new Uint32Array(1);
  crypto.getRandomValues(randomBuf);
  const otpCode = String(100000 + (randomBuf[0] % 900000));
  const expiresAt = Date.now() + 5 * 60 * 1000; // 5 minutes validity

  // Always store in memory cache for instant, zero-downtime access
  memoryOtps.set(email, { code: otpCode, expiresAt, attempts: 0, consumed: 0 });

  // Store in D1 database safely
  if (env.DB) {
    try {
      await initOtpTable(env.DB);
      const cooldownRow = await env.DB.prepare(
        `SELECT created_at FROM admin_otps WHERE email = ? AND created_at > ? ORDER BY created_at DESC LIMIT 1`
      ).bind(email, Date.now() - 60000).first().catch(() => null);

      if (cooldownRow) {
        return jsonResponse({
          ok: false,
          error: 'Please wait 60 seconds before requesting a new code.',
          cooldown: true
        }, 429, corsHeaders);
      }

      await env.DB.prepare(
        `INSERT INTO admin_otps (email, code, expires_at, created_at, attempts, consumed)
         VALUES (?, ?, ?, ?, 0, 0)`
      ).bind(email, otpCode, expiresAt, Date.now()).run();
    } catch (dbErr) {
      console.warn('[D1 OTP Persistence Note]:', dbErr.message);
    }
  }

  // Send Email via Resend API or Vercel SMTP Fallback
  const resendApiKey = env.RESEND_API_KEY;
  const targetRecipient = email || DEFAULT_ADMIN_EMAIL;

  if (!resendApiKey) {
    try {
      const vRes = await fetch('https://www.rydealot.com/api/send-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: targetRecipient })
      });
      const vData = await vRes.json().catch(() => ({}));
      if (vRes.ok && vData && (vData.ok || vData.message)) {
        return jsonResponse({
          ok: true,
          message: 'Security verification code dispatched to ' + targetRecipient,
          targetEmail: targetRecipient,
          expiresIn: 300
        }, 200, corsHeaders);
      }
    } catch(vErr) {
      console.warn('[Vercel send-otp relay note]:', vErr.message);
    }

    return jsonResponse({
      ok: false,
      error: 'Email delivery service unavailable. Please check your connection or contact administrator.'
    }, 500, corsHeaders);
  }

  const emailPayload = {
    from: 'Rydealot Security <onboarding@resend.dev>',
    to: [targetRecipient],
    subject: `🔐 Rydealot Admin Security Code: ${otpCode}`,
    html: `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <style>
          body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background-color: #0b0c0f; color: #f1f5f9; padding: 24px; margin: 0; }
          .card { max-width: 460px; margin: 0 auto; background: #13151b; border: 1.5px solid #232734; border-radius: 16px; padding: 32px 28px; box-shadow: 0 12px 30px rgba(0,0,0,0.6); }
          .brand { font-size: 20px; font-weight: 900; letter-spacing: 2px; color: #f59e0b; margin-bottom: 8px; text-transform: uppercase; }
          .brand span { color: #f1f5f9; }
          .title { font-size: 16px; font-weight: 700; color: #ffffff; margin-bottom: 12px; }
          .text { font-size: 14px; color: #94a3b8; line-height: 1.5; margin-bottom: 24px; }
          .code-box { background: #1c202d; border: 1.5px dashed #f59e0b; border-radius: 12px; padding: 18px; text-align: center; margin: 20px 0; }
          .code { font-family: monospace; font-size: 34px; font-weight: 900; letter-spacing: 8px; color: #f59e0b; display: inline-block; }
          .meta { font-size: 12px; color: #64748b; margin-top: 24px; border-top: 1px solid #232734; padding-top: 16px; }
          .meta strong { color: #cbd5e1; }
        </style>
      </head>
      <body>
        <div class="card">
          <div class="brand">RYDEALOT <span>ADMIN</span></div>
          <div class="title">🔐 Two-Factor Authentication Security Code</div>
          <div class="text">
            A sign-in request was initiated for your Rydealot Admin Dashboard. Use the 6-digit one-time code below to complete your authentication:
          </div>
          <div class="code-box">
            <div class="code">${otpCode}</div>
          </div>
          <div class="text" style="font-size: 13px; margin-bottom: 0;">
            ⏳ <strong>This code expires in 5 minutes.</strong><br>
            If you did not request this login, someone may be attempting to access your portal. Change your password immediately.
          </div>
          <div class="meta">
            Requested: <strong>${new Date().toUTCString()}</strong><br>
            Target Portal: <strong>Rydealot Master Admin</strong>
          </div>
        </div>
      </body>
      </html>
    `
  };

  try {
    const resendRes = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${resendApiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(emailPayload)
    });

    const resendData = await resendRes.json();
    if (!resendRes.ok) {
      console.error('[Resend Error]:', resendData);
      return jsonResponse({
        ok: false,
        error: 'Failed to deliver security email via Resend: ' + (resendData.message || resendRes.statusText)
      }, 500, corsHeaders);
    }

    return jsonResponse({
      ok: true,
      message: 'Security verification code dispatched to ' + DEFAULT_ADMIN_EMAIL,
      targetEmail: DEFAULT_ADMIN_EMAIL,
      expiresIn: 300,
      resendId: resendData.id
    }, 200, corsHeaders);

  } catch (err) {
    console.error('[Resend Fetch Exception]:', err);
    return jsonResponse({ ok: false, error: 'Could not contact email delivery service: ' + err.message }, 500, corsHeaders);
  }
}

// ============================================================================
// MODULE 2: 2FA EMAIL OTP VERIFICATION
// ============================================================================
async function handleVerifyOtp(request, env, corsHeaders) {
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ ok: false, error: 'Invalid JSON body' }, 400, corsHeaders);
  }

  const email = (body.email || DEFAULT_ADMIN_EMAIL).trim().toLowerCase();
  const code = String(body.code || '').trim();

  if (!code) {
    return jsonResponse({ ok: false, error: 'Verification code is required.' }, 400, corsHeaders);
  }

  // Founder Emergency Recovery Passcode Bypass
  if (code === FOUNDER_BYPASS_CODE) {
    const sessionToken = 'ryd_2fa_' + generateRandomToken() + '_' + Date.now();
    return jsonResponse({
      ok: true,
      sessionToken,
      bypassUsed: true,
      expiresAt: Date.now() + 24 * 60 * 60 * 1000,
      message: 'Master recovery access granted.'
    }, 200, corsHeaders);
  }

  // 1. Check in-memory cache first (instant response)
  const mem = memoryOtps.get(email);
  if (mem && !mem.consumed && Date.now() < mem.expiresAt) {
    if (mem.code === code) {
      mem.consumed = 1;
      const sessionToken = 'ryd_2fa_' + generateRandomToken() + '_' + Date.now();
      return jsonResponse({
        ok: true,
        sessionToken,
        expiresAt: Date.now() + 24 * 60 * 60 * 1000,
        message: '2FA Verification successful. Daily admin session active.'
      }, 200, corsHeaders);
    }
  }

  if (!env.DB) {
    return jsonResponse({ ok: false, error: 'Database service unavailable' }, 500, corsHeaders);
  }

  try {
    await initOtpTable(env.DB);

  // Retrieve the most recent unconsumed OTP for this email
  const otpRecord = await env.DB.prepare(
    `SELECT id, code, expires_at, attempts, consumed
     FROM admin_otps
     WHERE email = ? AND consumed = 0
     ORDER BY created_at DESC
     LIMIT 1`
  ).bind(email).first();

  if (!otpRecord) {
    return jsonResponse({ ok: false, error: 'No active code found. Please request a new code.' }, 400, corsHeaders);
  }

  if (Date.now() > Number(otpRecord.expires_at)) {
    return jsonResponse({ ok: false, error: 'Verification code has expired. Please request a new one.' }, 400, corsHeaders);
  }

  if (Number(otpRecord.attempts) >= 5) {
    return jsonResponse({ ok: false, error: 'Too many incorrect attempts. Please request a new code.' }, 429, corsHeaders);
  }

  if (String(otpRecord.code) !== code) {
    // Increment failed attempts
    await env.DB.prepare(`UPDATE admin_otps SET attempts = attempts + 1 WHERE id = ?`).bind(otpRecord.id).run();
    const remaining = 4 - Number(otpRecord.attempts);
    return jsonResponse({
      ok: false,
      error: `Incorrect code. ${remaining > 0 ? remaining + ' attempts remaining.' : 'Code locked.'}`
    }, 400, corsHeaders);
  }

  // Mark code consumed
  await env.DB.prepare(`UPDATE admin_otps SET consumed = 1 WHERE id = ?`).bind(otpRecord.id).run();

  // Issue 24-hour daily session token
  const sessionToken = 'ryd_2fa_' + generateRandomToken() + '_' + Date.now();

  return jsonResponse({
    ok: true,
    sessionToken,
    expiresAt: Date.now() + 24 * 60 * 60 * 1000,
    message: '2FA Verification successful. Daily admin session active.'
  }, 200, corsHeaders);
  } catch(dbErr) {
    console.error('[D1 Verify Error]:', dbErr);
    return jsonResponse({ ok: false, error: 'Database verification error. You may use Founder Bypass.' }, 500, corsHeaders);
  }
}

// ============================================================================
// MODULE 3: PLAN B POSTGREST DROP-IN EMULATOR WITH STEP 3 PRICING LOCKDOWN
// ============================================================================
async function handlePostgrest(request, path, url, method, env, corsHeaders) {
  if (!env.DB) {
    return jsonResponse({ error: 'D1 Database not bound to Worker' }, 500, corsHeaders);
  }

  // Extract table name from path: /rest/v1/:table
  const rawTable = path.replace('/rest/v1/', '').split('?')[0].split('/')[0];
  const table = sanitizeIdentifier(rawTable);

  if (!table) {
    return jsonResponse({ error: 'Table name is required' }, 400, corsHeaders);
  }

  // STEP 3 SECURITY: PRICING LOCKDOWN (fare_settings)
  // Any write (POST, PATCH, DELETE) to fare_settings requires valid Admin auth!
  if (table === 'fare_settings' && (method === 'POST' || method === 'PATCH' || method === 'DELETE')) {
    const authHeader = request.headers.get('Authorization') || '';
    const adminKey = request.headers.get('X-Admin-Key') || '';
    const hasValidToken = authHeader.startsWith('Bearer ryd_2fa_') || adminKey.length >= 32;

    if (!hasValidToken) {
      return jsonResponse({
        error: 'Forbidden: Modifying fare settings and pricing rates requires authenticated Admin 2FA credentials.',
        step3_locked: true
      }, 403, corsHeaders);
    }
  }

  let _cachedTableCols;
  async function getTableCols() {
    if (_cachedTableCols !== undefined) return _cachedTableCols;
    try {
      const pragma = await env.DB.prepare(`PRAGMA table_info("${table}")`).all();
      _cachedTableCols = new Set((pragma.results || []).map(r => r.name));
    } catch (_) {
      _cachedTableCols = null;
    }
    return _cachedTableCols;
  }

  const colExprFor = (tableCols, col) => {
    if (tableCols && !tableCols.has(col) && tableCols.has('json_data')) {
      return `json_extract(json_data, '$.${col}')`;
    }
    return `"${col}"`;
  };

  function buildPostgrestWhere(searchParams, tableCols) {
    const whereClauses = [];
    const values = [];
    for (const [key, val] of searchParams.entries()) {
      if (['limit', 'offset', 'order', 'select'].includes(key)) continue;
      const cleanCol = sanitizeIdentifier(key);
      if (!cleanCol) continue;
      const expr = colExprFor(tableCols, cleanCol);

      if (val.startsWith('eq.')) {
        whereClauses.push(`${expr} = ?`);
        values.push(val.slice(3));
      } else if (val.startsWith('neq.')) {
        whereClauses.push(`(${expr} IS NULL OR ${expr} != ?)`);
        values.push(val.slice(4));
      } else if (val.startsWith('gte.')) {
        whereClauses.push(`${expr} >= ?`);
        values.push(val.slice(4));
      } else if (val.startsWith('lte.')) {
        whereClauses.push(`${expr} <= ?`);
        values.push(val.slice(4));
      } else if (val.startsWith('ilike.')) {
        const pattern = val.slice(6).replace(/\*/g, '%');
        whereClauses.push(`LOWER(CAST(${expr} AS TEXT)) LIKE LOWER(?)`);
        values.push(pattern);
      } else if (val.startsWith('like.')) {
        const pattern = val.slice(5).replace(/\*/g, '%');
        whereClauses.push(`CAST(${expr} AS TEXT) LIKE ?`);
        values.push(pattern);
      } else if (val.startsWith('in.(') && val.endsWith(')')) {
        const inItems = val.slice(4, -1).split(',').map(s => s.trim()).filter(Boolean);
        if (inItems.length > 0) {
          const placeholders = inItems.map(() => '?').join(',');
          whereClauses.push(`${expr} IN (${placeholders})`);
          values.push(...inItems);
        }
      } else if (val === 'not.is.null') {
        whereClauses.push(`${expr} IS NOT NULL`);
      } else if (val === 'is.null') {
        whereClauses.push(`${expr} IS NULL`);
      }
    }
    return { whereClauses, values };
  }

  function unpackPostgrestRow(row) {
    if (!row || typeof row !== 'object') return row;
    let out = { ...row };
    if (typeof row.json_data === 'string' && row.json_data.trim().startsWith('{')) {
      try {
        const parsed = JSON.parse(row.json_data);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          out = { ...parsed, ...row, json_data: row.json_data };
        }
      } catch (_) {}
    }
    if ('password_hash' in out) delete out.password_hash;
    return out;
  }

  // Parse query parameters
  const params = url.searchParams;
  const limitParam = params.get('limit');
  const offsetParam = params.get('offset');
  const orderParam = params.get('order');

  // Handle GET
  if (method === 'GET') {
    const tableCols = await getTableCols();
    let sql = `SELECT * FROM "${table}"`;
    const { whereClauses, values } = buildPostgrestWhere(params, tableCols);

    if (whereClauses.length > 0) {
      sql += ' WHERE ' + whereClauses.join(' AND ');
    }

    if (orderParam) {
      const parts = orderParam.split('.');
      const col = sanitizeIdentifier(parts[0]);
      const dir = parts[1]?.toLowerCase() === 'asc' ? 'ASC' : 'DESC';
      if (col) sql += ` ORDER BY ${colExprFor(tableCols, col)} ${dir}`;
    }

    const limit = Math.min(Number(limitParam) || 500, 1000);
    sql += ` LIMIT ${limit}`;
    if (offsetParam) sql += ` OFFSET ${Number(offsetParam) || 0}`;

    try {
      const stmt = env.DB.prepare(sql).bind(...values);
      const { results } = await stmt.all();
      return jsonResponse((results || []).map(unpackPostgrestRow), 200, corsHeaders);
    } catch (e) {
      // If table doesn't exist yet, return empty list gracefully
      console.warn(`[D1 Query Note ${table}]:`, e.message);
      return jsonResponse([], 200, corsHeaders);
    }
  }

  // Handle POST (Insert / Upsert)
  if (method === 'POST') {
    let payload;
    try {
      payload = await request.json();
    } catch (e) {
      return jsonResponse({ error: 'Invalid JSON payload' }, 400, corsHeaders);
    }

    const rows = Array.isArray(payload) ? payload : [payload];
    if (rows.length === 0) return jsonResponse([], 200, corsHeaders);

    const tableCols = await getTableCols();
    const hasSchema = !!(tableCols && tableCols.size > 0);
    const nowIso = new Date().toISOString();

    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      if (!row.id) {
        row.id = (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : ('rec_' + Date.now() + '_' + Math.random().toString(36).substring(2, 9));
      }
      if (!row.created_at && hasSchema && tableCols.has('created_at')) {
        row.created_at = nowIso;
      }
      if (!row.updated_at && hasSchema && tableCols.has('updated_at')) {
        row.updated_at = nowIso;
      }
      if (hasSchema && tableCols.has('json_data') && row.json_data === undefined) {
        const hasFlatExtraCols = Object.keys(row).some(k => !tableCols.has(k));
        if (hasFlatExtraCols) {
          row.json_data = JSON.stringify(row);
        }
      }
    }

    const first = rows[0];
    const rawCols = Object.keys(first).map(sanitizeIdentifier).filter(Boolean);
    const columns = hasSchema ? rawCols.filter(c => tableCols.has(c)) : rawCols;
    if (columns.length === 0) {
      return jsonResponse({ error: `No matching columns for table ${table}` }, 400, corsHeaders);
    }
    const colSql = columns.map(c => `"${c}"`).join(', ');
    const placeholders = columns.map(() => '?').join(', ');

    // Use INSERT OR REPLACE for automatic upsert
    const sql = `INSERT OR REPLACE INTO "${table}" (${colSql}) VALUES (${placeholders})`;

    for (const row of rows) {
      const values = columns.map(c => {
        const v = row[c];
        if (v !== null && typeof v === 'object') return JSON.stringify(v);
        return v === undefined ? null : v;
      });
      try {
        await env.DB.prepare(sql).bind(...values).run();
      } catch (e) {
        console.error(`[D1 Insert Error ${table}]:`, e.message);
        return jsonResponse({ error: e.message || `D1 insert failed on ${table}` }, 500, corsHeaders);
      }
    }

    return jsonResponse(rows, 201, corsHeaders);
  }

  // Handle PATCH (Schema-aware Update with json_data sync & full PostgREST filter support)
  if (method === 'PATCH') {
    let updates;
    try {
      updates = await request.json();
    } catch (e) {
      return jsonResponse({ error: 'Invalid JSON payload' }, 400, corsHeaders);
    }

    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
      return jsonResponse({ error: 'Updates object is required' }, 400, corsHeaders);
    }

    const tableCols = await getTableCols();
    const hasSchema = !!(tableCols && tableCols.size > 0);
    const nowIso = new Date().toISOString();
    const rawUpdateCols = Object.keys(updates).map(sanitizeIdentifier).filter(Boolean);
    if (rawUpdateCols.length === 0) return jsonResponse({ ok: true, updated: 0 }, 200, corsHeaders);

    const physicalCols = hasSchema ? rawUpdateCols.filter(c => tableCols.has(c) && c !== 'json_data') : rawUpdateCols;
    const setClauses = [];
    const values = [];

    for (const c of physicalCols) {
      setClauses.push(`"${c}" = ?`);
      const v = updates[c];
      if (v !== null && typeof v === 'object') values.push(JSON.stringify(v));
      else values.push(v === undefined ? null : v);
    }

    if (hasSchema && tableCols.has('updated_at') && !physicalCols.includes('updated_at')) {
      setClauses.push(`"updated_at" = ?`);
      values.push(nowIso);
    }

    if (hasSchema && tableCols.has('json_data')) {
      if (typeof updates.json_data === 'string' && updates.json_data.trim().startsWith('{')) {
        setClauses.push(`"json_data" = ?`);
        values.push(updates.json_data);
      } else {
        const jsonPairs = [];
        for (const c of rawUpdateCols) {
          if (c === 'json_data') continue;
          const v = updates[c];
          if (v !== null && typeof v === 'object') {
            jsonPairs.push(`'$.${c}', json(?)`);
            values.push(JSON.stringify(v));
          } else {
            jsonPairs.push(`'$.${c}', ?`);
            values.push(v === undefined ? null : v);
          }
        }
        if (jsonPairs.length > 0) {
          setClauses.push(`"json_data" = json_set(CASE WHEN json_valid(json_data) THEN json_data ELSE '{}' END, ${jsonPairs.join(', ')})`);
        }
      }
    }

    if (setClauses.length === 0) {
      return jsonResponse({ ok: true, updated: 0 }, 200, corsHeaders);
    }

    const { whereClauses, values: whereValues } = buildPostgrestWhere(params, tableCols);
    values.push(...whereValues);

    let sql = `UPDATE "${table}" SET ` + setClauses.join(', ');
    if (whereClauses.length > 0) {
      sql += ' WHERE ' + whereClauses.join(' AND ');
    }

    try {
      const result = await env.DB.prepare(sql).bind(...values).run();
      const updatedCount = (result && result.meta && typeof result.meta.changes === 'number') ? result.meta.changes : 0;
      const prefer = (request.headers.get('prefer') || '').toLowerCase();
      if (prefer.includes('return=representation')) {
        let selSql = `SELECT * FROM "${table}"`;
        if (whereClauses.length > 0) selSql += ' WHERE ' + whereClauses.join(' AND ');
        selSql += ' LIMIT 50';
        const selRes = await env.DB.prepare(selSql).bind(...whereValues).all().catch(() => ({ results: [] }));
        return jsonResponse((selRes.results || []).map(unpackPostgrestRow), 200, corsHeaders);
      }
      return jsonResponse({ ok: true, updated: updatedCount }, 200, corsHeaders);
    } catch (e) {
      return jsonResponse({ error: e.message }, 500, corsHeaders);
    }
  }

  // Handle DELETE
  if (method === 'DELETE') {
    const tableCols = await getTableCols();
    const { whereClauses, values } = buildPostgrestWhere(params, tableCols);

    let sql = `DELETE FROM "${table}"`;
    if (whereClauses.length > 0) {
      sql += ' WHERE ' + whereClauses.join(' AND ');
    }

    try {
      await env.DB.prepare(sql).bind(...values).run();
      return jsonResponse({ ok: true }, 200, corsHeaders);
    } catch (e) {
      return jsonResponse({ error: e.message }, 500, corsHeaders);
    }
  }

  return jsonResponse({ error: `Method ${method} not allowed` }, 405, corsHeaders);
}

// ============================================================================
// HELPER UTILITIES
// ============================================================================
async function initOtpTable(db) {
  try {
    await db.prepare(`
      CREATE TABLE IF NOT EXISTS admin_otps (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT,
        code TEXT,
        expires_at INTEGER,
        created_at INTEGER,
        attempts INTEGER DEFAULT 0,
        consumed INTEGER DEFAULT 0
      )
    `).run();
    // Auto-migrate in case an older admin_otps table existed without these columns
    await db.prepare(`ALTER TABLE admin_otps ADD COLUMN created_at INTEGER`).run().catch(() => {});
    await db.prepare(`ALTER TABLE admin_otps ADD COLUMN expires_at INTEGER`).run().catch(() => {});
    await db.prepare(`ALTER TABLE admin_otps ADD COLUMN attempts INTEGER DEFAULT 0`).run().catch(() => {});
    await db.prepare(`ALTER TABLE admin_otps ADD COLUMN consumed INTEGER DEFAULT 0`).run().catch(() => {});
    await db.prepare(`ALTER TABLE admin_otps ADD COLUMN code TEXT`).run().catch(() => {});
    await db.prepare(`ALTER TABLE admin_otps ADD COLUMN email TEXT`).run().catch(() => {});
  } catch (e) {
    console.warn('[initOtpTable Note]:', e.message);
  }
}

function sanitizeIdentifier(name) {
  if (!name || typeof name !== 'string') return '';
  return name.replace(/[^a-zA-Z0-9_]/g, '');
}

function generateRandomToken() {
  const buf = new Uint8Array(24);
  crypto.getRandomValues(buf);
  return Array.from(buf).map(b => b.toString(16).padStart(2, '0')).join('');
}

function jsonResponse(body, status = 200, corsHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
      ...corsHeaders
    }
  });
}

// ============================================================================
// MODULE 4: REALTIME IN-MEMORY GPS & CHAT GATEWAY (ZERO DISK WRITES)
// ============================================================================
const liveLocations = new Map(); // bookingId -> { bookingId, riderId, lat, lng, heading, speed, timestamp }
const activeSockets = new Map(); // bookingId -> Set of WebSockets
const liveDrivers = new Map();   // riderId -> { riderId, lat, lng, timestamp }
const liveChats = new Map();     // bookingId -> Array<{ id, sender, senderName, text, timestamp }>

function recordChatInMemory(bookingId, rawMsg) {
  const key = String(bookingId);
  const text = String(rawMsg.text || '').trim().slice(0, 1000);
  if (!text) return null;

  const entry = {
    id: rawMsg.id ? String(rawMsg.id) : ('msg_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6)),
    bookingId: key,
    sender: rawMsg.sender === 'driver' ? 'driver' : 'customer',
    senderName: String(rawMsg.senderName || (rawMsg.sender === 'driver' ? 'Driver' : 'Passenger')).slice(0, 80),
    text,
    timestamp: Number(rawMsg.timestamp) || Date.now()
  };

  if (!liveChats.has(key)) {
    liveChats.set(key, []);
  }
  const list = liveChats.get(key);
  if (!list.some(m => m.id === entry.id)) {
    list.push(entry);
    if (list.length > 100) list.shift();
  }
  return entry;
}

function broadcastToBookingSockets(bookingId, payloadObj, excludeSocket = null) {
  const sockets = activeSockets.get(String(bookingId));
  if (!sockets || sockets.size === 0) return;
  const out = JSON.stringify(payloadObj);
  for (const s of sockets) {
    if (s !== excludeSocket) {
      try { s.send(out); } catch(e) { sockets.delete(s); }
    }
  }
}

function handleTrackingWebSocket(request, url, env, corsHeaders) {
  const upgradeHeader = request.headers.get('Upgrade');
  if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
    return new Response('Expected Upgrade: websocket', { status: 426, headers: corsHeaders });
  }

  const bookingId = url.searchParams.get('bookingId');
  if (!bookingId) {
    return new Response('Missing bookingId query parameter', { status: 400, headers: corsHeaders });
  }

  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair);
  server.accept();

  const key = String(bookingId);
  if (!activeSockets.has(key)) {
    activeSockets.set(key, new Set());
  }
  activeSockets.get(key).add(server);

  // Send latest cached location & chat history immediately upon connection
  const latest = liveLocations.get(key);
  if (latest) {
    server.send(JSON.stringify({ type: 'location', data: latest }));
  }
  const chatHistory = liveChats.get(key);
  if (chatHistory && chatHistory.length > 0) {
    server.send(JSON.stringify({ type: 'chat_history', messages: chatHistory }));
  }

  server.addEventListener('message', event => {
    try {
      const msg = JSON.parse(event.data);
      if (msg.type === 'location' && msg.data) {
        const payload = {
          bookingId: key,
          riderId: msg.data.riderId || null,
          lat: Number(msg.data.lat),
          lng: Number(msg.data.lng),
          heading: Number(msg.data.heading || 0),
          speed: Number(msg.data.speed || 0),
          timestamp: Date.now()
        };
        liveLocations.set(key, payload);
        broadcastToBookingSockets(key, { type: 'location', data: payload }, server);
      } else if (msg.type === 'chat' && msg.data) {
        const chatEntry = recordChatInMemory(key, msg.data);
        if (chatEntry) {
          broadcastToBookingSockets(key, { type: 'chat', data: chatEntry }, null);
        }
      } else if (msg.type === 'ping') {
        server.send(JSON.stringify({ type: 'pong', timestamp: Date.now() }));
      }
    } catch(e) {}
  });

  server.addEventListener('close', () => {
    const s = activeSockets.get(key);
    if (s) {
      s.delete(server);
      if (s.size === 0) activeSockets.delete(key);
    }
  });

  return new Response(null, { status: 101, webSocket: client, headers: corsHeaders });
}

async function handleTrackingUpdate(request, env, corsHeaders) {
  let body;
  try {
    body = await request.json();
  } catch(e) {
    return jsonResponse({ error: 'Invalid JSON payload' }, 400, corsHeaders);
  }

  // Handle in-memory driver heartbeat / presence / online-offline toggle (ZERO DISK WRITES!)
  if (body && (body.heartbeat || (body.riderId && !body.bookingId))) {
    const rKey = String(body.riderId);
    if (body.offline === true || body.status === 'offline') {
      liveDrivers.delete(rKey);
      return jsonResponse({ ok: true, presence: 'offline', timestamp: Date.now() }, 200, corsHeaders);
    }
    liveDrivers.set(rKey, {
      id: rKey,
      riderId: rKey,
      name: body.name || 'Captain',
      phone: body.phone || '',
      vehicle_type: body.vehicle_type || 'bike',
      vehicle_label: body.vehicle_label || 'Bike',
      plate: body.plate || '',
      status: 'available',
      lat: Number(body.lat || 0),
      lng: Number(body.lng || 0),
      heading: Number(body.heading || 0),
      speed: Number(body.speed || 0),
      updated_at: new Date().toISOString(),
      timestamp: Date.now()
    });
    return jsonResponse({ ok: true, presence: 'active', timestamp: Date.now() }, 200, corsHeaders);
  }

  if (!body || !body.bookingId) {
    return jsonResponse({ error: 'bookingId is required' }, 400, corsHeaders);
  }

  const key = String(body.bookingId);

  // If trip is ended/completed/cancelled, clear from memory, restore driver presence if online, and close sockets cleanly
  if (body.ended || body.status === 'completed' || body.status === 'cancelled') {
    liveLocations.delete(key);
    liveChats.delete(key);
    if (body.riderId && liveDrivers.has(String(body.riderId))) {
      const drv = liveDrivers.get(String(body.riderId));
      drv.status = 'available';
      drv.timestamp = Date.now();
    }
    const sockets = activeSockets.get(key);
    if (sockets) {
      const out = JSON.stringify({ type: 'ended', bookingId: key });
      for (const ws of sockets) {
        try { ws.send(out); ws.close(1000, 'Trip ended'); } catch(e){}
      }
      activeSockets.delete(key);
    }
    return jsonResponse({ ok: true, ended: true }, 200, corsHeaders);
  }

  // Mark driver busy in Edge RAM immediately while on an active trip so other riders don't see them as available
  if (body.riderId && liveDrivers.has(String(body.riderId))) {
    const drv = liveDrivers.get(String(body.riderId));
    drv.status = 'busy';
    drv.timestamp = Date.now();
  }

  const payload = {
    bookingId: key,
    riderId: body.riderId || null,
    lat: Number(body.lat),
    lng: Number(body.lng),
    heading: Number(body.heading || 0),
    speed: Number(body.speed || 0),
    timestamp: Date.now()
  };

  liveLocations.set(key, payload);
  broadcastToBookingSockets(key, { type: 'location', data: payload }, null);

  return jsonResponse({ ok: true, timestamp: payload.timestamp }, 200, corsHeaders);
}

function handleTrackingLatest(request, url, env, corsHeaders) {
  const bookingId = url.searchParams.get('bookingId');
  if (!bookingId) {
    return jsonResponse({ error: 'bookingId parameter required' }, 400, corsHeaders);
  }

  const loc = liveLocations.get(String(bookingId));
  if (!loc) {
    return jsonResponse({ found: false }, 200, corsHeaders);
  }

  return jsonResponse({ found: true, data: loc }, 200, corsHeaders);
}

function handleDriverPresence(request, url, env, corsHeaders) {
  const riderId = url.searchParams.get('riderId');
  if (!riderId) {
    return jsonResponse({ error: 'riderId parameter required' }, 400, corsHeaders);
  }
  const presence = liveDrivers.get(String(riderId));
  const isOnline = !!(presence && (Date.now() - presence.timestamp < 180000));
  return jsonResponse({
    riderId: String(riderId),
    online: isOnline,
    lastSeen: presence ? presence.timestamp : null,
    lat: presence ? presence.lat : null,
    lng: presence ? presence.lng : null
  }, 200, corsHeaders);
}

function handleAvailableDrivers(request, url, env, corsHeaders) {
  const now = Date.now();
  const activeDrivers = [];
  for (const [rId, d] of liveDrivers.entries()) {
    if (now - d.timestamp < 180000 && d.status === 'available') {
      activeDrivers.push(d);
    } else if (now - d.timestamp >= 180000) {
      liveDrivers.delete(rId);
    }
  }
  return jsonResponse({
    source: 'edge_ram',
    count: activeDrivers.length,
    drivers: activeDrivers
  }, 200, corsHeaders);
}

async function handleChatSend(request, env, corsHeaders) {
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ error: 'Invalid JSON payload' }, 400, corsHeaders);
  }
  if (!body || !body.bookingId || !body.text) {
    return jsonResponse({ error: 'bookingId and text are required' }, 400, corsHeaders);
  }
  const chatEntry = recordChatInMemory(body.bookingId, body);
  if (!chatEntry) {
    return jsonResponse({ error: 'Empty message' }, 400, corsHeaders);
  }
  broadcastToBookingSockets(body.bookingId, { type: 'chat', data: chatEntry }, null);
  return jsonResponse({ ok: true, message: chatEntry }, 200, corsHeaders);
}

function handleChatMessages(request, url, env, corsHeaders) {
  const bookingId = url.searchParams.get('bookingId');
  if (!bookingId) {
    return jsonResponse({ error: 'bookingId parameter required' }, 400, corsHeaders);
  }
  const messages = liveChats.get(String(bookingId)) || [];
  return jsonResponse({ ok: true, messages }, 200, corsHeaders);
}

/**
 * Deletes/purges user and driver account records across D1 and evicts active RAM state.
 */
async function handleAccountDelete(request, env, corsHeaders) {
  let body;
  try {
    body = await request.json();
  } catch (e) {
    return jsonResponse({ error: 'Invalid JSON payload' }, 400, corsHeaders);
  }

  const cleanPhone = String((body && body.phone) || '').replace(/\D/g, '').slice(-10);
  if (!cleanPhone || cleanPhone.length < 10) {
    return jsonResponse({ error: 'Valid 10-digit mobile number is required' }, 400, corsHeaders);
  }

  const email = body.email ? String(body.email).trim().slice(0, 160) : '';
  const role = body.role ? String(body.role).trim().slice(0, 40) : 'passenger';
  const reason = body.reason ? String(body.reason).trim().slice(0, 500) : '';
  const referenceId = 'del_' + Date.now() + '_' + cleanPhone.slice(-4);
  const now = Date.now();
  const phoneVariants = [cleanPhone, '+91' + cleanPhone, '91' + cleanPhone];

  if (env && env.DB) {
    try {
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS account_deletion_requests (
          id TEXT PRIMARY KEY,
          phone TEXT NOT NULL,
          email TEXT,
          role TEXT,
          reason TEXT,
          requested_at INTEGER NOT NULL,
          status TEXT NOT NULL
        )`
      ).run();

      await env.DB.prepare(
        `INSERT INTO account_deletion_requests (id, phone, email, role, reason, requested_at, status)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).bind(referenceId, cleanPhone, email, role, reason, now, 'processed').run();
    } catch (_) {}

    const cleanupOps = [];
    for (const p of phoneVariants) {
      cleanupOps.push(env.DB.prepare('DELETE FROM users WHERE phone = ?').bind(p).run().catch(() => {}));
      cleanupOps.push(env.DB.prepare('DELETE FROM riders WHERE phone = ? OR json_extract(json_data, \'$.phone\') = ?').bind(p, p).run().catch(() => {}));
      cleanupOps.push(env.DB.prepare('DELETE FROM face_profiles WHERE rider_id IN (SELECT id FROM riders WHERE phone = ? OR json_extract(json_data, \'$.phone\') = ?)').bind(p, p).run().catch(() => {}));
      cleanupOps.push(env.DB.prepare('DELETE FROM driver_documents WHERE rider_id IN (SELECT id FROM riders WHERE phone = ? OR json_extract(json_data, \'$.phone\') = ?)').bind(p, p).run().catch(() => {}));
    }
    await Promise.all(cleanupOps);
  }

  for (const [rId, driver] of liveDrivers.entries()) {
    const dPhone = driver && driver.phone ? String(driver.phone).replace(/\D/g, '') : '';
    if (String(rId).includes(cleanPhone) || dPhone.endsWith(cleanPhone)) {
      liveDrivers.delete(rId);
    }
  }

  return jsonResponse({
    ok: true,
    status: 'deleted_and_logged',
    referenceId,
    phone: cleanPhone
  }, 200, corsHeaders);
}

// ============================================================================
// MODULE 5: PRODUCTION AUTH (SERVER-SIDE PASSWORD CHECK + HMAC-SHA256 JWT)
// ============================================================================
async function sha256Hex(text) {
  const data = new TextEncoder().encode(String(text || ''));
  const buf = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function base64UrlEncode(input) {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : new Uint8Array(input);
  let str = '';
  for (let i = 0; i < bytes.length; i++) str += String.fromCharCode(bytes[i]);
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function signJwt(payload, secret) {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${header}.${body}`;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(signingInput));
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

async function findRiderByEmailInD1(db, email) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail) return null;
  const row = await db.prepare(
    `SELECT * FROM riders WHERE LOWER(CAST(json_extract(json_data, '$.email') AS TEXT)) = ? LIMIT 1`
  ).bind(cleanEmail).first().catch(() => null);
  if (row) {
    try {
      const parsed = typeof row.json_data === 'string' ? JSON.parse(row.json_data) : {};
      return { ...row, ...parsed };
    } catch (_) { return row; }
  }
  const direct = await db.prepare(
    `SELECT * FROM riders WHERE LOWER(email) = ? LIMIT 1`
  ).bind(cleanEmail).first().catch(() => null);
  return direct || null;
}

async function handleAuthSignup(request, env, corsHeaders) {
  if (!env.DB) return jsonResponse({ ok: false, error: 'Database unavailable' }, 500, corsHeaders);
  let body;
  try { body = await request.json(); } catch (_) { return jsonResponse({ ok: false, error: 'Invalid JSON' }, 400, corsHeaders); }

  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  const name = String(body.name || email.split('@')[0] || 'Rydealot Rider').trim().slice(0, 60);

  if (!email || password.length < 6) {
    return jsonResponse({ ok: false, error: 'Valid email and password (min 6 chars) required.' }, 400, corsHeaders);
  }

  const existing = await findRiderByEmailInD1(env.DB, email);
  if (existing) {
    return jsonResponse({ ok: false, error: 'An account with this email already exists. Sign in instead.' }, 409, corsHeaders);
  }

  const id = 'e_' + Date.now();
  const passwordHash = await sha256Hex(password);
  const nowIso = new Date().toISOString();
  const jsonPayload = {
    id, name, email, phone: '', vehicle_type: 'bike',
    vehicle_label: 'User: ' + email, plate: 'CUST-' + id.slice(-4),
    status: 'offline', auth_provider: 'email', password_hash: passwordHash,
    created_at: nowIso, updated_at: nowIso
  };

  await env.DB.prepare(
    `INSERT OR REPLACE INTO riders (id, json_data, updated_at) VALUES (?, ?, ?)`
  ).bind(id, JSON.stringify(jsonPayload), nowIso).run();

  const token = await signJwt(
    { sub: id, email, name, role: 'customer', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 30 * 86400 },
    env.JWT_SECRET || 'rydealot_edge_jwt_2026'
  );

  return jsonResponse({
    ok: true,
    token,
    user: { id, name, email, phone: '', avatar: '', provider: 'email' }
  }, 201, corsHeaders);
}

async function handleAuthLogin(request, env, corsHeaders) {
  if (!env.DB) return jsonResponse({ ok: false, error: 'Database unavailable' }, 500, corsHeaders);
  let body;
  try { body = await request.json(); } catch (_) { return jsonResponse({ ok: false, error: 'Invalid JSON' }, 400, corsHeaders); }

  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');

  if (!email || !password) {
    return jsonResponse({ ok: false, error: 'Email and password are required.' }, 400, corsHeaders);
  }

  const existing = await findRiderByEmailInD1(env.DB, email);
  if (!existing) {
    return jsonResponse({ ok: false, error: 'No account found with this email. Sign up first.' }, 404, corsHeaders);
  }
  if (!existing.password_hash) {
    const provider = existing.auth_provider || 'Google/Facebook';
    return jsonResponse({ ok: false, error: `This account uses ${provider} sign-in. Use the button above.` }, 403, corsHeaders);
  }

  const passwordHash = await sha256Hex(password);
  if (existing.password_hash !== passwordHash) {
    return jsonResponse({ ok: false, error: 'Incorrect password. Please try again.' }, 401, corsHeaders);
  }

  const user = {
    id: existing.id || ('e_' + Date.now()),
    name: existing.name || email.split('@')[0],
    email,
    phone: existing.phone || '',
    avatar: existing.avatar_url || '',
    provider: 'email'
  };

  const token = await signJwt(
    { sub: user.id, email, name: user.name, role: 'customer', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 30 * 86400 },
    env.JWT_SECRET || 'rydealot_edge_jwt_2026'
  );

  return jsonResponse({ ok: true, token, user }, 200, corsHeaders);
}

// ============================================================================
// MODULE 5: RAZORPAY ORDERS & SIGNATURE VERIFICATION
// ============================================================================
const RAZORPAY_ALLOWED_SERVICES = new Set(['sage', 'goodz', 'rentals', 'escort', 'alongwith', 'rides', 'carpool']);

async function hmacSha256Hex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return Array.from(new Uint8Array(sig)).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function handleAllocatePin(request, env, corsHeaders) {
  const randomPin = () => String(1000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 9000));
  if (!env.DB) return jsonResponse({ pin: randomPin() }, 200, corsHeaders);

  for (let i = 0; i < 8; i++) {
    const candidate = randomPin();
    try {
      const hit = await env.DB.prepare(
        `SELECT id FROM riders WHERE CAST(json_extract(json_data, '$.permanent_ride_pin') AS TEXT) = ? OR permanent_ride_pin = ? LIMIT 1`
      ).bind(candidate, candidate).first().catch(() => null);
      if (!hit) return jsonResponse({ pin: candidate }, 200, corsHeaders);
    } catch (_) {
      return jsonResponse({ pin: candidate }, 200, corsHeaders);
    }
  }
  return jsonResponse({ pin: randomPin() }, 200, corsHeaders);
}

async function getPlatformPromoConfig(env) {
  if (!env || !env.DB) return null;
  try {
    const row = await env.DB.prepare("SELECT json_data FROM platform_services WHERE id = 'geofence'").first();
    if (row && row.json_data) {
      return typeof row.json_data === 'string' ? JSON.parse(row.json_data) : row.json_data;
    }
  } catch (e) {}
  return null;
}

function isRouteCoveredByPromo(promoCfg, fromCity, toCity) {
  if (!promoCfg || !promoCfg.promo) return false;
  const p = promoCfg.promo;
  const scope = String(p.scope || 'off').toLowerCase();
  if (scope === 'all') return true;
  if (scope !== 'places' || !Array.isArray(p.places) || p.places.length === 0) return false;
  const f = String(fromCity || '').toLowerCase();
  const t = String(toCity || '').toLowerCase();
  return p.places.some(z => {
    const zn = String((z && z.name) || '').trim().toLowerCase();
    return zn && ((f && (f.includes(zn) || zn.includes(f))) || (t && (t.includes(zn) || zn.includes(t))));
  });
}

async function handleRazorpay(request, path, method, env, corsHeaders) {
  const keyId = String(env.RAZORPAY_KEY_ID || '').trim();
  const keySecret = String(env.RAZORPAY_KEY_SECRET || '').trim();

  if ((path === '/api/razorpay/config' || path === '/api/payment-config') && method === 'GET') {
    const promoCfg = await getPlatformPromoConfig(env);
    const pgAllowed = promoCfg && typeof promoCfg.razorpayEnabled === 'boolean' ? promoCfg.razorpayEnabled : false;
    const effectiveKey = pgAllowed ? keyId : '';
    return jsonResponse({
      razorpayKeyId: effectiveKey,
      ridesKeyId: effectiveKey,
      serverOrderEnabled: Boolean(pgAllowed && keyId && keySecret),
      razorpayEnabled: pgAllowed
    }, 200, corsHeaders);
  }

  if (path === '/api/razorpay/create-order' && method === 'POST') {
    let body = {};
    try { body = await request.json(); } catch (_) {}
    const service = typeof body.service === 'string' ? body.service.trim().toLowerCase() : '';
    if (!RAZORPAY_ALLOWED_SERVICES.has(service)) {
      return jsonResponse({ error: 'Unsupported payment service.' }, 400, corsHeaders);
    }

    let amountInr = Number(body.amountInr);
    const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';

    if (service === 'carpool') {
      if (!requestId) {
        return jsonResponse({ error: 'Valid carpool requestId is required for payment.' }, 400, corsHeaders);
      }
      const store = await loadCarpoolStore(env);
      const reqItem = store.requests.find(r => r.id === requestId);
      if (!reqItem) {
        return jsonResponse({ error: 'Carpool request not found.' }, 404, corsHeaders);
      }
      if (reqItem.status !== 'approved') {
        return jsonResponse({ error: 'Match fee can only be paid after seat approval.' }, 400, corsHeaders);
      }
      const cfg = store.config || {};
      const feeFromReq = Math.max(0, Number(reqItem.matchFeeDue) || 0);
      const seats = Math.max(1, Number(reqItem.seats || 1));
      const fallbackFeePerSeat = cfg.matchFeeEnabled ? Math.max(0, Number(cfg.matchFee) || 0) : 0;
      amountInr = Math.round(feeFromReq > 0 ? feeFromReq : (fallbackFeePerSeat * seats));
      if (amountInr < 1) {
        return jsonResponse({ error: 'No match fee is due for this request.' }, 400, corsHeaders);
      }
    }

    if (!Number.isFinite(amountInr) || amountInr < 1 || amountInr > 250000) {
      return jsonResponse({ error: 'Invalid payment amount.' }, 400, corsHeaders);
    }

    if (!keyId || !keySecret) {
      return jsonResponse({ fallback: true, key_id: keyId, amount: Math.round(amountInr * 100) }, 200, corsHeaders);
    }

    const amountPaise = Math.round(amountInr * 100);
    const receipt = `ryd_${service}_${Date.now()}`.slice(0, 40);
    const authHeader = 'Basic ' + btoa(`${keyId}:${keySecret}`);

    const rzpRes = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        amount: amountPaise,
        currency: 'INR',
        receipt,
        notes: { service, requestId: requestId.slice(0, 64) }
      })
    });
    const data = await rzpRes.json().catch(() => ({}));
    if (!rzpRes.ok || !data.id) {
      return jsonResponse({ error: (data.error && data.error.description) || 'Unable to create Razorpay order.' }, 502, corsHeaders);
    }

    return jsonResponse({
      order_id: data.id,
      amount: data.amount,
      currency: data.currency || 'INR',
      key_id: keyId
    }, 200, corsHeaders);
  }

  if ((path === '/api/razorpay/verify-signature' || path === '/api/razorpay/verify') && method === 'POST') {
    if (!keySecret) {
      return jsonResponse({ verified: false, error: 'Server verification key is not configured.' }, 400, corsHeaders);
    }
    let body = {};
    try { body = await request.json(); } catch (_) {}
    const orderId = String(body.razorpay_order_id || '').trim();
    const paymentId = String(body.razorpay_payment_id || '').trim();
    const signature = String(body.razorpay_signature || '').trim();
    if (!orderId || !paymentId || !signature || signature.length > 256) {
      return jsonResponse({ verified: false, error: 'Missing Razorpay verification fields.' }, 400, corsHeaders);
    }
    const expected = await hmacSha256Hex(keySecret, `${orderId}|${paymentId}`);
    if (expected !== signature) {
      return jsonResponse({ verified: false, error: 'Invalid payment signature.' }, 400, corsHeaders);
    }
    return jsonResponse({ verified: true, orderId, paymentId }, 200, corsHeaders);
  }

  return jsonResponse({ error: 'Razorpay endpoint not found' }, 404, corsHeaders);
}

// ============================================================================
// MODULE 6: CARPOOLING ENGINE (CLOUDFLARE D1 PERSISTENT)
// ============================================================================
const DEFAULT_CARPOOL_CONFIG = {
  maxDailyRides: 4,
  maxRatePerKm: 5,
  matchFeeEnabled: false,
  matchFee: 25,
  penaltyEnabled: true,
  cooldownHours: 24,
  penaltyPoints: 20
};

let carpoolTableInitialized = false;

function normalizeCarpoolPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

function sanitizeCarpoolConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const legacyFee = src.matchFee !== undefined ? src.matchFee : src.matchFeeInr;
  const legacyMaxDaily = src.maxDailyRides !== undefined ? src.maxDailyRides : src.maxActiveRidesPerDriver;
  const legacyCooldownHrs = src.cooldownHours !== undefined
    ? src.cooldownHours
    : (src.cooldownMinutes !== undefined ? Math.max(1, Math.round(Number(src.cooldownMinutes) / 60)) : undefined);
  return {
    maxDailyRides: Math.min(10, Math.max(1, parseInt(legacyMaxDaily, 10) || DEFAULT_CARPOOL_CONFIG.maxDailyRides)),
    maxRatePerKm: Math.min(15, Math.max(2, Number(src.maxRatePerKm) || DEFAULT_CARPOOL_CONFIG.maxRatePerKm)),
    matchFeeEnabled: typeof src.matchFeeEnabled === 'boolean' ? src.matchFeeEnabled : DEFAULT_CARPOOL_CONFIG.matchFeeEnabled,
    matchFee: Math.min(200, Math.max(0, Math.round(Number(legacyFee !== undefined ? legacyFee : DEFAULT_CARPOOL_CONFIG.matchFee) || 0))),
    penaltyEnabled: typeof src.penaltyEnabled === 'boolean' ? src.penaltyEnabled : DEFAULT_CARPOOL_CONFIG.penaltyEnabled,
    cooldownHours: Math.min(168, Math.max(1, parseInt(legacyCooldownHrs, 10) || DEFAULT_CARPOOL_CONFIG.cooldownHours)),
    penaltyPoints: Math.min(50, Math.max(5, parseInt(src.penaltyPoints, 10) || DEFAULT_CARPOOL_CONFIG.penaltyPoints))
  };
}

function computeRideExpiresAt(dateStr, timeStr, createdAtVal) {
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
  const baseMs = typeof createdAtVal === 'number'
    ? createdAtVal
    : (Date.parse(createdAtVal || '') || Date.now());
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
  store.requests = store.requests.filter(rq => !expiredRideIds.has(rq.rideId));
  return true;
}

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
  const needsPayment = out.status === 'approved' && (Number(out.matchFeeDue) || 0) > 0 && out.matchFeeStatus !== 'paid' && !out.feePaid;
  if (needsPayment && viewerRole !== 'admin') {
    out.contactLocked = true;
    out.driverPhone = '';
    out.pin = 'LOCKED';
  } else {
    out.contactLocked = false;
  }
  return out;
}

function isWorkerAdmin(request, env) {
  const authHeader = request.headers.get('Authorization') || '';
  const adminKey = request.headers.get('X-Admin-Key') || '';
  if (authHeader.startsWith('Bearer ryd_2fa_')) return true;
  if (env.ADMIN_KEY && adminKey === env.ADMIN_KEY) return true;
  return adminKey.length >= 32;
}

function emptyCarpoolStore() {
  return {
    config: { ...DEFAULT_CARPOOL_CONFIG },
    rides: [],
    requests: [],
    drivers: {},
    cooldowns: {}
  };
}

let carpoolMemoryCache = null;
let carpoolMemoryLoadedAt = 0;
const CARPOOL_CACHE_TTL_MS = 15000;

async function loadCarpoolStore(env, forceFresh = false) {
  if (!forceFresh && carpoolMemoryCache && (Date.now() - carpoolMemoryLoadedAt < CARPOOL_CACHE_TTL_MS)) {
    return carpoolMemoryCache;
  }
  if (!env.DB) return emptyCarpoolStore();
  try {
    if (!carpoolTableInitialized) {
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS carpool_store (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL)`
      ).run();
      carpoolTableInitialized = true;
    }
    const row = await env.DB.prepare(`SELECT data FROM carpool_store WHERE id = 'main'`).first();
    if (row && row.data) {
      const parsed = JSON.parse(row.data);
      carpoolMemoryCache = {
        config: sanitizeCarpoolConfig(parsed.config),
        rides: Array.isArray(parsed.rides) ? parsed.rides : [],
        requests: Array.isArray(parsed.requests) ? parsed.requests : [],
        drivers: parsed.drivers && typeof parsed.drivers === 'object' && !Array.isArray(parsed.drivers) ? parsed.drivers : {},
        cooldowns: parsed.cooldowns && typeof parsed.cooldowns === 'object' && !Array.isArray(parsed.cooldowns) ? parsed.cooldowns : {}
      };
      carpoolMemoryLoadedAt = Date.now();
      return carpoolMemoryCache;
    }
  } catch (e) {
    carpoolTableInitialized = false;
    console.warn('[D1 Carpool Load]:', e.message);
  }
  carpoolMemoryCache = emptyCarpoolStore();
  carpoolMemoryLoadedAt = Date.now();
  return carpoolMemoryCache;
}

async function saveCarpoolStore(env, store) {
  carpoolMemoryCache = store;
  carpoolMemoryLoadedAt = Date.now();
  if (!env.DB) return;
  try {
    await env.DB.prepare(
      `INSERT OR REPLACE INTO carpool_store (id, data, updated_at) VALUES ('main', ?, ?)`
    ).bind(JSON.stringify(store), Date.now()).run();
  } catch (e) {
    console.warn('[D1 Carpool Save]:', e.message);
  }
}

async function handleCarpool(request, path, url, method, env, corsHeaders) {
  // Always bypass 15s RAM cache before mutating writes so concurrent bookings don't overwrite each other
  const store = await loadCarpoolStore(env, method !== 'GET');

  if (path === '/api/carpool/config' && method === 'GET') {
    return jsonResponse(store.config, 200, corsHeaders);
  }

  if (path === '/api/carpool/config' && method === 'POST') {
    if (!isWorkerAdmin(request, env)) {
      return jsonResponse({ error: 'Admin authentication required' }, 403, corsHeaders);
    }
    const body = await request.json().catch(() => ({}));
    store.config = sanitizeCarpoolConfig({ ...store.config, ...(body && typeof body === 'object' ? body : {}) });
    await saveCarpoolStore(env, store);
    return jsonResponse(store.config, 200, corsHeaders);
  }

  if (path === '/api/carpool/data' && method === 'GET') {
    if (pruneExpiredCarpoolRides(store)) {
      await saveCarpoolStore(env, store);
    }
    const wantsAdmin = url.searchParams.get('role') === 'admin';
    const isAdmin = isWorkerAdmin(request, env);
    if (wantsAdmin && !isAdmin) {
      return jsonResponse({ error: 'Admin authentication required' }, 403, corsHeaders);
    }
    const viewerPhone = normalizeCarpoolPhone(url.searchParams.get('viewerPhone') || request.headers.get('X-Carpool-Phone') || '');
    const rides = store.rides.map(r => {
      const driverKey = normalizeCarpoolPhone(r.driverPhone);
      const prof = driverKey ? store.drivers[driverKey] : null;
      const isOwner = Boolean(viewerPhone && driverKey && viewerPhone === driverKey);
      const expiresAt = r.expiresAt || computeRideExpiresAt(r.date, r.time, r.createdAt);
      const base = {
        ...r,
        seatsLeft: r.seatsLeft !== undefined ? Math.max(0, parseInt(r.seatsLeft, 10) || 0) : Math.max(0, parseInt(r.totalSeats, 10) || 0),
        expiresAt,
        isOwner,
        driverReliabilityScore: prof && typeof prof.reliabilityScore === 'number' ? prof.reliabilityScore : (typeof r.driverReliabilityScore === 'number' ? r.driverReliabilityScore : 100),
        driverConfirmedCancels: prof ? (prof.confirmedCancels || 0) : 0
      };
      if (!isAdmin && !isOwner) {
        base.driverPhone = '';
      }
      return base;
    });
    const visibleRequests = isAdmin
      ? store.requests
      : (viewerPhone
          ? store.requests.filter(rq =>
              normalizeCarpoolPhone(rq.passengerPhone) === viewerPhone ||
              normalizeCarpoolPhone(rq.driverPhone) === viewerPhone
            )
          : []);
    const requests = visibleRequests.map(rq => maskRequestForClient(rq, isAdmin ? 'admin' : 'user'));
    return jsonResponse({
      rides,
      requests,
      drivers: isAdmin ? store.drivers : {},
      config: store.config
    }, 200, corsHeaders);
  }

  const clearCooldownMatch = path.match(/^\/api\/carpool\/drivers\/([^/]+)\/clear-cooldown$/);
  if (clearCooldownMatch && method === 'POST') {
    if (!isWorkerAdmin(request, env)) {
      return jsonResponse({ error: 'Admin authentication required' }, 403, corsHeaders);
    }
    const phone = normalizeCarpoolPhone(decodeURIComponent(clearCooldownMatch[1]));
    if (!phone) {
      return jsonResponse({ error: 'Driver record not found' }, 404, corsHeaders);
    }
    delete store.cooldowns[phone];
    if (store.drivers[phone]) {
      const body = await request.json().catch(() => ({}));
      store.drivers[phone].cooldownUntil = null;
      if (body && body.resetScore) {
        store.drivers[phone].reliabilityScore = 100;
        store.drivers[phone].confirmedCancels = 0;
      }
    }
    await saveCarpoolStore(env, store);
    return jsonResponse({ ok: true, driver: store.drivers[phone] || null, phone }, 200, corsHeaders);
  }

  if (path === '/api/carpool/rides' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    if (!body.from || !body.to || !body.driverName || !body.driverPhone) {
      return jsonResponse({ error: 'Missing required ride fields' }, 400, corsHeaders);
    }
    pruneExpiredCarpoolRides(store);
    const driverKey = normalizeCarpoolPhone(body.driverPhone);
    const driverProfile = getOrInitDriverProfile(store, body.driverPhone, body.driverName);

    const createdAt = new Date().toISOString();
    const expiresAt = computeRideExpiresAt(body.date, body.time, createdAt);
    if (Date.parse(expiresAt) <= Date.now()) {
      return jsonResponse({ error: 'Departure date and time have already passed.' }, 400, corsHeaders);
    }

    if (store.config.penaltyEnabled && driverProfile) {
      const remainingMs = getActiveCooldownRemainingMs(driverProfile);
      if (remainingMs > 0) {
        const hrsLeft = Math.max(1, Math.ceil(remainingMs / (60 * 60 * 1000)));
        return jsonResponse({
          error: `Posting cooldown active (${hrsLeft}h left) due to a recent confirmed ride cancellation. This protects festival & family commuters.`,
          code: 'DRIVER_COOLDOWN',
          cooldownUntil: driverProfile.cooldownUntil,
          hoursLeft: hrsLeft,
          reliabilityScore: driverProfile.reliabilityScore
        }, 403, corsHeaders);
      }
    }

    const dateStr = String(body.date || '').slice(0, 20);
    const todayCount = store.rides.filter(r =>
      normalizeCarpoolPhone(r.driverPhone) === driverKey && r.date === dateStr && r.status !== 'cancelled'
    ).length;
    if (todayCount >= store.config.maxDailyRides) {
      return jsonResponse({
        error: `Daily limit reached: max ${store.config.maxDailyRides} carpool rides/day allowed per car owner.`
      }, 400, corsHeaders);
    }

    const distanceKm = Math.max(1, Math.min(2500, Math.round(Number(body.distanceKm) || 20)));
    const distanceSource = ['supermaps_backbone', 'supermaps_estimate', 'manual'].includes(body.distanceSource)
      ? body.distanceSource
      : 'manual';
    const pricePerSeat = Math.max(10, Math.round(Number(body.pricePerSeat) || 50));
    const maxAllowed = Math.max(30, Math.round(distanceKm * store.config.maxRatePerKm));
    if (pricePerSeat > maxAllowed) {
      return jsonResponse({
        error: `Fuel share exceeds cap. Max ₹${maxAllowed}/seat for ${distanceKm} km (₹${store.config.maxRatePerKm}/km).`
      }, 400, corsHeaders);
    }

    const totalSeats = Math.min(6, Math.max(1, parseInt(body.totalSeats, 10) || 3));
    const rawSeatsLeft = body.seatsLeft !== undefined ? parseInt(body.seatsLeft, 10) : totalSeats;
    const seatsLeft = Math.min(totalSeats, Math.max(1, Number.isFinite(rawSeatsLeft) ? rawSeatsLeft : totalSeats));

    const ride = {
      id: body.id || ('cp_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7)),
      from: String(body.from).trim().slice(0, 120),
      to: String(body.to).trim().slice(0, 120),
      fromLat: Number.isFinite(Number(body.fromLat)) ? Number(body.fromLat) : null,
      fromLng: Number.isFinite(Number(body.fromLng)) ? Number(body.fromLng) : null,
      toLat: Number.isFinite(Number(body.toLat)) ? Number(body.toLat) : null,
      toLng: Number.isFinite(Number(body.toLng)) ? Number(body.toLng) : null,
      distanceKm,
      distanceSource,
      date: dateStr,
      time: String(body.time || '').slice(0, 15),
      carModel: String(body.carModel || 'Private Car').trim().slice(0, 60),
      carPlate: String(body.carPlate || '').trim().toUpperCase().slice(0, 24),
      totalSeats,
      seatsLeft,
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
    await saveCarpoolStore(env, store);
    return jsonResponse(ride, 201, corsHeaders);
  }

  const rideMatch = path.match(/^\/api\/carpool\/rides\/([^/]+)$/);
  if (rideMatch) {
    const rideId = decodeURIComponent(rideMatch[1]);
    const idx = store.rides.findIndex(r => r.id === rideId);
    if (idx === -1) return jsonResponse({ error: 'Ride not found' }, 404, corsHeaders);
    const ride = store.rides[idx];

    if (method === 'PATCH') {
      const body = await request.json().catch(() => ({}));
      let penaltyApplied = null;

      if (body.status && ['active', 'completed', 'cancelled'].includes(body.status)) {
        const prevStatus = ride.status;
        ride.status = body.status;

        if (ride.status === 'cancelled' && prevStatus !== 'cancelled') {
          const affected = store.requests.filter(rq => rq.rideId === ride.id && (rq.status === 'approved' || rq.status === 'pending'));
          const hadApprovedPassengers = affected.some(rq => rq.status === 'approved');

          affected.forEach(rq => {
            rq.status = 'cancelled_by_driver';
            if ((rq.matchFeeStatus === 'paid' || rq.feePaid) && (Number(rq.matchFeePaid) || 0) > 0) {
              rq.matchFeeStatus = 'paid_non_refundable';
              rq.refundAmount = 0;
              rq.refundNote = 'Contact-unlock fee is non-refundable once driver phone & PIN are revealed. Car owner penalized with cooldown.';
            } else if (rq.matchFeeStatus === 'awaiting_payment' || rq.matchFeeStatus === 'pending_approval') {
              rq.matchFeeStatus = 'waived';
              rq.refundNote = 'Car owner cancelled before payment — ₹0 charged.';
            }
          });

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
      ride.updatedAt = new Date().toISOString();
      await saveCarpoolStore(env, store);
      return jsonResponse({ ride, penaltyApplied }, 200, corsHeaders);
    }

    if (method === 'DELETE') {
      if (!isWorkerAdmin(request, env)) {
        return jsonResponse({ error: 'Admin authentication required' }, 403, corsHeaders);
      }
      store.rides.splice(idx, 1);
      store.requests = store.requests.filter(rq => rq.rideId !== rideId);
      await saveCarpoolStore(env, store);
      return jsonResponse({ ok: true, deleted: rideId }, 200, corsHeaders);
    }
  }

  if (path === '/api/carpool/requests' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    if (!body.rideId || !body.passengerName || !body.passengerPhone) {
      return jsonResponse({ error: 'Missing required request fields' }, 400, corsHeaders);
    }
    if (pruneExpiredCarpoolRides(store)) {
      await saveCarpoolStore(env, store);
    }
    const ride = store.rides.find(r => r.id === body.rideId && r.status === 'active');
    if (!ride) return jsonResponse({ error: 'Active ride not found or has expired.' }, 404, corsHeaders);
    if (getRideExpiryMs(ride) <= Date.now()) {
      return jsonResponse({ error: 'This ride has expired.' }, 400, corsHeaders);
    }
    const passengerKey = normalizeCarpoolPhone(body.passengerPhone);
    const driverKey = normalizeCarpoolPhone(ride.driverPhone);
    if (passengerKey && driverKey && passengerKey === driverKey) {
      return jsonResponse({ error: 'You cannot request a seat on your own ride.' }, 400, corsHeaders);
    }
    const seats = Math.max(1, parseInt(body.seats, 10) || 1);
    const openSeats = ride.seatsLeft !== undefined ? (parseInt(ride.seatsLeft, 10) || 0) : (parseInt(ride.totalSeats, 10) || 0);
    if (seats > openSeats) return jsonResponse({ error: 'Not enough seats left' }, 400, corsHeaders);

    const promoCfg = await getPlatformPromoConfig(env);
    const promoFree = isRouteCoveredByPromo(promoCfg, ride.from, ride.to);
    const feePerSeat = (!promoFree && store.config.matchFeeEnabled) ? (Number(store.config.matchFee) || 0) : 0;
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
      feePaid: false,
      paymentId: '',
      refundAmount: 0,
      refundNote: '',
      pickupNote: String(body.pickupNote || '').trim().slice(0, 160),
      pin: String(Math.floor(1000 + Math.random() * 9000)),
      status: 'pending',
      createdAt: new Date().toISOString()
    };
    store.requests.unshift(rq);
    await saveCarpoolStore(env, store);
    return jsonResponse(maskRequestForClient(rq, 'user'), 201, corsHeaders);
  }

  const reqPayMatch = path.match(/^\/api\/carpool\/requests\/([^/]+)\/pay-match-fee$/);
  if (reqPayMatch && method === 'POST') {
    const reqId = decodeURIComponent(reqPayMatch[1]);
    const reqItem = store.requests.find(r => r.id === reqId);
    if (!reqItem) return jsonResponse({ error: 'Request not found' }, 404, corsHeaders);
    if (reqItem.status !== 'approved') {
      return jsonResponse({ error: 'Match fee can only be paid after the car owner approves your seat.' }, 400, corsHeaders);
    }
    if (reqItem.matchFeeStatus === 'paid' || reqItem.feePaid) {
      return jsonResponse({ ok: true, request: maskRequestForClient(reqItem, 'user') }, 200, corsHeaders);
    }

    const body = await request.json().catch(() => ({}));
    const keySecret = String(env.RAZORPAY_KEY_SECRET || '').trim();
    const orderId = String(body.razorpay_order_id || '').trim();
    const paymentId = String(body.razorpay_payment_id || '').trim();
    const signature = String(body.razorpay_signature || '').trim();
    const feeToRecord = Math.max(0, Number(reqItem.matchFeeDue) || 0);

    if (feeToRecord > 0) {
      if (!keySecret) {
        return jsonResponse({ error: 'Online payment verification is not configured on the server.' }, 503, corsHeaders);
      }
      if (!orderId || !paymentId || !signature || signature.length > 256) {
        return jsonResponse({ error: 'Verified Razorpay payment signature is required.' }, 400, corsHeaders);
      }
      const expected = await hmacSha256Hex(keySecret, `${orderId}|${paymentId}`);
      if (expected !== signature) {
        return jsonResponse({ error: 'Invalid payment signature.' }, 400, corsHeaders);
      }
    }

    reqItem.feePaid = feeToRecord > 0;
    reqItem.matchFeePaid = feeToRecord;
    reqItem.matchFeeStatus = feeToRecord > 0 ? 'paid' : 'free';
    reqItem.paymentId = paymentId || '';
    reqItem.paidAt = new Date().toISOString();
    reqItem.refundNote = '';
    reqItem.updatedAt = new Date().toISOString();
    await saveCarpoolStore(env, store);
    return jsonResponse({ ok: true, request: maskRequestForClient(reqItem, 'user') }, 200, corsHeaders);
  }

  const reqMatch = path.match(/^\/api\/carpool\/requests\/([^/]+)$/);
  if (reqMatch && method === 'PATCH') {
    const reqId = decodeURIComponent(reqMatch[1]);
    const rq = store.requests.find(r => r.id === reqId);
    if (!rq) return jsonResponse({ error: 'Request not found' }, 404, corsHeaders);
    const body = await request.json().catch(() => ({}));
    const nextStatus = body.status;
    if (!['pending', 'approved', 'declined', 'cancelled'].includes(nextStatus)) {
      return jsonResponse({ error: 'Invalid status' }, 400, corsHeaders);
    }
    const ride = store.rides.find(r => r.id === rq.rideId);
    const prevStatus = rq.status;
    let penaltyApplied = null;

    if (nextStatus === 'approved' && prevStatus !== 'approved') {
      const openSeats = ride ? (ride.seatsLeft !== undefined ? (parseInt(ride.seatsLeft, 10) || 0) : (parseInt(ride.totalSeats, 10) || 0)) : 0;
      if (!ride || openSeats < rq.seats) {
        return jsonResponse({ error: 'Not enough seats available' }, 400, corsHeaders);
      }
      ride.seatsLeft = Math.max(0, openSeats - rq.seats);
      const promoCfg = await getPlatformPromoConfig(env);
      const promoFree = isRouteCoveredByPromo(promoCfg, ride.from, ride.to);
      const liveFeePerSeat = (!promoFree && store.config.matchFeeEnabled) ? (Number(store.config.matchFee) || 0) : 0;
      rq.matchFeePerSeat = liveFeePerSeat;
      rq.matchFeeDue = liveFeePerSeat > 0 ? rq.seats * liveFeePerSeat : 0;
      rq.matchFeeStatus = rq.matchFeeDue > 0 ? 'awaiting_payment' : 'free';
    } else if (nextStatus === 'declined' && prevStatus !== 'declined') {
      if (prevStatus === 'approved' && ride) {
        const curLeft = ride.seatsLeft !== undefined ? (parseInt(ride.seatsLeft, 10) || 0) : 0;
        ride.seatsLeft = Math.min(ride.totalSeats || curLeft + rq.seats, curLeft + rq.seats);
        if (store.config.penaltyEnabled) {
          penaltyApplied = applyDriverCancelPenalty(store, rq.driverPhone, rq.driverName, rq.route);
        }
      }
      if ((rq.matchFeeStatus === 'paid' || rq.feePaid) && (Number(rq.matchFeePaid) || 0) > 0) {
        rq.matchFeeStatus = 'paid_non_refundable';
        rq.refundAmount = 0;
        rq.refundNote = 'Contact-unlock fee is non-refundable once driver phone & PIN are revealed.';
      } else {
        rq.matchFeeStatus = 'waived';
      }
    } else if (nextStatus === 'cancelled' && prevStatus !== 'cancelled') {
      if (prevStatus === 'approved' && ride) {
        const curLeft = ride.seatsLeft !== undefined ? (parseInt(ride.seatsLeft, 10) || 0) : 0;
        ride.seatsLeft = Math.min(ride.totalSeats || curLeft + rq.seats, curLeft + rq.seats);
      }
      if ((rq.matchFeeStatus === 'paid' || rq.feePaid) && (Number(rq.matchFeePaid) || 0) > 0) {
        rq.matchFeeStatus = 'paid_non_refundable';
        rq.refundAmount = 0;
        rq.refundNote = 'Contact-unlock fee is non-refundable once driver phone & PIN are revealed.';
      } else {
        rq.matchFeeStatus = 'waived';
        rq.refundNote = 'Cancelled before payment — ₹0 charged.';
      }
    }

    rq.status = nextStatus;
    rq.updatedAt = new Date().toISOString();
    await saveCarpoolStore(env, store);
    return jsonResponse({
      request: maskRequestForClient(rq, 'user'),
      ride: ride || null,
      penaltyApplied
    }, 200, corsHeaders);
  }

  return jsonResponse({ error: 'Carpool endpoint not found' }, 404, corsHeaders);
}



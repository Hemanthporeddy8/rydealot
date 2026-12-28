// =========================================================================
// RYDEALOT SUPERMAPS — ON-DEVICE CITY PACK ENGINE & INDEXEDDB TTL VAULT
// Primary: OPFS (Origin Private File System) • Fallback: IndexedDB
// Zero-Server Vector Tiles, Instant Local Search & Spatial-Grid Reverse Geo
// =========================================================================
(function (window) {
  'use strict';

  const PACKS_DB_NAME = 'supermaps_packs_db';
  const PACKS_DB_VER = 1;
  const VAULT_DB_NAME = 'supermaps_vault_db';
  const VAULT_DB_VER = 1;
  const OPFS_DIR_NAME = 'supermaps-packs';
  const MAX_CACHED_CITIES = 5; // Last 2 + Active + Next 2 ahead on route (LRU)

  const TTL_MS = {
    geocode: 30 * 24 * 60 * 60 * 1000, // 30 days (~100m grid reverse-geocode)
    search: 14 * 24 * 60 * 60 * 1000,  // 14 days (place search queries)
    routes: 7 * 24 * 60 * 60 * 1000    // 7 days (computed routes)
  };

  let _packsDbPromise = null;
  let _vaultDbPromise = null;
  let _manifest = null;
  let _activeCityId = null;
  const _downloadPromises = new Map(); // cityId -> Promise<boolean>

  // In-memory hydrated state for downloaded cities / grid cells
  const _loadedArchives = new Map(); // cityId -> { archive, meta, version }
  const _loadedPlaces = new Map();   // cityId -> { places, grid, bbox, cityName }
  const _loadedRouteBufs = new Map();// cityId -> ArrayBuffer
  const _loadedMetas = new Map();    // cityId -> meta (includes grid packs where pmtiles is null)
  let _townsIndex = null;            // { places, cityName } (all-India 210k towns/villages/stations)
  let _townsPromise = null;
  let _backbonePromise = null;
  let _overviewPromise = null;
  const _workerReadyPromises = new Map(); // cityId -> { promise, resolve }

  // ── 1. INDEXEDDB HELPERS ────────────────────────────────────────────────
  function openPacksDb() {
    if (_packsDbPromise) return _packsDbPromise;
    _packsDbPromise = new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) return reject(new Error('No IndexedDB'));
      const req = indexedDB.open(PACKS_DB_NAME, PACKS_DB_VER);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('meta')) {
          db.createObjectStore('meta', { keyPath: 'cityId' });
        }
        if (!db.objectStoreNames.contains('blobs')) {
          db.createObjectStore('blobs', { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return _packsDbPromise;
  }

  function openVaultDb() {
    if (_vaultDbPromise) return _vaultDbPromise;
    _vaultDbPromise = new Promise((resolve, reject) => {
      if (!('indexedDB' in window)) return reject(new Error('No IndexedDB'));
      const req = indexedDB.open(VAULT_DB_NAME, VAULT_DB_VER);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        ['geocode', 'search', 'routes'].forEach((store) => {
          if (!db.objectStoreNames.contains(store)) {
            const os = db.createObjectStore(store, { keyPath: 'key' });
            os.createIndex('ts', 'ts', { unique: false });
          }
        });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return _vaultDbPromise;
  }

  function idbOp(dbPromise, storeName, mode, fn) {
    return dbPromise.then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, mode);
          const store = tx.objectStore(storeName);
          const req = fn(store);
          if (!req) {
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
            return;
          }
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        })
    );
  }

  // ── 2. TTL VAULT (Reverse Geocode / Search / Routes) ────────────────────
  async function vaultGet(storeName, key) {
    try {
      const ttl = TTL_MS[storeName] || TTL_MS.routes;
      const rec = await idbOp(openVaultDb(), storeName, 'readonly', (s) => s.get(key));
      if (!rec || !rec.ts) return null;
      if (Date.now() - rec.ts > ttl) {
        idbOp(openVaultDb(), storeName, 'readwrite', (s) => s.delete(key)).catch(() => {});
        return null;
      }
      return rec.data;
    } catch (e) {
      return null;
    }
  }

  async function vaultSet(storeName, key, data) {
    try {
      await idbOp(openVaultDb(), storeName, 'readwrite', (s) =>
        s.put({ key, ts: Date.now(), data })
      );
    } catch (e) {}
  }

  async function purgeExpiredVaultEntries() {
    try {
      const db = await openVaultDb();
      const now = Date.now();
      for (const storeName of ['geocode', 'search', 'routes']) {
        const ttl = TTL_MS[storeName];
        await new Promise((resolve) => {
          const tx = db.transaction(storeName, 'readwrite');
          const store = tx.objectStore(storeName);
          const idx = store.index('ts');
          const range = IDBKeyRange.upperBound(now - ttl);
          const cursorReq = idx.openCursor(range);
          cursorReq.onsuccess = (ev) => {
            const cursor = ev.target.result;
            if (cursor) {
              cursor.delete();
              cursor.continue();
            }
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
        });
      }
    } catch (e) {}
  }

  // ── 3. OPFS + INDEXEDDB BINARY FILE STORAGE ─────────────────────────────
  let _opfsSupported = null;
  async function getOpfsDir() {
    if (_opfsSupported === false) return null;
    try {
      if (!navigator.storage || typeof navigator.storage.getDirectory !== 'function') {
        _opfsSupported = false;
        return null;
      }
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle(OPFS_DIR_NAME, { create: true });
      // Verify createWritable exists (Safari/WebView compatibility probe)
      if (typeof FileSystemFileHandle !== 'undefined' && !FileSystemFileHandle.prototype.createWritable) {
        _opfsSupported = false;
        return null;
      }
      _opfsSupported = true;
      return dir;
    } catch (e) {
      _opfsSupported = false;
      return null;
    }
  }

  async function writePackBlob(filename, arrayBuffer) {
    const dir = await getOpfsDir();
    if (dir) {
      try {
        const fh = await dir.getFileHandle(filename, { create: true });
        const writable = await fh.createWritable();
        await writable.write(arrayBuffer);
        await writable.close();
        return 'opfs';
      } catch (e) {
        console.warn('[CityPack] OPFS write failed, falling back to IndexedDB:', e);
      }
    }
    await idbOp(openPacksDb(), 'blobs', 'readwrite', (s) =>
      s.put({ key: filename, data: arrayBuffer, ts: Date.now() })
    );
    return 'idb';
  }

  async function readPackBuffer(filename) {
    const dir = await getOpfsDir();
    if (dir) {
      try {
        const fh = await dir.getFileHandle(filename);
        const file = await fh.getFile();
        return await file.arrayBuffer();
      } catch (e) {}
    }
    try {
      const rec = await idbOp(openPacksDb(), 'blobs', 'readonly', (s) => s.get(filename));
      return rec ? rec.data : null;
    } catch (e) {
      return null;
    }
  }

  async function getOpfsFileHandle(filename) {
    const dir = await getOpfsDir();
    if (!dir) return null;
    try {
      return await dir.getFileHandle(filename);
    } catch (e) {
      return null;
    }
  }

  async function deletePackBlob(filename) {
    const dir = await getOpfsDir();
    if (dir) {
      try {
        await dir.removeEntry(filename);
      } catch (e) {}
    }
    try {
      await idbOp(openPacksDb(), 'blobs', 'readwrite', (s) => s.delete(filename));
    } catch (e) {}
  }

  async function maybeGunzip(arrayBuffer) {
    if (!arrayBuffer || arrayBuffer.byteLength < 2) return arrayBuffer;
    const u8 = new Uint8Array(arrayBuffer);
    if (u8[0] === 0x1f && u8[1] === 0x8b && 'DecompressionStream' in window) {
      const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream('gzip'));
      return await new Response(stream).arrayBuffer();
    }
    return arrayBuffer;
  }

  // ── 4. MANIFEST, BBOX MATCHING & LRU EVICTION ───────────────────────────
  function pointInBbox(lng, lat, bbox) {
    if (!Array.isArray(bbox) || bbox.length !== 4) return false;
    return lng >= bbox[0] && lng <= bbox[2] && lat >= bbox[1] && lat <= bbox[3];
  }

  function tileCenterLngLat(z, x, y) {
    const n = Math.pow(2, z);
    const lng = ((x + 0.5) / n) * 360 - 180;
    const latRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 0.5)) / n)));
    const lat = (latRad * 180) / Math.PI;
    return [lng, lat];
  }

  function isSafeMirrorUrl(url) {
    if (typeof url !== 'string' || !url.trim()) return false;
    const trimmed = url.trim();
    if (/^(javascript|data|vbscript|file):/i.test(trimmed)) return false;
    if (/^https?:\/\//i.test(trimmed)) return true;
    return !trimmed.startsWith('//');
  }

  function getConfiguredR2BaseUrl() {
    try {
      const winUrl = (typeof window !== 'undefined' && typeof window.SUPERMAPS_R2_BASE_URL === 'string')
        ? window.SUPERMAPS_R2_BASE_URL.trim()
        : '';
      const manifestUrl = (_manifest && typeof _manifest.r2BaseUrl === 'string')
        ? _manifest.r2BaseUrl.trim()
        : '';
      const lsUrl = (typeof localStorage !== 'undefined' && localStorage.getItem('supermaps_r2_base_url')) || '';
      const raw = (winUrl || manifestUrl || lsUrl || '').trim().replace(/\/+$/, '');
      if (raw && /^https:\/\//i.test(raw)) return raw;
    } catch (e) {}
    return '';
  }

  function deriveR2PackUrl(sourceUrl) {
    const r2Base = getConfiguredR2BaseUrl();
    if (!r2Base || typeof sourceUrl !== 'string') return null;
    const m = sourceUrl.match(/\/packs\/(.+)$/i);
    if (m && m[1]) {
      return `${r2Base}/packs/${m[1]}`;
    }
    return null;
  }

  function resolveMirrorUrls(mirrorList, fallbackPath, prefix) {
    const out = [];
    const seen = new Set();
    const candidates = [];
    if (Array.isArray(mirrorList)) candidates.push(...mirrorList);
    else if (typeof mirrorList === 'string') candidates.push(mirrorList);
    if (Array.isArray(fallbackPath)) candidates.push(...fallbackPath);
    else if (typeof fallbackPath === 'string') candidates.push(fallbackPath);

    // If a Cloudflare R2 custom domain is configured, always try R2 FIRST (0 Worker reqs, $0 egress)
    // and keep Hugging Face / local mirrors right behind it as automatic failover.
    const r2First = [];
    for (const raw of candidates) {
      if (!isSafeMirrorUrl(raw)) continue;
      const trimmed = raw.trim();
      const full = /^https?:\/\//i.test(trimmed) || trimmed.startsWith('/') ? trimmed : prefix + trimmed;
      const r2Url = deriveR2PackUrl(full);
      if (r2Url && !seen.has(r2Url)) {
        seen.add(r2Url);
        r2First.push(r2Url);
      }
    }
    out.push(...r2First);

    for (const raw of candidates) {
      if (!isSafeMirrorUrl(raw)) continue;
      const trimmed = raw.trim();
      const full = /^https?:\/\//i.test(trimmed) || trimmed.startsWith('/') ? trimmed : prefix + trimmed;
      if (!seen.has(full)) {
        seen.add(full);
        out.push(full);
      }
    }
    return out;
  }

  async function fetchWithMirrors(urls, validateFn, timeoutMs = 12000) {
    let lastErr = null;
    for (const url of urls) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(url, { signal: controller.signal, cache: 'default' });
        clearTimeout(timer);
        if (!res || !res.ok) {
          lastErr = new Error(`HTTP ${res ? res.status : 0} from ${url}`);
          continue;
        }
        const buf = await res.arrayBuffer();
        if (!buf || buf.byteLength === 0) {
          lastErr = new Error(`Empty response from ${url}`);
          continue;
        }
        const validated = validateFn ? await validateFn(buf) : buf;
        if (!validated) {
          lastErr = new Error(`Corrupt payload from ${url}`);
          continue;
        }
        return { data: validated, url };
      } catch (e) {
        clearTimeout(timer);
        lastErr = e;
      }
    }
    throw lastErr || new Error('All pack mirrors failed');
  }

  async function fetchPartedWithMirrors(partMirrorLists, validateFn, timeoutMs = 45000, prefix = './') {
    if (!Array.isArray(partMirrorLists) || partMirrorLists.length === 0) {
      throw new Error('No parted mirrors');
    }
    const partBuffers = [];
    let totalLen = 0;
    for (let i = 0; i < partMirrorLists.length; i++) {
      const urls = resolveMirrorUrls(partMirrorLists[i], null, prefix);
      if (urls.length === 0) throw new Error(`Missing mirrors for part ${i}`);
      const partOut = await fetchWithMirrors(urls, null, timeoutMs);
      partBuffers.push(new Uint8Array(partOut.data));
      totalLen += partOut.data.byteLength;
    }
    const combined = new Uint8Array(totalLen);
    let offset = 0;
    for (const part of partBuffers) {
      combined.set(part, offset);
      offset += part.byteLength;
    }
    const validated = validateFn ? await validateFn(combined.buffer) : combined.buffer;
    if (!validated) throw new Error('Corrupt parted payload');
    return { data: validated, url: 'parted' };
  }

  async function validatePmtilesBuffer(buf) {
    if (!buf || buf.byteLength < 127) return null;
    const u8 = new Uint8Array(buf, 0, 8);
    const magic = String.fromCharCode(u8[0], u8[1], u8[2], u8[3], u8[4], u8[5], u8[6]);
    if (magic !== 'PMTiles' || u8[7] !== 3) return null;
    return buf;
  }

  async function validatePlacesBuffer(buf) {
    try {
      const rawBuf = await maybeGunzip(buf);
      const text = new TextDecoder().decode(rawBuf);
      const parsed = JSON.parse(text);
      if (!parsed || !Array.isArray(parsed.places)) return null;
      return rawBuf;
    } catch (e) {
      return null;
    }
  }

  async function validateRouteBuffer(buf) {
    try {
      const rawBuf = await maybeGunzip(buf);
      if (!rawBuf || rawBuf.byteLength < 36) return null;
      const u8 = new Uint8Array(rawBuf, 0, 4);
      const magic = String.fromCharCode(u8[0], u8[1], u8[2], u8[3]);
      if (magic !== 'SMRT') return null;
      return rawBuf;
    } catch (e) {
      return null;
    }
  }

  async function loadManifest() {
    if (_manifest) return _manifest;
    const localUrl = window.location.pathname.includes('/supermaps')
      ? './packs/cities-manifest.json'
      : '/supermaps/packs/cities-manifest.json';

    const cachedRaw = (() => {
      try { return localStorage.getItem('supermaps_cities_manifest'); } catch (e) { return null; }
    })();
    const cachedObj = (() => {
      try { return cachedRaw ? JSON.parse(cachedRaw) : null; } catch (e) { return null; }
    })();

    const mirrorCandidates = [];
    if (Array.isArray(window.SUPERMAPS_MANIFEST_URLS)) {
      mirrorCandidates.push(...window.SUPERMAPS_MANIFEST_URLS);
    }
    if (cachedObj && Array.isArray(cachedObj.manifestMirrors)) {
      mirrorCandidates.push(...cachedObj.manifestMirrors);
    }
    mirrorCandidates.push(localUrl);

    const uniqueMirrors = [];
    const seen = new Set();
    for (const u of mirrorCandidates) {
      if (!isSafeMirrorUrl(u)) continue;
      if (!seen.has(u)) {
        seen.add(u);
        uniqueMirrors.push(u);
      }
    }

    for (const url of uniqueMirrors) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const res = await fetch(url, { cache: 'no-cache', signal: controller.signal });
        clearTimeout(timer);
        if (!res.ok) continue;
        const parsed = await res.json();
        if (parsed && Array.isArray(parsed.cities)) {
          _manifest = parsed;
          try {
            localStorage.setItem('supermaps_cities_manifest', JSON.stringify(_manifest));
          } catch (e) {}
          return _manifest;
        }
      } catch (e) {
        clearTimeout(timer);
      }
    }

    if (cachedObj && Array.isArray(cachedObj.cities)) {
      _manifest = cachedObj;
    }
    return _manifest;
  }

  function findCityForCoord(lng, lat) {
    if (!_manifest || !Array.isArray(_manifest.cities)) return null;
    for (const c of _manifest.cities) {
      if (pointInBbox(lng, lat, c.bbox)) return c;
    }
    return null;
  }

  function findAllCitiesForCoord(lng, lat) {
    if (!_manifest || !Array.isArray(_manifest.cities)) return [];
    return _manifest.cities.filter(c => pointInBbox(lng, lat, c.bbox));
  }

  function computeOverlapBridgeCoord(sBbox, dBbox, startCoord, destCoord) {
    if (!Array.isArray(sBbox) || !Array.isArray(dBbox)) return null;
    const minLng = Math.max(sBbox[0], dBbox[0]);
    const maxLng = Math.min(sBbox[2], dBbox[2]);
    const minLat = Math.max(sBbox[1], dBbox[1]);
    const maxLat = Math.min(sBbox[3], dBbox[3]);
    // Allow touching 2x2 grid edges (up to ~0.008 deg gap) or overlapping boxes
    if (minLng > maxLng + 0.008 || minLat > maxLat + 0.008) return null;
    const midLng = (startCoord[0] + destCoord[0]) / 2;
    const midLat = (startCoord[1] + destCoord[1]) / 2;
    const clamp = (v, lo, hi) => Math.max(Math.min(lo, hi), Math.min(Math.max(lo, hi), v));
    const cMinLng = Math.min(minLng, maxLng);
    const cMaxLng = Math.max(minLng, maxLng);
    const cMinLat = Math.min(minLat, maxLat);
    const cMaxLat = Math.max(minLat, maxLat);
    // Pick center-biased overlap point aligned with start->dest line
    const tLat = (cMinLat + cMaxLat) / 2;
    const spanLat = destCoord[1] - startCoord[1];
    let projLng = midLng;
    if (Math.abs(spanLat) > 1e-5) {
      const t = Math.max(0, Math.min(1, (tLat - startCoord[1]) / spanLat));
      projLng = startCoord[0] + t * (destCoord[0] - startCoord[0]);
    }
    return [clamp(projLng, cMinLng, cMaxLng), clamp(midLat, cMinLat, cMaxLat)];
  }

  async function getAllCachedMeta() {
    try {
      return await idbOp(openPacksDb(), 'meta', 'readonly', (s) => s.getAll());
    } catch (e) {
      return [];
    }
  }

  async function enforceLruEviction(keepCityId) {
    const list = await getAllCachedMeta();
    if (!Array.isArray(list) || list.length <= MAX_CACHED_CITIES) return;
    // Sort oldest lastUsedAt first
    list.sort((a, b) => (a.lastUsedAt || 0) - (b.lastUsedAt || 0));
    let toRemove = list.length - MAX_CACHED_CITIES;
    for (const item of list) {
      if (toRemove <= 0) break;
      if (item.cityId === keepCityId) continue;
      await evictCity(item);
      toRemove--;
    }
  }

  async function evictCity(meta) {
    if (!meta) return;
    const files = (meta.filenames || []).filter(Boolean);
    for (const fn of files) {
      await deletePackBlob(fn);
    }
    _loadedArchives.delete(meta.cityId);
    _loadedPlaces.delete(meta.cityId);
    _loadedRouteBufs.delete(meta.cityId);
    _loadedMetas.delete(meta.cityId);
    await idbOp(openPacksDb(), 'meta', 'readwrite', (s) => s.delete(meta.cityId)).catch(() => {});
    console.log(`[CityPack LRU] Evicted old city pack: ${meta.cityId}`);
  }

  async function hydrateCityFromStorage(meta) {
    if (!meta || !meta.cityId) return false;
    const cityId = meta.cityId;
    _loadedMetas.set(cityId, meta);
    if ((_loadedArchives.has(cityId) || !meta.filenames?.[0]) && _loadedPlaces.has(cityId) && _loadedRouteBufs.has(cityId)) {
      return true;
    }

    const [pmName, plName, rtName] = meta.filenames || [];

    // 1. Hydrate PMTiles Archive (streaming slice from OPFS handle or IDB ArrayBuffer)
    if (pmName && typeof pmtiles !== 'undefined' && !_loadedArchives.has(cityId)) {
      const fh = await getOpfsFileHandle(pmName);
      let source = null;
      if (fh) {
        source = {
          getKey: () => `opfs://${pmName}`,
          getBytes: async (offset, length) => {
            const file = await fh.getFile();
            const buf = await file.slice(offset, offset + length).arrayBuffer();
            return { data: buf };
          }
        };
      } else {
        const memBuf = await readPackBuffer(pmName);
        if (memBuf) {
          source = {
            getKey: () => `idb://${pmName}`,
            getBytes: async (offset, length) => ({
              data: memBuf.slice(offset, offset + length)
            })
          };
        }
      }
      if (source) {
        _loadedArchives.set(cityId, {
          archive: new pmtiles.PMTiles(source),
          meta
        });
      }
    }

    // 2. Hydrate Places + Reverse Grid
    if (plName && !_loadedPlaces.has(cityId)) {
      const buf = await readPackBuffer(plName);
      if (buf) {
        try {
          const rawBuf = await maybeGunzip(buf);
          const json = JSON.parse(new TextDecoder().decode(rawBuf));
          if (json && Array.isArray(json.places)) {
            _loadedPlaces.set(cityId, json);
          }
        } catch (e) {}
      }
    }

    // 3. Hydrate Route Binary Buffer
    if (rtName && !_loadedRouteBufs.has(cityId)) {
      const buf = await readPackBuffer(rtName);
      if (buf) {
        const rawBuf = await maybeGunzip(buf);
        _loadedRouteBufs.set(cityId, rawBuf);
        notifyWorkerGraphLoaded(cityId, rawBuf);
      }
    }

    // Refresh LRU timestamp
    meta.lastUsedAt = Date.now();
    idbOp(openPacksDb(), 'meta', 'readwrite', (s) => s.put(meta)).catch(() => {});
    return _loadedArchives.has(cityId) || _loadedRouteBufs.has(cityId);
  }

  async function downloadCityPack(city, targetCoord = null) {
    if (!city || !city.id) return false;
    if (_downloadPromises.has(city.id)) {
      return await _downloadPromises.get(city.id);
    }
    const prefix = window.location.pathname.includes('/supermaps') ? './' : '/supermaps/';
    const runPromise = (async () => {
    try {
      // Pick matching subdivided visual shard (for oversized cities split into <24 MiB tiles)
      let activeVisualShard = null;
      if (Array.isArray(city.visualShards) && city.visualShards.length > 0) {
        const [cx, cy] = Array.isArray(targetCoord) ? targetCoord : (city.center || [0, 0]);
        activeVisualShard = city.visualShards.find(s => pointInBbox(cx, cy, s.bbox)) || city.visualShards[0];
      }

      // Check if this exact version is already cached (and covers the requested visual shard)
      const existing = await idbOp(openPacksDb(), 'meta', 'readonly', (s) => s.get(city.id)).catch(() => null);
      const shardMatches = !activeVisualShard || (existing && existing.visualShardId === activeVisualShard.id);
      if (existing && existing.version === city.version && shardMatches) {
        const ok = await hydrateCityFromStorage(existing);
        if (ok) {
          _activeCityId = city.id;
          return true;
        }
      }

      // Evict older version or previous visual shard blobs if upgrading
      if (existing && (existing.version !== city.version || !shardMatches)) {
        await evictCity(existing);
      }

      const pmRawMirrors = activeVisualShard ? activeVisualShard.mirrors : (city.mirrors && city.mirrors.pmtiles);
      const pmRawFallback = activeVisualShard ? null : (city.files && city.files.pmtiles);
      const pmMirrors = resolveMirrorUrls(pmRawMirrors, pmRawFallback, prefix);
      const plMirrors = resolveMirrorUrls(city.mirrors && city.mirrors.places, city.files && city.files.places, prefix);
      const rtMirrors = resolveMirrorUrls(city.mirrors && city.mirrors.route, city.files && city.files.route, prefix);
      const rtParts = city.parts && Array.isArray(city.parts.route) && city.parts.route.length > 0 ? city.parts.route : null;

      if (plMirrors.length === 0 || (rtMirrors.length === 0 && !rtParts)) {
        return false;
      }

      console.log(`[CityPack] Downloading ${city.name} v${city.version} (${pmMirrors.length > 0 ? 'full pack' : 'places+route grid pack'})...`);
      const tasks = [
        pmMirrors.length > 0 ? fetchWithMirrors(pmMirrors, validatePmtilesBuffer, 25000).catch(() => null) : Promise.resolve(null),
        fetchWithMirrors(plMirrors, validatePlacesBuffer, 20000),
        rtParts
          ? fetchPartedWithMirrors(rtParts, validateRouteBuffer, 45000, prefix).catch(() =>
              rtMirrors.length > 0 ? fetchWithMirrors(rtMirrors, validateRouteBuffer, 45000) : Promise.reject(new Error('Route download failed'))
            )
          : fetchWithMirrors(rtMirrors, validateRouteBuffer, 45000)
      ];
      const [pmOut, plOut, rtOut] = await Promise.all(tasks);

      const pmFilename = pmOut ? `${city.id}${activeVisualShard ? '_' + activeVisualShard.id : ''}-v${city.version}.pmtiles` : null;
      const plFilename = `${city.id}-places-v${city.version}.json`;
      const rtFilename = `${city.id}-route-v${city.version}.bin`;

      const storageMode = pmOut
        ? await writePackBlob(pmFilename, pmOut.data)
        : await writePackBlob(rtFilename, rtOut.data);
      await writePackBlob(plFilename, plOut.data);
      if (pmOut) {
        await writePackBlob(rtFilename, rtOut.data);
      }

      const meta = {
        cityId: city.id,
        name: city.name,
        version: city.version,
        bbox: city.bbox,
        center: city.center,
        maxZoom: city.maxZoom || 14,
        visualShardId: activeVisualShard ? activeVisualShard.id : null,
        storageMode,
        filenames: [pmFilename, plFilename, rtFilename],
        lastUsedAt: Date.now()
      };

      await idbOp(openPacksDb(), 'meta', 'readwrite', (s) => s.put(meta));
      await enforceLruEviction(city.id);
      await hydrateCityFromStorage(meta);
      _activeCityId = city.id;

      console.log(`[CityPack] ✅ ${city.name} ready on-device via ${storageMode.toUpperCase()} (${pmOut ? 'tiles+places+route' : 'places+route, tiles via HF india.pmtiles'})`);
      window.dispatchEvent(new CustomEvent('supermaps:citypackready', { detail: { cityId: city.id, name: city.name, storageMode } }));
      return true;
    } catch (e) {
      console.warn('[CityPack] Download failed across all mirrors:', e);
      return false;
    } finally {
      _downloadPromises.delete(city.id);
    }
    })();
    _downloadPromises.set(city.id, runPromise);
    return await runPromise;
  }

  // All-India towns/villages/stations/airports search index (~2.98 MB gz, 210k places)
  async function ensureTownsIndex(manifest) {
    if (_townsIndex) return true;
    if (_townsPromise) return _townsPromise;
    _townsPromise = (async () => {
      try {
        const m = manifest || (await loadManifest());
        if (!m || !m.townsIndex) return false;
        const ti = m.townsIndex;
        const prefix = window.location.pathname.includes('/supermaps') ? './' : '/supermaps/';
        const filename = `india-towns-v${ti.version || 1}.json`;
        let rawBuf = await readPackBuffer(filename);
        if (rawBuf) {
          const valid = await validatePlacesBuffer(rawBuf);
          if (valid) {
            const json = JSON.parse(new TextDecoder().decode(valid));
            _townsIndex = json;
            console.log(`[CityPack] ✅ India towns index hydrated from cache (${json.places.length} places)`);
            return true;
          }
        }
        const mirrors = resolveMirrorUrls(ti.mirrors && ti.mirrors.places, ti.files && ti.files.places, prefix);
        if (mirrors.length === 0) return false;
        const out = await fetchWithMirrors(mirrors, validatePlacesBuffer, 25000);
        await writePackBlob(filename, out.data);
        const json = JSON.parse(new TextDecoder().decode(out.data));
        _townsIndex = json;
        console.log(`[CityPack] ✅ India towns index downloaded (${json.places.length} places)`);
        return true;
      } catch (e) {
        console.warn('[CityPack] Towns index load failed:', e.message);
        return false;
      } finally {
        _townsPromise = null;
      }
    })();
    return _townsPromise;
  }

  // Lazy India Highway Backbone loader (motorway + trunk across India, ~36.9 MB gz)
  async function ensureBackboneGraph(manifest) {
    if (_loadedRouteBufs.has('india-backbone')) return true;
    if (_backbonePromise) return _backbonePromise;
    _backbonePromise = (async () => {
      try {
        const m = manifest || (await loadManifest());
        if (!m || !m.backbone) return false;
        const bb = m.backbone;
        const prefix = window.location.pathname.includes('/supermaps') ? './' : '/supermaps/';
        const rtFilename = `india-backbone-v${bb.version || 1}.bin`;
        const cached = await readPackBuffer(rtFilename);
        if (cached) {
          const valid = await validateRouteBuffer(cached);
          if (valid) {
            _loadedRouteBufs.set('india-backbone', valid);
            notifyWorkerGraphLoaded('india-backbone', valid);
            return true;
          }
        }
        const mirrors = resolveMirrorUrls(bb.mirrors && bb.mirrors.route, bb.files && bb.files.route, prefix);
        const bbParts = bb.parts && Array.isArray(bb.parts.route) && bb.parts.route.length > 0 ? bb.parts.route : null;
        if (mirrors.length === 0 && !bbParts) return false;
        console.log('[CityPack] Downloading India Highway Backbone graph...');
        const out = bbParts
          ? await fetchPartedWithMirrors(bbParts, validateRouteBuffer, 60000, prefix).catch(() =>
              mirrors.length > 0 ? fetchWithMirrors(mirrors, validateRouteBuffer, 60000) : Promise.reject(new Error('Backbone failed'))
            )
          : await fetchWithMirrors(mirrors, validateRouteBuffer, 60000);
        await writePackBlob(rtFilename, out.data);
        _loadedRouteBufs.set('india-backbone', out.data);
        notifyWorkerGraphLoaded('india-backbone', out.data);
        console.log('[CityPack] ✅ India Highway Backbone graph ready on-device');
        return true;
      } catch (e) {
        console.warn('[CityPack] Backbone graph failed:', e.message);
        return false;
      } finally {
        _backbonePromise = null;
      }
    })();
    return _backbonePromise;
  }

  // All-India Overview PMTiles loader (z0..z7 under 24 MiB on Cloudflare Pages)
  async function ensureOverviewPack(manifest) {
    if (_loadedArchives.has('india-overview')) return true;
    if (_overviewPromise) return _overviewPromise;
    _overviewPromise = (async () => {
      try {
        const m = manifest || (await loadManifest());
        if (!m || !m.overview || typeof pmtiles === 'undefined') return false;
        const ov = m.overview;
        const prefix = window.location.pathname.includes('/supermaps') ? './' : '/supermaps/';
        const ovName = `india-overview-v${ov.version || 1}.pmtiles`;
        let buf = await readPackBuffer(ovName);
        if (!buf) {
          const mirrors = resolveMirrorUrls(ov.mirrors && ov.mirrors.pmtiles, ov.files && ov.files.pmtiles, prefix);
          if (mirrors.length === 0) return false;
          const out = await fetchWithMirrors(mirrors, validatePmtilesBuffer, 30000);
          buf = out.data;
          await writePackBlob(ovName, buf);
        }
        const fh = await getOpfsFileHandle(ovName);
        const source = fh
          ? {
              getKey: () => `opfs://${ovName}`,
              getBytes: async (offset, length) => {
                const file = await fh.getFile();
                return { data: await file.slice(offset, offset + length).arrayBuffer() };
              }
            }
          : {
              getKey: () => `idb://${ovName}`,
              getBytes: async (offset, length) => ({ data: buf.slice(offset, offset + length) })
            };
        _loadedArchives.set('india-overview', {
          archive: new pmtiles.PMTiles(source),
          meta: { cityId: 'india-overview', bbox: ov.bbox || [68, 6, 98, 36], maxZoom: ov.maxZoom || 7 }
        });
        console.log('[CityPack] ✅ All-India overview tiles ready on-device');
        window.dispatchEvent(new CustomEvent('supermaps:overviewready'));
        return true;
      } catch (e) {
        return false;
      } finally {
        _overviewPromise = null;
      }
    })();
    return _overviewPromise;
  }

  // ── 5. LOCAL VECTOR TILE LOOKUP (ZERO-SERVER) ───────────────────────────
  async function getLocalVectorTile(z, x, y) {
    if (_hydratePromise) {
      try { await Promise.race([_hydratePromise, new Promise((r) => setTimeout(r, 800))]); } catch (e) {}
    }
    if (_loadedArchives.size === 0) return null;
    const [lng, lat] = tileCenterLngLat(z, x, y);

    // Prefer detailed city/grid archives first, then fall back to all-India overview
    const ordered = [];
    let overviewItem = null;
    for (const [cityId, item] of _loadedArchives.entries()) {
      if (cityId === 'india-overview') overviewItem = item;
      else ordered.push(item);
    }
    if (overviewItem) ordered.push(overviewItem);

    for (const item of ordered) {
      const meta = item.meta;
      if (z > (meta.maxZoom || 14)) continue;
      if (z >= 6 && meta.cityId !== 'india-overview' && !pointInBbox(lng, lat, meta.bbox)) continue;
      try {
        const res = await item.archive.getZxy(z, x, y);
        if (res && res.data && res.data.byteLength > 0) {
          return res.data;
        }
      } catch (e) {}
    }
    return null;
  }

  function isGenericAreaLabel(label) {
    const s = String(label || '').trim();
    if (!s) return true;
    return /^(india(\s+grid)?(\s*\([^)]+\))?|in_\d+_\d+|india\s+\d+°[ns]\s+\d+°[ew])$/i.test(s);
  }

  function compassDirection8(fromLat, fromLng, toLat, toLng) {
    const dLat = toLat - fromLat;
    const dLng = (toLng - fromLng) * Math.cos((fromLat * Math.PI) / 180);
    const deg = ((Math.atan2(dLng, dLat) * 180) / Math.PI + 360) % 360;
    const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
    return dirs[Math.round(deg / 45) % 8];
  }

  // ── 6. ON-DEVICE PLACE SEARCH & ~100m GRID REVERSE GEOCODE ──────────────
  function searchLocalCityPlaces(query, biasCoord, limit = 8) {
    if (!query || (_loadedPlaces.size === 0 && !_townsIndex)) return [];
    const tokens = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return [];

    const matches = [];
    const seen = new Set();

    function scanList(places, cityName, scoreBonus, sourceTag, maxScanMatches) {
      let found = 0;
      const cleanCityName = isGenericAreaLabel(cityName) ? '' : cityName;
      for (let i = 0; i < places.length; i++) {
        const p = places[i];
        const nameLower = p.n.toLowerCase();
        const rawArea = isGenericAreaLabel(p.a) ? '' : String(p.a || '').trim();
        if (!nameLower.includes(tokens[0]) && !rawArea.toLowerCase().includes(tokens[0])) continue;
        const hay = `${nameLower} ${rawArea.toLowerCase()} ${cleanCityName.toLowerCase()} ${(p.t || '').toLowerCase()}`;
        let allMatch = true;
        let anchorCache = null;
        for (let t = 0; t < tokens.length; t++) {
          if (!hay.includes(tokens[t])) {
            if (t > 0 && nameLower.includes(tokens[0]) && _townsIndex) {
              if (anchorCache === null) anchorCache = getNearestAnchorLabel(p.lat, p.lng, p.n).toLowerCase();
              if (anchorCache.includes(tokens[t])) continue;
            }
            allMatch = false;
            break;
          }
        }
        if (!allMatch) continue;
        const dedup = `${nameLower}|${p.lat.toFixed(2)}|${p.lng.toFixed(2)}`;
        if (seen.has(dedup)) continue;
        seen.add(dedup);

        const tl = (p.t || '').toLowerCase();
        let score = (nameLower === query.toLowerCase().trim() ? 140 : (nameLower.startsWith(tokens[0]) ? 100 : (nameLower.includes(tokens[0]) ? 60 : 30))) + scoreBonus;
        if (tl === 'city') score += 35;
        else if (tl === 'town' || tl === 'municipality') score += 28;
        else if (tl === 'suburb' || tl === 'neighbourhood' || tl === 'quarter') score += 20;
        else if (tl === 'village' || tl === 'hamlet') score += 10;
        else if (tl === 'station' || tl === 'aerodrome' || tl === 'halt' || tl === 'bus_stop') score -= 18;
        if (biasCoord && Array.isArray(biasCoord)) {
          const distKm = approxKm(biasCoord[1], biasCoord[0], p.lat, p.lng);
          score -= Math.min(85, distKm * 0.65);
        }

        const displayParts = [p.n, rawArea, cleanCityName].filter((v, idx, arr) => v && arr.indexOf(v) === idx);
        matches.push({
          lat: p.lat,
          lon: p.lng,
          display_name: displayParts.join(', '),
          type: p.t || 'place',
          _source: sourceTag,
          _score: score,
          _hasRealArea: Boolean(rawArea || cleanCityName)
        });
        found++;
        if (maxScanMatches && found >= maxScanMatches) break;
      }
    }

    // 1. Active downloaded city/grid packs (highest priority: street-level POIs)
    for (const pack of _loadedPlaces.values()) {
      scanList(pack.places, pack.cityName, 12, 'citypack', 0);
    }
    // 2. All-India 210k towns/villages/stations/airports index (score all matches before slicing so major cities aren't cut off)
    if (_townsIndex && Array.isArray(_townsIndex.places)) {
      scanList(_townsIndex.places, 'India', 0, 'india-towns', 0);
    }

    matches.sort((a, b) => b._score - a._score);
    const top = matches.slice(0, limit);
    // Always enrich results lacking a real city/district name (including India Grid entries!) with nearest real town & city
    if (_townsIndex && Array.isArray(_townsIndex.places)) {
      for (let i = 0; i < top.length; i++) {
        const m = top[i];
        const parts = String(m.display_name || '').split(',').map(s => s.trim()).filter(Boolean);
        const rawName = parts[0] || '';
        const hasRealArea = m._hasRealArea && parts.length >= 2 && !isGenericAreaLabel(parts[1]);
        if (!hasRealArea) {
          const anchor = getNearestAnchorLabel(m.lat, m.lon, rawName);
          if (anchor) {
            m.display_name = `${rawName}, ${anchor}`;
            m._near = anchor;
          }
        }
      }
    }
    return top;
  }

  let _cityAnchors = null;
  let _townAnchors = null;
  let _anchorsForIndex = null;

  function ensureMajorAnchors() {
    if (!_townsIndex || !Array.isArray(_townsIndex.places)) return;
    if (_anchorsForIndex === _townsIndex && _cityAnchors) return;
    _cityAnchors = [];
    _townAnchors = [];
    const places = _townsIndex.places;
    for (let i = 0; i < places.length; i++) {
      const p = places[i];
      const tl = (p.t || '').toLowerCase();
      if (tl === 'city') _cityAnchors.push(p);
      else if (tl === 'town') _townAnchors.push(p);
    }
    _anchorsForIndex = _townsIndex;
  }

  function approxKm(lat1, lng1, lat2, lng2) {
    const R = 6371;
    const toRad = d => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function getNearestAnchorLabel(lat, lng, excludeName) {
    ensureMajorAnchors();
    if (!_cityAnchors || !_cityAnchors.length || !Number.isFinite(lat) || !Number.isFinite(lng)) return '';
    const excl = String(excludeName || '').toLowerCase().trim();
    const cosLat = Math.cos((lat * Math.PI) / 180);

    let bestCity = null;
    let bestCitySq = Infinity;
    for (let i = 0; i < _cityAnchors.length; i++) {
      const c = _cityAnchors[i];
      if (c.n.toLowerCase() === excl) continue;
      const dy = c.lat - lat;
      const dx = (c.lng - lng) * cosLat;
      const dSq = dx * dx + dy * dy;
      if (dSq < bestCitySq) {
        bestCitySq = dSq;
        bestCity = c;
      }
    }
    const cityKm = bestCity ? Math.round(approxKm(lat, lng, bestCity.lat, bestCity.lng)) : Infinity;

    let bestTown = null;
    let bestTownSq = Infinity;
    if (_townAnchors && _townAnchors.length && cityKm > 12) {
      for (let i = 0; i < _townAnchors.length; i++) {
        const t = _townAnchors[i];
        if (t.n.toLowerCase() === excl) continue;
        const dy = t.lat - lat;
        const dx = (t.lng - lng) * cosLat;
        const dSq = dx * dx + dy * dy;
        if (dSq < bestTownSq) {
          bestTownSq = dSq;
          bestTown = t;
        }
      }
    }
    const townKm = bestTown ? Math.round(approxKm(lat, lng, bestTown.lat, bestTown.lng)) : Infinity;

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

  function findNearestLocalPlace(lng, lat, maxDistDeg = 0.15) {
    let best = null;
    let bestSq = maxDistDeg * maxDistDeg;
    const scan = (places, suffix) => {
      for (let i = 0; i < places.length; i++) {
        const p = places[i];
        const dx = p.lng - lng;
        const dy = p.lat - lat;
        const dSq = dx * dx + dy * dy;
        if (dSq < bestSq) {
          bestSq = dSq;
          const area = isGenericAreaLabel(p.a) ? (isGenericAreaLabel(suffix) ? '' : suffix) : p.a;
          const anchor = !area && _townsIndex ? getNearestAnchorLabel(p.lat, p.lng, p.n) : '';
          best = [p.n, area || anchor].filter(Boolean).join(', ');
        }
      }
    };
    for (const pack of _loadedPlaces.values()) {
      if (pointInBbox(lng, lat, pack.bbox)) {
        scan(pack.places, pack.cityName);
      }
    }
    if (!best && _townsIndex && Array.isArray(_townsIndex.places)) {
      scan(_townsIndex.places, 'India');
    }
    return best;
  }

  async function reverseGeocodeLocalFirst(lng, lat) {
    const gridKey = `${lat.toFixed(3)},${lng.toFixed(3)}`; // ~110m grid cell

    // 1. Check downloaded city/grid pack spatial grid
    for (const pack of _loadedPlaces.values()) {
      if (pointInBbox(lng, lat, pack.bbox) && pack.grid && pack.grid[gridKey]) {
        return pack.grid[gridKey];
      }
    }

    // 2. Check IndexedDB 30-day TTL Reverse-Geocode Vault
    const cached = await vaultGet('geocode', gridKey);
    if (cached) return cached;

    // 3. Nearest place from active pack or all-India towns index (zero external OSM call)
    const nearest = findNearestLocalPlace(lng, lat, 0.15);
    if (nearest) {
      await vaultSet('geocode', gridKey, nearest);
      return nearest;
    }

    return null;
  }

  async function cacheReverseGeocode(lng, lat, label) {
    if (!label) return;
    const gridKey = `${lat.toFixed(3)},${lng.toFixed(3)}`;
    await vaultSet('geocode', gridKey, label);
  }

  // ── 7. WEB WORKER ROUTING BRIDGE ────────────────────────────────────────
  let _worker = null;
  let _reqSeq = 1;
  let _activeHazards = [];
  const _pendingWorkerCalls = new Map();
  const _workerLoadedCities = new Set();

  function setActiveHazards(list) {
    _activeHazards = Array.isArray(list) ? list : [];
    if (_worker) {
      try {
        _worker.postMessage({ type: 'SET_HAZARDS', hazards: _activeHazards });
      } catch (e) {}
    }
  }

  function getRoutingWorker() {
    if (_worker) return _worker;
    if (typeof Worker === 'undefined') return null;
    const workerPath = window.location.pathname.includes('/supermaps') ? './routing-worker.js' : '/supermaps/routing-worker.js';
    try {
      _worker = new Worker(workerPath);
      _worker.onmessage = (ev) => {
        const msg = ev.data || {};
        if (msg.type === 'GRAPH_LOADED' && msg.cityId) {
          _workerLoadedCities.add(msg.cityId);
          if (_workerReadyPromises.has(msg.cityId)) {
            _workerReadyPromises.get(msg.cityId).resolve(true);
            _workerReadyPromises.delete(msg.cityId);
          }
          return;
        }
        if (msg.type === 'GRAPH_ERROR' && msg.cityId) {
          if (_workerReadyPromises.has(msg.cityId)) {
            _workerReadyPromises.get(msg.cityId).resolve(false);
            _workerReadyPromises.delete(msg.cityId);
          }
          return;
        }
        if (msg.id && _pendingWorkerCalls.has(msg.id)) {
          const { resolve } = _pendingWorkerCalls.get(msg.id);
          _pendingWorkerCalls.delete(msg.id);
          resolve(msg);
        }
      };
      _worker.onerror = (err) => {
        console.warn('[RoutingWorker Error]', err.message);
      };
      // Transfer any already-hydrated buffers & active road hazards
      for (const [cityId, buf] of _loadedRouteBufs.entries()) {
        notifyWorkerGraphLoaded(cityId, buf);
      }
      if (_activeHazards.length > 0) {
        try { _worker.postMessage({ type: 'SET_HAZARDS', hazards: _activeHazards }); } catch (e) {}
      }
      return _worker;
    } catch (e) {
      return null;
    }
  }

  function notifyWorkerGraphLoaded(cityId, arrayBuffer) {
    const w = getRoutingWorker();
    if (!w || !arrayBuffer || arrayBuffer.byteLength < 36) return;
    if (!_workerReadyPromises.has(cityId) && !_workerLoadedCities.has(cityId)) {
      let resFn;
      const promise = new Promise((r) => { resFn = r; });
      _workerReadyPromises.set(cityId, { promise, resolve: resFn });
    }
    try {
      const copy = arrayBuffer.slice(0);
      w.postMessage({ type: 'LOAD_GRAPH', cityId, buffer: copy }, [copy]);
    } catch (e) {
      if (_workerReadyPromises.has(cityId)) {
        _workerReadyPromises.get(cityId).resolve(false);
        _workerReadyPromises.delete(cityId);
      }
    }
  }

  async function waitForWorkerGraph(cityId, timeoutMs = 12000) {
    if (_workerLoadedCities.has(cityId)) return true;
    if (!_workerReadyPromises.has(cityId)) {
      if (_loadedRouteBufs.has(cityId)) {
        notifyWorkerGraphLoaded(cityId, _loadedRouteBufs.get(cityId));
      } else {
        return false;
      }
    }
    const entry = _workerReadyPromises.get(cityId);
    if (!entry) return _workerLoadedCities.has(cityId);
    return await Promise.race([
      entry.promise,
      new Promise((r) => setTimeout(() => r(_workerLoadedCities.has(cityId)), timeoutMs))
    ]);
  }

  async function runSingleGraphRoute(targetCityId, startCoord, destCoord, profile) {
    const w = getRoutingWorker();
    if (!w) {
      return { fallbackRequired: true, reason: 'no_worker' };
    }

    const ready = await waitForWorkerGraph(targetCityId, targetCityId === 'india-backbone' ? 30000 : 12000);
    if (!ready) {
      return { fallbackRequired: true, reason: 'graph_load_timeout' };
    }

    return await new Promise((resolve) => {
      const id = _reqSeq++;
      const timer = setTimeout(() => {
        if (_pendingWorkerCalls.has(id)) {
          _pendingWorkerCalls.delete(id);
          resolve({ fallbackRequired: true, reason: 'worker_timeout' });
        }
      }, targetCityId === 'india-backbone' ? 25000 : 9000);

      _pendingWorkerCalls.set(id, {
        resolve: (res) => {
          clearTimeout(timer);
          if (res && !res.fallbackRequired && res.routes && res.routes[0] && res.routes[0].geometry && Array.isArray(res.routes[0].geometry.coordinates)) {
            prefetchNextCorridorPacks(res.routes[0].geometry.coordinates, 2).catch(() => {});
          }
          resolve(res);
        }
      });

      w.postMessage({
        type: 'ROUTE',
        id,
        cityId: targetCityId,
        start: startCoord,
        dest: destCoord,
        profile: profile || 'car'
      });
    });
  }

  function approxMetersBetween(a, b) {
    if (!a || !b) return 0;
    const R = 6371000;
    const toRad = d => (d * Math.PI) / 180;
    const dLat = toRad(b[1] - a[1]);
    const dLng = toRad(b[0] - a[0]);
    const x = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
  }

  function stitchRouteSegments(segments, startCoord, destCoord) {
    const coords = [];
    const steps = [];
    let totalDist = 0;
    let totalDur = 0;

    for (let s = 0; s < segments.length; s++) {
      const seg = segments[s];
      if (!seg || !seg.geometry || !Array.isArray(seg.geometry.coordinates)) continue;
      totalDist += Number(seg.distance || 0);
      totalDur += Number(seg.duration || 0);
      const segCoords = seg.geometry.coordinates;
      for (let i = 0; i < segCoords.length; i++) {
        if (coords.length > 0 && i === 0 && approxMetersBetween(coords[coords.length - 1], segCoords[0]) < 10) {
          continue;
        }
        coords.push(segCoords[i]);
      }
      const segSteps = seg.legs && seg.legs[0] && Array.isArray(seg.legs[0].steps) ? seg.legs[0].steps : [];
      for (let k = 0; k < segSteps.length; k++) {
        const st = segSteps[k];
        if (s < segments.length - 1 && st.maneuver && st.maneuver.type === 'arrive') continue;
        if (s > 0 && k === 0 && st.maneuver && st.maneuver.type === 'depart') continue;
        steps.push(st);
      }
    }

    if (coords.length > 0) {
      if (approxMetersBetween(startCoord, coords[0]) > 15) coords.unshift([startCoord[0], startCoord[1]]);
      if (approxMetersBetween(coords[coords.length - 1], destCoord) > 15) coords.push([destCoord[0], destCoord[1]]);
    }

    const primary = segments.find(sg => sg && sg.summary && sg.summary !== 'City Road') || segments[0] || {};
    return {
      distance: Math.round(totalDist),
      duration: Math.round(totalDur),
      summary: primary.summary || 'City & Highway Route',
      geometry: { type: 'LineString', coordinates: coords },
      legs: [{ summary: primary.summary || 'City & Highway Route', distance: Math.round(totalDist), duration: Math.round(totalDur), steps }]
    };
  }

  async function tryOverlapLocalBridgeRoutes(startCoord, destCoord, profile) {
    const straightM = approxMetersBetween(startCoord, destCoord);
    if (straightM > 65000) return [];
    const sCities = findAllCitiesForCoord(startCoord[0], startCoord[1]);
    const dCities = findAllCitiesForCoord(destCoord[0], destCoord[1]);
    const found = [];
    for (const sc of sCities) {
      for (const dc of dCities) {
        if (sc.id === dc.id) {
          if (await downloadCityPack(sc, startCoord)) {
            const single = await runSingleGraphRoute(sc.id, startCoord, destCoord, profile);
            if (single && !single.fallbackRequired && single.result && Array.isArray(single.result.routes)) {
              found.push(...single.result.routes);
            }
          }
          continue;
        }
        const bridge = computeOverlapBridgeCoord(sc.bbox, dc.bbox, startCoord, destCoord);
        if (!bridge) continue;
        const okS = await downloadCityPack(sc, startCoord);
        const okD = await downloadCityPack(dc, destCoord);
        if (!okS || !okD) continue;
        const bridgePts = [bridge, [bridge[0] - 0.025, bridge[1]], [bridge[0] + 0.025, bridge[1]]];
        for (const bPt of bridgePts) {
          if (!pointInBbox(bPt[0], bPt[1], sc.bbox) || !pointInBbox(bPt[0], bPt[1], dc.bbox)) continue;
          const leg1Res = await runSingleGraphRoute(sc.id, startCoord, bPt, profile);
          if (!leg1Res || leg1Res.fallbackRequired || !leg1Res.result || !leg1Res.result.routes || !leg1Res.result.routes[0]) continue;
          const leg1 = leg1Res.result.routes[0];
          const joinCoord = (leg1.geometry && leg1.geometry.coordinates && leg1.geometry.coordinates.length > 0)
            ? leg1.geometry.coordinates[leg1.geometry.coordinates.length - 1]
            : bPt;
          const leg2Res = await runSingleGraphRoute(dc.id, joinCoord, destCoord, profile);
          if (!leg2Res || leg2Res.fallbackRequired || !leg2Res.result || !leg2Res.result.routes || !leg2Res.result.routes[0]) continue;
          found.push(stitchRouteSegments([leg1, leg2Res.result.routes[0]], startCoord, destCoord));
        }
        if (found.length > 0) return found;
      }
    }
    return found;
  }

  async function computeRouteInWorker(startCoord, destCoord, profile) {
    if (!startCoord || !destCoord) {
      return { fallbackRequired: true, reason: 'invalid_coords' };
    }
    // Verify both origin and destination are inside the SAME downloaded city/grid bbox
    let targetCityId = null;
    for (const [cityId, meta] of _loadedMetas.entries()) {
      const bbox = meta && meta.bbox;
      if (_loadedRouteBufs.has(cityId) && pointInBbox(startCoord[0], startCoord[1], bbox) && pointInBbox(destCoord[0], destCoord[1], bbox)) {
        targetCityId = cityId;
        break;
      }
    }

    if (targetCityId) {
      const localRes = await runSingleGraphRoute(targetCityId, startCoord, destCoord, profile);
      if (localRes && !localRes.fallbackRequired) return localRes;
    }

    const manifest = await loadManifest();

    // Regional cross-boundary trips (<=65 km): try full-street overlapping/adjacent city packs FIRST for shortest routes
    let localBridgeRoutes = [];
    if (manifest) {
      localBridgeRoutes = await tryOverlapLocalBridgeRoutes(startCoord, destCoord, profile).catch(() => []);
    }

    // Cross-city / cross-grid or highway corridor: India Highway Backbone + First/Last-Mile local street stitch
    if (manifest && manifest.backbone) {
      const bbOk = await ensureBackboneGraph(manifest);
      if (bbOk) {
        const bbRes = await runSingleGraphRoute('india-backbone', startCoord, destCoord, profile);
        if (bbRes && !bbRes.fallbackRequired && bbRes.result && bbRes.result.routes && bbRes.result.routes[0]) {
          const bbRoute = bbRes.result.routes[0];
          const bbCoords = bbRoute.geometry && bbRoute.geometry.coordinates;
          if (!Array.isArray(bbCoords) || bbCoords.length < 2) {
            if (localBridgeRoutes.length > 0) {
              return { fallbackRequired: false, result: { code: 'Ok', source: 'on-device-local-bridge', routes: localBridgeRoutes.slice(0, 3) } };
            }
            return bbRes;
          }

          const bbStart = bbCoords[0];
          const bbEnd = bbCoords[bbCoords.length - 1];
          let firstMileSeg = null;
          let lastMileSeg = null;

          if (approxMetersBetween(startCoord, bbStart) > 120) {
            const sCity = findCityForCoord(startCoord[0], startCoord[1]);
            if (sCity && (await downloadCityPack(sCity, startCoord))) {
              if (pointInBbox(bbStart[0], bbStart[1], sCity.bbox)) {
                const fmRes = await runSingleGraphRoute(sCity.id, startCoord, bbStart, profile);
                if (fmRes && !fmRes.fallbackRequired && fmRes.result && fmRes.result.routes && fmRes.result.routes[0]) {
                  firstMileSeg = fmRes.result.routes[0];
                }
              }
            }
          }

          if (approxMetersBetween(bbEnd, destCoord) > 120) {
            const dCity = findCityForCoord(destCoord[0], destCoord[1]);
            if (dCity && (await downloadCityPack(dCity, destCoord))) {
              if (pointInBbox(bbEnd[0], bbEnd[1], dCity.bbox)) {
                const lmRes = await runSingleGraphRoute(dCity.id, bbEnd, destCoord, profile);
                if (lmRes && !lmRes.fallbackRequired && lmRes.result && lmRes.result.routes && lmRes.result.routes[0]) {
                  lastMileSeg = lmRes.result.routes[0];
                }
              }
            }
          }

          const stitchedMain = stitchRouteSegments([firstMileSeg, bbRoute, lastMileSeg].filter(Boolean), startCoord, destCoord);
          const candidateRoutes = [stitchedMain];
          for (let ri = 1; ri < Math.min(3, bbRes.result.routes.length); ri++) {
            candidateRoutes.push(stitchRouteSegments([firstMileSeg, bbRes.result.routes[ri], lastMileSeg].filter(Boolean), startCoord, destCoord));
          }
          if (localBridgeRoutes.length > 0) {
            candidateRoutes.push(...localBridgeRoutes);
          }

          // Always show the shortest & easiest route first
          candidateRoutes.sort((a, b) => (a.distance - b.distance) || (a.duration - b.duration));
          const uniqueRoutes = [];
          for (const r of candidateRoutes) {
            if (!uniqueRoutes.some(u => Math.abs(u.distance - r.distance) < 250)) {
              uniqueRoutes.push(r);
            }
            if (uniqueRoutes.length >= 3) break;
          }

          return {
            ...bbRes,
            result: {
              ...bbRes.result,
              source: localBridgeRoutes.includes(uniqueRoutes[0])
                ? 'on-device-local-bridge'
                : ((firstMileSeg || lastMileSeg) ? 'on-device-stitched-corridor' : bbRes.result.source),
              routes: uniqueRoutes
            }
          };
        }
      }
    }

    if (localBridgeRoutes.length > 0) {
      localBridgeRoutes.sort((a, b) => (a.distance - b.distance) || (a.duration - b.duration));
      return {
        fallbackRequired: false,
        result: { code: 'Ok', source: 'on-device-local-bridge', avoidedHazardsCount: 0, routes: localBridgeRoutes.slice(0, 3) }
      };
    }

    return { fallbackRequired: true, reason: 'cross_boundary' };
  }

  let _prefetchInFlight = false;
  async function prefetchNextCorridorPacks(coords, maxAhead = 2) {
    if (_prefetchInFlight || !Array.isArray(coords) || coords.length < 2) return;
    _prefetchInFlight = true;
    try {
      const manifest = await loadManifest();
      if (!manifest) return;
      const step = Math.max(1, Math.floor(coords.length / 24));
      const queued = [];
      const seenIds = new Set();
      for (let i = 0; i < coords.length; i += step) {
        const pt = coords[i];
        if (!Array.isArray(pt) || pt.length < 2) continue;
        const city = findCityForCoord(pt[0], pt[1]);
        if (!city || seenIds.has(city.id)) continue;
        seenIds.add(city.id);
        if (!_loadedRouteBufs.has(city.id) && !_loadedArchives.has(city.id)) {
          queued.push({ city, coord: [pt[0], pt[1]] });
          if (queued.length >= maxAhead) break;
        }
      }
      for (const item of queued) {
        await downloadCityPack(item.city, item.coord);
      }
    } catch (e) {
    } finally {
      _prefetchInFlight = false;
    }
  }

  // ── 8. BOOTSTRAP & AUTO-SYNC ACTIVE CITY ────────────────────────────────
  let _hydratePromise = null;
  async function init(initialLngLat) {
    purgeExpiredVaultEntries();
    _hydratePromise = (async () => {
      const manifest = await loadManifest();
      const cached = await getAllCachedMeta();
      for (const m of cached) {
        await hydrateCityFromStorage(m);
      }
      return manifest;
    })();
    const manifest = await _hydratePromise;
    if (manifest && manifest.overview) {
      ensureOverviewPack(manifest);
    }
    if (manifest && manifest.townsIndex) {
      // Tiny ~2.98 MB all-India search index loads in background immediately
      ensureTownsIndex(manifest);
    }
    if (Array.isArray(initialLngLat) && initialLngLat.length === 2) {
      ensureCityForLocation(initialLngLat[0], initialLngLat[1]);
    }
  }

  async function ensureCityForLocation(lng, lat) {
    const manifest = await loadManifest();
    if (!manifest) return false;
    const city = findCityForCoord(lng, lat);
    if (!city) return false;
    if (_activeCityId === city.id && (_loadedArchives.has(city.id) || _loadedRouteBufs.has(city.id))) {
      if (!Array.isArray(city.visualShards) || city.visualShards.length === 0) return true;
    }
    return await downloadCityPack(city, [lng, lat]);
  }

  window.SupermapsPackEngine = {
    init,
    loadManifest,
    ensureCityForLocation,
    ensureTownsIndex,
    ensureBackboneGraph,
    getLocalVectorTile,
    searchLocalCityPlaces,
    getNearestAnchorLabel,
    reverseGeocodeLocalFirst,
    cacheReverseGeocode,
    computeRouteInWorker,
    vaultGet,
    vaultSet,
    purgeExpiredVaultEntries,
    getActiveCityId: () => _activeCityId,
    hasTownsIndex: () => !!_townsIndex,
    hasCachedCity: (id) => _loadedArchives.has(id) || _loadedRouteBufs.has(id),
    setActiveHazards
  };
})(window);

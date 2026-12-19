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
  const MAX_CACHED_CITIES = 3; // Active city + last 2 visited cities (LRU)

  const TTL_MS = {
    geocode: 30 * 24 * 60 * 60 * 1000, // 30 days (~100m grid reverse-geocode)
    search: 14 * 24 * 60 * 60 * 1000,  // 14 days (place search queries)
    routes: 7 * 24 * 60 * 60 * 1000    // 7 days (computed routes)
  };

  let _packsDbPromise = null;
  let _vaultDbPromise = null;
  let _manifest = null;
  let _activeCityId = null;
  let _downloadingCity = null;

  // In-memory hydrated state for downloaded cities
  const _loadedArchives = new Map(); // cityId -> { archive, meta, version }
  const _loadedPlaces = new Map();   // cityId -> { places, grid, bbox, cityName }
  const _loadedRouteBufs = new Map();// cityId -> ArrayBuffer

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

  async function loadManifest() {
    if (_manifest) return _manifest;
    const base = window.location.pathname.includes('/supermaps') ? './packs/cities-manifest.json' : '/supermaps/packs/cities-manifest.json';
    try {
      const res = await fetch(base, { cache: 'no-cache' });
      if (res.ok) {
        _manifest = await res.json();
        try {
          localStorage.setItem('supermaps_cities_manifest', JSON.stringify(_manifest));
        } catch (e) {}
        return _manifest;
      }
    } catch (e) {}
    try {
      const cached = localStorage.getItem('supermaps_cities_manifest');
      if (cached) _manifest = JSON.parse(cached);
    } catch (e) {}
    return _manifest;
  }

  function findCityForCoord(lng, lat) {
    if (!_manifest || !Array.isArray(_manifest.cities)) return null;
    for (const c of _manifest.cities) {
      if (pointInBbox(lng, lat, c.bbox)) return c;
    }
    return null;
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
    const files = meta.filenames || [];
    for (const fn of files) {
      await deletePackBlob(fn);
    }
    _loadedArchives.delete(meta.cityId);
    _loadedPlaces.delete(meta.cityId);
    _loadedRouteBufs.delete(meta.cityId);
    await idbOp(openPacksDb(), 'meta', 'readwrite', (s) => s.delete(meta.cityId)).catch(() => {});
    console.log(`[CityPack LRU] Evicted old city pack: ${meta.cityId}`);
  }

  async function hydrateCityFromStorage(meta) {
    if (!meta || !meta.cityId) return false;
    const cityId = meta.cityId;
    if (_loadedArchives.has(cityId) && _loadedPlaces.has(cityId)) {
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
    return _loadedArchives.has(cityId);
  }

  async function downloadCityPack(city) {
    if (!city || !city.id || _downloadingCity === city.id) return false;
    _downloadingCity = city.id;
    const prefix = window.location.pathname.includes('/supermaps') ? './' : '/supermaps/';

    try {
      // Check if this exact version is already cached
      const existing = await idbOp(openPacksDb(), 'meta', 'readonly', (s) => s.get(city.id)).catch(() => null);
      if (existing && existing.version === city.version) {
        const ok = await hydrateCityFromStorage(existing);
        if (ok) {
          _activeCityId = city.id;
          _downloadingCity = null;
          return true;
        }
      }

      // Evict older version blobs if upgrading city version
      if (existing && existing.version !== city.version) {
        await evictCity(existing);
      }

      console.log(`[CityPack] Downloading ${city.name} v${city.version}...`);
      const [pmRes, plRes, rtRes] = await Promise.all([
        fetch(prefix + city.files.pmtiles),
        fetch(prefix + city.files.places),
        fetch(prefix + city.files.route)
      ]);

      if (!pmRes.ok || !plRes.ok || !rtRes.ok) {
        _downloadingCity = null;
        return false;
      }

      const [pmBuf, plRawBuf, rtRawBuf] = await Promise.all([
        pmRes.arrayBuffer(),
        plRes.arrayBuffer().then(maybeGunzip),
        rtRes.arrayBuffer().then(maybeGunzip)
      ]);

      const pmFilename = city.files.pmtiles.split('/').pop();
      const plFilename = `${city.id}-places-v${city.version}.json`;
      const rtFilename = `${city.id}-route-v${city.version}.bin`;

      const storageMode = await writePackBlob(pmFilename, pmBuf);
      await writePackBlob(plFilename, plRawBuf);
      await writePackBlob(rtFilename, rtRawBuf);

      const meta = {
        cityId: city.id,
        name: city.name,
        version: city.version,
        bbox: city.bbox,
        center: city.center,
        maxZoom: city.maxZoom || 14,
        storageMode,
        filenames: [pmFilename, plFilename, rtFilename],
        lastUsedAt: Date.now()
      };

      await idbOp(openPacksDb(), 'meta', 'readwrite', (s) => s.put(meta));
      await enforceLruEviction(city.id);
      await hydrateCityFromStorage(meta);
      _activeCityId = city.id;

      console.log(`[CityPack] ✅ ${city.name} ready on-device via ${storageMode.toUpperCase()}`);
      window.dispatchEvent(new CustomEvent('supermaps:citypackready', { detail: { cityId: city.id, name: city.name, storageMode } }));
      return true;
    } catch (e) {
      console.warn('[CityPack] Download failed:', e);
      return false;
    } finally {
      _downloadingCity = null;
    }
  }

  // ── 5. LOCAL VECTOR TILE LOOKUP (ZERO-SERVER) ───────────────────────────
  async function getLocalVectorTile(z, x, y) {
    if (_loadedArchives.size === 0) return null;
    const [lng, lat] = tileCenterLngLat(z, x, y);

    for (const [cityId, item] of _loadedArchives.entries()) {
      const meta = item.meta;
      if (z > (meta.maxZoom || 14)) continue;
      // Check bounding box for z >= 6; for regional z0..z5 always fall through cleanly or check active
      if (z >= 6 && !pointInBbox(lng, lat, meta.bbox)) continue;
      try {
        const res = await item.archive.getZxy(z, x, y);
        if (res && res.data && res.data.byteLength > 0) {
          return res.data;
        }
      } catch (e) {}
    }
    return null;
  }

  // ── 6. ON-DEVICE PLACE SEARCH & ~100m GRID REVERSE GEOCODE ──────────────
  function searchLocalCityPlaces(query, biasCoord, limit = 8) {
    if (!query || _loadedPlaces.size === 0) return [];
    const tokens = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return [];

    const matches = [];
    for (const pack of _loadedPlaces.values()) {
      for (const p of pack.places) {
        const nameLower = p.n.toLowerCase();
        const hay = `${nameLower} ${(p.a || '').toLowerCase()} ${(p.t || '').toLowerCase()}`;
        let allMatch = true;
        for (const tk of tokens) {
          if (!hay.includes(tk)) {
            allMatch = false;
            break;
          }
        }
        if (!allMatch) continue;

        let score = nameLower.startsWith(tokens[0]) ? 100 : (nameLower.includes(tokens[0]) ? 60 : 30);
        if (biasCoord && Array.isArray(biasCoord)) {
          const dLat = p.lat - biasCoord[1];
          const dLng = p.lng - biasCoord[0];
          const approxDegSq = dLat * dLat + dLng * dLng;
          score -= Math.min(25, approxDegSq * 500);
        }

        matches.push({
          lat: p.lat,
          lon: p.lng,
          display_name: [p.n, p.a, pack.cityName].filter(Boolean).join(', '),
          type: p.t || 'place',
          _source: 'citypack',
          _score: score
        });
      }
    }

    matches.sort((a, b) => b._score - a._score);
    return matches.slice(0, limit);
  }

  async function reverseGeocodeLocalFirst(lng, lat) {
    const gridKey = `${lat.toFixed(3)},${lng.toFixed(3)}`; // ~110m grid cell

    // 1. Check downloaded city pack spatial grid
    for (const pack of _loadedPlaces.values()) {
      if (pointInBbox(lng, lat, pack.bbox) && pack.grid && pack.grid[gridKey]) {
        return pack.grid[gridKey];
      }
    }

    // 2. Check IndexedDB 30-day TTL Reverse-Geocode Vault
    const cached = await vaultGet('geocode', gridKey);
    if (cached) return cached;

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
  const _pendingWorkerCalls = new Map();
  const _workerLoadedCities = new Set();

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
      // Transfer any already-hydrated buffers
      for (const [cityId, buf] of _loadedRouteBufs.entries()) {
        notifyWorkerGraphLoaded(cityId, buf);
      }
      return _worker;
    } catch (e) {
      return null;
    }
  }

  function notifyWorkerGraphLoaded(cityId, arrayBuffer) {
    const w = getRoutingWorker();
    if (!w || !arrayBuffer || arrayBuffer.byteLength < 36) return;
    try {
      const copy = arrayBuffer.slice(0);
      w.postMessage({ type: 'LOAD_GRAPH', cityId, buffer: copy }, [copy]);
    } catch (e) {}
  }

  function computeRouteInWorker(startCoord, destCoord, profile) {
    return new Promise((resolve) => {
      if (!startCoord || !destCoord || _loadedPlaces.size === 0) {
        return resolve({ fallbackRequired: true, reason: 'no_local_pack' });
      }
      // Verify both origin and destination are inside the SAME downloaded city bbox
      let targetCityId = null;
      for (const [cityId, item] of _loadedArchives.entries()) {
        const bbox = item.meta && item.meta.bbox;
        if (pointInBbox(startCoord[0], startCoord[1], bbox) && pointInBbox(destCoord[0], destCoord[1], bbox)) {
          targetCityId = cityId;
          break;
        }
      }
      if (!targetCityId) {
        return resolve({ fallbackRequired: true, reason: 'cross_boundary' });
      }

      const w = getRoutingWorker();
      if (!w) {
        return resolve({ fallbackRequired: true, reason: 'no_worker' });
      }

      // Ensure graph buffer was posted to worker
      if (!_workerLoadedCities.has(targetCityId) && _loadedRouteBufs.has(targetCityId)) {
        notifyWorkerGraphLoaded(targetCityId, _loadedRouteBufs.get(targetCityId));
      }

      const id = _reqSeq++;
      const timer = setTimeout(() => {
        if (_pendingWorkerCalls.has(id)) {
          _pendingWorkerCalls.delete(id);
          resolve({ fallbackRequired: true, reason: 'worker_timeout' });
        }
      }, 4500);

      _pendingWorkerCalls.set(id, {
        resolve: (res) => {
          clearTimeout(timer);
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

  // ── 8. BOOTSTRAP & AUTO-SYNC ACTIVE CITY ────────────────────────────────
  async function init(initialLngLat) {
    purgeExpiredVaultEntries();
    await loadManifest();
    const cached = await getAllCachedMeta();
    for (const m of cached) {
      await hydrateCityFromStorage(m);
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
    if (_activeCityId === city.id && _loadedArchives.has(city.id)) return true;
    return await downloadCityPack(city);
  }

  window.SupermapsPackEngine = {
    init,
    loadManifest,
    ensureCityForLocation,
    getLocalVectorTile,
    searchLocalCityPlaces,
    reverseGeocodeLocalFirst,
    cacheReverseGeocode,
    computeRouteInWorker,
    vaultGet,
    vaultSet,
    purgeExpiredVaultEntries,
    getActiveCityId: () => _activeCityId,
    hasCachedCity: (id) => _loadedArchives.has(id)
  };
})(window);

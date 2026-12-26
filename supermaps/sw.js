// =========================================================================
// RYDEALOT SUPERMAPS — ZERO-SERVER SERVICE WORKER (Offline-First App Shell)
// =========================================================================

const CACHE_NAME = 'supermaps-v6.3';
const PACK_CACHE = 'supermaps-versioned-packs-v1';
const TILE_CACHE = 'supermaps-rolling-tiles-v2';
const MAX_CACHED_TILES = 500;

const STATIC_ASSETS = [
  './',
  './index.html',
  './style.css',
  './supermaps.js',
  './city-pack-engine.js',
  './routing-worker.js',
  './rydo-3d-mascot.js',
  './manifest.json',
  '../logo.png',
  './vendor/maplibre-gl.css',
  './vendor/maplibre-gl.js',
  './vendor/pmtiles.js',
  './vendor/basemaps.js',
  './vendor/sprites/v4/dark.json',
  './vendor/sprites/v4/dark.png',
  './vendor/sprites/v4/dark@2x.json',
  './vendor/sprites/v4/dark@2x.png',
  './vendor/sprites/v4/light.json',
  './vendor/sprites/v4/light.png',
  './vendor/sprites/v4/light@2x.json',
  './vendor/sprites/v4/light@2x.png',
  './vendor/fonts/Noto%20Sans%20Regular/0-255.pbf',
  './vendor/fonts/Noto%20Sans%20Regular/256-511.pbf',
  './vendor/fonts/Noto%20Sans%20Regular/2304-2559.pbf',
  './vendor/fonts/Noto%20Sans%20Regular/3072-3327.pbf',
  './vendor/fonts/Noto%20Sans%20Medium/0-255.pbf',
  './vendor/fonts/Noto%20Sans%20Medium/256-511.pbf',
  './vendor/fonts/Noto%20Sans%20Medium/2304-2559.pbf',
  './vendor/fonts/Noto%20Sans%20Medium/3072-3327.pbf',
  './vendor/fonts/Noto%20Sans%20Italic/0-255.pbf'
];

// Install: Cache core app shell & all local vendor libraries/sprites/fonts
self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      Promise.allSettled(STATIC_ASSETS.map((asset) => cache.add(asset)))
    )
  );
});

// Activate: Purge older cache versions immediately
self.addEventListener('activate', (event) => {
  const validCaches = new Set([CACHE_NAME, PACK_CACHE, TILE_CACHE]);
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.map((key) => {
          if (!validCaches.has(key)) {
            return caches.delete(key);
          }
        })
      )
    ).then(() => self.clients.claim())
  );
});

async function trimTileCache() {
  const cache = await caches.open(TILE_CACHE);
  const keys = await cache.keys();
  if (keys.length > MAX_CACHED_TILES) {
    const evictCount = keys.length - MAX_CACHED_TILES;
    for (let i = 0; i < evictCount; i++) {
      await cache.delete(keys[i]);
    }
  }
}

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);

  // 0. Always bypass large upstream cross-origin india.pmtiles byte-range streaming
  if (url.pathname.includes('india.pmtiles')) {
    return;
  }

  // 1. Network-First for cities-manifest.json so users see new city packs immediately when online
  if (url.pathname.endsWith('/packs/cities-manifest.json')) {
    event.respondWith(
      fetch(event.request, { cache: 'no-cache' })
        .then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200) {
            const clone = networkResponse.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
          }
          return networkResponse;
        })
        .catch(async () => {
          const cached = await caches.match(event.request, { ignoreSearch: true });
          return cached || new Response(JSON.stringify({ schemaVersion: 1, cities: [] }), {
            headers: { 'Content-Type': 'application/json' }
          });
        })
    );
    return;
  }

  // 2. Cache-First for immutable versioned City Pack assets (local /packs/ OR remote CDN mirrors)
  const isVersionedPack =
    (url.origin === self.location.origin && url.pathname.includes('/packs/')) ||
    (url.protocol === 'https:' && /-v\d+\.(?:pmtiles|json\.gz|bin\.gz)$/i.test(url.pathname));
  if (isVersionedPack) {
    event.respondWith(
      caches.open(PACK_CACHE).then(async (cache) => {
        const cached = await cache.match(event.request, { ignoreSearch: true });
        if (cached) return cached;
        const networkResponse = await fetch(event.request);
        if (networkResponse && networkResponse.status === 200) {
          cache.put(event.request, networkResponse.clone());
        }
        return networkResponse;
      })
    );
    return;
  }

  // 3. Cache-First for all local vendored libraries, sprites, and fonts (/supermaps/vendor/)
  if (url.origin === self.location.origin && url.pathname.includes('/vendor/')) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(event.request, { ignoreSearch: true });
        if (cached) return cached;
        try {
          const networkResponse = await fetch(event.request);
          if (networkResponse && networkResponse.status === 200) {
            cache.put(event.request, networkResponse.clone());
          }
          return networkResponse;
        } catch (err) {
          if (url.pathname.endsWith('.pbf')) {
            return new Response(new ArrayBuffer(0), { status: 200, headers: { 'Content-Type': 'application/x-protobuf' } });
          }
          throw err;
        }
      })
    );
    return;
  }

  // 4. Rolling cache for fallback vector/tile fetches
  if (url.hostname.includes('tile') || url.pathname.includes('/tile/') || url.pathname.includes('/vector/')) {
    event.respondWith(
      fetch(event.request)
        .then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200) {
            const clone = networkResponse.clone();
            caches.open(TILE_CACHE).then((cache) => {
              cache.put(event.request, clone);
              trimTileCache();
            });
          }
          return networkResponse;
        })
        .catch(async () => {
          const cached = await caches.match(event.request);
          if (cached) return cached;
          return new Response(new ArrayBuffer(0), { status: 204 });
        })
    );
    return;
  }

  // 5. Stale-While-Revalidate for fallback OSRM route calculations
  if (url.pathname.includes('/route/v1/') || url.pathname.includes('/api/v1/directions')) {
    event.respondWith(
      caches.open(TILE_CACHE).then(async (cache) => {
        const cachedResponse = await cache.match(event.request);
        const fetchPromise = fetch(event.request)
          .then((networkResponse) => {
            if (networkResponse && networkResponse.status === 200) {
              cache.put(event.request, networkResponse.clone());
            }
            return networkResponse;
          })
          .catch(() => cachedResponse);

        return cachedResponse || fetchPromise;
      })
    );
    return;
  }

  // 6. Network-First for App Shell Assets (with ignoreSearch fallback for ?v= query strings)
  event.respondWith(
    fetch(event.request)
      .then((networkResponse) => {
        if (networkResponse && networkResponse.status === 200 && url.origin === self.location.origin) {
          const clone = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(event.request, clone);
          });
        }
        return networkResponse;
      })
      .catch(async () => {
        const cached = await caches.match(event.request, { ignoreSearch: true });
        if (cached) return cached;
        if (event.request.headers.get('accept')?.includes('text/html')) {
          return caches.match('./index.html', { ignoreSearch: true });
        }
      })
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'CACHE_5KM_BUFFER') {
    console.log('[SW] 5KM buffer message received for:', event.data.coords);
  }
});

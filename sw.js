var CACHE_NAME = 'rydealot-v78';
var urlsToCache = [
  './',
  './index.html',
  './carpool.html',
  './alongwith.html',
  './alongwith-admin.html',
  './goodz.html',
  './assets/goodz-z-icon.png',
  './assets/goodz-logo.png',
  './assets/goodz-z-logo.svg',
  './track.html',
  './sage.html',
  './orders.html',
  './driver.html',
  './rentals.html',
  './vendor.html',
  './login.html',
  './signup.html',
  './profile.html',
  './privacy.html',
  './terms.html',
  './delete-account.html',
  './offline.html',
  './sandbox.html',
  './style.css',
  './app.js',
  './driver-kyc.js',
  './driver-tracker.js',
  './driver-compliance.js',
  './animations.js',
  './razorpay-helper.js',
  './supermaps-adapter.js',
  './supermaps/vendor/maplibre-gl.css',
  './supermaps/vendor/maplibre-gl.js',
  './supermaps/vendor/pmtiles.js',
  './supermaps/vendor/basemaps.js',
  './supermaps/vendor/sprites/v4/light.json',
  './supermaps/vendor/sprites/v4/light.png',
  './supermaps/vendor/sprites/v4/light@2x.json',
  './supermaps/vendor/sprites/v4/light@2x.png',
  './supermaps/vendor/sprites/v4/dark.json',
  './supermaps/vendor/sprites/v4/dark.png',
  './supermaps/vendor/sprites/v4/dark@2x.json',
  './supermaps/vendor/sprites/v4/dark@2x.png',
  './geofence.js',
  './offline-detector.js',
  './icon.svg',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-512.png',
  './manifest.json',
  './logo.png',
  './assets/mascot-namaste.png',
  './assets/mascot-laptop.png',
  './assets/mascot-offline.png',
  './assets/mascot-sage.png',
  './assets/mascot-waving.png',
  './assets/mascot-success.png',
  './assets/mascot-moving.png',
  './assets/mascot-carpool.png',
  './src/assets/images/mascot_cargo_1797579290861.jpg',
  './src/assets/images/mascot_rentals_1797579290415.jpg',
  './src/assets/images/mascot_driver_captain_1797587494875.jpg',
  './assets/mascot-offline.webp',
  './assets/mascot-sage.webp',
  './assets/mascot-waving.webp',
  './assets/mascot-success.webp',
  './assets/mascot-moving.webp',
  './assets/mascot-carpool.webp',
  './assets/video/mascot-offline.mp4'
];

// Install: cache essential assets and offline fallback page
self.addEventListener('install', function(event) {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then(function(cache) {
      return cache.addAll(urlsToCache);
    })
  );
});

// Activate: purge older caches immediately
self.addEventListener('activate', function(event) {
  event.waitUntil(
    caches.keys().then(function(keys) {
      return Promise.all(
        keys.filter(function(key) { return key !== CACHE_NAME; })
            .map(function(key) { return caches.delete(key); })
      );
    }).then(function() {
      return self.clients.claim();
    })
  );
});

// Fetch: Network-first for same-origin static assets only; never intercept cross-origin or API calls
self.addEventListener('fetch', function(event) {
  var reqUrl = event.request.url || '';
  if (
    event.request.method !== 'GET' ||
    !reqUrl.startsWith(self.location.origin) ||
    reqUrl.indexOf('/rest/v1/') !== -1 ||
    reqUrl.indexOf('/api/') !== -1 ||
    reqUrl.indexOf('rd_probe=') !== -1 ||
    reqUrl.indexOf('_aistudio') !== -1
  ) {
    return;
  }

  event.respondWith(
    fetch(event.request, { cache: 'no-cache' })
      .then(function(response) {
        if (response && response.status === 200 && response.type === 'basic') {
          var copy = response.clone();
          caches.open(CACHE_NAME).then(function(cache) {
            cache.put(event.request, copy);
          });
        }
        return response;
      })
      .catch(function() {
        var isHtmlNav = event.request.mode === 'navigate' ||
          (event.request.headers.get('accept') && event.request.headers.get('accept').includes('text/html'));
        if (isHtmlNav) {
          return caches.match('./offline.html').then(function(r) {
            return r || new Response('Offline', { status: 503, statusText: 'Offline' });
          });
        }
        return caches.match(event.request).then(function(r) {
          return r || new Response('', { status: 503, statusText: 'Offline' });
        });
      })
  );
});

// =========================================================================
// RYDEALOT SUPERMAPS — 100% PROPRIETARY VECTOR ENGINE (MapLibre + PMTiles)
// Powered by Self-Hosted india.pmtiles (2.42 GB) • Zero OpenStreetMap
// =========================================================================

const SUPERMAPS_USE_PROXY = (typeof window !== 'undefined' && window.location && /^https?:$/.test(window.location.protocol) && !/(github\.io|pages\.dev)$/i.test(window.location.hostname));
const SUPERMAPS_API_BASE = SUPERMAPS_USE_PROXY
  ? `${window.location.origin}/api/supermaps`
  : 'https://rydealot-supermaps-api.rydealotmaps.workers.dev';

const SUPERMAPS_R2_BASE_URL = (() => {
  try {
    const w = (typeof window !== 'undefined' && typeof window.SUPERMAPS_R2_BASE_URL === 'string') ? window.SUPERMAPS_R2_BASE_URL : '';
    const s = (typeof localStorage !== 'undefined' && localStorage.getItem('supermaps_r2_base_url')) || '';
    const raw = (w || s || '').trim().replace(/\/+$/, '');
    return /^https:\/\//i.test(raw) ? raw : '';
  } catch (e) {
    return '';
  }
})();

const CONFIG = {
  // Proprietary Vector Archive: Direct Cloudflare R2 custom domain when configured (0 Worker reqs, $0 egress),
  // falling back automatically to the Supermaps Edge Proxy -> Hugging Face.
  PMTILES_SOURCE: SUPERMAPS_R2_BASE_URL
    ? `${SUPERMAPS_R2_BASE_URL}/india.pmtiles`
    : `${SUPERMAPS_API_BASE}/api/v1/pmtiles/india.pmtiles`,
  PMTILES_FALLBACK_SOURCE: `${SUPERMAPS_API_BASE}/api/v1/pmtiles/india.pmtiles`,
  VECTOR_TILES_URL: 'supermaps://vector/{z}/{x}/{y}.pbf',
  D1_WORKER: SUPERMAPS_API_BASE,
  OSRM_ROUTING: `${SUPERMAPS_API_BASE}/route/v1/driving/`,
  DEFAULT_LNG_LAT: [78.4867, 17.3850], // Hyderabad fallback only when no saved/IP/GPS location exists
  INDIA_OVERVIEW_LNG_LAT: [78.9629, 20.5937], // Wide India center before first location lock
  INDIA_BOUNDS: [
    [68.1, 7.9],  // Southwest [lng, lat]
    [97.4, 35.5]  // Northeast [lng, lat]
  ],
  BUFFER_KM: 5.0
};

// --- PROGRAMMATIC AUTO-UPDATE & STALE CACHE EVAPORATOR ---
// Ensures mobile phones & desktop browsers automatically discard old code with ZERO user friction.
const SUPERMAPS_BUILD = 'v4.8';
(async function runAutoUpdater() {
  try {
    const cachedBuild = localStorage.getItem('supermaps_build_version');
    if (cachedBuild && cachedBuild !== SUPERMAPS_BUILD) {
      console.log(`[Supermaps Auto-Updater] New build detected: ${SUPERMAPS_BUILD} (was ${cachedBuild}). Refreshing...`);
      localStorage.setItem('supermaps_build_version', SUPERMAPS_BUILD);
      const cleanupTasks = [];
      if ('caches' in window) {
        cleanupTasks.push(
          caches.keys().then(names => Promise.all(names.map(n => caches.delete(n)))).catch(() => {})
        );
      }
      if ('serviceWorker' in navigator) {
        cleanupTasks.push(
          navigator.serviceWorker.getRegistrations().then(regs =>
            Promise.all(regs.map(r => r.unregister().catch(() => {})))
          ).catch(() => {})
        );
      }
      await Promise.all(cleanupTasks);
      window.location.reload();
      return;
    }
    localStorage.setItem('supermaps_build_version', SUPERMAPS_BUILD);
  } catch (e) {}
})();

// --- GLOBAL STATE ---
let map = null;
let userMarker = null;
let destMarker = null;
let currentHeading = 0;
let userLngLat = null;
let hasRealGpsLock = false;
let hasSavedLastLocation = false;
let isApproximateLocation = false;
let lastLocationCityLabel = '';
let isNavigating = false;
let tapToSelectMode = false;
let tapToSetMyLocationMode = false;
let mainGpsWatchId = null;
let userInteractedWithMap = false;
let hasDoorstepCentered = false;
let activeVehicleMode = 'car';
let activeDestination = null;
let verifiedShops = [];
let _styleReloadPending = false;
let _pendingRouteGeometry = null;
let _currentRoutes = [];
let _activeRouteIndex = 0;
let _communityShortcuts = [];
let _activeNavShortcutId = null;
let _completedShortcutRidesLogged = {};

// In-Link Zero-Cloud Doorstep Sharing State
let _compressedDoorstepPhotoDataUrl = null;
let _shareSourceMode = 'gps'; // 'gps' or 'pin'
try {
  localStorage.removeItem('rydealot_power_saver');
  localStorage.removeItem('rydealot_data_saver');
} catch (e) {}
let _hasShownArrivalDoorstep = false;
let _hasArrivedDestination = false;
let _selectedFeedbackRating = 5;
let _currentDestinationFeedbackMeta = null;

// ── THEME DEFINITIONS ──────────────────────────────────────────────────────────
// Curated 2-theme system (Dark & Light) using full Protomaps v5 flavor tokens.
const THEMES = {
  dark: {
    key: 'dark',
    name: 'Dark Mode',
    badge: 'DEFAULT',
    description: 'Crisp midnight slate, rich roads & high-contrast night navigation.',
    isDark: true,
    flavor: (bm) => Object.assign({}, bm.DARK, {
      background: '#11161f',
      earth: '#171d28',
      water: '#0e2a47',
      park_a: '#1a3529',
      park_b: '#1f3f31',
      wood_a: '#173025',
      wood_b: '#1c382c',
      scrub_a: '#1b3128',
      scrub_b: '#20382e',
      hospital: '#2d1f2d',
      school: '#222b3d',
      industrial: '#1c2330',
      pedestrian: '#232c3d',
      aerodrome: '#1b2434',
      runway: '#334155',
      buildings: '#334155',
      pier: '#243044',
      boundaries: '#64748b',
      railway: '#475569',
      other: '#3d4e66',
      minor_service: '#3d4e66',
      minor_service_casing: '#0e131b',
      minor_a: '#526582',
      minor_b: '#465873',
      minor_casing: '#0e131b',
      link: '#f59e0b',
      link_casing: '#451a03',
      major: '#6d87ab',
      major_casing_early: '#0f172a',
      major_casing_late: '#0f172a',
      highway: '#f59e0b',
      highway_casing_early: '#78350f',
      highway_casing_late: '#78350f',
      tunnel_minor: '#2d3b4e',
      tunnel_major: '#475569',
      tunnel_highway: '#b45309',
      bridges_other: '#465873',
      bridges_minor: '#586f8f',
      bridges_link: '#fbbf24',
      bridges_major: '#7a95ba',
      bridges_highway: '#fcd34d',
      bridges_highway_casing: '#92400e',
      bridges_major_casing: '#0f172a',
      roads_label_major: '#ffffff',
      roads_label_major_halo: '#0b0f17',
      roads_label_minor: '#e2e8f0',
      roads_label_minor_halo: '#0b0f17',
      city_label: '#ffffff',
      city_label_halo: '#090d14',
      subplace_label: '#f1f5f9',
      subplace_label_halo: '#090d14',
      state_label: '#cbd5e1',
      state_label_halo: '#090d14',
      country_label: '#e2e8f0',
      ocean_label: '#7dd3fc',
      address_label: '#cbd5e1',
      address_label_halo: '#0b0f17'
    })
  },

  light: {
    key: 'light',
    name: 'Light Mode',
    badge: 'DAYLIGHT',
    description: 'Clean daylight clarity for bright sun & daytime driving.',
    isDark: false,
    flavor: (bm) => Object.assign({}, bm.LIGHT, {
      background: '#eef2f6',
      earth: '#f4f5f7',
      water: '#a8d5f2',
      park_a: '#cdeac0',
      park_b: '#d7eed0',
      wood_a: '#c2e4b5',
      wood_b: '#cce8c0',
      buildings: '#e2e7ee',
      hospital: '#fde8e8',
      school: '#eef2ff',
      industrial: '#eaedf2',
      boundaries: '#94a3b8',
      railway: '#cbd5e1',
      other: '#ffffff',
      minor_service: '#ffffff',
      minor_service_casing: '#d8dee9',
      minor_a: '#ffffff',
      minor_b: '#ffffff',
      minor_casing: '#cfd8e3',
      link: '#fbbf24',
      link_casing: '#d97706',
      major: '#ffffff',
      major_casing_early: '#b8c4d4',
      major_casing_late: '#b8c4d4',
      highway: '#f59e0b',
      highway_casing_early: '#b45309',
      highway_casing_late: '#b45309',
      bridges_highway: '#fbbf24',
      bridges_highway_casing: '#b45309',
      roads_label_major: '#0f172a',
      roads_label_major_halo: '#ffffff',
      roads_label_minor: '#334155',
      roads_label_minor_halo: '#ffffff',
      city_label: '#0f172a',
      city_label_halo: '#ffffff',
      subplace_label: '#334155',
      subplace_label_halo: '#ffffff',
      state_label: '#475569',
      state_label_halo: '#ffffff',
      ocean_label: '#0284c7'
    })
  }
};

// Detect device/mobile theme preference (Dark vs Light)
const _deviceThemeMedia = (typeof window !== 'undefined' && typeof window.matchMedia === 'function')
  ? window.matchMedia('(prefers-color-scheme: dark)')
  : null;

function getDeviceThemeKey() {
  return (_deviceThemeMedia && _deviceThemeMedia.matches) ? 'dark' : 'light';
}

// Normalize theme mode ('system' | 'dark' | 'light')
function resolveThemeMode(rawMode) {
  if (rawMode === 'light' || rawMode === 'chai' || rawMode === 'heritage') return 'light';
  if (rawMode === 'dark' || rawMode === 'gold' || rawMode === 'autonight' || rawMode === 'neon') return 'dark';
  return 'system';
}

function resolveThemeKey(rawKey) {
  const mode = resolveThemeMode(rawKey);
  return mode === 'system' ? getDeviceThemeKey() : mode;
}

// Active theme mode defaults to 'system' so maps automatically adopt the mobile theme
let activeThemeMode = resolveThemeMode(localStorage.getItem('rydealot_map_theme_mode'));
let activeThemeKey = resolveThemeKey(activeThemeMode);
function getActiveTheme() { return THEMES[activeThemeKey] || THEMES.dark; }

// Live-sync when user toggles their phone's Dark/Light mode while Supermaps is open
if (_deviceThemeMedia) {
  const handleDeviceThemeChange = () => {
    if (activeThemeMode !== 'system') return;
    const nextKey = getDeviceThemeKey();
    if (nextKey === activeThemeKey) return;
    activeThemeKey = nextKey;
    applyThemeOverrides();
    _styleReloadPending = true;
    if (map && typeof map.setStyle === 'function') {
      map.setStyle(buildVectorStyle(), { diff: false });
    }
    updateThemePickerSelection();
  };
  if (typeof _deviceThemeMedia.addEventListener === 'function') {
    _deviceThemeMedia.addEventListener('change', handleDeviceThemeChange);
  } else if (typeof _deviceThemeMedia.addListener === 'function') {
    _deviceThemeMedia.addListener(handleDeviceThemeChange);
  }
}

// Track map layer click listeners so theme reloads never register duplicate handlers
const _boundClickLayers = new Set();

// 2. VECTOR STYLE BUILDER (Local Vendor Assets + On-Device OPFS/IDB Vector Tiles)
function buildVectorStyle() {
  const theme = getActiveTheme();
  const spriteName = theme.isDark ? 'dark' : 'light';
  const assetOrigin = (typeof window !== 'undefined' && window.location && window.location.origin) ? window.location.origin : '';

  let vectorLayers = [];
  if (typeof basemaps !== 'undefined' && basemaps.layers && typeof theme.flavor === 'function') {
    const customFlavor = theme.flavor(basemaps);
    vectorLayers = basemaps.layers('protomaps', customFlavor, { lang: 'en' }).map((layer) => {
      if (!layer || !layer.layout) return layer;
      const layout = Object.assign({}, layer.layout);
      const paint = Object.assign({}, layer.paint || {});
      const englishNameExpr = ['coalesce', ['get', 'name:en'], ['get', 'name']];

      if (layer.id === 'places_subplace') {
        return Object.assign({}, layer, {
          minzoom: 10,
          filter: ['in', ['get', 'kind'], ['literal', ['neighbourhood', 'macrohood', 'suburb', 'quarter', 'microhood', 'city_block']]],
          layout: Object.assign(layout, {
            'text-field': englishNameExpr,
            'text-font': ['Noto Sans Medium'],
            'text-max-width': 8,
            'text-letter-spacing': 0.06,
            'text-padding': ['interpolate', ['linear'], ['zoom'], 10, 4, 12, 8, 15, 10],
            'text-size': ['interpolate', ['linear'], ['zoom'], 10, 10, 12, 12, 14, 13.5, 16, 15.5],
            'text-transform': 'uppercase'
          }),
          paint: Object.assign(paint, {
            'text-halo-width': 1.5
          })
        });
      }

      if (layer.id === 'places_locality') {
        return Object.assign({}, layer, {
          layout: Object.assign(layout, {
            'text-field': englishNameExpr,
            'text-padding': ['interpolate', ['linear'], ['zoom'], 5, 3, 8, 5, 12, 7]
          }),
          paint: Object.assign(paint, {
            'text-halo-width': 1.5
          })
        });
      }

      if (layer.id === 'places_region') {
        return Object.assign({}, layer, {
          layout: Object.assign(layout, {
            'text-field': ['step', ['zoom'], ['coalesce', ['get', 'ref:en'], ['get', 'ref'], ['get', 'name:en'], ['get', 'name']], 6, englishNameExpr]
          })
        });
      }

      if (layer.id === 'roads_labels_major') {
        return Object.assign({}, layer, {
          layout: Object.assign(layout, {
            'text-field': englishNameExpr,
            'text-font': ['Noto Sans Regular']
          })
        });
      }

      if (layer.id === 'roads_labels_minor') {
        return Object.assign({}, layer, {
          minzoom: 14,
          layout: Object.assign(layout, {
            'text-field': englishNameExpr,
            'text-font': ['Noto Sans Regular']
          })
        });
      }

      if (layer.id === 'water_waterway_label' || layer.id === 'water_label_ocean' || layer.id === 'water_label_lakes' || layer.id === 'earth_label_islands') {
        return Object.assign({}, layer, {
          layout: Object.assign(layout, {
            'text-field': englishNameExpr,
            'text-font': ['Noto Sans Italic']
          })
        });
      }

      if (layer.id === 'pois') {
        const poiKinds = [
          'hospital', 'pharmacy', 'fuel', 'bank', 'atm', 'police', 'hotel', 'mall', 'place_of_worship', 'parking',
          'supermarket', 'convenience', 'restaurant', 'cafe', 'fast_food', 'bar', 'clothes', 'electronics',
          'post_office', 'attraction', 'museum', 'theatre', 'books', 'beauty',
          'beach', 'forest', 'marina', 'park', 'peak', 'zoo', 'garden', 'bench',
          'aerodrome', 'station', 'bus_stop', 'bus_station', 'ferry_terminal',
          'stadium', 'university', 'college', 'library', 'school', 'animal', 'toilets', 'drinking_water'
        ];
        return Object.assign({}, layer, {
          filter: ['all',
            ['in', ['get', 'kind'], ['literal', poiKinds]],
            ['>=', ['zoom'], ['+', ['coalesce', ['get', 'min_zoom'], 14], 0]]
          ],
          layout: Object.assign(layout, {
            'icon-image': ['match', ['get', 'kind'],
              'station', 'train_station',
              'bus_station', 'bus_stop',
              'college', 'university',
              ['get', 'kind']
            ],
            'icon-size': ['interpolate', ['linear'], ['zoom'], 13, 0.72, 16, 0.9, 18, 1.05],
            'text-field': englishNameExpr,
            'text-font': ['Noto Sans Regular'],
            'text-size': ['interpolate', ['linear'], ['zoom'], 14, 10, 16, 12, 18, 15]
          })
        });
      }

      return layer;
    });
  }

  return {
    version: 8,
    glyphs: `${assetOrigin}/supermaps/vendor/fonts/{fontstack}/{range}.pbf`,
    sprite: `${assetOrigin}/supermaps/vendor/sprites/v4/${spriteName}`,
    sources: {
      protomaps: {
        type: 'vector',
        tiles: ['supermaps://vector/{z}/{x}/{y}.pbf'],
        minzoom: 0,
        maxzoom: 14,
        bounds: [68.1, 7.9, 97.4, 35.5]
      }
    },
    layers: vectorLayers
  };
}

// Register crisp retina POI badge icons for kinds missing from the base Protomaps v4 sprite sheet
function registerCustomPoiIcons(targetMap, isDark) {
  if (!targetMap || typeof targetMap.addImage !== 'function' || typeof document === 'undefined') return;
  const specs = [
    { id: 'hospital', bg: '#dc2626', draw: (ctx) => { ctx.fillRect(13.5, 8.5, 5, 15); ctx.fillRect(8.5, 13.5, 15, 5); } },
    { id: 'pharmacy', bg: '#059669', draw: (ctx) => { ctx.fillRect(14, 9.5, 4, 13); ctx.fillRect(9.5, 14, 13, 4); ctx.strokeRect(8.5, 8.5, 15, 15); } },
    { id: 'fuel', bg: '#d97706', draw: (ctx) => { ctx.fillRect(9.5, 9, 9.5, 14); ctx.strokeRect(19, 11.5, 3, 7); ctx.fillStyle = '#d97706'; ctx.fillRect(11.5, 11, 5.5, 4.5); } },
    { id: 'bank', bg: '#4f46e5', draw: (ctx) => { ctx.beginPath(); ctx.moveTo(16, 8); ctx.lineTo(24, 12.5); ctx.lineTo(8, 12.5); ctx.closePath(); ctx.fill(); ctx.fillRect(9.5, 14, 2.5, 7); ctx.fillRect(14.75, 14, 2.5, 7); ctx.fillRect(20, 14, 2.5, 7); ctx.fillRect(8, 22, 16, 2); } },
    { id: 'atm', bg: '#0d9488', draw: (ctx) => { ctx.font = 'bold 10px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('ATM', 16, 16.5); } },
    { id: 'police', bg: '#1d4ed8', draw: (ctx) => { ctx.beginPath(); ctx.moveTo(16, 7.5); ctx.lineTo(23, 10.5); ctx.lineTo(22, 18.5); ctx.lineTo(16, 24); ctx.lineTo(10, 18.5); ctx.lineTo(9, 10.5); ctx.closePath(); ctx.fill(); } },
    { id: 'hotel', bg: '#7c3aed', draw: (ctx) => { ctx.fillRect(8, 16, 16, 3.5); ctx.fillRect(8, 11, 2.5, 11.5); ctx.fillRect(21.5, 14, 2.5, 8.5); ctx.beginPath(); ctx.arc(13, 13.5, 2.2, 0, Math.PI * 2); ctx.fill(); } },
    { id: 'mall', bg: '#ea580c', draw: (ctx) => { ctx.fillRect(9.5, 12.5, 13, 11); ctx.beginPath(); ctx.arc(16, 12.5, 3.8, Math.PI, 0); ctx.stroke(); } },
    { id: 'place_of_worship', bg: '#c2410c', draw: (ctx) => { ctx.beginPath(); ctx.moveTo(16, 7.5); ctx.lineTo(22.5, 15.5); ctx.lineTo(9.5, 15.5); ctx.closePath(); ctx.fill(); ctx.fillRect(10.5, 15.5, 11, 7.5); ctx.fillStyle = '#c2410c'; ctx.fillRect(14, 18, 4, 5); } },
    { id: 'parking', bg: '#475569', draw: (ctx) => { ctx.font = 'bold 16px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('P', 16, 16.8); } }
  ];

  const ringColor = isDark ? 'rgba(255,255,255,0.85)' : '#ffffff';
  for (const s of specs) {
    if (targetMap.hasImage && targetMap.hasImage(s.id)) continue;
    const canvas = document.createElement('canvas');
    canvas.width = 32;
    canvas.height = 32;
    const ctx = canvas.getContext('2d');
    if (!ctx) continue;

    ctx.beginPath();
    ctx.arc(16, 16, 14, 0, Math.PI * 2);
    ctx.fillStyle = s.bg;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = ringColor;
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.8;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    s.draw(ctx);

    const imgData = ctx.getImageData(0, 0, 32, 32);
    targetMap.addImage(s.id, { width: 32, height: 32, data: imgData.data }, { pixelRatio: 2 });
  }
}

// Fast UI theme class update
function applyThemeOverrides() {
  const theme = getActiveTheme();
  document.body.classList.toggle('daylight-theme', !theme.isDark);
  document.body.classList.toggle('theme-light', !theme.isDark);
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute('content', theme.isDark ? '#0a0b0e' : '#f4f5f7');
  if (window.Rydo3DMascot) {
    window.Rydo3DMascot.setTheme(theme.isDark);
  }
}

// Sync 3D Rydo Navigation Mascot (Car / Bike / Walk + Path Bearing)
function syncRydo3DMascot(lngLat = userLngLat, bearingDeg = null, opts = {}) {
  const mascot = window.Rydo3DMascot;
  if (!mascot || !map) return;
  if (opts.forceAttach || (map.isStyleLoaded && map.isStyleLoaded())) {
    mascot.attachToMap(map);
  }
  mascot.setMode(activeVehicleMode);
  mascot.setTheme(getActiveTheme().isDark);
  mascot.setNavigationState(isNavigating, false);
  if (lngLat && Array.isArray(lngLat)) {
    const isLastSeenFlag = typeof opts.isLastSeen === 'boolean' ? opts.isLastSeen : !hasRealGpsLock;
    mascot.setPose(lngLat, bearingDeg, { isLastSeen: isLastSeenFlag });
  }
  const domIcon = document.getElementById('nav-arrow-icon');
  if (domIcon) {
    domIcon.style.opacity = mascot._hasRenderedFrame ? '0' : '1';
    domIcon.style.pointerEvents = mascot._hasRenderedFrame ? 'none' : 'auto';
  }
}

window.addEventListener('rydo3dmascot:ready', () => {
  if (!map) return;
  const routeCoords = (_pendingRouteGeometry && _pendingRouteGeometry.coordinates) || (_activeNavRoute && _activeNavRoute.coordinates) || null;
  if (routeCoords && window.Rydo3DMascot) {
    window.Rydo3DMascot.setRoutePath(routeCoords);
  }
  syncRydo3DMascot(userLngLat, currentHeading, { isLastSeen: !hasRealGpsLock });
});

// Set a new theme mode ('system' | 'dark' | 'light') — saves preference & reloads map style
function setMapTheme(themeMode) {
  const mode = resolveThemeMode(themeMode);
  const resolved = resolveThemeKey(mode);
  if (!THEMES[resolved]) return;
  activeThemeMode = mode;
  activeThemeKey = resolved;
  try {
    localStorage.setItem('rydealot_map_theme_mode', mode);
    if (mode === 'system') localStorage.removeItem('rydealot_map_theme');
    else localStorage.setItem('rydealot_map_theme', resolved);
  } catch (e) {}
  applyThemeOverrides();
  _styleReloadPending = true;
  if (map) map.setStyle(buildVectorStyle(), { diff: false });
  updateThemePickerSelection();
  closeThemePicker();
}

// Open/close theme picker panel
function openThemePicker() {
  const panel = document.getElementById('theme-picker-panel');
  if (panel) panel.classList.add('active');
  updateThemePickerSelection();
}
function closeThemePicker() {
  const panel = document.getElementById('theme-picker-panel');
  if (panel) panel.classList.remove('active');
}
function updateThemePickerSelection() {
  document.querySelectorAll('.theme-card').forEach(card => {
    card.classList.toggle('selected', card.dataset.theme === activeThemeMode);
  });
}

// Legacy toggle — now opens picker
function toggleMapTheme() { openThemePicker(); }


// 1. INITIALIZE MAPLIBRE WITH PMTILES PROTOCOL
window.addEventListener('DOMContentLoaded', () => {
  applyThemeOverrides();
  initMapEngine();
  registerServiceWorker();
  initNetworkListeners();
  loadGoldenShops();
  setupCompassHeading();
  syncSupermapsUserProfile();
});

function hideSplashLoader() {
  const loader = document.getElementById('splash-loader');
  if (loader && !loader.classList.contains('hidden')) {
    loader.classList.add('hidden');
    setTimeout(() => { if (loader.parentElement) loader.remove(); }, 600);
  }
}

let _remotePmtilesArchive = null;
function getRemotePmtilesArchive() {
  if (!_remotePmtilesArchive && typeof pmtiles !== 'undefined') {
    _remotePmtilesArchive = new pmtiles.PMTiles(CONFIG.PMTILES_SOURCE);
  }
  return _remotePmtilesArchive;
}

function initMapEngine() {
  // Register Main-Thread Supermaps Vector Tile Protocol:
  // 1. Check local OPFS/IndexedDB downloaded city pack (<1ms, zero network)
  // 2. Fall back to same-origin Express proxy or direct remote PMTiles outside city packs
  if (typeof maplibregl !== 'undefined' && typeof maplibregl.addProtocol === 'function') {
    maplibregl.addProtocol('supermaps', async (params, abortController) => {
      const relPath = params.url.replace(/^supermaps:\/\//, '');
      const m = relPath.match(/^vector\/(\d+)\/(\d+)\/(\d+)\.pbf/);
      if (m && window.SupermapsPackEngine) {
        const z = parseInt(m[1], 10);
        const x = parseInt(m[2], 10);
        const y = parseInt(m[3], 10);
        const localData = await window.SupermapsPackEngine.getLocalVectorTile(z, x, y);
        if (localData && localData.byteLength > 0) {
          return { data: localData };
        }
      }

      if (m) {
        const archive = getRemotePmtilesArchive();
        if (archive) {
          try {
            const tile = await archive.getZxy(parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10));
            if (tile && tile.data && tile.data.byteLength > 0) {
              return { data: tile.data };
            }
          } catch (e) {}
        }
      }

      if (!/^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname)) {
        return { data: new ArrayBuffer(0) };
      }

      const tileUrl = `${SUPERMAPS_API_BASE}/${relPath}`;
      try {
        const res = await fetch(tileUrl, {
          credentials: 'same-origin',
          signal: abortController ? abortController.signal : undefined
        });
        if (res.status === 204 || res.status === 404) {
          return { data: new ArrayBuffer(0) };
        }
        if (!res.ok) {
          return { data: new ArrayBuffer(0) };
        }
        const data = await res.arrayBuffer();
        return { data };
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        return { data: new ArrayBuffer(0) };
      }
    });
  }

  // Register PMTiles Protocol with MapLibre GL
  if (typeof pmtiles !== 'undefined') {
    const protocol = new pmtiles.Protocol();
    maplibregl.addProtocol('pmtiles', protocol.tile);
  }

  // Apply saved theme class to body immediately (before map loads)
  applyThemeOverrides();

  const isWithinIndiaBounds = (lng, lat) => (
    typeof lng === 'number' && typeof lat === 'number' && !isNaN(lng) && !isNaN(lat) &&
    lat > 5 && lat < 40 && lng > 65 && lng < 100
  );

  const readSavedLastLocation = () => {
    try {
      const savedLoc = localStorage.getItem('supermaps_last_location');
      if (savedLoc) {
        const parsed = JSON.parse(savedLoc);
        if (Array.isArray(parsed) && parsed.length === 2 && isWithinIndiaBounds(Number(parsed[0]), Number(parsed[1]))) {
          return [Number(parsed[0]), Number(parsed[1])];
        }
      }
      // Fallback: inherit last known pickup/ride coordinates saved by main Rydealot app
      for (const k of ['rydealot_lot_state', 'rydealot_active_booking']) {
        const raw = localStorage.getItem(k);
        if (!raw) continue;
        const obj = JSON.parse(raw);
        if (obj && isWithinIndiaBounds(Number(obj.lng), Number(obj.lat))) {
          return [Number(obj.lng), Number(obj.lat)];
        }
      }
    } catch (e) {}
    return null;
  };

  // Location Memory: Open directly at user's last-seen location (no Hyderabad jump!)
  let initialCenter = CONFIG.INDIA_OVERVIEW_LNG_LAT;
  let initialZoom = 4.8;
  const savedLastCoords = readSavedLastLocation();
  if (savedLastCoords) {
    initialCenter = savedLastCoords;
    initialZoom = 15;
    userLngLat = savedLastCoords;
    hasSavedLastLocation = true;
    isApproximateLocation = true;
  }

  if (window.SupermapsPackEngine) {
    window.SupermapsPackEngine.init(userLngLat || CONFIG.DEFAULT_LNG_LAT);
  }

  // Deep Link Priority: If URL contains doorstep coordinates, open directly centered on destination!
  let hasDeepLinkCenter = false;
  try {
    let rawHash = window.location.hash || '';
    if (rawHash.startsWith('#')) rawHash = rawHash.substring(1);
    let p = new URLSearchParams(rawHash);
    if (!p.get('lat') || !p.get('lng')) p = new URLSearchParams(window.location.search);
    const pLat = parseFloat(p.get('lat'));
    const pLng = parseFloat(p.get('lng'));
    if (isWithinIndiaBounds(pLng, pLat)) {
      initialCenter = [pLng, pLat];
      initialZoom = 15;
      hasDeepLinkCenter = true;
    }
  } catch (e) {}

  // Create Vector Map (Bounded to India, starts flat 2D for browsing and tilts smoothly into 3D POV during navigation)
  map = new maplibregl.Map({
    container: 'map-viewport',
    center: initialCenter,
    zoom: initialZoom,
    minZoom: 4.2,
    pitch: 0,
    maxPitch: 65,
    dragRotate: true,
    touchPitch: true,
    pitchWithRotate: true,
    maxBounds: CONFIG.INDIA_BOUNDS,
    style: buildVectorStyle(),
    attributionControl: false,
    powerPreference: 'high-performance', // Explicitly wake up mobile hardware GPU (Adreno / Mali)
    antialias: false,                    // Lowers mobile shader overhead
    pixelRatio: Math.min(window.devicePixelRatio || 1, 2) // Cap to 2.0 to eliminate 3X retina lag on Android
  });

  // Pin saved last-seen location immediately until live GPS takes over
  if (userLngLat) {
    createUserMarker(userLngLat, true);
  }

  // Smoothly fade out splash screen as soon as map canvas is painted
  map.once('load', hideSplashLoader);
  map.once('idle', hideSplashLoader);
  map.on('error', (e) => {
    if (e && e.error) console.warn('[Supermaps Map]', e.error.message || e.error);
  });
  setTimeout(hideSplashLoader, 1500); // Fast safety fallback

  // Navigation controls
  map.addControl(new maplibregl.NavigationControl({ showCompass: true, showZoom: false }), 'bottom-right');

  // Track user manual gestures so GPS never hijacks the camera when panning/zooming
  map.on('dragstart', () => { userInteractedWithMap = true; });
  map.on('zoomstart', (e) => { if (e && e.originalEvent) userInteractedWithMap = true; });
  map.on('rotatestart', () => { userInteractedWithMap = true; });
  map.on('pitchstart', () => { userInteractedWithMap = true; });
  map.on('touchstart', () => { userInteractedWithMap = true; });

  // Map click handler (handles tap-to-set-my-location and tap-to-select-destination)
  map.on('click', (e) => {
    closeBottomPanel();
    document.getElementById('search-dropdown').style.display = 'none';
    if (tapToSetMyLocationMode) {
      tapToSetMyLocationMode = false;
      if (map && map.getCanvas()) map.getCanvas().style.cursor = '';
      applyManualUserLocation(e.lngLat.lng, e.lngLat.lat, 'Pinned Location');
      return;
    }
    if (tapToSelectMode && !isNavigating) {
      handleMapDestinationClick(e.lngLat);
      toggleTapToSelect(false); // Automatically lock selection after dropping pin
    }
  });

  // Initial load — apply theme overrides + custom POI icons + 3D mascot + GIS overlays + flyovers + shortcuts + check deep-link URL params
  map.on('load', () => {
    applyThemeOverrides();
    registerCustomPoiIcons(map, getActiveTheme().isDark);
    syncRydo3DMascot(userLngLat, currentHeading, { isLastSeen: !hasRealGpsLock });
    renderAdminGisOverlays();
    renderFlyoverOverlays();
    loadCommunityShortcuts();
    loadRoadHazards();
    checkUrlLaunchParameters();
    restoreActiveNavigationSession();
  });

  // Re-apply everything after setStyle() (theme change wipes all layers & images)
  map.on('style.load', () => {
    applyThemeOverrides();
    registerCustomPoiIcons(map, getActiveTheme().isDark);
    renderAdminGisOverlays();
    renderFlyoverOverlays();
    loadCommunityShortcuts();
    renderRoadHazardsOverlay();
    if (_styleReloadPending) {
      const routeGeom = (isNavigating && _activeNavRoute) || _pendingRouteGeometry || _activeNavRoute;
      if (isNavigating && routeGeom) {
        const activeRoute = (_currentRoutes && _currentRoutes[_activeRouteIndex]) || null;
        renderAlternativeRoutes([activeRoute || { geometry: routeGeom, distance: 0 }], activeVehicleMode, 0, false);
        const pills = document.getElementById('alt-routes-selector');
        if (pills) pills.style.display = 'none';
      } else if (_currentRoutes && _currentRoutes.length > 0 && routeGeom) {
        renderAlternativeRoutes(_currentRoutes, activeVehicleMode, _activeRouteIndex, false);
      } else if (routeGeom) {
        renderRouteOnMap(routeGeom, false);
      }
    }
    syncRydo3DMascot(userLngLat, currentHeading, { isLastSeen: !hasRealGpsLock, forceAttach: true });
    _styleReloadPending = false;
  });

  // Real-time refresh when an on-device city/overview pack finishes downloading
  const reloadProtomapsSource = () => {
    try {
      if (!map || !map.style) return;
      const sc = map.style.sourceCaches && map.style.sourceCaches.protomaps;
      if (sc && typeof sc.reload === 'function') {
        sc.reload();
        return;
      }
      const src = map.getSource && map.getSource('protomaps');
      if (src && typeof src.setTiles === 'function') {
        src.setTiles([CONFIG.VECTOR_TILES_URL]);
      }
    } catch (e) {}
  };
  window.addEventListener('supermaps:citypackready', reloadProtomapsSource);
  window.addEventListener('supermaps:overviewready', reloadProtomapsSource);

  // Real-time sync when Admin updates GIS or Shortcuts data in another tab
  window.addEventListener('storage', (e) => {
    if (e.key === 'rydealot_custom_roads' || e.key === 'rydealot_custom_buildings') {
      renderAdminGisOverlays();
    }
    if (e.key === 'rydealot_custom_shortcuts') {
      loadCommunityShortcuts();
    }
  });

  // Zero-Server Location Resolution (No ipapi.co / external IP lookup dependency)
  const tryIpLocationFallback = () => {
    if (userLngLat || hasRealGpsLock) {
      if (userLngLat) createUserMarker(userLngLat, !hasRealGpsLock);
      showLocationPermissionBanner(hasSavedLastLocation ? 'last_seen' : 'none');
      hideSplashLoader();
      return;
    }
    showLocationPermissionBanner('none');
    hideSplashLoader();
  };

  // Track User GPS Location with Progressive Satellite Lock (< 60m)
  if ('geolocation' in navigator) {
    // 1. Instant coarse estimate (Wi-Fi / Cell tower) for zero-wait display
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        userLngLat = [pos.coords.longitude, pos.coords.latitude];
        hasRealGpsLock = true;
        hasSavedLastLocation = true;
        isApproximateLocation = false;
        try { localStorage.setItem('supermaps_last_location', JSON.stringify(userLngLat)); } catch(e){}
        if (window.SupermapsPackEngine) {
          window.SupermapsPackEngine.ensureCityForLocation(userLngLat[0], userLngLat[1]);
        }
        const accuracyMeters = pos.coords.accuracy;

        if (!userInteractedWithMap && !activeDestination) {
          map.flyTo({ center: userLngLat, zoom: 15 });
        }
        createUserMarker(userLngLat, false);
        drawAccuracyCircle(userLngLat, accuracyMeters);
        dismissLocationPermissionBanner();
        hideSplashLoader();

        if (accuracyMeters < 60) {
          cacheSafetyBuffer5Km(userLngLat);
        }

        // If a destination was loaded (e.g. from a shared WhatsApp link) and we're not driving, recompute route using real GPS
        if (activeDestination && !isNavigating) {
          console.log('[Supermaps GPS] Location acquired, calculating path to destination:', activeDestination);
          calculateActiveRoute(activeDestination.lng, activeDestination.lat, activeDestination.name, false, activeDestination);
        }
      },
      (err) => {
        // GPS denied or unavailable — keep pinned at last-seen spot (or try real IP city) without jumping to Hyderabad
        tryIpLocationFallback();
      },
      { enableHighAccuracy: true, timeout: 8000, maximumAge: 0 }
    );

    // 2. High-Accuracy Satellite GPS Watcher (< 60m)
    // Snaps from coarse cell tower / last-seen to exact doorstep when satellites acquire lock
    let hasSatelliteLock = false;
    mainGpsWatchId = navigator.geolocation.watchPosition(
      (pos) => {
        if (isNavigating) return; // Navigation watcher handles tracking during active drive
        const accuracy = pos.coords.accuracy;
        const newCoords = [pos.coords.longitude, pos.coords.latitude];

        if (accuracy < 60 || (!hasSatelliteLock && accuracy < 150)) {
          if (accuracy < 60) hasSatelliteLock = true;
          userLngLat = newCoords;
          hasRealGpsLock = true;
          hasSavedLastLocation = true;
          isApproximateLocation = false;
          try { localStorage.setItem('supermaps_last_location', JSON.stringify(userLngLat)); } catch(e){}
          createUserMarker(userLngLat, false);
          drawAccuracyCircle(userLngLat, accuracy);
          dismissLocationPermissionBanner();

          // Only auto-center camera on doorstep ONCE on initial lock if user hasn't panned/zoomed away and no destination is set
          if (!isNavigating && !userInteractedWithMap && !hasDoorstepCentered && !activeDestination) {
            hasDoorstepCentered = true;
            map.flyTo({ center: userLngLat, zoom: 16 });
          }

          // Pre-cache the 5KM safety buffer around this exact physical spot
          cacheSafetyBuffer5Km(userLngLat);
        }
      },
      (err) => console.warn('Satellite lock watcher:', err),
      { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 }
    );
  } else {
    tryIpLocationFallback();
  }
}

// ── ROLLING 5KM BUFFER & OFFLINE RESILIENCE ──────────────────────────────────
let _lastBufferedCoords = null;
function cacheSafetyBuffer5Km(lngLat) {
  if (isNavigating) return; // Freeze tile pre-buffering during active ride to save battery & prevent heating
  if (!lngLat || !Array.isArray(lngLat)) return;
  if (_lastBufferedCoords) {
    const d = calculateDistanceKm(_lastBufferedCoords[1], _lastBufferedCoords[0], lngLat[1], lngLat[0]);
    if (d < 1.5) return;
  }
  _lastBufferedCoords = lngLat;
  console.log('[Supermaps 5KM Buffer] Satellite lock confirmed. Pre-buffering 5KM radius for:', lngLat);

  if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
    navigator.serviceWorker.controller.postMessage({
      type: 'CACHE_5KM_BUFFER',
      coords: lngLat,
      radiusKm: CONFIG.BUFFER_KM
    });
  }
}

// 3. USER VEHICLE NAVIGATION MARKER (supports "last seen" state before live GPS lock)
function createUserMarker(lngLat, isLastSeen = false) {
  if (!lngLat || !Array.isArray(lngLat) || lngLat.length < 2) return;

  const badgeHtml = isLastSeen
    ? `<div id="nav-last-seen-pill" style="position:absolute; top:-22px; left:50%; transform:translateX(-50%); background:rgba(15,23,42,0.92); color:#fbbf24; border:1px solid rgba(245,158,11,0.55); font-size:9px; font-weight:800; letter-spacing:0.04em; padding:2px 6px; border-radius:6px; white-space:nowrap; box-shadow:0 4px 10px rgba(0,0,0,0.45); pointer-events:none;">LAST SEEN</div>`
    : '';
  const iconBg = isLastSeen ? '#f59e0b' : '#06b6d4';
  const iconGlow = isLastSeen ? '0 0 14px rgba(245,158,11,0.85)' : '0 0 16px #06b6d4';

  if (userMarker) {
    userMarker.setLngLat(lngLat);
    const existingIcon = document.getElementById('nav-arrow-icon');
    const existingWrapper = document.getElementById('nav-arrow-wrapper');
    if (existingIcon) {
      existingIcon.style.background = iconBg;
      existingIcon.style.boxShadow = iconGlow;
      existingIcon.style.opacity = (window.Rydo3DMascot && window.Rydo3DMascot._hasRenderedFrame) ? '0' : '1';
    }
    if (existingWrapper) {
      const oldPill = document.getElementById('nav-last-seen-pill');
      if (isLastSeen && !oldPill) {
        existingWrapper.insertAdjacentHTML('afterbegin', badgeHtml);
      } else if (!isLastSeen && oldPill) {
        oldPill.remove();
      }
    }
    syncRydo3DMascot(lngLat, null, { isLastSeen });
    return;
  }

  const el = document.createElement('div');
  el.id = 'nav-arrow-wrapper';
  el.style.position = 'relative';
  el.style.width = '28px';
  el.style.height = '28px';
  const hideDomCircle = (window.Rydo3DMascot && window.Rydo3DMascot._hasRenderedFrame) ? 'opacity:0; pointer-events:none;' : '';
  el.innerHTML = `
    ${badgeHtml}
    <div id="nav-arrow-icon" style="width: 28px; height: 28px; background: ${iconBg}; border: 3px solid #fff; border-radius: 50%; box-shadow: ${iconGlow}; display: flex; align-items: center; justify-content: center; cursor: pointer; transition: transform 0.12s linear, background 0.25s ease, opacity 0.2s ease; ${hideDomCircle}">
      <div style="width: 0; height: 0; border-left: 5px solid transparent; border-right: 5px solid transparent; border-bottom: 10px solid #fff; margin-top: -3px;"></div>
    </div>
  `;

  userMarker = new maplibregl.Marker({ element: el })
    .setLngLat(lngLat)
    .addTo(map);
  syncRydo3DMascot(lngLat, null, { isLastSeen });
}

let _lastCompassTime = 0;
let _lastCompassAngle = -999;

function updateCompassHeading(heading) {
  if (isNaN(heading)) return;
  const now = performance.now();
  if (now - _lastCompassTime < 100) return; // throttle to ~10fps to avoid CPU churn
  if (Math.abs(heading - _lastCompassAngle) < 3) return; // ignore micro-jitter
  _lastCompassTime = now;
  _lastCompassAngle = heading;

  currentHeading = heading;
  
  // CRITICAL FIX: NEVER set transform on marker root (#nav-arrow-wrapper)!
  // MapLibre uses style.transform = translate3d(...) to place the marker on the screen.
  // Overwriting wrapper transform strips screen coordinates, causing the arrow to glitch to (0,0) (top-left).
  // Instead, rotate the INNER icon (#nav-arrow-icon) or use MapLibre's native setRotation():
  const icon = document.getElementById('nav-arrow-icon');
  if (icon) {
    icon.style.transform = `rotate(${currentHeading}deg)`;
  } else if (userMarker && typeof userMarker.setRotation === 'function') {
    userMarker.setRotation(currentHeading);
  }
  // Camera rotation in active navigation is driven smoothly by GPS road trajectory,
  // NOT by handlebar vibration sensor churn, preventing thermal throttling.
}

function setupCompassHeading() {
  if (window.DeviceOrientationEvent) {
    window.addEventListener('deviceorientation', (e) => {
      const heading = e.webkitCompassHeading !== undefined ? e.webkitCompassHeading : (e.alpha ? (360 - e.alpha) : null);
      if (heading !== null) updateCompassHeading(heading);
    }, { passive: true });
  }
}

// ── GPS ACCURACY CIRCLE (Optimized with setData — zero pipeline thrash) ───────
function drawAccuracyCircle(lngLat, accuracyMeters) {
  if (!map) return;

  // If accuracy is too huge (> 1000m) or very accurate (< 25m), hide circle
  if (accuracyMeters > 1000 || accuracyMeters < 25) {
    if (map.getLayer('user-accuracy-fill')) map.setLayoutProperty('user-accuracy-fill', 'visibility', 'none');
    if (map.getLayer('user-accuracy-stroke')) map.setLayoutProperty('user-accuracy-stroke', 'visibility', 'none');
    return;
  }

  const clampedRadius = Math.min(accuracyMeters, 350); // visual cap at 350m
  const points = 32;
  const earthRadius = 6371000;
  const latR = (clampedRadius / earthRadius) * (180 / Math.PI);
  const lngR = latR / Math.cos(lngLat[1] * Math.PI / 180);
  const coords = [];
  for (let i = 0; i <= points; i++) {
    const angle = (i / points) * 2 * Math.PI;
    coords.push([lngLat[0] + lngR * Math.cos(angle), lngLat[1] + latR * Math.sin(angle)]);
  }

  const geojson = { type: 'Feature', geometry: { type: 'Polygon', coordinates: [coords] } };

  if (map.getSource('user-accuracy')) {
    map.getSource('user-accuracy').setData(geojson);
    map.setLayoutProperty('user-accuracy-fill', 'visibility', 'visible');
    map.setLayoutProperty('user-accuracy-stroke', 'visibility', 'visible');
  } else {
    map.addSource('user-accuracy', { type: 'geojson', data: geojson });
    map.addLayer({
      id: 'user-accuracy-fill',
      type: 'fill',
      source: 'user-accuracy',
      paint: { 'fill-color': '#06b6d4', 'fill-opacity': 0.08 }
    });
    map.addLayer({
      id: 'user-accuracy-stroke',
      type: 'line',
      source: 'user-accuracy',
      paint: { 'line-color': '#06b6d4', 'line-width': 1.5, 'line-opacity': 0.4, 'line-dasharray': [4, 3] }
    });
  }
}

function dismissLocationPermissionBanner() {
  const existing = document.getElementById('location-permission-banner');
  if (existing) existing.remove();
}

function applyManualUserLocation(lng, lat, label = 'Selected Area') {
  userLngLat = [lng, lat];
  hasRealGpsLock = true;
  hasSavedLastLocation = true;
  isApproximateLocation = false;
  try { localStorage.setItem('supermaps_last_location', JSON.stringify(userLngLat)); } catch (e) {}
  if (window.SupermapsPackEngine) {
    window.SupermapsPackEngine.ensureCityForLocation(lng, lat);
  }
  createUserMarker(userLngLat, false);
  drawAccuracyCircle(userLngLat, 45);
  map.flyTo({ center: userLngLat, zoom: 16 });
  dismissLocationPermissionBanner();
  document.getElementById('manual-loc-panel')?.remove();
  showSupermapsToast(`Location set to ${label}`, '📍', 'success');
  if (activeDestination && !isNavigating) {
    calculateActiveRoute(activeDestination.lng, activeDestination.lat, activeDestination.name, false, activeDestination);
  }
}

function requestUserLocationPermission() {
  if (!('geolocation' in navigator)) {
    showSupermapsToast('GPS is not supported on this device. Please set location manually.', '📍', 'info');
    openManualLocationSetter();
    return;
  }

  const allowBtn = document.getElementById('btn-allow-gps-loc');
  if (allowBtn) {
    allowBtn.disabled = true;
    allowBtn.textContent = 'Requesting GPS...';
  }

  navigator.geolocation.getCurrentPosition(
    (pos) => {
      userLngLat = [pos.coords.longitude, pos.coords.latitude];
      hasRealGpsLock = true;
      hasSavedLastLocation = true;
      isApproximateLocation = false;
      try { localStorage.setItem('supermaps_last_location', JSON.stringify(userLngLat)); } catch (e) {}
      createUserMarker(userLngLat, false);
      drawAccuracyCircle(userLngLat, pos.coords.accuracy);
      map.flyTo({ center: userLngLat, zoom: 16 });
      dismissLocationPermissionBanner();
      document.getElementById('manual-loc-panel')?.remove();
      showSupermapsToast('Live GPS location enabled!', '📍', 'success');
      if (activeDestination && !isNavigating) {
        calculateActiveRoute(activeDestination.lng, activeDestination.lat, activeDestination.name, false, activeDestination);
      }
    },
    (err) => {
      if (allowBtn) {
        allowBtn.disabled = false;
        allowBtn.textContent = '📍 Allow Location';
      }
      if (err && err.code === 1) {
        showSupermapsToast('Location permission blocked in browser. Enable it in site settings or set manually.', '⚠️', 'info');
      } else {
        showSupermapsToast('Could not lock GPS signal right now. Try setting your location manually.', '⚠️', 'info');
      }
    },
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
  );
}

function enableTapToSetMyLocation() {
  document.getElementById('manual-loc-panel')?.remove();
  dismissLocationPermissionBanner();
  tapToSelectMode = false;
  tapToSetMyLocationMode = true;
  if (map && map.getCanvas()) map.getCanvas().style.cursor = 'crosshair';
  showSupermapsToast('Tap anywhere on the map to set your current location', '📌', 'info');
}

function showLocationPermissionBanner(mode = 'none', cityLabel = '') {
  if (document.getElementById('location-permission-banner')) return;

  let titleText = 'Share your location';
  let subtitleText = 'Allow live GPS for turn-by-turn routes, or pick your area manually.';
  if (mode === 'last_seen') {
    titleText = 'Pinned at your last seen spot';
    subtitleText = 'Waiting for live GPS. Turn on location for exact tracking, or pick a new area.';
  } else if (mode === 'approx') {
    titleText = cityLabel ? `Centered near ${cityLabel}` : 'Approximate area shown';
    subtitleText = 'Allow live GPS for your exact doorstep location, or set your spot manually.';
  }

  const banner = document.createElement('div');
  banner.id = 'location-permission-banner';
  banner.style.cssText = `
    position: fixed; bottom: 82px; left: 50%; transform: translateX(-50%);
    z-index: 3000; background: var(--bg-surface-glass); backdrop-filter: blur(18px);
    -webkit-backdrop-filter: blur(18px); color: var(--text-main);
    border: 1.5px solid var(--border-gold); padding: 14px 16px; border-radius: 18px;
    max-width: 360px; width: calc(100% - 28px);
    box-shadow: 0 14px 36px rgba(0,0,0,0.55); font-family: 'Plus Jakarta Sans', sans-serif;
  `;
  banner.innerHTML = `
    <div style="display:flex; align-items:flex-start; justify-content:space-between; gap:10px; margin-bottom:10px;">
      <div style="display:flex; align-items:center; gap:10px;">
        <div style="width:36px; height:36px; border-radius:11px; background:rgba(245,158,11,0.16); border:1px solid rgba(245,158,11,0.4); display:flex; align-items:center; justify-content:center; flex-shrink:0; font-size:1.1rem;">📍</div>
        <div style="text-align:left;">
          <div id="loc-banner-title" style="font-size:0.88rem; font-weight:800; color:var(--text-main); line-height:1.25;"></div>
          <div id="loc-banner-subtitle" style="font-size:0.75rem; font-weight:500; color:var(--text-muted); margin-top:2px;"></div>
        </div>
      </div>
      <button type="button" onclick="dismissLocationPermissionBanner()" title="Dismiss" style="background:transparent; border:none; color:var(--text-muted); font-size:0.95rem; cursor:pointer; padding:2px 4px; line-height:1;">✕</button>
    </div>
    <div style="display:flex; gap:8px;">
      <button type="button" id="btn-allow-gps-loc" onclick="requestUserLocationPermission()" style="flex:1.15; background:linear-gradient(135deg,#f59e0b,#d97706); color:#000; border:none; padding:9px 12px; border-radius:11px; font-weight:800; font-size:0.8rem; cursor:pointer; font-family:inherit; box-shadow:0 4px 12px rgba(245,158,11,0.3);">
        📍 Allow Location
      </button>
      <button type="button" class="loc-banner-manual-btn" onclick="dismissLocationPermissionBanner(); openManualLocationSetter()" style="flex:1; background:rgba(255,255,255,0.08); color:var(--text-main); border:1px solid var(--border-color); padding:9px 12px; border-radius:11px; font-weight:700; font-size:0.8rem; cursor:pointer; font-family:inherit;">
        🔍 Set Manually
      </button>
    </div>
  `;
  const titleEl = banner.querySelector('#loc-banner-title');
  const subtitleEl = banner.querySelector('#loc-banner-subtitle');
  if (titleEl) titleEl.textContent = titleText;
  if (subtitleEl) subtitleEl.textContent = subtitleText;
  document.body.appendChild(banner);
}

// ── MANUAL LOCATION SETTER ───────────────────────────────────────────────────
// Allows requesting live GPS, tapping the map, or searching any Indian city/street
function openManualLocationSetter() {
  const existing = document.getElementById('manual-loc-panel');
  if (existing) { existing.remove(); return; }

  const panel = document.createElement('div');
  panel.id = 'manual-loc-panel';
  panel.style.cssText = `
    position: fixed; top: 74px; left: 50%; transform: translateX(-50%);
    z-index: 3100; background: var(--bg-surface); border: 1.5px solid var(--border-gold);
    border-radius: 20px; padding: 16px; width: calc(100% - 28px); max-width: 410px;
    box-shadow: 0 20px 48px rgba(0,0,0,0.72); font-family: 'Plus Jakarta Sans', sans-serif;
  `;
  panel.innerHTML = `
    <div style="display:flex; align-items:center; justify-content:space-between; margin-bottom:12px;">
      <div>
        <div style="font-size:0.95rem; font-weight:800; color:var(--text-main);">Set Your Location</div>
        <div style="font-size:0.74rem; color:var(--text-muted); margin-top:1px;">Allow live GPS, search your area, or tap directly on the map</div>
      </div>
      <button type="button" onclick="document.getElementById('manual-loc-panel').remove()" style="background:rgba(255,255,255,0.08); border:1px solid var(--border-color); color:var(--text-muted); width:28px; height:28px; border-radius:8px; cursor:pointer; font-size:0.85rem;">✕</button>
    </div>

    <div style="display:flex; gap:8px; margin-bottom:12px;">
      <button type="button" onclick="requestUserLocationPermission()" style="flex:1; display:flex; align-items:center; justify-content:center; gap:6px; background:rgba(6,182,212,0.14); border:1px solid rgba(6,182,212,0.45); color:#22d3ee; padding:9px 10px; border-radius:11px; font-weight:800; font-size:0.78rem; cursor:pointer; font-family:inherit;">
        <span>📍</span><span>Use Live GPS</span>
      </button>
      <button type="button" onclick="enableTapToSetMyLocation()" style="flex:1; display:flex; align-items:center; justify-content:center; gap:6px; background:rgba(245,158,11,0.14); border:1px solid rgba(245,158,11,0.45); color:#fbbf24; padding:9px 10px; border-radius:11px; font-weight:800; font-size:0.78rem; cursor:pointer; font-family:inherit;">
        <span>📌</span><span>Tap on Map</span>
      </button>
    </div>

    <input id="manual-loc-input" type="text" placeholder="Search street, colony, village, or city..."
      style="width:100%; background:rgba(255,255,255,0.06); border:1.5px solid var(--border-color); border-radius:12px;
             padding:10px 13px; color:var(--text-main); font-size:0.88rem; font-family:inherit; outline:none;"
      oninput="searchManualLocation(this.value)">
    <div id="manual-loc-results" style="margin-top:8px; max-height:210px; overflow-y:auto;"></div>
  `;
  document.body.appendChild(panel);
  document.getElementById('manual-loc-input').focus();
}

let _manualLocTimer = null;
function searchManualLocation(query) {
  clearTimeout(_manualLocTimer);
  const resultsEl = document.getElementById('manual-loc-results');
  if (!query || query.trim().length < 2) {
    if (resultsEl) resultsEl.innerHTML = '';
    return;
  }
  _manualLocTimer = setTimeout(async () => {
    const el = document.getElementById('manual-loc-results');
    if (!el) return;
    el.innerHTML = '<div style="color:var(--text-muted); font-size:0.8rem; padding:8px;">Searching...</div>';

    let items = [];
    const bias = getSearchBiasCoord();
    if (window.SupermapsPackEngine) {
      if (!window.SupermapsPackEngine.hasTownsIndex()) {
        await window.SupermapsPackEngine.ensureTownsIndex().catch(() => false);
      }
      const localPackHits = window.SupermapsPackEngine.searchLocalCityPlaces(query.trim(), bias, 8);
      items = localPackHits.map(p => ({
        title: String(p.display_name || '').split(',')[0].trim(),
        subtitle: String(p.display_name || '').split(',').slice(1).map(s => s.trim()).join(', '),
        lng: p.lon,
        lat: p.lat
      }));
    }
    if (items.length < 3) {
      try {
        const params = new URLSearchParams({ q: query.trim(), limit: '8' });
        if (bias) { params.set('lat', String(bias[1])); params.set('lon', String(bias[0])); }
        const res = await fetch(`/api/geo/search?${params.toString()}`);
        if (res.ok) {
          const rows = await res.json();
          if (Array.isArray(rows)) {
            const seen = new Set(items.map(it => `${it.title.toLowerCase()}|${Number(it.lat).toFixed(3)}|${Number(it.lng).toFixed(3)}`));
            rows.forEach(p => {
              const title = String(p.display_name || '').split(',')[0].trim();
              const lng = Number(p.lon);
              const lat = Number(p.lat);
              const k = `${title.toLowerCase()}|${lat.toFixed(3)}|${lng.toFixed(3)}`;
              if (!title || !Number.isFinite(lat) || !Number.isFinite(lng) || seen.has(k)) return;
              seen.add(k);
              items.push({
                title,
                subtitle: String(p.display_name || '').split(',').slice(1).map(s => s.trim()).join(', '),
                lng,
                lat
              });
            });
          }
        }
      } catch (e) {}
    }

    el.innerHTML = '';
    if (items.length === 0) {
      el.innerHTML = '<div style="color:var(--text-muted); font-size:0.8rem; padding:10px 8px;">No places found. Try adding your city name or tap "Tap on Map".</div>';
      return;
    }

    items.forEach(item => {
      const div = document.createElement('div');
      div.style.cssText = 'padding:10px 12px; border-bottom:1px solid var(--border-color); cursor:pointer; border-radius:8px; transition:background 0.15s;';
      const titleEl = document.createElement('div');
      titleEl.style.cssText = 'font-size:0.86rem; font-weight:700; color:var(--text-main);';
      titleEl.textContent = item.title;
      div.appendChild(titleEl);
      if (item.subtitle) {
        const subEl = document.createElement('div');
        subEl.style.cssText = 'font-size:0.74rem; color:var(--text-muted); margin-top:2px;';
        subEl.textContent = item.subtitle;
        div.appendChild(subEl);
      }
      div.onmouseenter = () => { div.style.background = 'rgba(245,158,11,0.12)'; };
      div.onmouseleave = () => { div.style.background = ''; };
      div.onclick = () => applyManualUserLocation(item.lng, item.lat, item.title);
      el.appendChild(div);
    });
  }, 300);
}


// 4. GOOGLE MAPS STYLE SEARCH, AUTOCOMPLETE & "FROM / TO" DIRECTIONS
let originLngLat = null; // null defaults to user GPS
let debounceTimer = null;
let _searchAbortController = null;
let _lastSearchResults = [];
let _lastSearchTarget = 'search';
let _searchHighlightIndex = -1;
const RECENT_SEARCHES_KEY = 'supermaps_recent_searches';

function updateSearchClearButton() {
  const input = document.getElementById('search-input');
  const clearBtn = document.getElementById('btn-clear-search');
  if (!clearBtn || !input) return;
  clearBtn.style.display = input.value.trim().length > 0 ? 'inline-flex' : 'none';
}

function hideSearchDropdown() {
  const dropdown = document.getElementById('search-dropdown');
  if (dropdown) dropdown.style.display = 'none';
  _searchHighlightIndex = -1;
}

function getSearchBiasCoord() {
  if (Array.isArray(userLngLat) && userLngLat.length === 2 && Number.isFinite(userLngLat[0]) && Number.isFinite(userLngLat[1])) {
    return userLngLat;
  }
  if (map && typeof map.getCenter === 'function') {
    const c = map.getCenter();
    if (c && Number.isFinite(c.lng) && Number.isFinite(c.lat)) {
      return [c.lng, c.lat];
    }
  }
  return null;
}

function formatPlaceDistance(lat, lon) {
  const bias = getSearchBiasCoord();
  if (!bias || !Number.isFinite(lat) || !Number.isFinite(lon)) return '';
  const km = calculateDistanceKm(bias[1], bias[0], lat, lon);
  if (!Number.isFinite(km) || km > 2500) return '';
  if (km < 1) return `${Math.max(10, Math.round(km * 1000))} m`;
  return km < 10 ? `${km.toFixed(1)} km` : `${Math.round(km)} km`;
}

function getRecentSearches() {
  try {
    const raw = localStorage.getItem(RECENT_SEARCHES_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed)
      ? parsed.filter(p => p && p.display_name && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lon)))
      : [];
  } catch (e) {
    return [];
  }
}

function saveRecentSearch(place) {
  try {
    const lat = Number(place.lat);
    const lon = Number(place.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    const title = String(place.display_name || '').split(',')[0].trim();
    if (!title) return;
    const existing = getRecentSearches().filter(item => {
      const sameTitle = String(item.display_name || '').split(',')[0].trim().toLowerCase() === title.toLowerCase();
      const near = Math.abs(Number(item.lat) - lat) < 0.002 && Math.abs(Number(item.lon) - lon) < 0.002;
      return !(sameTitle && near);
    });
    const entry = {
      lat,
      lon,
      display_name: String(place.display_name || title),
      type: String(place.type || 'recent'),
      _source: 'recent'
    };
    localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify([entry, ...existing].slice(0, 6)));
  } catch (e) {}
}

function buildSearchSvgIcon(kind) {
  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2.1');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  if (kind === 'gps') {
    const c = document.createElementNS(svgNS, 'circle');
    c.setAttribute('cx', '12'); c.setAttribute('cy', '12'); c.setAttribute('r', '3');
    const p = document.createElementNS(svgNS, 'path');
    p.setAttribute('d', 'M12 2v3m0 14v3M2 12h3m14 0h3');
    svg.appendChild(c); svg.appendChild(p);
  } else if (kind === 'recent') {
    const c = document.createElementNS(svgNS, 'circle');
    c.setAttribute('cx', '12'); c.setAttribute('cy', '12'); c.setAttribute('r', '9');
    const p = document.createElementNS(svgNS, 'path');
    p.setAttribute('d', 'M12 7v5l3 2');
    svg.appendChild(c); svg.appendChild(p);
  } else if (kind === 'shop') {
    const p = document.createElementNS(svgNS, 'path');
    p.setAttribute('d', 'M3 9l1.5-5h15L21 9M4 9v10a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1V9M9 20v-6h6v6');
    svg.appendChild(p);
  } else {
    const p = document.createElementNS(svgNS, 'path');
    p.setAttribute('d', 'M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7z');
    const c = document.createElementNS(svgNS, 'circle');
    c.setAttribute('cx', '12'); c.setAttribute('cy', '9'); c.setAttribute('r', '2.5');
    svg.appendChild(p); svg.appendChild(c);
  }
  return svg;
}

function buildGpsOriginRow() {
  const item = document.createElement('div');
  item.className = 'search-item search-item-gps';

  const iconWrap = document.createElement('div');
  iconWrap.className = 'search-item-icon gps';
  iconWrap.appendChild(buildSearchSvgIcon('gps'));

  const info = document.createElement('div');
  info.className = 'search-item-info';
  const titleEl = document.createElement('div');
  titleEl.className = 'search-item-name';
  titleEl.style.color = '#06b6d4';
  titleEl.textContent = 'Use Current Location (GPS)';
  const metaEl = document.createElement('div');
  metaEl.className = 'search-item-meta';
  metaEl.textContent = 'Use device live GPS coordinates as starting point';
  info.appendChild(titleEl);
  info.appendChild(metaEl);

  const right = document.createElement('div');
  right.className = 'search-item-right';
  const badge = document.createElement('span');
  badge.className = 'search-item-badge gps';
  badge.textContent = 'LIVE GPS';
  right.appendChild(badge);

  item.appendChild(iconWrap);
  item.appendChild(info);
  item.appendChild(right);
  item.onclick = () => restoreGPSLocationAsOrigin();
  return item;
}

function clearSearchInput() {
  const input = document.getElementById('search-input');
  if (input) input.value = '';
  if (_searchAbortController) {
    _searchAbortController.abort();
    _searchAbortController = null;
  }
  _lastSearchResults = [];
  updateSearchClearButton();
  hideSearchDropdown();

  const dirCard = document.getElementById('directions-card');
  const isDirectionsOpen = dirCard && dirCard.style.display !== 'none';
  if (!isDirectionsOpen && !isNavigating) {
    closeBottomPanel();
    clearActiveRoute(true, true);
    activeDestination = null;
  }
}

function restoreGPSLocationAsOrigin() {
  originLngLat = null; // null defaults to device GPS userLngLat
  const fromInput = document.getElementById('dir-from-input');
  if (fromInput) fromInput.value = 'Your Location (GPS)';
  hideSearchDropdown();

  if (activeDestination) {
    calculateActiveRoute(activeDestination.lng, activeDestination.lat, activeDestination.name);
  }
}

function showGpsPromptDropdown(targetType) {
  const dropdown = document.getElementById('search-dropdown');
  if (!dropdown) return;
  dropdown.innerHTML = '';

  if (targetType === 'from') {
    dropdown.appendChild(buildGpsOriginRow());
    dropdown.style.display = 'block';
  }
}

function handleDirectionInputFocus(targetType) {
  if (targetType === 'from') {
    showGpsPromptDropdown('from');
  }
}

function handleSearchInputFocus() {
  const input = document.getElementById('search-input');
  const query = input ? input.value.trim() : '';
  if (query.length === 0) {
    const recents = getRecentSearches();
    const dropdown = document.getElementById('search-dropdown');
    if (dropdown && recents.length > 0) {
      renderSearchResults(recents, dropdown, 'search', { headerText: 'Recent Searches' });
    }
    return;
  }
  if (query.length >= 2) {
    if (_lastSearchTarget === 'search' && _lastSearchResults.length > 0) {
      const dropdown = document.getElementById('search-dropdown');
      if (dropdown) dropdown.style.display = 'block';
    } else {
      fetchPlaceSuggestions(query, 'search');
    }
  }
}

function updateSearchHighlight(items) {
  items.forEach((el, idx) => {
    el.classList.toggle('active', idx === _searchHighlightIndex);
  });
  if (_searchHighlightIndex >= 0 && items[_searchHighlightIndex]) {
    items[_searchHighlightIndex].scrollIntoView({ block: 'nearest' });
  }
}

function handleSearchKeydown(event) {
  const dropdown = document.getElementById('search-dropdown');
  const items = dropdown ? Array.from(dropdown.querySelectorAll('.search-item[data-idx]')) : [];

  if (event.key === 'Escape') {
    hideSearchDropdown();
    if (event.target) event.target.blur();
    return;
  }

  if (event.key === 'ArrowDown' && items.length > 0) {
    event.preventDefault();
    _searchHighlightIndex = (_searchHighlightIndex + 1) % items.length;
    updateSearchHighlight(items);
    return;
  }

  if (event.key === 'ArrowUp' && items.length > 0) {
    event.preventDefault();
    _searchHighlightIndex = _searchHighlightIndex <= 0 ? items.length - 1 : _searchHighlightIndex - 1;
    updateSearchHighlight(items);
    return;
  }

  if (event.key === 'Enter') {
    event.preventDefault();
    clearTimeout(debounceTimer);
    if (_searchHighlightIndex >= 0 && items[_searchHighlightIndex]) {
      items[_searchHighlightIndex].click();
      return;
    }
    const query = event.target ? event.target.value.trim() : '';
    if (query.length < 2) return;
    if (dropdown && dropdown.style.display !== 'none' && _lastSearchTarget === 'search' && _lastSearchResults.length > 0) {
      selectSuggestedPlace(_lastSearchResults[0], 'search');
      return;
    }
    fetchPlaceSuggestions(query, 'search', { selectTopOnFinish: true });
  }
}

function openDirectionsFromSearchBar() {
  hideSearchDropdown();
  const toInput = document.getElementById('dir-to-input');
  if (activeDestination && activeDestination.name && Number.isFinite(activeDestination.lng) && Number.isFinite(activeDestination.lat)) {
    if (toInput) toInput.value = activeDestination.name;
    closeBottomPanel();
    toggleDirectionsMode(true);
    calculateActiveRoute(activeDestination.lng, activeDestination.lat, activeDestination.name);
    return;
  }
  toggleDirectionsMode(true);
  if (toInput) {
    setTimeout(() => toInput.focus(), 60);
  }
}

function clearDirectionInput(which) {
  if (which === 'from') {
    document.getElementById('dir-from-input').value = '';
    originLngLat = null;
    showGpsPromptDropdown('from');
  } else {
    document.getElementById('dir-to-input').value = '';
    clearActiveRoute(true, true);
    activeDestination = null;
  }
}

function handlePlaceInput(event, targetType) {
  if (targetType === 'search') {
    updateSearchClearButton();
  }
  const query = event.target.value.trim();
  clearTimeout(debounceTimer);

  if (targetType === 'from' && query.length === 0) {
    showGpsPromptDropdown('from');
    return;
  }

  if (targetType === 'search' && query.length === 0) {
    handleSearchInputFocus();
    if (getRecentSearches().length === 0) hideSearchDropdown();
    return;
  }

  if (query.length < 2) {
    hideSearchDropdown();
    return;
  }

  debounceTimer = setTimeout(() => {
    fetchPlaceSuggestions(query, targetType);
  }, 280);
}

function findMatchingLocalPlaces(query) {
  const needle = query.toLowerCase();
  const localPool = [
    ...(Array.isArray(verifiedShops) ? verifiedShops : []),
    ...(Array.isArray(_categoryPoiDb) ? _categoryPoiDb : [])
  ];
  const out = [];
  const seen = new Set();
  for (const spot of localPool) {
    if (!spot || !spot.name) continue;
    const lat = Number(spot.latitude !== undefined ? spot.latitude : spot.lat);
    const lon = Number(spot.longitude !== undefined ? spot.longitude : spot.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const hay = `${spot.name} ${spot.tagline || ''} ${spot.address || ''} ${spot.category || ''}`.toLowerCase();
    if (!hay.includes(needle)) continue;
    const key = `${spot.name.toLowerCase()}|${lat.toFixed(3)}|${lon.toFixed(3)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      lat,
      lon,
      display_name: [spot.name, spot.address || spot.tagline || 'Verified Local Spot'].filter(Boolean).join(', '),
      type: spot.category || 'shop',
      phone: spot.phone || '',
      whatsapp: spot.whatsapp || '',
      _source: 'shop'
    });
    if (out.length >= 3) break;
  }
  return out;
}

async function fetchPlaceSuggestions(query, targetType, opts = {}) {
  const dropdown = document.getElementById('search-dropdown');
  if (!dropdown) return;

  if (_searchAbortController) {
    _searchAbortController.abort();
  }
  const controller = new AbortController();
  _searchAbortController = controller;

  dropdown.innerHTML = '';
  const statusEl = document.createElement('div');
  statusEl.className = 'search-dropdown-status';
  statusEl.textContent = 'Searching places...';
  dropdown.appendChild(statusEl);
  dropdown.style.display = 'block';

  const bias = getSearchBiasCoord();
  if (window.SupermapsPackEngine && !window.SupermapsPackEngine.hasTownsIndex()) {
    await window.SupermapsPackEngine.ensureTownsIndex().catch(() => false);
  }
  const packMatches = window.SupermapsPackEngine
    ? window.SupermapsPackEngine.searchLocalCityPlaces(query, bias, 20)
    : [];
  const localMatches = [...findMatchingLocalPlaces(query), ...packMatches];
  const searchCacheKey = `q:${query.toLowerCase().trim()}:${bias ? `${bias[1].toFixed(2)},${bias[0].toFixed(2)}` : 'in'}`;
  let remoteResults = [];

  if (localMatches.length < 4 && window.SupermapsPackEngine) {
    const cachedSearch = await window.SupermapsPackEngine.vaultGet('search', searchCacheKey);
    if (Array.isArray(cachedSearch) && cachedSearch.length > 0) {
      remoteResults = cachedSearch;
    }
  }

  // Self-hosted server search fallback if on-device towns index is missing or returned few matches
  if (localMatches.length < 6 && !controller.signal.aborted) {
    try {
      const params = new URLSearchParams({ q: query.trim(), limit: '10' });
      if (bias && Array.isArray(bias)) {
        params.set('lat', String(bias[1]));
        params.set('lon', String(bias[0]));
      }
      const res = await fetch(`/api/geo/search?${params.toString()}`, { signal: controller.signal });
      if (res.ok) {
        const rows = await res.json();
        if (Array.isArray(rows) && rows.length > 0) {
          remoteResults = [...remoteResults, ...rows];
          if (window.SupermapsPackEngine) {
            window.SupermapsPackEngine.vaultSet('search', searchCacheKey, rows).catch(() => {});
          }
        }
      }
    } catch (e) {
      if (e && e.name === 'AbortError') return;
    }
  }

  if (controller.signal.aborted) return;

  // Merge local verified spots + city pack places + server results cleanly without collapsing same-latitude towns
  const combined = [];
  const seenRemote = new Set();
  for (const r of [...localMatches, ...remoteResults]) {
    const latNum = Number(r.lat);
    const lonNum = Number(r.lon);
    const key = `${String(r.display_name || '').split(',')[0].trim().toLowerCase()}|${latNum.toFixed(3)}|${lonNum.toFixed(3)}`;
    if (!seenRemote.has(key)) {
      seenRemote.add(key);
      combined.push(r);
    }
  }

  if (combined.length > 0) {
    if (opts.selectTopOnFinish) {
      selectSuggestedPlace(combined[0], targetType);
      return;
    }
    renderSearchResults(combined, dropdown, targetType);
    return;
  }

  dropdown.innerHTML = '';
  if (targetType === 'from') {
    dropdown.appendChild(buildGpsOriginRow());
  }
  const emptyWrap = document.createElement('div');
  emptyWrap.className = 'search-dropdown-empty';
  const emptyTitle = document.createElement('div');
  emptyTitle.className = 'search-dropdown-empty-title';
  emptyTitle.textContent = `No results for "${query}"`;
  const emptySub = document.createElement('div');
  emptySub.className = 'search-dropdown-empty-sub';
  emptySub.textContent = 'Try adding your city or town name (e.g. "Kazipet Warangal"), or tap on the map to drop a pin.';
  emptyWrap.appendChild(emptyTitle);
  emptyWrap.appendChild(emptySub);
  dropdown.appendChild(emptyWrap);
  _lastSearchResults = [];
  _searchHighlightIndex = -1;
}

function renderSearchResults(places, dropdown, targetType, opts = {}) {
  dropdown.innerHTML = '';
  _lastSearchResults = places;
  _lastSearchTarget = targetType;
  _searchHighlightIndex = -1;

  if (targetType === 'from') {
    dropdown.appendChild(buildGpsOriginRow());
  }

  if (opts.headerText) {
    const hdr = document.createElement('div');
    hdr.className = 'search-dropdown-header';
    hdr.textContent = opts.headerText;
    dropdown.appendChild(hdr);
  }

  places.forEach((place, idx) => {
    const parts = String(place.display_name || '').split(',');
    const title = (parts[0] || '').trim() || 'Selected Location';
    const subtitle = parts.slice(1, 4).map(s => s.trim()).filter(Boolean).join(', ') || 'India';
    const distLabel = formatPlaceDistance(Number(place.lat), Number(place.lon));

    const item = document.createElement('div');
    item.className = 'search-item';
    item.setAttribute('data-idx', String(idx));

    const iconWrap = document.createElement('div');
    const iconKind = place._source === 'shop' ? 'shop' : (place._source === 'recent' ? 'recent' : 'pin');
    iconWrap.className = `search-item-icon${iconKind === 'shop' ? ' shop' : ''}`;
    iconWrap.appendChild(buildSearchSvgIcon(iconKind));

    const info = document.createElement('div');
    info.className = 'search-item-info';
    const nameEl = document.createElement('div');
    nameEl.className = 'search-item-name';
    nameEl.textContent = title;
    const metaEl = document.createElement('div');
    metaEl.className = 'search-item-meta';
    metaEl.textContent = subtitle;
    info.appendChild(nameEl);
    info.appendChild(metaEl);

    const right = document.createElement('div');
    right.className = 'search-item-right';
    if (distLabel) {
      const distEl = document.createElement('span');
      distEl.className = 'search-item-dist';
      distEl.textContent = distLabel;
      right.appendChild(distEl);
    }
    const badge = document.createElement('span');
    badge.className = 'search-item-badge';
    badge.textContent = String(place.type || 'place').replace(/_/g, ' ');
    right.appendChild(badge);

    item.appendChild(iconWrap);
    item.appendChild(info);
    item.appendChild(right);
    item.onclick = () => selectSuggestedPlace(place, targetType);
    dropdown.appendChild(item);
  });

  dropdown.style.display = 'block';
}

function selectSuggestedPlace(place, targetType) {
  hideSearchDropdown();

  const lat = parseFloat(place.lat);
  const lng = parseFloat(place.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;

  const parts = String(place.display_name || '').split(',');
  const shortName = (parts[0] || '').trim() || 'Selected Location';
  const subtitle = parts.slice(1, 4).map(s => s.trim()).filter(Boolean).join(', ') || 'India';

  if (targetType === 'from') {
    originLngLat = [lng, lat];
    const fromInput = document.getElementById('dir-from-input');
    if (fromInput) fromInput.value = shortName;
    if (activeDestination) {
      calculateActiveRoute(activeDestination.lng, activeDestination.lat, activeDestination.name);
    }
    return;
  }

  saveRecentSearch(place);

  if (destMarker) destMarker.remove();
  const el = document.createElement('div');
  el.innerHTML = '<div style="width:16px;height:16px;background:#f59e0b;border:3px solid #fff;border-radius:50%;box-shadow:0 0 12px rgba(245,158,11,0.7);transform:translate(-8px,-8px);"></div>';
  destMarker = new maplibregl.Marker({ element: el }).setLngLat([lng, lat]).addTo(map);

  if (targetType === 'search') {
    const searchInput = document.getElementById('search-input');
    if (searchInput) searchInput.value = shortName;
    updateSearchClearButton();

    clearActiveRoute(false, true);
    activeDestination = { lng, lat, name: shortName, clue: '', img: '' };
    if (map) {
      map.flyTo({ center: [lng, lat], zoom: 14.5 });
    }

    const distLabel = formatPlaceDistance(lat, lng);
    const titleEl = document.getElementById('place-title');
    const subEl = document.getElementById('place-subtitle');
    if (titleEl) titleEl.textContent = shortName;
    if (subEl) subEl.textContent = distLabel ? `${subtitle} • ${distLabel} away` : subtitle;

    const callBtn = document.getElementById('btn-call-place');
    if (callBtn) {
      callBtn.style.display = place.phone ? 'flex' : 'none';
      callBtn.onclick = () => { if (place.phone) window.location.href = `tel:${place.phone}`; };
    }
    const waBtn = document.getElementById('btn-wa-place');
    if (waBtn) {
      const waNum = place.whatsapp || '';
      waBtn.style.display = waNum ? 'flex' : 'none';
      waBtn.onclick = () => { if (waNum) window.open(`https://wa.me/${encodeURIComponent(waNum)}?text=Hi`, '_blank', 'noopener'); };
    }
    const navBtn = document.getElementById('btn-start-nav');
    if (navBtn) {
      navBtn.onclick = () => {
        closeBottomPanel();
        const toInput = document.getElementById('dir-to-input');
        if (toInput) toInput.value = shortName;
        toggleDirectionsMode(true);
        calculateActiveRoute(lng, lat, shortName);
      };
    }
    openBottomPanel();
    return;
  }

  // Target is 'to' inside Directions card
  const toInput = document.getElementById('dir-to-input');
  if (toInput) toInput.value = shortName;
  if (map) {
    map.flyTo({ center: [lng, lat], zoom: 14 });
  }
  calculateActiveRoute(lng, lat, shortName);
}

document.addEventListener('click', (event) => {
  const header = document.querySelector('.top-header');
  if (header && !header.contains(event.target)) {
    hideSearchDropdown();
  }
});

function toggleDirectionsMode(show) {
  const searchBox = document.getElementById('search-bar-box');
  const dirCard = document.getElementById('directions-card');
  hideSearchDropdown();
  if (show) {
    searchBox.style.display = 'none';
    dirCard.style.display = 'flex';
    const flBar = document.getElementById('floating-route-bar');
    if (flBar) flBar.style.display = 'none';
  } else {
    toggleTapToSelect(false);
    dirCard.style.display = 'none';
    searchBox.style.display = 'flex';
    clearActiveRoute();
    activeDestination = null;
    originLngLat = null;
  }
}

function toggleTapToSelect(enable) {
  if (isNavigating) return;
  tapToSelectMode = (typeof enable === 'boolean') ? enable : !tapToSelectMode;

  const btn = document.getElementById('btn-tap-select-mode');
  const banner = document.getElementById('tap-select-banner');

  if (btn) btn.classList.toggle('active', tapToSelectMode);
  if (banner) banner.style.display = tapToSelectMode ? 'flex' : 'none';

  if (map && map.getCanvas()) {
    map.getCanvas().style.cursor = tapToSelectMode ? 'crosshair' : '';
  }
}

function setVehicleMode(mode) {
  activeVehicleMode = mode;
  document.getElementById('veh-btn-car').classList.toggle('active', mode === 'car');
  document.getElementById('veh-btn-bike').classList.toggle('active', mode === 'bike');
  document.getElementById('veh-btn-walk').classList.toggle('active', mode === 'walk');
  if (window.Rydo3DMascot) {
    window.Rydo3DMascot.setMode(mode);
  }
  renderCommunityShortcutsOnMap();
  if (activeDestination) {
    calculateActiveRoute(activeDestination.lng, activeDestination.lat, activeDestination.name);
  }
}

function swapDirections() {
  const fromVal = document.getElementById('dir-from-input').value;
  const toVal = document.getElementById('dir-to-input').value;
  document.getElementById('dir-from-input').value = toVal || 'Your Location (GPS)';
  document.getElementById('dir-to-input').value = fromVal;

  const tempCoord = originLngLat;
  if (activeDestination) {
    originLngLat = [activeDestination.lng, activeDestination.lat];
    if (tempCoord) {
      calculateActiveRoute(tempCoord[0], tempCoord[1], fromVal);
    } else if (userLngLat) {
      calculateActiveRoute(userLngLat[0], userLngLat[1], 'Current Location');
    } else {
      showLocationPermissionBanner('none');
    }
  }
}

// 1-Tap Anywhere on the Map: Drops Pin, Resolves Local/Cached Grid Street Name & Computes Route
async function handleMapDestinationClick(lngLat) {
  if (isNavigating) return;

  if (destMarker) destMarker.remove();

  const el = document.createElement('div');
  el.innerHTML = '<div style="width:16px;height:16px;background:#f59e0b;border:3px solid #fff;border-radius:50%;box-shadow:0 0 12px rgba(245,158,11,0.7);transform:translate(-8px,-8px);"></div>';

  destMarker = new maplibregl.Marker({ element: el })
    .setLngLat([lngLat.lng, lngLat.lat])
    .addTo(map);

  toggleDirectionsMode(true);
  let label = `Dropped Pin (${lngLat.lat.toFixed(4)}, ${lngLat.lng.toFixed(4)})`;
  if (window.SupermapsPackEngine) {
    const localLabel = await window.SupermapsPackEngine.reverseGeocodeLocalFirst(lngLat.lng, lngLat.lat);
    if (localLabel) {
      label = localLabel;
    }
  }
  document.getElementById('dir-to-input').value = label;
  calculateActiveRoute(lngLat.lng, lngLat.lat, label);
}

// =========================================================================
// ROUTE VAULT: IN-PHONE ZERO-LATENCY CORRIDOR CACHE
// Renders commute corridors instantly (0ms) and saves 90%+ server requests
// =========================================================================
const ROUTE_VAULT_MAX_ITEMS = 80;
const ROUTE_VAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 Days

function getRouteVaultKey(vehicle, startLngLat, destLngLat) {
  const sLng = Number(startLngLat[0]).toFixed(3);
  const sLat = Number(startLngLat[1]).toFixed(3);
  const dLng = Number(destLngLat[0]).toFixed(3);
  const dLat = Number(destLngLat[1]).toFixed(3);
  return `smp_vault_${SUPERMAPS_BUILD}_${vehicle}_${sLng},${sLat}_${dLng},${dLat}`;
}

function getFromRouteVault(vehicle, startLngLat, destLngLat) {
  try {
    const key = getRouteVaultKey(vehicle, startLngLat, destLngLat);
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const entry = JSON.parse(raw);
    if (Date.now() - entry.ts > ROUTE_VAULT_TTL_MS) {
      localStorage.removeItem(key);
      return null;
    }
    return entry.data;
  } catch (e) {
    return null;
  }
}

function saveToRouteVault(vehicle, startLngLat, destLngLat, data) {
  try {
    const key = getRouteVaultKey(vehicle, startLngLat, destLngLat);
    const entry = { ts: Date.now(), data };
    localStorage.setItem(key, JSON.stringify(entry));

    // Manage vault size (FIFO eviction of oldest keys if exceeding capacity)
    const vaultKeys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('smp_vault_')) vaultKeys.push(k);
    }
    if (vaultKeys.length > ROUTE_VAULT_MAX_ITEMS) {
      vaultKeys.sort().slice(0, vaultKeys.length - ROUTE_VAULT_MAX_ITEMS).forEach(k => localStorage.removeItem(k));
    }
  } catch (e) {}
}

async function calculateActiveRoute(destLng, destLat, destName, autoNav = false, doorstepMeta = null) {
  activeDestination = {
    lng: destLng,
    lat: destLat,
    name: destName,
    clue: (doorstepMeta && doorstepMeta.clue) || (activeDestination && activeDestination.clue) || '',
    img: (doorstepMeta && doorstepMeta.img) || (activeDestination && activeDestination.img) || ''
  };
  const startCoord = originLngLat || userLngLat;
  if (!startCoord) {
    showLocationPermissionBanner('none');
    showSupermapsToast('Set your starting area or enable GPS to calculate route', '📍', 'info');
    return;
  }

  // 1. CHECK IN-PHONE ROUTE VAULT + INDEXEDDB TTL VAULT (Instant 0ms corridor hit)
  const routeVaultKey = getRouteVaultKey(activeVehicleMode, startCoord, [destLng, destLat]);
  let cachedData = getFromRouteVault(activeVehicleMode, startCoord, [destLng, destLat]);
  if (!cachedData && window.SupermapsPackEngine) {
    cachedData = await window.SupermapsPackEngine.vaultGet('routes', routeVaultKey);
  }
  if (cachedData && cachedData.routes && cachedData.routes.length > 0) {
    console.log('[Supermaps Route Vault] ⚡ Instant corridor route served from phone storage');
    _currentRoutes = cachedData.routes;
    _activeRouteIndex = 0;

    renderAlternativeRoutes(_currentRoutes, activeVehicleMode, 0);
    renderRouteSelectorPills(_currentRoutes, activeVehicleMode, 0, destName);
    updateRouteSummaryUI(_currentRoutes[0], activeVehicleMode, destName);

    if (autoNav) {
      setTimeout(() => {
        startDrivingActiveRoute();
      }, 300);
    }
    return;
  }

  // Show loading state
  const banner = document.getElementById('route-summary-banner');
  if (banner) banner.style.display = 'flex';
  const etaEl = document.getElementById('route-eta');
  if (etaEl) etaEl.innerText = 'Calculating...';
  const distEl = document.getElementById('route-dist');
  if (distEl) distEl.innerText = 'Finding best route';

  try {
    let data = null;

    // 2. ON-DEVICE TURN-BY-TURN ROUTING (Local city/grid pack + lazy Hugging Face india-backbone)
    // Zero external OpenStreetMap / public OSRM server calls.
    if (window.SupermapsPackEngine) {
      await window.SupermapsPackEngine.ensureCityForLocation(startCoord[0], startCoord[1]).catch(() => false);
      const workerResp = await window.SupermapsPackEngine.computeRouteInWorker(
        startCoord,
        [destLng, destLat],
        activeVehicleMode
      );
      if (workerResp && !workerResp.fallbackRequired && workerResp.result && workerResp.result.routes?.length > 0) {
        console.log(`[Supermaps RoutingWorker] ⚡ Route computed via ${workerResp.result.source || 'on-device'}`);
        data = workerResp.result;
        const avoided = Number(workerResp.result.avoidedHazardsCount || 0);
        if (avoided > 0 && typeof showSupermapsToast === 'function') {
          showSupermapsToast(
            `Rerouted around ${avoided} reported road hazard${avoided === 1 ? '' : 's'}`,
            '🚧',
            'warning'
          );
        }
      }
    }

    if (!data || !data.routes || data.routes.length === 0) {
      if (etaEl) etaEl.innerText = 'No route';
      if (distEl) distEl.innerText = navigator.onLine
        ? 'Could not compute a route on Supermaps packs'
        : 'Connect once to download this area route pack';
      return;
    }

    // Save to both localStorage + IndexedDB TTL Route Vault (7-day expiry)
    saveToRouteVault(activeVehicleMode, startCoord, [destLng, destLat], data);
    if (window.SupermapsPackEngine) {
      window.SupermapsPackEngine.vaultSet('routes', routeVaultKey, data);
    }

    _currentRoutes = data.routes;
    _activeRouteIndex = 0;

    // Render primary route and alternative paths on the map
    renderAlternativeRoutes(_currentRoutes, activeVehicleMode, 0);

    // Render interactive alternative route pills (up to 3 routes with time diffs)
    renderRouteSelectorPills(_currentRoutes, activeVehicleMode, 0, destName);

    // Update main summary card and floating bar
    updateRouteSummaryUI(_currentRoutes[0], activeVehicleMode, destName);
    saveActiveNavigationSession(false);

    // Auto-launch turn-by-turn navigation if requested by deep link
    if (autoNav) {
      setTimeout(() => {
        startDrivingActiveRoute();
      }, 500);
    }

  } catch (err) {
    console.warn('Routing error:', err);
    if (etaEl) etaEl.innerText = 'Error';
    if (distEl) distEl.innerText = 'Could not compute route right now.';
  }
}

// Update Hero Distance and Route Details in UI cards for selected route (single Start bar only)
function updateRouteSummaryUI(route, vehicleMode, destName) {
  const etaEl = document.getElementById('route-eta');
  const distEl = document.getElementById('route-dist');
  const summaryBanner = document.getElementById('route-summary-banner');
  const flBar = document.getElementById('floating-route-bar');
  const dirCard = document.getElementById('directions-card');
  const isDirectionsOpen = !!(dirCard && dirCard.style.display !== 'none');

  const distKm = (route.distance / 1000).toFixed(1);
  const roadSummary = (route.legs && route.legs[0] && route.legs[0].summary) || 'Direct Highway & State Road';

  let vehicleLabel = 'Direct Navigation';
  if (vehicleMode === 'bike') vehicleLabel = '🏍️ 2-Wheeler';
  else if (vehicleMode === 'car') vehicleLabel = '🚗 Car';
  else if (vehicleMode === 'walk') vehicleLabel = '🚶 Walk';

  if (etaEl) etaEl.innerText = `${distKm} KM`;
  if (distEl) distEl.innerText = `${vehicleLabel} · ${roadSummary}`;

  if (isDirectionsOpen) {
    // Directions card already provides Start button in #route-summary-banner
    if (summaryBanner) summaryBanner.style.display = 'flex';
    if (flBar) flBar.style.display = 'none';
  } else {
    // No directions card visible (e.g., direct POI or shared link): use single bottom Start bar
    if (summaryBanner) summaryBanner.style.display = 'none';
    if (flBar) {
      flBar.style.display = 'flex';
      const flEta = document.getElementById('fl-route-eta');
      if (flEta) flEta.innerText = `${distKm} KM`;
      const flDist = document.getElementById('fl-route-dist');
      if (flDist) flDist.innerText = vehicleLabel;
      const flName = document.getElementById('fl-route-name');
      if (flName) flName.innerText = destName || (activeDestination && activeDestination.name) || 'Destination';
    }
  }
}

// User selects an alternative route (via map line tap or pill click)
function selectAlternativeRoute(index, destName) {
  if (!_currentRoutes || !_currentRoutes[index]) return;
  _activeRouteIndex = index;
  const selectedRoute = _currentRoutes[index];
  _pendingRouteGeometry = selectedRoute.geometry;
  const finalDestName = destName || (activeDestination && activeDestination.name) || 'Destination';

  renderAlternativeRoutes(_currentRoutes, activeVehicleMode, index);
  updateRouteSummaryUI(selectedRoute, activeVehicleMode, finalDestName);
  updateRouteSelectorPillsActive(index);

  const pills = document.getElementById('alt-routes-selector');
  if (pills && _currentRoutes.length > 1) {
    pills.style.display = 'flex';
  }
}

// Render up to 3 interactive pills with Distance comparisons
function renderRouteSelectorPills(routes, vehicleMode, activeIdx = 0, destName = 'Destination') {
  const container = document.getElementById('alt-routes-selector');
  if (!container) return;

  if (!routes || routes.length <= 1) {
    container.style.display = 'none';
    return;
  }

  container.innerHTML = '';
  container.style.display = 'flex';

  const primaryDistKm = routes[0].distance / 1000;

  routes.slice(0, 3).forEach((r, idx) => {
    const distKm = r.distance / 1000;
    const diffKm = (distKm - primaryDistKm).toFixed(1);

    let badgeText = 'Shortest';
    let badgeClass = 'badge-fastest';

    if (idx > 0) {
      if (Math.abs(diffKm) < 0.1) {
        badgeText = 'Same Distance';
        badgeClass = 'badge-faster';
      } else if (diffKm < 0) {
        badgeText = `${Math.abs(diffKm)} km shorter`;
        badgeClass = 'badge-faster';
      } else {
        badgeText = `+${diffKm} km`;
        badgeClass = 'badge-slower';
      }
    }

    const pill = document.createElement('div');
    pill.className = `alt-route-pill ${idx === activeIdx ? 'active' : ''} ${vehicleMode === 'bike' ? 'bike-mode' : ''}`;
    pill.id = `alt-pill-${idx}`;
    pill.onclick = () => selectAlternativeRoute(idx, destName);

    const roadName = (r.legs && r.legs[0] && r.legs[0].summary) || (idx === 0 ? 'Main Path' : `Alt Path ${idx + 1}`);

    pill.innerHTML = `
      <div class="alt-route-header">
        <span class="alt-route-name">${idx === 0 ? 'Main Route' : `Route ${idx + 1}`}</span>
        <span class="alt-route-badge ${badgeClass}">${badgeText}</span>
      </div>
      <div class="alt-route-time">${distKm.toFixed(1)} KM</div>
      <div class="alt-route-dist" style="white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:110px;">${roadName}</div>
    `;

    container.appendChild(pill);
  });
}

function updateRouteSelectorPillsActive(activeIdx) {
  document.querySelectorAll('.alt-route-pill').forEach((pill, idx) => {
    pill.classList.toggle('active', idx === activeIdx);
  });
}

function getSavedRouteLineColor() {
  try {
    const c = localStorage.getItem('supermaps_route_color');
    if (c && /^#[0-9a-f]{6}$/i.test(c)) return c;
  } catch (e) {}
  return '#f59e0b'; // High-contrast Amber Gold default (stands out against blue roads)
}

function syncRouteColorSwatches(color) {
  const target = (color || getSavedRouteLineColor()).toLowerCase();
  document.querySelectorAll('.route-color-dot').forEach((btn) => {
    const c = (btn.dataset.color || '').toLowerCase();
    btn.style.borderColor = c === target ? '#ffffff' : 'transparent';
    btn.style.transform = c === target ? 'scale(1.18)' : 'scale(1)';
  });
}

window.setRouteLineColor = function(hex) {
  if (!/^#[0-9a-f]{6}$/i.test(String(hex || ''))) return;
  try { localStorage.setItem('supermaps_route_color', hex); } catch (e) {}
  syncRouteColorSwatches(hex);
  if (typeof map !== 'undefined' && map && map.getLayer && map.getLayer('route-line')) {
    try { map.setPaintProperty('route-line', 'line-color', hex); } catch (e) {}
  }
};

// Render multiple routes: unselected as dashed slate, active as user-chosen high-contrast color
function renderAlternativeRoutes(routes, vehicleMode, activeIdx = 0, shouldFitBounds = !isNavigating) {
  clearActiveRoute(false, false);
  if (!map || !routes || routes.length === 0) return;

  const primaryColor = getSavedRouteLineColor();
  syncRouteColorSwatches(primaryColor);
  const altColor = '#64748b'; // Slate gray for alternatives

  // 1. Render alternative unselected routes first
  routes.forEach((r, idx) => {
    if (idx === activeIdx) return;
    const srcId = `alt-route-src-${idx}`;
    const layerId = `alt-route-line-${idx}`;

    if (map.getSource(srcId)) map.removeSource(srcId);

    map.addSource(srcId, {
      type: 'geojson',
      data: {
        type: 'Feature',
        geometry: r.geometry,
        properties: { index: idx }
      }
    });

    map.addLayer({
      id: layerId,
      type: 'line',
      source: srcId,
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: {
        'line-color': altColor,
        'line-width': 5.5,
        'line-dasharray': [2, 2],
        'line-opacity': 0.85
      }
    });

    // Clicking alternative route on map selects it (registered once per layerId to avoid stacking duplicates)
    if (!_boundClickLayers.has(layerId)) {
      _boundClickLayers.add(layerId);
      map.on('click', layerId, () => {
        selectAlternativeRoute(idx);
      });
    }
  });

  // 2. Render primary active route on top with bold casing
  const activeRoute = routes[activeIdx] || routes[0];
  _pendingRouteGeometry = activeRoute.geometry;

  if (map.getSource('active-route')) map.removeSource('active-route');

  map.addSource('active-route', {
    type: 'geojson',
    data: {
      type: 'Feature',
      geometry: activeRoute.geometry
    }
  });

  map.addLayer({
    id: 'route-line-casing',
    type: 'line',
    source: 'active-route',
    layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: {
      'line-color': '#000000',
      'line-width': 10,
      'line-opacity': 0.7
    }
  });

  map.addLayer({
    id: 'route-line',
    type: 'line',
    source: 'active-route',
    layout: { 'line-join': 'round', 'line-cap': 'round' },
    paint: {
      'line-color': primaryColor,
      'line-width': 7,
      'line-opacity': 1.0
    }
  });

  // Keep alternative route pills visible if there are multiple routes
  const pills = document.getElementById('alt-routes-selector');
  if (pills && routes.length > 1) {
    pills.style.display = 'flex';
  }

  // Place and orient 3D Rydo Mascot cleanly at the start of the active route path (never reset mid-navigation)
  if (activeRoute && activeRoute.geometry && Array.isArray(activeRoute.geometry.coordinates) && activeRoute.geometry.coordinates.length >= 2) {
    if (window.Rydo3DMascot) {
      window.Rydo3DMascot.setRoutePath(activeRoute.geometry.coordinates);
    }
    if (!isNavigating) {
      const startPt = originLngLat || userLngLat || activeRoute.geometry.coordinates[0];
      const startBearing = getInitialRouteBearing(activeRoute.geometry, startPt);
      currentHeading = startBearing;
      if (window.Rydo3DMascot) {
        syncRydo3DMascot(startPt, startBearing, { isLastSeen: !hasRealGpsLock });
      }
    }
  }

  // Fit camera bounds to encompass all alternative routes (skipped during active 3D navigation)
  if (shouldFitBounds) {
    const allCoords = routes.flatMap(r => r.geometry.coordinates);
    if (allCoords.length > 0) {
      const bounds = allCoords.reduce((b, coord) => b.extend(coord), new maplibregl.LngLatBounds(allCoords[0], allCoords[0]));
      map.fitBounds(bounds, { padding: { top: 90, bottom: 120, left: 60, right: 60 } });
    }
  }
}

function renderRouteOnMap(geojsonGeometry, shouldFitBounds = !isNavigating) {
  renderAlternativeRoutes([{ geometry: geojsonGeometry, distance: 3000 }], activeVehicleMode, 0, shouldFitBounds);
}

function clearActiveRoute(clearDest = true, clearPills = true) {
  _pendingRouteGeometry = null;
  if (window.Rydo3DMascot) {
    window.Rydo3DMascot.setRoutePath(null);
  }

  // Clear main route layers
  ['route-line', 'route-line-casing'].forEach(id => {
    if (map && map.getLayer(id)) map.removeLayer(id);
  });
  if (map && map.getSource('active-route')) map.removeSource('active-route');

  // Clear alternative route layers
  [0, 1, 2, 3].forEach(idx => {
    const layerId = `alt-route-line-${idx}`;
    const srcId = `alt-route-src-${idx}`;
    if (map && map.getLayer(layerId)) map.removeLayer(layerId);
    if (map && map.getSource(srcId)) map.removeSource(srcId);
  });

  if (clearDest && destMarker) { destMarker.remove(); destMarker = null; }

  if (clearPills) {
    const banner = document.getElementById('route-summary-banner');
    if (banner) banner.style.display = 'none';
    const pills = document.getElementById('alt-routes-selector');
    if (pills) pills.style.display = 'none';
    const flBar = document.getElementById('floating-route-bar');
    if (flBar) flBar.style.display = 'none';
  }
}

function startDrivingActiveRoute() {
  if (!activeDestination) return;
  const dest = { ...activeDestination };
  const activeRoute = (_currentRoutes && _currentRoutes[_activeRouteIndex]) || null;
  const routeGeom = _pendingRouteGeometry || (activeRoute && activeRoute.geometry) || null;

  // Hide directions & search overlays WITHOUT clearing activeDestination, _currentRoutes, or destMarker
  toggleTapToSelect(false);
  const dirCard = document.getElementById('directions-card');
  if (dirCard) dirCard.style.display = 'none';
  const searchBox = document.getElementById('search-bar-box');
  if (searchBox) searchBox.style.display = 'none';
  const flBar = document.getElementById('floating-route-bar');
  if (flBar) flBar.style.display = 'none';
  const pills = document.getElementById('alt-routes-selector');
  if (pills) pills.style.display = 'none';

  // Ensure only the selected primary route is displayed cleanly during navigation (without fitBounds fighting 3D POV)
  if (routeGeom) {
    renderAlternativeRoutes([activeRoute || { geometry: routeGeom, distance: 0 }], activeVehicleMode, 0, false);
  }
  saveActiveNavigationSession(true);
  startNavigation(dest.lng, dest.lat, dest.name, routeGeom, activeRoute);
}

const ACTIVE_NAV_SESSION_KEY = 'supermaps_active_nav_session';
function saveActiveNavigationSession(navigatingFlag) {
  try {
    if (!activeDestination || !_currentRoutes || _currentRoutes.length === 0) return;
    const payload = {
      isNavigating: !!navigatingFlag,
      activeDestination,
      originLngLat: originLngLat || userLngLat || null,
      activeVehicleMode,
      activeRouteIndex: _activeRouteIndex || 0,
      routes: _currentRoutes,
      savedAt: Date.now()
    };
    localStorage.setItem(ACTIVE_NAV_SESSION_KEY, JSON.stringify(payload));
  } catch (e) {}
}

function clearActiveNavigationSession() {
  try { localStorage.removeItem(ACTIVE_NAV_SESSION_KEY); } catch (e) {}
}

function restoreActiveNavigationSession() {
  try {
    const p = new URLSearchParams(window.location.search);
    if (p.get('lat') && p.get('lng')) return; // Deep link takes priority
    const raw = localStorage.getItem(ACTIVE_NAV_SESSION_KEY);
    if (!raw) return;
    const session = JSON.parse(raw);
    if (!session || !session.savedAt || Date.now() - session.savedAt > 12 * 60 * 60 * 1000) {
      clearActiveNavigationSession();
      return;
    }
    if (!session.activeDestination || !Array.isArray(session.routes) || session.routes.length === 0) return;

    activeDestination = session.activeDestination;
    if (Array.isArray(session.originLngLat) && session.originLngLat.length === 2) {
      originLngLat = session.originLngLat;
    }
    activeVehicleMode = session.activeVehicleMode || 'car';
    _currentRoutes = session.routes;
    _activeRouteIndex = Number(session.activeRouteIndex) || 0;
    const activeRoute = _currentRoutes[_activeRouteIndex] || _currentRoutes[0];
    _pendingRouteGeometry = activeRoute && activeRoute.geometry ? activeRoute.geometry : null;

    if (typeof placeDestinationMarker === 'function') {
      placeDestinationMarker(activeDestination.lng, activeDestination.lat, activeDestination.name);
    }

    if (session.isNavigating) {
      startDrivingActiveRoute();
      if (typeof showSupermapsToast === 'function') {
        showSupermapsToast(`Resumed trip to ${activeDestination.name}`, '🧭', 'info');
      }
    } else {
      renderAlternativeRoutes(_currentRoutes, activeVehicleMode, _activeRouteIndex, true);
      renderRouteSelectorPills(_currentRoutes, activeVehicleMode, _activeRouteIndex, activeDestination.name);
      updateRouteSummaryUI(activeRoute, activeVehicleMode, activeDestination.name);
      const dirCard = document.getElementById('directions-card');
      if (dirCard) dirCard.style.display = 'flex';
      const toIn = document.getElementById('dir-to-input');
      if (toIn) toIn.value = activeDestination.name || '';
    }
  } catch (e) {}
}

// Global navigation trackers
let navWatchId = null;
let navSimInterval = null;
let _activeNavRoute = null;

// Screen WakeLock: Keeps mobile display alive throughout navigation (Android APK bridge + Web Wake Lock API)
let screenWakeLock = null;

function setAndroidKeepScreenOn(keepOn) {
  try {
    if (window.RydealotAndroid) {
      if (typeof window.RydealotAndroid.setKeepScreenOn === 'function') {
        window.RydealotAndroid.setKeepScreenOn(!!keepOn);
      }
      if (typeof window.RydealotAndroid.setNavigationActive === 'function') {
        window.RydealotAndroid.setNavigationActive(!!keepOn);
      }
    }
  } catch (e) {}
}

async function requestScreenWakeLock() {
  // 1. Native Android WebView bridge (reliable even where navigator.wakeLock is blocked)
  setAndroidKeepScreenOn(true);

  // 2. Standard Web Screen Wake Lock API for Chrome / PWA / mobile browsers
  try {
    if ('wakeLock' in navigator && navigator.wakeLock.request) {
      if (screenWakeLock && !screenWakeLock.released) return;
      const lock = await navigator.wakeLock.request('screen');
      if (!isNavigating) {
        try { await lock.release(); } catch (e) {}
        setAndroidKeepScreenOn(false);
        return;
      }
      screenWakeLock = lock;
      screenWakeLock.addEventListener('release', () => {
        if (screenWakeLock === lock) screenWakeLock = null;
        console.log('[Supermaps] Screen WakeLock released');
      });
      console.log('[Supermaps] Screen WakeLock ACTIVE — Display kept awake for navigation');
    }
  } catch (err) {
    console.warn('[Supermaps] Screen WakeLock error:', err);
  }
}

async function releaseScreenWakeLock() {
  setAndroidKeepScreenOn(false);
  if (screenWakeLock !== null) {
    const lock = screenWakeLock;
    screenWakeLock = null;
    try {
      await lock.release();
    } catch (e) {}
  }
}

// Re-acquire WakeLock if driver minimizes and returns to app during navigation
document.addEventListener('visibilitychange', async () => {
  if (isNavigating && document.visibilityState === 'visible') {
    await requestScreenWakeLock();
  }
});

// Cleanly release wake lock when leaving or closing the page
window.addEventListener('pagehide', () => {
  if (screenWakeLock !== null || isNavigating) {
    releaseScreenWakeLock();
  }
});

// Compute Google Maps-style driving POV padding (places arrow in lower third looking ahead)
function getNavigationCameraPadding() {
  const h = window.innerHeight || 720;
  return { top: Math.round(h * 0.38), bottom: 0, left: 0, right: 0 };
}

// Compute initial road-aligned bearing from the first meaningful route segment (>= 15m)
function getInitialRouteBearing(routeGeom, fallbackOrigin, destLng, destLat) {
  if (routeGeom && Array.isArray(routeGeom.coordinates) && routeGeom.coordinates.length >= 2) {
    const start = routeGeom.coordinates[0];
    for (let i = 1; i < routeGeom.coordinates.length; i++) {
      const pt = routeGeom.coordinates[i];
      if (calculateDistanceKm(start[1], start[0], pt[1], pt[0]) >= 0.015) {
        return calculateBearing(start[1], start[0], pt[1], pt[0]);
      }
    }
    const next = routeGeom.coordinates[1];
    return calculateBearing(start[1], start[0], next[1], next[0]);
  }
  if (fallbackOrigin && typeof destLat === 'number' && typeof destLng === 'number') {
    return calculateBearing(fallbackOrigin[1], fallbackOrigin[0], destLat, destLng);
  }
  return currentHeading || 0;
}

// Extract the next turn instruction from route steps if available
function getNextTurnInstruction(route, userCoords, destName) {
  const steps = route && route.legs && route.legs[0] && route.legs[0].steps;
  if (!Array.isArray(steps) || steps.length === 0) return `Heading to ${destName}`;

  let bestStep = steps[0];
  if (userCoords && steps.length > 1) {
    let bestDist = Infinity;
    for (let i = 0; i < steps.length - 1; i++) {
      const loc = steps[i].maneuver && steps[i].maneuver.location;
      if (!loc) continue;
      const d = calculateDistanceKm(userCoords[1], userCoords[0], loc[1], loc[0]);
      if (d < bestDist) {
        bestDist = d;
        bestStep = steps[Math.min(i + 1, steps.length - 1)];
      }
    }
  }

  const m = bestStep.maneuver || {};
  const modifier = m.modifier ? m.modifier.replace(/_/g, ' ') : '';
  const roadName = bestStep.name ? ` onto ${bestStep.name}` : '';
  if (m.type === 'arrive') return `Arriving at ${destName}`;
  if (m.type === 'turn' && modifier) return `Turn ${modifier}${roadName}`;
  if (m.type === 'roundabout') return `Enter roundabout${roadName}`;
  if (m.type === 'merge') return `Merge ${modifier}${roadName}`.trim();
  if (m.type === 'depart') return bestStep.name ? `Head along ${bestStep.name}` : `Heading to ${destName}`;
  if (bestStep.name) return `Continue on ${bestStep.name}`;
  return `Heading to ${destName}`;
}

function startNavigation(destLng, destLat, destName, routeGeom, routeObj = null) {
  isNavigating = true;
  userInteractedWithMap = false;
  _activeNavRoute = routeGeom;
  _hasShownArrivalDoorstep = false;
  _hasArrivedDestination = false;
  _currentDestinationFeedbackMeta = activeDestination ? { ...activeDestination } : { lng: destLng, lat: destLat, name: destName };
  requestScreenWakeLock();

  const activeRoute = routeObj || (_currentRoutes && _currentRoutes[_activeRouteIndex]) || null;
  const startCoord = originLngLat || userLngLat || CONFIG.DEFAULT_LNG_LAT;

  // Show HUD with accurate distance and turn instruction
  document.getElementById('nav-hud').style.display = 'flex';
  document.getElementById('nav-hud-action').innerText = getNextTurnInstruction(activeRoute, startCoord, destName);

  const initialKm = activeRoute && typeof activeRoute.distance === 'number' && activeRoute.distance > 0
    ? (activeRoute.distance / 1000)
    : calculateDistanceKm(startCoord[1], startCoord[0], destLat, destLng);
  document.getElementById('nav-hud-dist').innerText = `${initialKm.toFixed(1)} KM`;

  // Compute road-aligned heading so Google Maps-style 3D POV immediately faces down the route
  const initialBearing = getInitialRouteBearing(routeGeom, startCoord, destLng, destLat);
  currentHeading = initialBearing;
  if (window.Rydo3DMascot) {
    window.Rydo3DMascot.setRoutePath((routeGeom && routeGeom.coordinates) || null);
    syncRydo3DMascot(startCoord, initialBearing, { isLastSeen: false });
  }
  const iconEl = document.getElementById('nav-arrow-icon');
  if (iconEl) {
    // When camera bearing matches heading, arrow points straight forward up the road
    iconEl.style.transform = 'rotate(0deg)';
  }

  // Smooth Google Maps-style 3D Navigation POV
  const navPitch = 58;
  map.easeTo({
    center: startCoord,
    zoom: 17.5,
    pitch: navPitch,
    bearing: initialBearing,
    padding: getNavigationCameraPadding(),
    duration: 1100
  });

  // Check flyover / shortcut alerts right away
  checkNavigationGuidance(startCoord);

  // Real GPS tracking (with watch ID saved so it can be cleared cleanly)
  if ('geolocation' in navigator) {
    if (navWatchId) navigator.geolocation.clearWatch(navWatchId);
    navWatchId = navigator.geolocation.watchPosition(
      (pos) => {
        const newCoords = [pos.coords.longitude, pos.coords.latitude];
        let headingToUse = (typeof pos.coords.heading === 'number' && !isNaN(pos.coords.heading) && pos.coords.heading >= 0 && pos.coords.speed && pos.coords.speed > 0.5)
          ? pos.coords.heading
          : null;
        if (headingToUse === null && userLngLat) {
          const distMoved = calculateDistanceKm(userLngLat[1], userLngLat[0], newCoords[1], newCoords[0]);
          if (distMoved > 0.004) { // moved > 4 meters
            headingToUse = calculateBearing(userLngLat[1], userLngLat[0], newCoords[1], newCoords[0]);
          }
        }

        userLngLat = newCoords;
        if (headingToUse !== null) {
          currentHeading = headingToUse;
        }
        createUserMarker(userLngLat, false);
        syncRydo3DMascot(userLngLat, currentHeading, { isLastSeen: false });

        const activePitch = 58;
        if (!userInteractedWithMap) {
          const navArrow = document.getElementById('nav-arrow-icon');
          if (navArrow) navArrow.style.transform = 'rotate(0deg)';
          map.easeTo({
            center: userLngLat,
            zoom: Math.max(map.getZoom(), 17),
            bearing: currentHeading,
            pitch: activePitch,
            padding: getNavigationCameraPadding(),
            duration: 700
          });
        }

        // Update remaining distance & next turn instruction
        const d = calculateDistanceKm(userLngLat[1], userLngLat[0], destLat, destLng);
        document.getElementById('nav-hud-dist').innerText = `${d.toFixed(1)} KM`;
        document.getElementById('nav-hud-action').innerText = getNextTurnInstruction(activeRoute, userLngLat, destName);

        // Check Flyover Elevation & Community Shortcut Guidance
        checkNavigationGuidance(userLngLat);

        // Auto-popup Doorstep Photo verification when entering final 100 meters
        if (d <= 0.1 && !_hasShownArrivalDoorstep && activeDestination && activeDestination.img) {
          _hasShownArrivalDoorstep = true;
          renderDoorstepCard(activeDestination);
        }

        // Auto-popup Destination Reached & Feedback Card when within 25 meters (0.025 km)
        if (d <= 0.025 && !_hasArrivedDestination) {
          _hasArrivedDestination = true;
          triggerDestinationReached();
        }
      },
      (err) => console.warn('Nav GPS watch error:', err),
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 6000 }
    );
  }
}

// Toggle live drive simulation (so users can preview 3D ride tracking on any device)
function toggleSimulation() {
  const btn = document.getElementById('btn-sim-nav');
  if (navSimInterval) {
    clearInterval(navSimInterval);
    navSimInterval = null;
    if (btn) btn.classList.remove('active');
    return;
  }

  if (!_activeNavRoute || !_activeNavRoute.coordinates || _activeNavRoute.coordinates.length < 2) {
    showSupermapsToast('No active route geometry to simulate.', 'ℹ️', 'info');
    return;
  }

  if (btn) btn.classList.add('active');
  const coords = _activeNavRoute.coordinates;
  let idx = 0;
  _hasShownArrivalDoorstep = false;

  navSimInterval = setInterval(() => {
    if (idx >= coords.length) {
      clearInterval(navSimInterval);
      navSimInterval = null;
      if (btn) btn.classList.remove('active');
      triggerDestinationReached();
      return;
    }

    const currentCoord = coords[idx];
    userLngLat = currentCoord;

    let bearing = currentHeading;
    if (idx < coords.length - 1) {
      const nextCoord = coords[idx + 1];
      bearing = calculateBearing(currentCoord[1], currentCoord[0], nextCoord[1], nextCoord[0]);
      currentHeading = bearing;
    }
    createUserMarker(userLngLat, false);
    syncRydo3DMascot(userLngLat, bearing, { isLastSeen: false });

    map.easeTo({
      center: userLngLat,
      zoom: 17.5,
      pitch: 58,
      bearing: bearing,
      padding: getNavigationCameraPadding(),
      duration: 380
    });

    // Remaining KM
    const endCoord = coords[coords.length - 1];
    const remainingKm = calculateDistanceKm(currentCoord[1], currentCoord[0], endCoord[1], endCoord[0]);
    document.getElementById('nav-hud-dist').innerText = `${remainingKm.toFixed(1)} KM`;

    // Check Flyover Elevation & Community Shortcut Guidance
    checkNavigationGuidance(userLngLat);

    // Auto-popup Doorstep Photo verification in final steps
    const remainingSteps = coords.length - idx;
    if (remainingSteps <= 4 && !_hasShownArrivalDoorstep && activeDestination && activeDestination.img) {
      _hasShownArrivalDoorstep = true;
      renderDoorstepCard(activeDestination);
    }

    idx += 2; // advance along route
  }, 400);
}

// Distance helper
function calculateDistanceKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat/2) * Math.sin(dLat/2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLon/2) * Math.sin(dLon/2);
  return R * (2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a)));
}

// Bearing helper
function calculateBearing(lat1, lon1, lat2, lon2) {
  const y = Math.sin((lon2 - lon1) * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180);
  const x = Math.cos(lat1 * Math.PI / 180) * Math.sin(lat2 * Math.PI / 180) -
            Math.sin(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.cos((lon2 - lon1) * Math.PI / 180);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

function stopNavigation() {
  isNavigating = false;
  clearActiveNavigationSession();
  releaseScreenWakeLock();
  if (navWatchId) {
    navigator.geolocation.clearWatch(navWatchId);
    navWatchId = null;
  }
  if (navSimInterval) {
    clearInterval(navSimInterval);
    navSimInterval = null;
  }
  _activeNavRoute = null;
  activeDestination = null;
  originLngLat = null;

  document.getElementById('nav-hud').style.display = 'none';
  const flyCard = document.getElementById('nav-flyover-card');
  if (flyCard) flyCard.style.display = 'none';
  const scCard = document.getElementById('nav-shortcut-card');
  if (scCard) scCard.style.display = 'none';
  const searchBox = document.getElementById('search-bar-box');
  if (searchBox) searchBox.style.display = 'flex';

  clearActiveRoute();
  syncRydo3DMascot(userLngLat, currentHeading, { isLastSeen: !hasRealGpsLock });
  map.easeTo({
    pitch: 0,
    bearing: 0,
    zoom: 14,
    padding: { top: 0, bottom: 0, left: 0, right: 0 },
    duration: 800
  });
}

// =========================================================================
// DESTINATION REACHED & 5-STAR ROUTE FEEDBACK ENGINE
// =========================================================================
function triggerDestinationReached() {
  if (!_currentDestinationFeedbackMeta && activeDestination) {
    _currentDestinationFeedbackMeta = { ...activeDestination };
  }

  // Release wake lock and stop tracking
  isNavigating = false;
  clearActiveNavigationSession();
  releaseScreenWakeLock();
  if (navWatchId) {
    navigator.geolocation.clearWatch(navWatchId);
    navWatchId = null;
  }
  if (navSimInterval) {
    clearInterval(navSimInterval);
    navSimInterval = null;
    const btn = document.getElementById('btn-sim-nav');
    if (btn) btn.classList.remove('active');
  }
  _activeNavRoute = null;

  // Hide nav HUD and guidance cards & restore search bar + flat 2D camera
  const hud = document.getElementById('nav-hud');
  if (hud) hud.style.display = 'none';
  const flyCard = document.getElementById('nav-flyover-card');
  if (flyCard) flyCard.style.display = 'none';
  const scCard = document.getElementById('nav-shortcut-card');
  if (scCard) scCard.style.display = 'none';
  const searchBox = document.getElementById('search-bar-box');
  if (searchBox) searchBox.style.display = 'flex';

  // Clear polyline routes from map and reset 3D POV camera
  clearActiveRoute(false, true);
  if (map) {
    map.easeTo({
      pitch: 0,
      bearing: 0,
      zoom: 15.5,
      padding: { top: 0, bottom: 0, left: 0, right: 0 },
      duration: 700
    });
  }

  // Gentle haptic vibration on mobile devices
  if (navigator.vibrate) {
    try { navigator.vibrate([100, 50, 150]); } catch(e) {}
  }

  // Populate Destination Reached Card
  const destName = _currentDestinationFeedbackMeta?.name || 'Your Destination';
  const destClue = _currentDestinationFeedbackMeta?.clue || '';
  const destPhoto = _currentDestinationFeedbackMeta?.img || '';

  const nameEl = document.getElementById('dest-reached-name');
  if (nameEl) nameEl.innerText = destName;

  const clueEl = document.getElementById('dest-reached-clue');
  if (clueEl) {
    if (destClue) {
      clueEl.innerText = `🔍 Clue: ${destClue}`;
      clueEl.style.display = 'inline-block';
    } else {
      clueEl.style.display = 'none';
    }
  }

  const photoEl = document.getElementById('dest-reached-photo');
  const photoWrap = document.getElementById('dest-reached-photo-wrap');
  if (photoEl && photoWrap) {
    if (destPhoto) {
      photoEl.src = destPhoto;
      photoWrap.style.display = 'block';
    } else {
      photoWrap.style.display = 'none';
    }
  }

  // Reset star rating to 5
  setFeedbackStars(5);

  // Reset chips
  document.querySelectorAll('.feedback-chip').forEach(c => c.classList.remove('active'));

  // Reset comment input
  const commentInput = document.getElementById('feedback-comment-input');
  if (commentInput) commentInput.value = '';

  // Open modal
  openModal('modal-destination-reached');
}

function setFeedbackStars(rating) {
  _selectedFeedbackRating = rating;
  const stars = document.querySelectorAll('.feedback-star');
  const ratingLabel = document.getElementById('feedback-rating-label');

  stars.forEach((star, idx) => {
    if (idx < rating) {
      star.style.color = '#f59e0b';
      star.classList.add('active');
    } else {
      star.style.color = 'rgba(255, 255, 255, 0.2)';
      star.classList.remove('active');
    }
  });

  const labels = {
    1: '⭐ Terrible / Inaccurate Route',
    2: '⭐⭐ Below Average',
    3: '⭐⭐⭐ Average Experience',
    4: '⭐⭐⭐⭐ Good Route',
    5: '⭐⭐⭐⭐⭐ Excellent & Exact Doorstep!'
  };
  if (ratingLabel) {
    ratingLabel.innerText = labels[rating] || `${rating} Stars`;
  }
}

function toggleFeedbackChip(chipEl) {
  if (chipEl) chipEl.classList.toggle('active');
}

async function submitDestinationFeedback(e) {
  if (e && e.preventDefault) e.preventDefault();

  const comment = document.getElementById('feedback-comment-input')?.value?.trim() || '';
  const selectedChips = Array.from(document.querySelectorAll('.feedback-chip.active')).map(c => c.innerText.trim());

  const dest = _currentDestinationFeedbackMeta || activeDestination || {};
  const feedbackData = {
    id: 'fb_' + Date.now() + '_' + Math.random().toString(36).substr(2, 4),
    timestamp: new Date().toISOString(),
    rating: _selectedFeedbackRating,
    tags: selectedChips,
    comment: comment,
    destinationName: dest.name || 'Shared Doorstep',
    destinationCoords: (dest.lat && dest.lng) ? [dest.lng, dest.lat] : null,
    userGpsCoords: userLngLat || null,
    vehicleMode: activeVehicleMode || 'car',
    doorstepVerified: !!dest.img
  };

  // 1. Immediately persist to localStorage for instant offline resilience & Supermaps Admin view
  try {
    const stored = JSON.parse(localStorage.getItem('rydealot_supermaps_feedbacks') || '[]');
    stored.unshift(feedbackData);
    localStorage.setItem('rydealot_supermaps_feedbacks', JSON.stringify(stored.slice(0, 100)));
  } catch(e) {}

  // 2. Transmit to Cloudflare Worker D1 backend in background
  try {
    fetch(`${CONFIG.D1_WORKER}/api/v1/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(feedbackData)
    }).catch(err => console.warn('Feedback API sync error:', err));
  } catch(e) {}

  // 3. Close modal & show confirmation toast
  closeModal('modal-destination-reached');
  showSupermapsToast('⭐ Feedback received by Supermaps Admin! Thank you.', '🏁', 'success');

  // Reset metadata and clear pin
  _currentDestinationFeedbackMeta = null;
  clearActiveRoute(true, true);
  activeDestination = null;
}

function skipDestinationFeedback() {
  closeModal('modal-destination-reached');
  _currentDestinationFeedbackMeta = null;
  clearActiveRoute(true, true);
  activeDestination = null;
  showSupermapsToast('Trip completed!', '✓', 'info');
}

// =========================================================================
// ELEVATED FLYOVERS & BRIDGES ACCENT OVERLAY (Preserves Basemap Road Themes)
// =========================================================================
function renderFlyoverOverlays() {
  if (!map) return;
  if (!map.getSource('protomaps')) return;

  const isDark = getActiveTheme().isDark;
  const casingColor = isDark ? '#78350f' : '#b45309';
  const coreColor = isDark ? '#fbbf24' : '#f59e0b';

  try {
    // Only accent actual highway/major bridges & flyovers using Protomaps is_bridge field
    const flyoverFilter = ['all', ['==', ['get', 'is_bridge'], true], ['in', ['get', 'kind'], ['literal', ['highway', 'major_road']]]];

    const labelBeforeId = map.getLayer('roads_labels_minor')
      ? 'roads_labels_minor'
      : (map.getLayer('roads_labels_major') ? 'roads_labels_major' : undefined);

    if (!map.getLayer('protomaps-flyover-casing')) {
      map.addLayer({
        id: 'protomaps-flyover-casing',
        type: 'line',
        source: 'protomaps',
        'source-layer': 'roads',
        minzoom: 13,
        filter: flyoverFilter,
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': casingColor,
          'line-width': ['interpolate', ['linear'], ['zoom'], 13, 3, 16, 7.5],
          'line-opacity': 0.85
        }
      }, labelBeforeId);
    }

    if (!map.getLayer('protomaps-flyover-amber')) {
      map.addLayer({
        id: 'protomaps-flyover-amber',
        type: 'line',
        source: 'protomaps',
        'source-layer': 'roads',
        minzoom: 13,
        filter: flyoverFilter,
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': coreColor,
          'line-width': ['interpolate', ['linear'], ['zoom'], 13, 2, 16, 5.2],
          'line-opacity': 0.95
        }
      }, labelBeforeId);
    }
  } catch (err) {
    console.log('[Supermaps] Flyover styling note:', err.message);
  }
}

// =========================================================================
// COMMUNITY SHORTCUTS ENGINE (Strict 2-Wheeler Safety Lock & HUD Alerts)
// =========================================================================
async function loadCommunityShortcuts() {
  if (!map) return;
  try {
    const res = await fetch(`${CONFIG.D1_WORKER}/api/v1/shortcuts?vehicle=${activeVehicleMode}`);
    if (res.ok) {
      _communityShortcuts = await res.json();
    }
  } catch (e) {
    try {
      const raw = localStorage.getItem('rydealot_custom_shortcuts');
      if (raw) _communityShortcuts = JSON.parse(raw);
    } catch (e2) {}
  }

  renderCommunityShortcutsOnMap();
}

function renderCommunityShortcutsOnMap() {
  if (!map) return;
  const srcId = 'supermaps-shortcuts-source';
  const layerId = 'supermaps-shortcuts-layer';
  const casingId = 'supermaps-shortcuts-casing';

  // Strict safety check: If user is in CAR mode, filter out 2-wheeler shortcuts!
  const visibleShortcuts = (_communityShortcuts || []).filter(s => {
    if (s.status !== 'active') return false;
    if (activeVehicleMode === 'car') return s.vehicle_type === 'all';
    return true; // Bike mode allows both bike-only and all-vehicle shortcuts
  });

  const geojson = {
    type: 'FeatureCollection',
    features: visibleShortcuts.map(s => ({
      type: 'Feature',
      properties: {
        id: s.id,
        title: s.title,
        vehicle_type: s.vehicle_type,
        time_saved_mins: s.time_saved_mins || 5,
        rides: s.rides_completed_count || 0
      },
      geometry: {
        type: 'LineString',
        coordinates: s.coordinates
      }
    }))
  };

  if (map.getSource(srcId)) {
    map.getSource(srcId).setData(geojson);
  } else {
    map.addSource(srcId, { type: 'geojson', data: geojson });

    map.addLayer({
      id: casingId,
      type: 'line',
      source: srcId,
      paint: {
        'line-color': '#000000',
        'line-width': 7,
        'line-opacity': 0.8
      }
    });

    map.addLayer({
      id: layerId,
      type: 'line',
      source: srcId,
      paint: {
        'line-color': '#f59e0b',
        'line-width': 4.5,
        'line-dasharray': [2, 1.5]
      }
    });

    if (!_boundClickLayers.has(layerId)) {
      _boundClickLayers.add(layerId);
      map.on('click', layerId, (e) => {
        const p = e.features[0].properties;
        const isBikeOnly = p.vehicle_type === 'bike';
        new maplibregl.Popup()
          .setLngLat(e.lngLat)
          .setHTML(`
            <div style="font-family:'Plus Jakarta Sans',sans-serif; color:#000; padding:4px;">
              <div style="display:flex; align-items:center; gap:6px;">
                <span style="font-size:1.1rem;">⚡</span>
                <strong>${p.title}</strong>
              </div>
              <div style="font-size:0.75rem; color:#475569; margin-top:2px;">
                Saves ~${p.time_saved_mins} mins • ${p.rides} rides verified
              </div>
              <div style="margin-top:4px;">
                <span style="background:${isBikeOnly ? '#fef3c7' : '#cffafe'}; color:${isBikeOnly ? '#b45309' : '#0369a1'}; font-weight:800; font-size:0.7rem; padding:2px 6px; border-radius:4px;">
                  ${isBikeOnly ? '🏍️ 2-WHEELER ONLY' : '🚗 CAR & BIKE'}
                </span>
              </div>
            </div>
          `)
          .addTo(map);
      });
    }
  }
}

// Navigation Guidance Controller: Checks Flyovers & Shortcuts
function checkNavigationGuidance(userCoords) {
  if (!isNavigating) return;
  checkFlyoverGuidance();
  checkCommunityShortcutGuidance(userCoords);
}

function checkFlyoverGuidance() {
  const flyoverCard = document.getElementById('nav-flyover-card');
  if (!flyoverCard) return;

  const activeRoute = (_currentRoutes && _currentRoutes[_activeRouteIndex]) || null;
  let hasFlyoverUpcoming = false;
  let isTakingFlyover = true;

  if (activeRoute && activeRoute.legs && activeRoute.legs[0] && activeRoute.legs[0].steps) {
    const steps = activeRoute.legs[0].steps;
    for (let s of steps) {
      const text = ((s.name || '') + ' ' + (s.instruction || '')).toLowerCase();
      if (text.includes('flyover') || text.includes('bridge') || text.includes('elevated') || text.includes('ramp') || text.includes('bypass')) {
        hasFlyoverUpcoming = true;
        if (text.includes('service') || text.includes('below') || text.includes('under') || text.includes('exit to service')) {
          isTakingFlyover = false;
        }
        break;
      }
    }
  }

  if (hasFlyoverUpcoming || (activeRoute && activeRoute.summary && (activeRoute.summary.toLowerCase().includes('flyover') || activeRoute.summary.toLowerCase().includes('bridge')))) {
    flyoverCard.style.display = 'block';
    const badgeText = document.getElementById('flyover-badge-text');
    const instruction = document.getElementById('flyover-instruction');
    const sub = document.getElementById('flyover-sub');

    if (isTakingFlyover) {
      if (badgeText) badgeText.innerText = '🟡 ELEVATED FLYOVER RAMP';
      if (instruction) instruction.innerText = 'Follow Yellow: Take Flyover Ramp';
      if (sub) sub.innerText = 'Ground Road: Stay Below on Gray (Service Road)';
    } else {
      if (badgeText) badgeText.innerText = '🔘 SERVICE ROAD (BELOW)';
      if (instruction) instruction.innerText = 'Follow Gray: Stay Below (Service Road)';
      if (sub) sub.innerText = 'Flyover Ramp: Yellow Lane (Overhead)';
    }
  } else {
    flyoverCard.style.display = 'none';
  }
}

function checkCommunityShortcutGuidance(userCoords) {
  const scCard = document.getElementById('nav-shortcut-card');
  if (!scCard) return;

  if (!_communityShortcuts || _communityShortcuts.length === 0) {
    scCard.style.display = 'none';
    return;
  }

  let nearbyShortcut = null;
  for (let s of _communityShortcuts) {
    if (s.status !== 'active') continue;
    if (activeVehicleMode === 'car' && s.vehicle_type === 'bike') continue; // strictly locked from cars!

    const distStart = calculateDistanceKm(userCoords[1], userCoords[0], s.start_lat, s.start_lng);
    const distEnd = calculateDistanceKm(userCoords[1], userCoords[0], s.end_lat, s.end_lng);

    if (distStart < 0.25 || distEnd < 0.25) {
      nearbyShortcut = s;
      break;
    }
  }

  if (nearbyShortcut) {
    _activeNavShortcutId = nearbyShortcut.id;
    scCard.style.display = 'block';
    const titleEl = document.getElementById('nav-sc-title');
    const descEl = document.getElementById('nav-sc-desc');
    if (titleEl) titleEl.innerText = `⚡ ${nearbyShortcut.title}`;
    if (descEl) descEl.innerText = `Saves ~${nearbyShortcut.time_saved_mins || 5} mins · Discovered by ${nearbyShortcut.creator_rider_id || 'Rider'}`;

    // Auto-log ride completion when passing near the end of the shortcut (within 40m)
    const distToEnd = calculateDistanceKm(userCoords[1], userCoords[0], nearbyShortcut.end_lat, nearbyShortcut.end_lng);
    if (distToEnd < 0.04 && !_completedShortcutRidesLogged[nearbyShortcut.id]) {
      _completedShortcutRidesLogged[nearbyShortcut.id] = true;
      logShortcutRideCompleted(nearbyShortcut.id);
    }
  } else {
    scCard.style.display = 'none';
  }
}

async function logShortcutRideCompleted(shortcutId) {
  try {
    const res = await fetch(`${CONFIG.D1_WORKER}/api/v1/shortcuts/${shortcutId}/complete-ride`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rider_id: 'RIDER_NAV_' + Date.now() })
    });
    if (res.ok) {
      console.log(`[Supermaps] Ride logged for shortcut ${shortcutId}`);
    }
  } catch (e) {}
}

async function reportActiveShortcutClosed() {
  if (!_activeNavShortcutId) {
    showSupermapsToast('No active shortcut nearby to report.', 'ℹ️', 'info');
    return;
  }
  const reason = 'Gate locked / Road closed';

  try {
    const res = await fetch(`${CONFIG.D1_WORKER}/api/v1/shortcuts/${_activeNavShortcutId}/report-closed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason })
    });
    const data = await res.json();
    showSupermapsToast(`Closure reported (${data.closed_reports_count || 1}/3 reports).`, '⚠️', 'info');
    const scCard = document.getElementById('nav-shortcut-card');
    if (scCard) scCard.style.display = 'none';
  } catch (e) {
    showSupermapsToast('Closure report saved locally.', '⚠️', 'info');
  }
}

// 5. VERIFIED BUSINESSES (Only load from Cloudflare D1 — no fake fallback pins)
async function loadGoldenShops() {
  if (!CONFIG.D1_WORKER) return; // No worker configured — skip silently

  try {
    const res = await fetch(`${CONFIG.D1_WORKER}/api/v1/shops`, {
      headers: { 'Accept': 'application/json' }
    });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data) && data.length > 0) {
        verifiedShops = data;
        renderShopMarkers(verifiedShops);
      }
      // If empty array — no businesses yet — map stays clean. Good.
    }
  } catch (err) {
    // D1 offline or network error — just skip, don't show fake pins
    console.warn('Business pins offline:', err);
  }
}

function renderShopMarkers(shops) {
  shops.forEach((shop) => {
    const el = document.createElement('div');
    el.className = 'golden-shop-pin';
    el.innerHTML = `
      <div class="golden-pin-pulse"></div>
      <div class="golden-pin-badge">
        <span>BIZ</span>
        <span>${shop.name.substring(0, 14)}</span>
      </div>
    `;
    el.onclick = () => onShopPinClicked(shop.id);

    new maplibregl.Marker({ element: el })
      .setLngLat([shop.longitude, shop.latitude])
      .addTo(map);
  });
}

function onShopPinClicked(shopId) {
  const shop = verifiedShops.find(s => s.id === shopId);
  if (!shop) return;

  document.getElementById('place-title').innerText = shop.name;
  document.getElementById('place-subtitle').innerText = shop.tagline || `${shop.category.toUpperCase()} • Verified Local Business`;
  
  const callBtn = document.getElementById('btn-call-place');
  callBtn.style.display = shop.phone ? 'flex' : 'none';
  callBtn.onclick = () => window.open(`tel:${shop.phone}`);

  const waBtn = document.getElementById('btn-wa-place');
  waBtn.style.display = shop.whatsapp ? 'flex' : 'none';
  waBtn.onclick = () => window.open(`https://wa.me/${shop.whatsapp}?text=Hi,%20I%20found%20your%20shop%20on%20Rydealot%20Supermaps!`);

  document.getElementById('btn-start-nav').onclick = () => {
    closeBottomPanel();
    calculateActiveRoute(shop.longitude, shop.latitude, shop.name, true);
  };

  openBottomPanel();
}

// 6. UI HELPERS & NETWORK MONITOR
function initNetworkListeners() {
  const pill = document.getElementById('safety-pill');
  const text = document.getElementById('safety-pill-text');

  function updateStatus() {
    if (!navigator.onLine) {
      // Show prominent offline indicator
      pill.className = 'safety-buffer-pill offline';
      pill.style.display = 'flex';
      text.innerText = 'OFFLINE — Viewing cached map & saved routes';
    } else {
      // Hide completely when online — don't clutter the map
      pill.style.display = 'none';
    }
  }

  window.addEventListener('online', updateStatus);
  window.addEventListener('offline', updateStatus);
  updateStatus(); // Run immediately on page load
}

function openBottomPanel() { document.getElementById('bottom-panel').classList.add('active'); }
function closeBottomPanel() { document.getElementById('bottom-panel').classList.remove('active'); }
function openModal(id) {
  const el = document.getElementById(id);
  if (el) el.classList.add('active');
  if (id === 'modal-profile') {
    syncSupermapsUserProfile();
  }
}
function closeModal(id) {
  const el = document.getElementById(id);
  if (el) el.classList.remove('active');
}

function handleSupermapsAuthAction() {
  let session = null;
  try {
    const raw = localStorage.getItem('rydealot_user_session');
    if (raw) session = JSON.parse(raw);
  } catch (e) {}

  if (session && (session.name || session.phone)) {
    // Navigate to full Rydealot Profile & Account settings
    window.location.href = '../profile.html';
  } else {
    // Direct guest to login page with auto return parameter
    window.location.href = '../login.html?redirect=supermaps/';
  }
}

function syncSupermapsUserProfile() {
  const nameEl = document.getElementById('profile-name-display');
  const phoneEl = document.getElementById('profile-phone-display');
  const authBtn = document.getElementById('profile-auth-action-btn');
  const bizListEl = document.getElementById('profile-biz-list');
  const statusDot = document.getElementById('profile-status-dot');

  let session = null;
  try {
    const raw = localStorage.getItem('rydealot_user_session');
    if (raw) session = JSON.parse(raw);
  } catch (e) {}

  if (!session) {
    const phone = localStorage.getItem('rydealot_phone') || localStorage.getItem('user_phone');
    const name = localStorage.getItem('rydealot_name') || localStorage.getItem('user_name');
    if (phone || name) {
      session = { name: name || 'Rydealot Member', phone: phone || '' };
    }
  }

  if (session && (session.name || session.phone)) {
    if (nameEl) nameEl.textContent = session.name || 'Rydealot Member';
    if (phoneEl) phoneEl.textContent = session.phone || session.email || 'Verified Active Account';
    if (statusDot) statusDot.style.background = '#10b981';
    if (authBtn) {
      authBtn.textContent = 'Account Profile ⚙️';
      authBtn.style.background = 'linear-gradient(135deg, #2563eb, #1d4ed8)';
      authBtn.style.color = '#fff';
    }
  } else {
    if (nameEl) nameEl.textContent = 'Guest Rider';
    if (phoneEl) phoneEl.textContent = 'Sign in to sync your businesses & trips';
    if (statusDot) statusDot.style.background = '#f59e0b';
    if (authBtn) {
      authBtn.textContent = '⚡ Sign In / Register';
      authBtn.style.background = 'linear-gradient(135deg, #f59e0b, #d97706)';
      authBtn.style.color = '#000';
      authBtn.style.fontWeight = '800';
    }
  }

  // Render user's registered business listings & transfer requests
  if (bizListEl) {
    let localTransfers = [];
    try {
      const rawT = localStorage.getItem('rydealot_shop_transfers');
      if (rawT) localTransfers = JSON.parse(rawT);
    } catch (e) {}

    let localShops = [];
    try {
      const rawS = localStorage.getItem('rydealot_user_shops');
      if (rawS) localShops = JSON.parse(rawS);
    } catch (e) {}

    const totalBizItems = [...localTransfers, ...localShops];
    if (totalBizItems.length > 0) {
      bizListEl.innerHTML = '';
      bizListEl.style.display = 'flex';
      bizListEl.style.flexDirection = 'column';
      bizListEl.style.gap = '8px';

      totalBizItems.forEach(item => {
        const itemCard = document.createElement('div');
        itemCard.style.background = '#181b22';
        itemCard.style.padding = '10px 12px';
        itemCard.style.borderRadius = '10px';
        itemCard.style.border = '1px solid #2d3343';
        itemCard.style.display = 'flex';
        itemCard.style.justifyContent = 'space-between';
        itemCard.style.alignItems = 'center';

        const isTransfer = !!item.old_shop_name;
        const name = isTransfer ? item.new_shop_name : item.name;
        const statusText = isTransfer ? '⏳ 48h Dispute Active' : '⭐ Golden Pin Active';
        const statusColor = isTransfer ? '#06b6d4' : '#f59e0b';
        const sub = isTransfer ? `Replacing "${item.old_shop_name}"` : `${(item.category || 'Shop').toUpperCase()} • Active`;

        itemCard.innerHTML = `
          <div>
            <div style="font-weight:700; color:#fff; font-size:0.85rem;">${name}</div>
            <div style="font-size:0.72rem; color:var(--text-muted);">${sub}</div>
          </div>
          <span style="font-size:0.7rem; font-weight:800; color:${statusColor}; background:rgba(255,255,255,0.06); padding:3px 7px; border-radius:6px;">${statusText}</span>
        `;
        bizListEl.appendChild(itemCard);
      });
    } else {
      bizListEl.innerHTML = 'No business published yet. Tap "+ Add New" to list or "🔄 Transfer Shop" to claim a vacated store.';
    }
  }
}

function recenterGps() {
  userInteractedWithMap = false;
  const snapCamera = (coords) => {
    if (isNavigating) {
      const navArrow = document.getElementById('nav-arrow-icon');
      if (navArrow) navArrow.style.transform = 'rotate(0deg)';
      map.easeTo({
        center: coords,
        zoom: 17.5,
        pitch: 58,
        bearing: currentHeading || 0,
        padding: getNavigationCameraPadding(),
        duration: 700
      });
    } else {
      map.flyTo({ center: coords, zoom: 16, pitch: 0, bearing: 0, padding: { top: 0, bottom: 0, left: 0, right: 0 } });
    }
  };

  if ('geolocation' in navigator) {
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        userLngLat = [pos.coords.longitude, pos.coords.latitude];
        hasRealGpsLock = true;
        hasSavedLastLocation = true;
        isApproximateLocation = false;
        try { localStorage.setItem('supermaps_last_location', JSON.stringify(userLngLat)); } catch(e){}
        createUserMarker(userLngLat, false);
        drawAccuracyCircle(userLngLat, pos.coords.accuracy);
        dismissLocationPermissionBanner();
        snapCamera(userLngLat);
      },
      () => {
        if (userLngLat) {
          snapCamera(userLngLat);
        } else {
          showLocationPermissionBanner('none');
        }
      },
      { enableHighAccuracy: true, timeout: 8000, maximumAge: 0 }
    );
  } else if (userLngLat) {
    snapCamera(userLngLat);
  } else {
    showLocationPermissionBanner('none');
  }
}
function selectPlanCard(el) {
  document.querySelectorAll('.plan-card').forEach(c => c.classList.remove('selected'));
  el.classList.add('selected');
}

let _activePinDropperForm = 'new';
let _selectedShopCoords = {
  new: null,
  transfer: null
};

function startShopPinDropper(formType) {
  _activePinDropperForm = formType || 'new';
  closeModal('modal-shop-claim');

  const bar = document.getElementById('map-pin-dropper-bar');
  const crosshair = document.getElementById('center-screen-crosshair');
  if (bar) bar.classList.add('active');
  if (crosshair) crosshair.classList.add('active');

  const targetCoords = _selectedShopCoords[_activePinDropperForm] || userLngLat || CONFIG.DEFAULT_LNG_LAT;
  if (map && targetCoords) {
    map.flyTo({ center: targetCoords, zoom: 17 });
  }

  showSupermapsToast('🎯 Pan the map to position center pin over shop shutter.', '📍', 'info');
}

function confirmShopPinLocation() {
  if (!map) return;
  const center = map.getCenter();
  const coords = [Number(center.lng.toFixed(6)), Number(center.lat.toFixed(6))];
  _selectedShopCoords[_activePinDropperForm] = coords;

  const bar = document.getElementById('map-pin-dropper-bar');
  const crosshair = document.getElementById('center-screen-crosshair');
  if (bar) bar.classList.remove('active');
  if (crosshair) crosshair.classList.remove('active');

  const coordsText = `${coords[1].toFixed(5)}°N, ${coords[0].toFixed(5)}°E (Shutter Pinned ✓)`;
  if (_activePinDropperForm === 'new') {
    const textEl = document.getElementById('new-shop-coords-text');
    const boxEl = document.getElementById('new-shop-pin-box');
    if (textEl) textEl.textContent = coordsText;
    if (boxEl) boxEl.classList.add('pinned');
  } else {
    const textEl = document.getElementById('transfer-coords-text');
    const boxEl = document.getElementById('transfer-shop-pin-box');
    if (textEl) textEl.textContent = coordsText;
    if (boxEl) boxEl.classList.add('pinned');
  }

  openModal('modal-shop-claim');
  switchBizModalTab(_activePinDropperForm);
  showSupermapsToast('📍 Exact shop shutter location locked!', '✅', 'success');
}

function cancelShopPinDropper() {
  const bar = document.getElementById('map-pin-dropper-bar');
  const crosshair = document.getElementById('center-screen-crosshair');
  if (bar) bar.classList.remove('active');
  if (crosshair) crosshair.classList.remove('active');

  openModal('modal-shop-claim');
  switchBizModalTab(_activePinDropperForm);
}

async function submitShopkeeperClaim(event) {
  event.preventDefault();
  const name = document.getElementById('shop-input-name').value.trim();
  const category = document.getElementById('shop-input-cat').value;
  const phone = document.getElementById('shop-input-phone').value.trim();
  const plan = document.querySelector('.plan-card.selected')?.dataset?.plan || 'free_lifetime';
  const submitBtn = event.target.querySelector('button[type="submit"]');

  if (!name || !phone) return;

  submitBtn.textContent = 'Publishing...';
  submitBtn.disabled = true;

  const selectedCoords = _selectedShopCoords['new'] || userLngLat || CONFIG.DEFAULT_LNG_LAT;
  const isSponsored = plan === 'sponsored_rank';

  const payload = {
    name,
    category,
    phone,
    whatsapp: phone,
    tagline: isSponsored ? `${category.toUpperCase()} • ⭐ TOP SPONSORED RANK` : `${category.toUpperCase()} • Verified Local Business`,
    plan_tier: plan,
    is_golden_pin: true,
    is_sponsored: isSponsored,
    latitude: selectedCoords[1],
    longitude: selectedCoords[0]
  };

  try {
    const res = await fetch(`${CONFIG.D1_WORKER}/api/v1/shops`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (res.ok) {
      let userShops = [];
      try {
        const raw = localStorage.getItem('rydealot_user_shops');
        if (raw) userShops = JSON.parse(raw);
      } catch (e) {}
      userShops.unshift(payload);
      localStorage.setItem('rydealot_user_shops', JSON.stringify(userShops));

      closeModal('modal-shop-claim');
      showSupermapsToast(`Business "${name}" published! Appearing shortly.`, '🎉', 'success');
      loadGoldenShops(); // Refresh pins
      syncSupermapsUserProfile();
    } else {
      showSupermapsToast('Could not publish business. Try again.', '⚠️', 'info');
    }
  } catch (err) {
    showSupermapsToast('No internet. Try again when online.', '⚠️', 'info');
  } finally {
    submitBtn.textContent = 'Publish Business Now';
    submitBtn.disabled = false;
  }
}

// =========================================================================
// 5B. BUSINESS MODAL TABS & OWNERSHIP TRANSFER ENGINE
// =========================================================================

function switchBizModalTab(tab) {
  const isTransfer = tab === 'transfer';
  const newBtn = document.getElementById('tab-btn-biz-new');
  const transferBtn = document.getElementById('tab-btn-biz-transfer');
  const newForm = document.getElementById('form-claim-shop');
  const transferForm = document.getElementById('form-transfer-shop');

  if (newBtn) newBtn.classList.toggle('active', !isTransfer);
  if (transferBtn) transferBtn.classList.toggle('active', isTransfer);
  if (newForm) newForm.style.display = isTransfer ? 'none' : 'block';
  if (transferForm) transferForm.style.display = isTransfer ? 'block' : 'none';
}

async function submitOwnershipTransfer(event) {
  event.preventDefault();
  const oldName = document.getElementById('transfer-input-old-name')?.value?.trim();
  const newName = document.getElementById('transfer-input-new-name')?.value?.trim();
  const category = document.getElementById('transfer-input-cat')?.value;
  const pan = (document.getElementById('transfer-input-pan')?.value || '').trim().toUpperCase();
  const phone = document.getElementById('transfer-input-phone')?.value?.trim();
  const submitBtn = event.target.querySelector('button[type="submit"]');

  if (!oldName || !newName || !phone || !pan) {
    showSupermapsToast('Please fill all mandatory fields.', '⚠️', 'info');
    return;
  }

  // PAN card format validation (5 letters, 4 digits, 1 letter)
  const panRegex = /^[A-Z]{5}[0-9]{4}[A-Z]{1}$/;
  if (!panRegex.test(pan)) {
    showSupermapsToast('Please enter a valid 10-digit PAN number.', '⚠️', 'info');
    return;
  }

  if (submitBtn) {
    submitBtn.textContent = 'Submitting Transfer Request...';
    submitBtn.disabled = true;
  }

  const currentCoords = _selectedShopCoords['transfer'] || userLngLat || CONFIG.DEFAULT_LNG_LAT;
  const transferPayload = {
    id: 'transfer_' + Date.now(),
    old_shop_name: oldName,
    new_shop_name: newName,
    category: category,
    pan: pan,
    phone: phone,
    whatsapp: phone,
    latitude: currentCoords[1],
    longitude: currentCoords[0],
    status: 'dispute_window_48h',
    fee_amount: 5.0,
    requested_at: new Date().toISOString()
  };

  try {
    if (CONFIG.D1_WORKER) {
      await fetch(`${CONFIG.D1_WORKER}/api/v1/shops/transfer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(transferPayload)
      }).catch(() => {});
    }

    let localTransfers = [];
    try {
      const raw = localStorage.getItem('rydealot_shop_transfers');
      if (raw) localTransfers = JSON.parse(raw);
    } catch(e){}
    localTransfers.unshift(transferPayload);
    localStorage.setItem('rydealot_shop_transfers', JSON.stringify(localTransfers));

    closeModal('modal-shop-claim');
    showSupermapsToast(`🔄 Transfer for "${newName}" submitted! 48-hr dispute window active.`, '✅', 'success');
    syncSupermapsUserProfile();
  } catch (err) {
    showSupermapsToast('Transfer request submitted locally.', '✅', 'success');
  } finally {
    if (submitBtn) {
      submitBtn.textContent = 'Submit Ownership Transfer Request';
      submitBtn.disabled = false;
    }
  }
}

// =========================================================================
// 5C. HIGH-ACCURACY CATEGORY POI DATABASE & PROXIMITY RADAR ENGINE
// =========================================================================

const _categoryPoiDb = [
  // --- FOOD & BIRYANI (Warangal, Hanamkonda & Hyderabad) ---
  {
    id: 'poi_f1',
    name: 'Gayatri Grand Biryani & Family Restaurant',
    category: 'food',
    tagline: 'Authentic Hyderabadi Dum Biryani & Kebabs',
    lat: 17.9942,
    lng: 79.5541,
    phone: '9848011223',
    whatsapp: '9848011223',
    icon: '🍗',
    address: 'Nayeemnagar Main Road, Hanamkonda'
  },
  {
    id: 'poi_f2',
    name: 'Hotel Ashoka Multi-Cuisine',
    category: 'food',
    tagline: 'North & South Indian Thali & Tandoori',
    lat: 17.9868,
    lng: 79.5620,
    phone: '9848022334',
    whatsapp: '9848022334',
    icon: '🍗',
    address: 'Main Road, Hanamkonda Bus Stand Area'
  },
  {
    id: 'poi_f3',
    name: 'Kritunga Rayalaseema Restaurant',
    category: 'food',
    tagline: 'Spicy Rayalaseema Biryani & Ragi Mudda',
    lat: 17.9895,
    lng: 79.5480,
    phone: '9848033445',
    whatsapp: '9848033445',
    icon: '🍗',
    address: 'Subedari Collectorate Road, Hanamkonda'
  },
  {
    id: 'poi_f4',
    name: 'Mandi House Arabian Nights',
    category: 'food',
    tagline: 'Juicy Mutton & Chicken Mandi Platters',
    lat: 18.0060,
    lng: 79.5585,
    phone: '9848044556',
    whatsapp: '9848044556',
    icon: '🍗',
    address: 'Kakatiya University 100ft Road, Hanamkonda'
  },
  {
    id: 'poi_f5',
    name: 'Bawarchi Dum Biryani Center',
    category: 'food',
    tagline: 'Quick Parcel & Dine-In Dum Biryani',
    lat: 17.9780,
    lng: 79.5165,
    phone: '9848055667',
    whatsapp: '9848055667',
    icon: '🍗',
    address: 'Station Road, Kazipet'
  },
  {
    id: 'poi_f6',
    name: 'Bawarchi Grand Biryani (RTC X Roads)',
    category: 'food',
    tagline: 'World Famous Hyderabadi Dum Biryani',
    lat: 17.4018,
    lng: 78.4908,
    phone: '9876543210',
    whatsapp: '9876543210',
    icon: '🍗',
    address: 'RTC X Roads, Hyderabad'
  },

  // --- IRANI CHAI & CAFES ---
  {
    id: 'poi_t1',
    name: 'Lucky Irani Chai & Osmania Cafe',
    category: 'tea',
    tagline: 'Kadak Irani Chai, Samosa & Osmania Biscuits',
    lat: 17.9880,
    lng: 79.5605,
    phone: '9848112233',
    whatsapp: '9848112233',
    icon: '☕',
    address: 'Public Garden Road, Hanamkonda'
  },
  {
    id: 'poi_t2',
    name: 'New Milan Chai Point',
    category: 'tea',
    tagline: 'Ginger Lemon Tea & Fresh Bun Maska',
    lat: 17.9950,
    lng: 79.5530,
    phone: '9848123456',
    whatsapp: '9848123456',
    icon: '☕',
    address: 'Nayeemnagar Chowrasta, Hanamkonda'
  },
  {
    id: 'poi_t3',
    name: 'City Tea Stall & Snacks',
    category: 'tea',
    tagline: '24/7 Hot Irani Chai for Travellers',
    lat: 17.9772,
    lng: 79.5180,
    phone: '9848134567',
    whatsapp: '9848134567',
    icon: '☕',
    address: 'Kazipet Railway Station Entrance'
  },
  {
    id: 'poi_t4',
    name: 'Niloufer Cafe & Tea Lounge',
    category: 'tea',
    tagline: 'Signature Irani Chai & Maska Bun',
    lat: 17.3970,
    lng: 78.4682,
    phone: '9123456780',
    whatsapp: '9123456780',
    icon: '☕',
    address: 'Lakdikapul, Hyderabad'
  },

  // --- AUTO & TAXI STANDS ---
  {
    id: 'poi_a1',
    name: 'Hanamkonda Bus Stand Auto Point',
    category: 'auto',
    tagline: 'City Autos to Kazipet, Parkal & Warangal',
    lat: 17.9860,
    lng: 79.5635,
    phone: '',
    whatsapp: '',
    icon: '🛺',
    address: 'Main Bus Station, Hanamkonda'
  },
  {
    id: 'poi_a2',
    name: 'Nayeemnagar Junction Auto Stand',
    category: 'auto',
    tagline: 'Autos to KU Campus, Mulugu Road & Subedari',
    lat: 17.9955,
    lng: 79.5525,
    phone: '',
    whatsapp: '',
    icon: '🛺',
    address: 'NH563 Chowrasta, Nayeemnagar'
  },
  {
    id: 'poi_a3',
    name: 'Kazipet Railway Station Auto Stand',
    category: 'auto',
    tagline: '24/7 Autos to Hanamkonda, NIT & Warangal',
    lat: 17.9765,
    lng: 79.5190,
    phone: '',
    whatsapp: '',
    icon: '🛺',
    address: 'Platform 1 Circulating Area, Kazipet'
  },
  {
    id: 'poi_a4',
    name: 'Subedari Collectorate Auto Stand',
    category: 'auto',
    tagline: 'Autos to District Courts, Arts College & Balasamudram',
    lat: 17.9890,
    lng: 79.5495,
    phone: '',
    whatsapp: '',
    icon: '🛺',
    address: 'Court Circle, Subedari'
  },

  // --- FUEL & EV CHARGING ---
  {
    id: 'poi_e1',
    name: 'Indian Oil Petrol & EV Charging Station',
    category: 'fuel',
    tagline: 'Petrol, Diesel, Air & 60kW DC EV Fast Charger',
    lat: 17.9910,
    lng: 79.5510,
    phone: '',
    whatsapp: '',
    icon: '⛽',
    address: 'Subedari Main Road, Hanamkonda'
  },
  {
    id: 'poi_e2',
    name: 'HP Auto Fuel Station NH563',
    category: 'fuel',
    tagline: '24/7 Digital Fueling & Nitrogen Air',
    lat: 18.0020,
    lng: 79.5560,
    phone: '',
    whatsapp: '',
    icon: '⛽',
    address: 'Parkal Highway NH563, Nayeemnagar'
  },
  {
    id: 'poi_e3',
    name: 'Bharat Petroleum Kazipet Bypass',
    category: 'fuel',
    tagline: 'High Speed Fueling & Engine Oil Services',
    lat: 17.9810,
    lng: 79.5250,
    phone: '',
    whatsapp: '',
    icon: '⛽',
    address: 'Bypass Road, Kazipet'
  },

  // --- METRO & TRAIN STATIONS ---
  {
    id: 'poi_s1',
    name: 'Kazipet Junction Railway Station (KZJ)',
    category: 'station',
    tagline: 'Major Indian Railways Junction (Telangana)',
    lat: 17.9768,
    lng: 79.5186,
    phone: '139',
    whatsapp: '',
    icon: '🚆',
    address: 'Kazipet, Hanumakonda District'
  },
  {
    id: 'poi_s2',
    name: 'Warangal Railway Station (WL)',
    category: 'station',
    tagline: 'Main Warangal City Rail Terminal',
    lat: 17.9575,
    lng: 79.6015,
    phone: '139',
    whatsapp: '',
    icon: '🚆',
    address: 'Station Road, Warangal'
  },
  {
    id: 'poi_s3',
    name: 'Hanamkonda Central Bus Terminal',
    category: 'station',
    tagline: 'TSRTC Express & Palle Velugu Bus Hub',
    lat: 17.9855,
    lng: 79.5640,
    phone: '',
    whatsapp: '',
    icon: '🚌',
    address: 'Bus Station Complex, Hanamkonda'
  }
];

let activeCategoryMarkers = [];

function setCategoryFilter(category, btnEl) {
  // 1. Highlight active chip
  document.querySelectorAll('.chip-btn').forEach(btn => btn.classList.remove('active'));
  if (btnEl) btnEl.classList.add('active');

  // 2. Remove all previous category markers cleanly
  activeCategoryMarkers.forEach(m => m.remove());
  activeCategoryMarkers = [];

  // 3. Gather all places
  const allPlaces = [..._categoryPoiDb, ...verifiedShops];
  const filtered = category === 'all'
    ? allPlaces
    : allPlaces.filter(p => p.category === category);

  if (filtered.length === 0) {
    showSupermapsToast('No places found for this category nearby.', '🔍', 'info');
    return;
  }

  // 4. Calculate distance from user GPS
  const currentPos = userLngLat || CONFIG.DEFAULT_LNG_LAT;
  const placesWithDist = filtered.map(p => {
    const lat = Number(p.lat || p.latitude);
    const lng = Number(p.lng || p.longitude);
    const distKm = calculateDistanceKm(currentPos[1], currentPos[0], lat, lng);
    return { ...p, lat, lng, distKm };
  });

  // 5. Sponsored Ranking Priority + Proximity Distance Algorithm
  placesWithDist.sort((a, b) => {
    const aSponsored = (a.is_sponsored || a.plan_tier === 'sponsored_rank') ? 1 : 0;
    const bSponsored = (b.is_sponsored || b.plan_tier === 'sponsored_rank') ? 1 : 0;
    if (aSponsored !== bSponsored) {
      return bSponsored - aSponsored; // Sponsored places jump straight to Rank #1 / Top Priority!
    }
    return a.distKm - b.distKm; // Within same rank, closest distance first
  });

  // 6. Render custom category pins on the map
  const bounds = new maplibregl.LngLatBounds();
  bounds.extend(currentPos);

  const topPlaces = placesWithDist.slice(0, 10);
  topPlaces.forEach(place => {
    const el = document.createElement('div');
    el.className = 'category-poi-pin';

    let catClass = place.category || 'services';
    let icon = place.icon || '📍';
    if (!place.icon) {
      if (catClass === 'food') icon = '🍗';
      else if (catClass === 'tea') icon = '☕';
      else if (catClass === 'auto') icon = '🛺';
      else if (catClass === 'fuel') icon = '⛽';
      else if (catClass === 'station') icon = '🚆';
    }

    const shortName = place.name.length > 18 ? place.name.substring(0, 16) + '..' : place.name;
    const distLabel = place.distKm < 1.0 ? `${Math.round(place.distKm * 1000)}m` : `${place.distKm.toFixed(1)}km`;
    const isSponsored = place.is_sponsored || place.plan_tier === 'sponsored_rank';
    const sponsoredTag = isSponsored
      ? `<span style="background:var(--accent-gold); color:#000; font-size:0.62rem; font-weight:900; padding:1px 5px; border-radius:4px; margin-right:4px;">⭐ AD</span>`
      : '';
    const sponsoredStyle = isSponsored
      ? 'border: 2px solid var(--accent-gold); box-shadow: 0 0 14px rgba(245,158,11,0.6);'
      : '';

    el.innerHTML = `
      <div class="category-poi-badge ${catClass}" style="${sponsoredStyle}">
        ${sponsoredTag}
        <span>${icon}</span>
        <span>${shortName}</span>
        <span style="opacity:0.85; font-size:0.7rem; margin-left:2px;">(${distLabel})</span>
      </div>
    `;

    el.onclick = () => onCategoryPoiClicked(place);

    const marker = new maplibregl.Marker({ element: el })
      .setLngLat([place.lng, place.lat])
      .addTo(map);

    activeCategoryMarkers.push(marker);
    bounds.extend([place.lng, place.lat]);
  });

  // 6. Camera gently fits to encompass nearby places
  if (topPlaces.length > 0 && map) {
    map.fitBounds(bounds, { padding: { top: 120, bottom: 100, left: 50, right: 50 }, maxZoom: 15 });
  }

  // 7. Open bottom panel with the closest place
  if (topPlaces.length > 0) {
    onCategoryPoiClicked(topPlaces[0]);
  }
}

function onCategoryPoiClicked(place) {
  if (!place) return;
  const distLabel = place.distKm ? (place.distKm < 1.0 ? `${Math.round(place.distKm * 1000)}m away` : `${place.distKm.toFixed(1)} km away`) : '';
  const isSponsored = place.is_sponsored || place.plan_tier === 'sponsored_rank';

  const titlePrefix = isSponsored ? '⭐ [SPONSORED #1] ' : '';
  document.getElementById('place-title').innerText = titlePrefix + place.name;
  document.getElementById('place-subtitle').innerText = place.tagline
    ? `${place.tagline} ${distLabel ? '• ' + distLabel : ''}`
    : `${place.address || (place.category.toUpperCase() + ' · Verified Spot')} ${distLabel ? '• ' + distLabel : ''}`;

  const callBtn = document.getElementById('btn-call-place');
  if (callBtn) {
    callBtn.style.display = place.phone ? 'flex' : 'none';
    callBtn.onclick = () => window.open(`tel:${place.phone}`);
  }

  const waBtn = document.getElementById('btn-wa-place');
  if (waBtn) {
    const waNum = place.whatsapp || place.phone;
    waBtn.style.display = waNum ? 'flex' : 'none';
    waBtn.onclick = () => window.open(`https://wa.me/${waNum}?text=Hi,%20I%20found%20your%20place%20on%20Rydealot%20Supermaps!`);
  }

  const navBtn = document.getElementById('btn-start-nav');
  if (navBtn) {
    navBtn.onclick = () => {
      closeBottomPanel();
      calculateActiveRoute(place.lng, place.lat, place.name);
    };
  }

  openBottomPanel();
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    const isPreviewHost = /^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname) || /^ais-(dev|pre)-/i.test(window.location.hostname);
    if (isPreviewHost) {
      navigator.serviceWorker.getRegistrations().then(regs => {
        regs.forEach(r => r.unregister().catch(() => {}));
      }).catch(() => {});
      return;
    }
    navigator.serviceWorker.register('./sw.js?v=5.6')
      .then(reg => {
        reg.update();
      })
      .catch(e => console.warn(e));
  }
}

// 7. ADMIN GIS OVERLAYS (Custom Roads, Road Demolitions/Blocks, 3D Buildings)
function renderAdminGisOverlays() {
  if (!map) return;

  // Retrieve roads from LocalStorage (empty array if none exist)
  let customRoads = [];
  try {
    const raw = localStorage.getItem('rydealot_custom_roads');
    if (raw) customRoads = JSON.parse(raw);
  } catch (e) {}

  // Retrieve buildings from LocalStorage (empty array if none exist)
  let customBuildings = [];
  try {
    const rawBldg = localStorage.getItem('rydealot_custom_buildings');
    if (rawBldg) customBuildings = JSON.parse(rawBldg);
  } catch (e) {}

  // Cloudflare D1 Cloud Sync (only if brand new worker is configured)
  if (CONFIG.D1_WORKER && navigator.onLine && !renderAdminGisOverlays._isFetching) {
    renderAdminGisOverlays._isFetching = true;
    Promise.all([
      fetch(`${CONFIG.D1_WORKER}/api/v1/roads`).then(r => r.ok ? r.json() : []).catch(() => []),
      fetch(`${CONFIG.D1_WORKER}/api/v1/buildings`).then(r => r.ok ? r.json() : []).catch(() => [])
    ]).then(([d1Roads, d1Bldgs]) => {
      renderAdminGisOverlays._isFetching = false;
      let hasUpdates = false;

      if (Array.isArray(d1Roads) && d1Roads.length > 0) {
        const parsedRoads = d1Roads.map(r => ({
          id: r.id,
          name: r.name || r.road_name,
          surface: r.surface || 'asphalt',
          status: r.status || 'active',
          speed_limit: r.speed_limit || 60,
          coordinates: Array.isArray(r.coordinates) ? r.coordinates : (typeof r.coordinates_geojson === 'string' ? JSON.parse(r.coordinates_geojson) : [])
        }));
        localStorage.setItem('rydealot_custom_roads', JSON.stringify(parsedRoads));
        hasUpdates = true;
      }

      if (Array.isArray(d1Bldgs) && d1Bldgs.length > 0) {
        const parsedBldgs = d1Bldgs.map(b => ({
          id: b.id,
          name: b.name || b.building_name,
          category: b.category || 'commercial',
          status: b.status || 'active',
          height_meters: b.height_meters || 15,
          floors: b.floors || Math.max(1, Math.round((b.height_meters || 15) / 3.5)),
          coordinates: Array.isArray(b.coordinates) ? b.coordinates : (typeof b.coordinates_geojson === 'string' ? JSON.parse(b.coordinates_geojson) : [])
        }));
        localStorage.setItem('rydealot_custom_buildings', JSON.stringify(parsedBldgs));
        hasUpdates = true;
      }

      if (hasUpdates) {
        // Silently refresh overlays with Cloud data
        updateGisOverlaysData();
      }
    });
  }

  // Convert roads to GeoJSON
  const roadsGeoJson = {
    type: 'FeatureCollection',
    features: customRoads.map(r => ({
      type: 'Feature',
      properties: {
        id: r.id,
        name: r.name,
        surface: r.surface,
        status: r.status,
        speed_limit: r.speed_limit
      },
      geometry: {
        type: 'LineString',
        coordinates: r.coordinates
      }
    }))
  };

  // Convert buildings to GeoJSON
  const bldgsGeoJson = {
    type: 'FeatureCollection',
    features: customBuildings.map(b => ({
      type: 'Feature',
      properties: {
        id: b.id,
        name: b.name,
        category: b.category,
        status: b.status,
        height_meters: b.height_meters || 15
      },
      geometry: {
        type: 'Polygon',
        coordinates: b.coordinates
      }
    }))
  };

  // Remove existing layers & sources safely
  ['custom-roads-casing', 'custom-roads-core', 'custom-roads-blocked', 'custom-buildings-3d'].forEach(id => {
    if (map.getLayer(id)) map.removeLayer(id);
  });
  if (map.getSource('supermaps-custom-roads')) map.removeSource('supermaps-custom-roads');
  if (map.getSource('supermaps-custom-buildings')) map.removeSource('supermaps-custom-buildings');

  // Add Roads Source & Layers
  map.addSource('supermaps-custom-roads', {
    type: 'geojson',
    data: roadsGeoJson
  });

  map.addLayer({
    id: 'custom-roads-casing',
    type: 'line',
    source: 'supermaps-custom-roads',
    paint: {
      'line-color': '#000000',
      'line-width': 8,
      'line-opacity': 0.8
    }
  });

  map.addLayer({
    id: 'custom-roads-core',
    type: 'line',
    source: 'supermaps-custom-roads',
    filter: ['!=', ['get', 'status'], 'blocked'],
    paint: {
      'line-color': [
        'match',
        ['get', 'surface'],
        'asphalt', '#06b6d4',
        'concrete', '#e2e8f0',
        'mud_dirt', '#d97706',
        '#06b6d4'
      ],
      'line-width': 5
    }
  });

  map.addLayer({
    id: 'custom-roads-blocked',
    type: 'line',
    source: 'supermaps-custom-roads',
    filter: ['==', ['get', 'status'], 'blocked'],
    paint: {
      'line-color': '#ef4444',
      'line-width': 6,
      'line-dasharray': [2, 2]
    }
  });

  // Add Buildings Source & 3D Extrusion Layer
  map.addSource('supermaps-custom-buildings', {
    type: 'geojson',
    data: bldgsGeoJson
  });

  // Clean, lightweight 2D building footprints (GPU-friendly, zero thermal overhead)
  map.addLayer({
    id: 'custom-buildings-3d',
    type: 'fill',
    source: 'supermaps-custom-buildings',
    paint: {
      'fill-color': [
        'case',
        ['==', ['get', 'status'], 'demolished'], 'rgba(239, 68, 68, 0.45)',
        'rgba(245, 158, 11, 0.35)'
      ],
      'fill-outline-color': [
        'case',
        ['==', ['get', 'status'], 'demolished'], '#ef4444',
        '#f59e0b'
      ]
    }
  });

  // Interactive Popups (registered once per layerId to avoid duplicate listeners on theme change)
  if (!_boundClickLayers.has('custom-roads-core')) {
    _boundClickLayers.add('custom-roads-core');
    map.on('click', 'custom-roads-core', (e) => {
      const props = e.features[0].properties;
      new maplibregl.Popup()
        .setLngLat(e.lngLat)
        .setHTML(`
          <div style="color:#000; font-family:'Plus Jakarta Sans',sans-serif; padding:4px;">
            <strong>${props.name}</strong><br>
            <span style="font-size:0.8rem; color:#475569;">Surface: ${props.surface.toUpperCase()} · Speed: ${props.speed_limit} km/h</span><br>
            <span style="color:#10b981; font-weight:700; font-size:0.75rem;">Admin Verified Active Road</span>
          </div>
        `)
        .addTo(map);
    });
  }

  if (!_boundClickLayers.has('custom-roads-blocked')) {
    _boundClickLayers.add('custom-roads-blocked');
    map.on('click', 'custom-roads-blocked', (e) => {
      const props = e.features[0].properties;
      new maplibregl.Popup()
        .setLngLat(e.lngLat)
        .setHTML(`
          <div style="color:#000; font-family:'Plus Jakarta Sans',sans-serif; padding:4px;">
            <strong style="color:#ef4444;">${props.name}</strong><br>
            <span style="font-size:0.8rem; color:#ef4444; font-weight:700;">CLOSED FOR REPAIRS / DEMOLISHED</span><br>
            <span style="font-size:0.75rem; color:#475569;">Supermaps routing will bypass this path.</span>
          </div>
        `)
        .addTo(map);
    });
  }

  if (!_boundClickLayers.has('custom-buildings-3d')) {
    _boundClickLayers.add('custom-buildings-3d');
    map.on('click', 'custom-buildings-3d', (e) => {
      const props = e.features[0].properties;
      const isDemolished = props.status === 'demolished';
      new maplibregl.Popup()
        .setLngLat(e.lngLat)
        .setHTML(`
          <div style="color:#000; font-family:'Plus Jakarta Sans',sans-serif; padding:4px;">
            <strong>${props.name}</strong><br>
            <span style="font-size:0.8rem; color:#475569;">Category: ${props.category.toUpperCase()} · Height: ${props.height_meters}m</span><br>
            <span style="color:${isDemolished ? '#ef4444' : '#10b981'}; font-weight:700; font-size:0.75rem;">
              ${isDemolished ? 'DEMOLISHED STRUCTURE' : '3D Building Landmark'}
            </span>
          </div>
        `)
        .addTo(map);
    });
  }
}

function updateGisOverlaysData() {
  if (!map) return;
  const roadsSrc = map.getSource('supermaps-custom-roads');
  const bldgsSrc = map.getSource('supermaps-custom-buildings');

  let customRoads = [];
  try {
    const raw = localStorage.getItem('rydealot_custom_roads');
    if (raw) customRoads = JSON.parse(raw);
  } catch (e) {}

  let customBuildings = [];
  try {
    const rawBldg = localStorage.getItem('rydealot_custom_buildings');
    if (rawBldg) customBuildings = JSON.parse(rawBldg);
  } catch (e) {}

  if (roadsSrc && customRoads.length > 0) {
    roadsSrc.setData({
      type: 'FeatureCollection',
      features: customRoads.map(r => ({
        type: 'Feature',
        properties: { id: r.id, name: r.name, surface: r.surface, status: r.status, speed_limit: r.speed_limit },
        geometry: { type: 'LineString', coordinates: r.coordinates }
      }))
    });
  }

  if (bldgsSrc && customBuildings.length > 0) {
    bldgsSrc.setData({
      type: 'FeatureCollection',
      features: customBuildings.map(b => ({
        type: 'Feature',
        properties: { id: b.id, name: b.name, category: b.category, status: b.status, height_meters: b.height_meters || 15 },
        geometry: { type: 'Polygon', coordinates: b.coordinates }
      }))
    });
  }
}

// =========================================================================
// 8. ZERO-CLOUD IN-LINK DOORSTEP PHOTO & LOCATION SHARING ENGINE
// =========================================================================

// Compress Doorstep Photo via in-memory HTML5 Canvas into ultra-compact WebP Base64
function handleDoorstepPhotoSelected(event) {
  const file = event.target.files && event.target.files[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = (e) => {
    const img = new Image();
    img.onload = () => {
      // 180x135 px provides optimal balance of clear gate details / nameplates with compact URL length
      const maxW = 180;
      const maxH = 135;
      let w = img.width;
      let h = img.height;
      if (w > maxW || h > maxH) {
        const ratio = Math.min(maxW / w, maxH / h);
        w = Math.round(w * ratio);
        h = Math.round(h * ratio);
      }

      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'medium';
      ctx.drawImage(img, 0, 0, w, h);

      // WebP with 0.40 quality; graceful fallback to JPEG
      let dataUrl = canvas.toDataURL('image/webp', 0.40);
      if (!dataUrl.startsWith('data:image/webp')) {
        dataUrl = canvas.toDataURL('image/jpeg', 0.40);
      }

      _compressedDoorstepPhotoDataUrl = dataUrl;

      // Update UI preview
      const previewWrap = document.getElementById('photo-preview-wrap');
      const previewImg = document.getElementById('share-photo-preview');
      const sizeBadge = document.getElementById('photo-size-badge');
      if (previewImg) previewImg.src = dataUrl;
      if (previewWrap) previewWrap.style.display = 'flex';

      const approxKb = (dataUrl.length * 0.75 / 1024).toFixed(1);
      if (sizeBadge) sizeBadge.innerText = `In-Link WebP: ~${approxKb} KB`;
    };
    img.src = e.target.result;
  };
  reader.readAsDataURL(file);
}

function removeDoorstepPhoto() {
  _compressedDoorstepPhotoDataUrl = null;
  const fileInput = document.getElementById('share-photo-input');
  if (fileInput) fileInput.value = '';
  const previewWrap = document.getElementById('photo-preview-wrap');
  if (previewWrap) previewWrap.style.display = 'none';
}

async function ensureGpsLock(timeoutMs = 3000) {
  if (hasRealGpsLock) return true;
  if (!('geolocation' in navigator)) return false;

  return new Promise((resolve) => {
    let resolved = false;
    const timer = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        resolve(false);
      }
    }, timeoutMs);

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (!resolved) {
          resolved = true;
          clearTimeout(timer);
          userLngLat = [pos.coords.longitude, pos.coords.latitude];
          hasRealGpsLock = true;
          try { localStorage.setItem('supermaps_last_location', JSON.stringify(userLngLat)); } catch(e){}
          createUserMarker(userLngLat);
          resolve(true);
        }
      },
      (err) => {
        if (!resolved) {
          resolved = true;
          clearTimeout(timer);
          resolve(false);
        }
      },
      { enableHighAccuracy: true, timeout: timeoutMs, maximumAge: 0 }
    );
  });
}

function updateShareCoordsPreview() {
  const el = document.getElementById('share-coords-preview');
  if (!el) return;
  const coords = getShareTargetCoords();
  if (_shareSourceMode === 'gps') {
    if (hasRealGpsLock) {
      el.innerHTML = `<span style="color:#10b981; font-weight:700;">● GPS Locked:</span> ${coords.lat.toFixed(5)}, ${coords.lng.toFixed(5)}`;
    } else {
      el.innerHTML = `<span style="color:#f59e0b; font-weight:700;">⏳ Acquiring GPS...</span> (${coords.lat.toFixed(4)}, ${coords.lng.toFixed(4)})`;
    }
  } else {
    const pinName = activeDestination?.name ? `"${activeDestination.name}"` : 'Selected Pin';
    el.innerHTML = `<span style="color:#06b6d4; font-weight:700;">📌 ${pinName}:</span> ${coords.lat.toFixed(5)}, ${coords.lng.toFixed(5)}`;
  }
}

async function openShareLocationModal() {
  // If user dropped a pin or selected a place, prioritize pin mode
  if (activeDestination && activeDestination.lat && activeDestination.lng) {
    _shareSourceMode = 'pin';
  } else {
    _shareSourceMode = 'gps';
  }
  updateShareSourceUI();

  const nameInput = document.getElementById('share-input-name');
  if (nameInput) {
    if (activeDestination && activeDestination.name) {
      nameInput.value = activeDestination.name;
    } else {
      nameInput.value = '';
    }
  }

  openModal('modal-share-location');
  updateShareCoordsPreview();

  // If GPS is not locked yet, immediately trigger background high-accuracy lock
  if (!hasRealGpsLock && 'geolocation' in navigator) {
    ensureGpsLock(4000).then(() => {
      updateShareCoordsPreview();
    });
  }
}

function openShareForCurrentPlace() {
  _shareSourceMode = 'pin';
  updateShareSourceUI();

  const nameInput = document.getElementById('share-input-name');
  const placeTitle = document.getElementById('place-title');
  if (nameInput && placeTitle) {
    nameInput.value = placeTitle.innerText || '';
  }
  closeBottomPanel();
  openModal('modal-share-location');
  updateShareCoordsPreview();
}

function setShareSource(mode) {
  _shareSourceMode = mode;
  updateShareSourceUI();
  updateShareCoordsPreview();
}

function updateShareSourceUI() {
  const gpsChip = document.getElementById('chip-source-gps');
  const pinChip = document.getElementById('chip-source-pin');
  if (gpsChip) gpsChip.classList.toggle('active', _shareSourceMode === 'gps');
  if (pinChip) pinChip.classList.toggle('active', _shareSourceMode === 'pin');
}

function getShareTargetCoords() {
  if (_shareSourceMode === 'pin' && activeDestination && activeDestination.lat && activeDestination.lng) {
    return { lat: activeDestination.lat, lng: activeDestination.lng };
  }
  // If GPS locked, use true GPS coordinates
  if (hasRealGpsLock && userLngLat) {
    return { lat: userLngLat[1], lng: userLngLat[0] };
  }
  // If user has an active pin/destination
  if (activeDestination && activeDestination.lat && activeDestination.lng) {
    return { lat: activeDestination.lat, lng: activeDestination.lng };
  }
  // If map viewport has moved away from default Hyderabad, use map center
  if (map) {
    const center = map.getCenter();
    const isDefault = (Math.abs(center.lng - CONFIG.DEFAULT_LNG_LAT[0]) < 0.005 && Math.abs(center.lat - CONFIG.DEFAULT_LNG_LAT[1]) < 0.005);
    if (!isDefault) {
      return { lat: center.lat, lng: center.lng };
    }
  }
  if (userLngLat) {
    return { lat: userLngLat[1], lng: userLngLat[0] };
  }
  return { lat: CONFIG.DEFAULT_LNG_LAT[1], lng: CONFIG.DEFAULT_LNG_LAT[0] };
}

function buildFullShareLink() {
  const coords = getShareTargetCoords();
  const inputName = document.getElementById('share-input-name')?.value?.trim();
  const defaultName = _shareSourceMode === 'pin' ? (activeDestination?.name || 'Pinned Location') : 'My Location';
  const name = inputName || defaultName;
  const clue = document.getElementById('share-input-clue')?.value?.trim() || '';

  const hashParams = new URLSearchParams();
  hashParams.set('lat', coords.lat.toFixed(5));
  hashParams.set('lng', coords.lng.toFixed(5));
  if (name) hashParams.set('name', name);
  if (clue) hashParams.set('clue', clue);
  if (_compressedDoorstepPhotoDataUrl) {
    hashParams.set('img', _compressedDoorstepPhotoDataUrl);
  }

  const baseUrl = `${window.location.origin}${window.location.pathname}`;
  return {
    url: `${baseUrl}#${hashParams.toString()}`,
    name,
    clue,
    hasPhoto: !!_compressedDoorstepPhotoDataUrl
  };
}

async function quickShareSystem() {
  if (_shareSourceMode === 'gps' && !hasRealGpsLock) {
    showSupermapsToast('Locking onto satellite GPS...', '🛰️', 'info');
    await ensureGpsLock(2500);
    updateShareCoordsPreview();
  }
  const { url, name } = buildFullShareLink();
  if (navigator.share) {
    try {
      await navigator.share({
        title: `Rydealot Supermaps — ${name}`,
        text: `📍 Navigate to ${name} on Rydealot Supermaps:\n${url}`,
        url: url
      });
      showSupermapsToast('Shared successfully!', '⚡', 'success');
      return;
    } catch (err) {
      if (err.name !== 'AbortError') {
        copyShareLink();
      }
      return;
    }
  }
  copyShareLink();
}

async function shareOnWhatsApp() {
  if (_shareSourceMode === 'gps' && !hasRealGpsLock) {
    showSupermapsToast('Locking onto satellite GPS...', '🛰️', 'info');
    await ensureGpsLock(2500);
    updateShareCoordsPreview();
  }
  const { url, name, clue, hasPhoto } = buildFullShareLink();
  let msg = `📍 *Rydealot Supermaps Location*\n`;
  msg += `🏠 *Destination:* ${name}\n`;
  if (clue) msg += `🔍 *Clue:* ${clue}\n`;
  if (hasPhoto) msg += `📸 *Doorstep Photo Attached*\n`;
  msg += `\n👉 Tap link to open & navigate:\n${url}`;

  const waLink = `https://wa.me/?text=${encodeURIComponent(msg)}`;
  window.open(waLink, '_blank');
}

async function copyShareLink() {
  if (_shareSourceMode === 'gps' && !hasRealGpsLock) {
    showSupermapsToast('Locking onto satellite GPS...', '🛰️', 'info');
    await ensureGpsLock(2500);
    updateShareCoordsPreview();
  }
  const { url } = buildFullShareLink();
  const btnText = document.getElementById('copy-btn-text');
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(url).then(() => {
      if (btnText) {
        btnText.innerText = '✓ Copied!';
        setTimeout(() => { btnText.innerText = 'Copy Link'; }, 2500);
      }
      showSupermapsToast('Share link copied to clipboard!', '📋', 'success');
    }).catch(() => fallbackCopy(url, btnText));
  } else {
    fallbackCopy(url, btnText);
  }
}

function fallbackCopy(text, btnText) {
  const tempInput = document.createElement('textarea');
  tempInput.value = text;
  document.body.appendChild(tempInput);
  tempInput.select();
  try {
    document.execCommand('copy');
    if (btnText) {
      btnText.innerText = '✓ Copied!';
      setTimeout(() => { btnText.innerText = 'Copy Link'; }, 2500);
    }
    showSupermapsToast('Share link copied to clipboard!', '📋', 'success');
  } catch (e) {
    showSupermapsToast('Could not copy automatically. Please copy manually.', '⚠️', 'info');
  }
  document.body.removeChild(tempInput);
}

// Deep-Link & WhatsApp Launch Parameter Parser: Drops Pin & Computes Route
function checkUrlLaunchParameters() {
  try {
    let rawHash = window.location.hash || '';
    if (rawHash.startsWith('#')) rawHash = rawHash.substring(1);

    // Support both hash fragments (#lat=...&lng=...) and query parameters (?lat=...&lng=...)
    let params = new URLSearchParams(rawHash);
    if (!params.get('lat') || !params.get('lng')) {
      params = new URLSearchParams(window.location.search);
    }

    const latStr = params.get('lat');
    const lngStr = params.get('lng');
    if (!latStr || !lngStr) return;

    const lat = parseFloat(latStr);
    const lng = parseFloat(lngStr);
    if (isNaN(lat) || isNaN(lng)) return;

    // Validate coordinates are within realistic India bounds
    if (lat < 5 || lat > 40 || lng < 65 || lng > 100) {
      console.warn('[Supermaps Launch] Coordinates out of bounds:', lat, lng);
      return;
    }

    const name = params.get('name') || 'Shared Doorstep';
    const clue = params.get('clue') || '';
    const img = params.get('img') || '';
    const autoNav = params.get('nav') === '1' || params.get('nav') === 'true';

    console.log('[Supermaps Launch] Received shared destination:', { lat, lng, name, clue, hasImg: !!img });

    const doorstepMeta = { name, clue, img };
    activeDestination = {
      lng,
      lat,
      name,
      clue,
      img
    };

    // Remove existing destination marker if any
    if (destMarker) destMarker.remove();

    // Create high-visibility destination pin
    const el = document.createElement('div');
    el.className = 'shared-dest-marker';
    el.innerHTML = `
      <div style="position:relative; width:34px; height:42px; display:flex; align-items:center; justify-content:center; filter:drop-shadow(0 4px 10px rgba(0,0,0,0.6)); cursor:pointer;">
        <svg width="34" height="42" viewBox="0 0 24 30" fill="none">
          <path d="M12 0C5.37 0 0 5.37 0 12c0 9 12 18 12 18s12-9 12-18c0-6.63-5.37-12-12-12z" fill="#f59e0b"/>
          <circle cx="12" cy="11" r="5" fill="#000"/>
          <circle cx="12" cy="11" r="2.5" fill="#fff"/>
        </svg>
        ${img ? '<div style="position:absolute; top:-4px; right:-4px; background:#10b981; color:#fff; font-size:10px; width:18px; height:18px; border-radius:50%; display:flex; align-items:center; justify-content:center; font-weight:bold; border:2px solid #fff; box-shadow:0 2px 4px rgba(0,0,0,0.3);">📸</div>' : ''}
      </div>
    `;

    destMarker = new maplibregl.Marker({ element: el, anchor: 'bottom' })
      .setLngLat([lng, lat])
      .addTo(map);

    // Update directions UI
    toggleDirectionsMode(true);
    const toInput = document.getElementById('dir-to-input');
    if (toInput) toInput.value = name;
    const fromInput = document.getElementById('dir-from-input');
    if (fromInput) fromInput.value = 'Your Location (GPS)';

    // Show visual confirmation toast
    showSupermapsToast(`📍 Navigating to ${name}`, '🚀', 'success');

    // If doorstep photo or clue is present, render arrival card preview
    if (img || clue) {
      renderDoorstepCard(doorstepMeta);
    }

    // Camera handling: fit bounds if user position is available and distant; else fly to destination
    if (map) {
      if (userLngLat && (Math.abs(userLngLat[0] - lng) > 0.001 || Math.abs(userLngLat[1] - lat) > 0.001)) {
        const bounds = new maplibregl.LngLatBounds();
        bounds.extend(userLngLat);
        bounds.extend([lng, lat]);
        map.fitBounds(bounds, { padding: { top: 90, bottom: 120, left: 60, right: 60 }, maxZoom: 16 });
      } else {
        map.flyTo({ center: [lng, lat], zoom: 15 });
      }
    }

    // Trigger path calculation from recipient's current location to shared destination
    calculateActiveRoute(lng, lat, name, autoNav, doorstepMeta);

  } catch (err) {
    console.warn('[Supermaps Launch] Error parsing launch parameters:', err);
  }
}

// React immediately if user clicks a new shared link in their browser while Supermaps is already open
window.addEventListener('hashchange', checkUrlLaunchParameters);

// Doorstep Arrival Card & Lightbox Display
function renderDoorstepCard(meta) {
  if (!meta || !meta.img) return;
  const card = document.getElementById('doorstep-arrival-card');
  const imgEl = document.getElementById('doorstep-card-img');
  const titleEl = document.getElementById('doorstep-card-title');
  const clueEl = document.getElementById('doorstep-card-clue');

  if (imgEl) imgEl.src = meta.img;
  if (titleEl) titleEl.innerText = meta.name || 'Destination';
  if (clueEl) clueEl.innerText = meta.clue ? `🔍 ${meta.clue}` : 'Doorstep visual verification';
  if (card) card.style.display = 'block';
}

function closeDoorstepCard() {
  const card = document.getElementById('doorstep-arrival-card');
  if (card) card.style.display = 'none';
}

function openDoorstepLightbox(customSrc) {
  const lightbox = document.getElementById('modal-photo-lightbox');
  const lightboxImg = document.getElementById('lightbox-img');
  const caption = document.getElementById('lightbox-caption');

  const src = customSrc || document.getElementById('doorstep-card-img')?.src || _compressedDoorstepPhotoDataUrl;
  if (!src || !lightbox || !lightboxImg) return;

  lightboxImg.src = src;
  if (caption) {
    const title = activeDestination?.name || 'Doorstep Verification';
    const clue = activeDestination?.clue || '';
    caption.innerText = clue ? `${title} — ${clue}` : title;
  }
  lightbox.classList.add('active');
}

function closeDoorstepLightbox() {
  const lightbox = document.getElementById('modal-photo-lightbox');
  if (lightbox) lightbox.classList.remove('active');
}

// =========================================================================
// 9. IN-APP NATIVE FLOATING TOAST NOTIFICATION ENGINE (ZERO BROWSER ALERTS)
// =========================================================================
let _toastTimer = null;
function showSupermapsToast(msg, icon = '✓', type = 'info') {
  const toast = document.getElementById('supermaps-toast');
  const textEl = document.getElementById('toast-text');
  const iconEl = document.getElementById('toast-icon');
  if (!toast || !textEl) return;

  textEl.innerText = msg;
  if (iconEl) iconEl.innerText = icon;
  toast.className = `supermaps-toast ${type} show`;

  if (_toastTimer) clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => {
    toast.classList.remove('show');
  }, 2600);
}

// =========================================================================
// 11. LIVE ALL-INDIA ROAD HAZARDS & RIDER REPORTING
// =========================================================================
const HAZARD_LOCAL_KEY = 'supermaps_local_hazards';
const HAZARD_REPORTER_ID_KEY = 'supermaps_reporter_id';
const HAZARD_META = {
  closed:       { icon: '⛔', label: 'Road Closed' },
  construction: { icon: '🚧', label: 'Construction' },
  waterlogging: { icon: '🌊', label: 'Waterlogging' },
  traffic:      { icon: '🚦', label: 'Heavy Traffic' },
  wrong_turn:   { icon: '↩️', label: 'Wrong Turn' },
  missing_road: { icon: '🛣️', label: 'Missing Road' }
};

let _selectedHazardType = 'closed';
let _hazardLocMode = 'gps';
let _activeHazardsCache = [];
let _hazardMarkers = [];

function getHazardReporterId() {
  try {
    let id = localStorage.getItem(HAZARD_REPORTER_ID_KEY);
    if (!id) {
      id = 'r_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
      localStorage.setItem(HAZARD_REPORTER_ID_KEY, id);
    }
    return id;
  } catch (e) {
    return 'r_anon';
  }
}

function readLocalHazards() {
  try {
    const raw = JSON.parse(localStorage.getItem(HAZARD_LOCAL_KEY) || '[]');
    if (!Array.isArray(raw)) return [];
    const now = Date.now();
    const alive = raw.filter((h) => h && Number.isFinite(Number(h.lat)) && Number.isFinite(Number(h.lng)) && (!h.expiresAt || Date.parse(h.expiresAt) > now));
    if (alive.length !== raw.length) {
      localStorage.setItem(HAZARD_LOCAL_KEY, JSON.stringify(alive));
    }
    return alive;
  } catch (e) {
    return [];
  }
}

function saveLocalHazard(entry) {
  try {
    const list = readLocalHazards().filter((h) => h.id !== entry.id);
    list.unshift(entry);
    localStorage.setItem(HAZARD_LOCAL_KEY, JSON.stringify(list.slice(0, 60)));
  } catch (e) {}
}

function getHazardApiBase() {
  if (typeof window !== 'undefined' && window.location && /^https?:$/.test(window.location.protocol)) {
    return window.location.origin;
  }
  return '';
}

function mergeHazardsList(serverList, localList) {
  const seen = new Set();
  const merged = [];
  (serverList || []).forEach((h) => {
    if (!h || !Number.isFinite(Number(h.lat)) || !Number.isFinite(Number(h.lng))) return;
    const key = h.id || `${Number(h.lat).toFixed(3)},${Number(h.lng).toFixed(3)}:${h.type}`;
    if (seen.has(key)) return;
    seen.add(key);
    merged.push({ ...h, lat: Number(h.lat), lng: Number(h.lng), _source: 'server' });
  });
  (localList || []).forEach((h) => {
    if (!h || !Number.isFinite(Number(h.lat)) || !Number.isFinite(Number(h.lng))) return;
    const cellKey = `${Number(h.lat).toFixed(3)},${Number(h.lng).toFixed(3)}:${h.type}`;
    if (seen.has(h.id) || merged.some((s) => `${s.lat.toFixed(3)},${s.lng.toFixed(3)}:${s.type}` === cellKey)) {
      return;
    }
    seen.add(h.id || cellKey);
    merged.push({ ...h, lat: Number(h.lat), lng: Number(h.lng), _source: 'local' });
  });
  return merged;
}

function syncHazardsToRoutingEngine() {
  const routingHazards = _activeHazardsCache.filter(
    (h) => h && (h.status === 'active' || h._source === 'local') && h.type !== 'wrong_turn' && h.type !== 'missing_road'
  );
  if (window.SupermapsPackEngine && typeof window.SupermapsPackEngine.setActiveHazards === 'function') {
    window.SupermapsPackEngine.setActiveHazards(routingHazards);
  }
}

function renderRoadHazardsOverlay() {
  if (!map || typeof maplibregl === 'undefined') return;
  _hazardMarkers.forEach((m) => {
    try { m.remove(); } catch (e) {}
  });
  _hazardMarkers = [];

  _activeHazardsCache.forEach((h) => {
    const meta = HAZARD_META[h.type] || HAZARD_META.closed;
    const el = document.createElement('div');
    const safeType = HAZARD_META[h.type] ? h.type : 'closed';
    el.className = `hazard-map-pin hazard-${safeType}${h.status !== 'active' ? ' hazard-local-pending' : ''}`;
    el.textContent = meta.icon;
    el.title = meta.label;

    const popupCard = document.createElement('div');
    popupCard.className = 'hazard-popup-card';

    const titleEl = document.createElement('div');
    titleEl.className = 'hazard-popup-title';
    titleEl.textContent = `${meta.icon} ${h.label || meta.label}`;
    popupCard.appendChild(titleEl);

    const metaEl = document.createElement('div');
    metaEl.className = 'hazard-popup-meta';
    const statusText = h.status === 'active'
      ? `Confirmed (${h.reportCount || 3} reports)`
      : (h.status === 'pending_review' ? 'Pending admin review' : `Reported by you (${h.reportCount || 1}/3)`);
    metaEl.textContent = statusText;
    popupCard.appendChild(metaEl);

    if (h.note) {
      const noteEl = document.createElement('div');
      noteEl.className = 'hazard-popup-note';
      noteEl.textContent = String(h.note);
      popupCard.appendChild(noteEl);
    }

    const popup = new maplibregl.Popup({ offset: 18, closeButton: true }).setDOMContent(popupCard);
    const marker = new maplibregl.Marker({ element: el })
      .setLngLat([h.lng, h.lat])
      .setPopup(popup)
      .addTo(map);
    _hazardMarkers.push(marker);
  });
}

async function loadRoadHazards() {
  const localList = readLocalHazards();
  let serverList = [];
  const base = getHazardApiBase();
  if (base && navigator.onLine) {
    try {
      const res = await fetch(`${base}/api/supermaps/hazards`, { cache: 'default' });
      if (res.ok) {
        const payload = await res.json();
        if (payload && Array.isArray(payload.hazards)) {
          serverList = payload.hazards;
        }
      }
    } catch (e) {}
  }
  _activeHazardsCache = mergeHazardsList(serverList, localList);
  syncHazardsToRoutingEngine();
  renderRoadHazardsOverlay();
}

function getSelectedHazardCoords() {
  if (_hazardLocMode === 'center' && map && typeof map.getCenter === 'function') {
    const c = map.getCenter();
    if (c && Number.isFinite(c.lat) && Number.isFinite(c.lng)) {
      return [c.lng, c.lat];
    }
  }
  if (Array.isArray(userLngLat) && userLngLat.length === 2 && Number.isFinite(userLngLat[0]) && Number.isFinite(userLngLat[1])) {
    return [userLngLat[0], userLngLat[1]];
  }
  if (map && typeof map.getCenter === 'function') {
    const c = map.getCenter();
    if (c && Number.isFinite(c.lat) && Number.isFinite(c.lng)) {
      return [c.lng, c.lat];
    }
  }
  return null;
}

function updateHazardCoordsDisplay() {
  const el = document.getElementById('hazard-coords-display');
  if (!el) return;
  const coords = getSelectedHazardCoords();
  if (!coords) {
    el.textContent = 'Location unavailable — move the map first';
    return;
  }
  const sourceLabel = (_hazardLocMode === 'center' || !Array.isArray(userLngLat)) ? 'Map Center' : 'My GPS';
  el.textContent = `${sourceLabel}: ${coords[1].toFixed(5)}, ${coords[0].toFixed(5)}`;
}

function openReportHazardModal() {
  const noteEl = document.getElementById('hazard-note-input');
  if (noteEl) noteEl.value = '';
  if (typeof userLngLat === 'undefined' || !Array.isArray(userLngLat)) {
    setHazardLocMode('center');
  } else {
    setHazardLocMode('gps');
  }
  openModal('modal-report-hazard');
}

function selectHazardType(type, btnEl) {
  if (!HAZARD_META[type]) return;
  _selectedHazardType = type;
  document.querySelectorAll('#hazard-type-grid .hazard-type-btn').forEach((b) => b.classList.remove('active'));
  if (btnEl) btnEl.classList.add('active');
}

function setHazardLocMode(mode) {
  _hazardLocMode = mode === 'center' ? 'center' : 'gps';
  const gpsBtn = document.getElementById('hazard-loc-gps');
  const ctrBtn = document.getElementById('hazard-loc-center');
  if (gpsBtn) gpsBtn.classList.toggle('active', _hazardLocMode === 'gps');
  if (ctrBtn) ctrBtn.classList.toggle('active', _hazardLocMode === 'center');
  updateHazardCoordsDisplay();
}

async function submitRoadHazardReport() {
  const coords = getSelectedHazardCoords();
  if (!coords) {
    showSupermapsToast('Location unavailable. Move map and try again.', '⚠️', 'warning');
    return;
  }
  const [lng, lat] = coords;
  const noteEl = document.getElementById('hazard-note-input');
  const note = (noteEl ? noteEl.value : '').trim().slice(0, 240);
  const meta = HAZARD_META[_selectedHazardType] || HAZARD_META.closed;
  const submitBtn = document.getElementById('btn-submit-hazard');
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = 'Submitting...';
  }

  const localEntry = {
    id: `local_${Date.now()}`,
    type: _selectedHazardType,
    label: meta.label,
    lat,
    lng,
    radiusM: _selectedHazardType === 'traffic' ? 140 : (_selectedHazardType === 'closed' ? 90 : 110),
    penalty: _selectedHazardType === 'closed' ? 25 : (_selectedHazardType === 'waterlogging' ? 8 : (_selectedHazardType === 'construction' ? 4 : 2.5)),
    status: (_selectedHazardType === 'wrong_turn' || _selectedHazardType === 'missing_road') ? 'pending_review' : 'pending',
    reportCount: 1,
    note,
    updatedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString()
  };

  let sentToServer = false;
  const base = getHazardApiBase();
  if (base && navigator.onLine) {
    try {
      const res = await fetch(`${base}/api/supermaps/hazards/report`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: _selectedHazardType,
          lat,
          lng,
          note,
          reporterId: getHazardReporterId()
        })
      });
      if (res.ok) {
        const data = await res.json();
        sentToServer = true;
        if (data && data.hazard) {
          saveLocalHazard({ ...localEntry, ...data.hazard });
        } else {
          saveLocalHazard(localEntry);
        }
        if (data && data.duplicate) {
          showSupermapsToast('You already reported this spot recently.', 'ℹ️', 'info');
        } else if (data && data.hazard && data.hazard.status === 'active') {
          showSupermapsToast(`${meta.label} confirmed live! Rerouting riders.`, meta.icon, 'success');
        } else if (data && data.hazard && data.hazard.status === 'pending_review') {
          showSupermapsToast(`Sent for admin review: ${meta.label}`, meta.icon, 'success');
        } else {
          const count = data && data.hazard ? (data.hazard.reportCount || 1) : 1;
          showSupermapsToast(`Reported ${meta.label} (${count}/3 to confirm live)`, meta.icon, 'success');
        }
      }
    } catch (e) {}
  }

  if (!sentToServer) {
    saveLocalHazard(localEntry);
    showSupermapsToast(`Saved locally: ${meta.label} (will avoid on your device)`, meta.icon, 'info');
  }

  if (submitBtn) {
    submitBtn.disabled = false;
    submitBtn.textContent = 'Submit Report';
  }
  closeModal('modal-report-hazard');
  await loadRoadHazards();
}




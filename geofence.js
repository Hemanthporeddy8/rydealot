// ============================================================================
// RYDEALOT GEOFENCING & OPERATIONAL SERVICE RADIUS ENGINE
// ============================================================================

(function(window) {
  'use strict';

  var STORAGE_KEY = 'rydealot_geofence_config';
  var CLOUDFLARE_D1_WORKER = (typeof window !== 'undefined' && window.location && /^https?:$/.test(window.location.protocol) && !/(github\.io|pages\.dev)$/i.test(window.location.hostname))
    ? (window.location.origin + '/api/d1')
    : 'https://rydealot-api.rydealotoffical.workers.dev';
  var SUPABASE_URL = CLOUDFLARE_D1_WORKER;
  var SUPABASE_ANON_KEY = 'rydealot_d1_edge_key';

  var DEFAULT_CONFIG = {
    masterEnabled: false, // Default OFF for smooth simulation & testing
    hub: {
      enabled: false,
      name: 'Hyderabad Metropolitan Area',
      lat: 17.3850,
      lng: 78.4867,
      radiusKm: 40
    },
    sage: {
      enabled: false,
      maxDistanceKm: 18,
      maxPickupKm: 5,
      strictSelectedOnly: false,
      zones: []
    },
    bike: {
      enabled: false,
      maxDistanceKm: 18,
      maxPickupKm: 4,
      strictSelectedOnly: false,
      zones: []
    },
    auto: {
      enabled: false,
      maxDistanceKm: 25,
      maxPickupKm: 6,
      strictSelectedOnly: false,
      zones: []
    },
    car: {
      enabled: false,
      maxDistanceKm: 40,
      maxPickupKm: 10,
      strictSelectedOnly: false,
      zones: []
    },
    rides: {
      enabled: false,
      maxDistanceKm: 25,
      maxPickupKm: 6,
      strictSelectedOnly: false,
      zones: []
    },
    cargo: {
      enabled: false,
      maxDistanceKm: 250,
      maxPickupKm: 25,
      strictSelectedOnly: false,
      zones: []
    },
    promo: {
      scope: 'off', // 'off' | 'all' | 'places'
      label: 'Festival Offer • ₹0 Platform Fee',
      places: []    // [{ name, lat, lng, radiusKm }]
    },
    razorpayEnabled: false,
    subConfig: { daily: 25, weekly: 150, promo: 'off' },
    whitelistPhones: ['9876543210'] // Founder & Testing Whitelist (bypasses geofence always)
  };

  // Cross-tab real-time listener via storage events
  window.addEventListener('storage', function(e) {
    if (e.key === STORAGE_KEY && e.newValue) {
      try {
        var updated = JSON.parse(e.newValue);
        window.dispatchEvent(new CustomEvent('rydealot_geofence_updated', { detail: updated }));
      } catch(err) {}
    }
  });

  // Cross-tab BroadcastChannel listener
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      var bcListener = new BroadcastChannel('rydealot_geofence_channel');
      bcListener.onmessage = function(ev) {
        if (ev.data) {
          try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(ev.data));
            window.dispatchEvent(new CustomEvent('rydealot_geofence_updated', { detail: ev.data }));
          } catch(e) {}
        }
      };
    }
  } catch(e) {}

  // Haversine formula (Distance in KM between two GPS coordinates)
  function haversineKm(lat1, lon1, lat2, lon2) {
    if (lat1 == null || lon1 == null || lat2 == null || lon2 == null) return 0;
    var R = 6371; // Earth radius in KM
    var dLat = (lat2 - lat1) * Math.PI / 180;
    var dLon = (lon2 - lon1) * Math.PI / 180;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLon / 2) * Math.sin(dLon / 2);
    var c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return Math.round(R * c * 10) / 10;
  }

  // Load config from localStorage with defaults fallback
  function getConfig() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        var legacyRides = parsed.rides || {};
        return {
          masterEnabled: typeof parsed.masterEnabled === 'boolean' ? parsed.masterEnabled : DEFAULT_CONFIG.masterEnabled,
          hub: Object.assign({}, DEFAULT_CONFIG.hub, parsed.hub || {}),
          sage: Object.assign({}, DEFAULT_CONFIG.sage, parsed.sage || {}),
          bike: Object.assign({}, DEFAULT_CONFIG.bike, parsed.bike ? parsed.bike : legacyRides, parsed.bike && parsed.bike.maxPickupKm != null ? {} : { maxPickupKm: DEFAULT_CONFIG.bike.maxPickupKm }),
          auto: Object.assign({}, DEFAULT_CONFIG.auto, parsed.auto ? parsed.auto : legacyRides, parsed.auto && parsed.auto.maxPickupKm != null ? {} : { maxPickupKm: DEFAULT_CONFIG.auto.maxPickupKm }),
          car: Object.assign({}, DEFAULT_CONFIG.car, parsed.car ? parsed.car : legacyRides, parsed.car && parsed.car.maxPickupKm != null ? {} : { maxPickupKm: DEFAULT_CONFIG.car.maxPickupKm }),
          rides: Object.assign({}, DEFAULT_CONFIG.rides, legacyRides),
          cargo: Object.assign({}, DEFAULT_CONFIG.cargo, parsed.cargo || {}),
          promo: Object.assign({}, DEFAULT_CONFIG.promo, parsed.promo || {}),
          razorpayEnabled: typeof parsed.razorpayEnabled === 'boolean' ? parsed.razorpayEnabled : DEFAULT_CONFIG.razorpayEnabled,
          subConfig: Object.assign({}, DEFAULT_CONFIG.subConfig, parsed.subConfig || {}),
          whitelistPhones: Array.isArray(parsed.whitelistPhones) ? parsed.whitelistPhones : DEFAULT_CONFIG.whitelistPhones
        };
      }
    } catch (e) {
      console.warn('[Geofence] Could not read local config:', e);
    }
    return JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  }

  // Save config to localStorage and broadcast across tabs
  function saveConfig(cfg, skipBroadcast) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
      try {
        var svc = JSON.parse(localStorage.getItem('rydealot_services_config') || '{}') || {};
        svc.razorpay_enabled = Boolean(cfg && cfg.razorpayEnabled);
        localStorage.setItem('rydealot_services_config', JSON.stringify(svc));
        if (cfg && cfg.subConfig) {
          localStorage.setItem('rydealot_sub_config', JSON.stringify(cfg.subConfig));
        }
      } catch (syncErr) {}
      window.dispatchEvent(new CustomEvent('rydealot_geofence_updated', { detail: cfg }));
      if (!skipBroadcast) {
        try {
          if (typeof BroadcastChannel !== 'undefined') {
            var bc = new BroadcastChannel('rydealot_geofence_channel');
            bc.postMessage(cfg);
            bc.close();
          }
        } catch(e) {}
      }
      return true;
    } catch (e) {
      console.error('[Geofence] Error saving config:', e);
      return false;
    }
  }

  // Cloud Sync Engine: Fetches remote geofence settings from Cloudflare D1 / Supabase
  async function syncCloudConfig() {
    try {
      var remoteData = null;

      // Plan B Cloudflare D1 Worker (proxied same-origin on Express for reliable delivery)
      try {
        var d1Res = await fetch(CLOUDFLARE_D1_WORKER + '/rest/v1/platform_services?id=eq.geofence');
        if (d1Res.ok) {
          remoteData = await d1Res.json();
        }
      } catch(e) {}

      if (remoteData && remoteData[0]) {
        var row = remoteData[0];
        var parsed = null;
        if (row.json_data) {
          try {
            parsed = typeof row.json_data === 'string' ? JSON.parse(row.json_data) : row.json_data;
          } catch(err){}
        } else if (typeof row.masterEnabled === 'boolean') {
          parsed = row;
        }

        if (parsed) {
          saveConfig(parsed, false);
          console.log('[Geofence] ☁️ Synced cloud geofence config (Master: ' + (parsed.masterEnabled ? 'ENFORCED' : 'OFF') + ')');
        }
      }
    } catch(err) {
      console.warn('[Geofence] Cloud sync note (using local cache):', err.message);
    }
  }

  // Auto-sync cloud config in background (non-blocking)
  if (typeof window !== 'undefined') {
    setTimeout(syncCloudConfig, 150);
  }

  function normalizeServiceKey(serviceType) {
    var s = String(serviceType || 'rides').toLowerCase().trim();
    if (s === 'bike' || s === 'moto' || s === 'bike_taxi') return 'bike';
    if (s === 'auto' || s === 'auto_share' || s === 'autorickshaw') return 'auto';
    if (s === 'car' || s === 'cab' || s === 'ev' || s === 'sedan') return 'car';
    if (s === 'sage' || s === 'parcel') return 'sage';
    if (s === 'cargo' || s === 'truck' || s === 'goodz') return 'cargo';
    return 'rides';
  }

  function serviceLabelFor(key) {
    var labels = {
      bike: 'Bike Taxi',
      auto: 'Auto Rickshaw',
      car: 'Car / Cab',
      rides: 'Bike Taxi & Rides',
      sage: 'Sage Parcels',
      cargo: 'Along With Cargo'
    };
    return labels[key] || 'Rydealot';
  }

  function resolveServiceMeta(cfg, serviceType) {
    var key = normalizeServiceKey(serviceType);
    var svcConfig = (cfg && cfg[key]) || (cfg && cfg.rides) || DEFAULT_CONFIG.rides;
    return { key: key, config: svcConfig, name: serviceLabelFor(key) };
  }

  function isWhitelistedUser(cfg, userPhoneOrSession) {
    var whitelist = ((cfg && cfg.whitelistPhones) || ['9876543210']).map(function(p) {
      return String(p).trim().replace(/[^0-9]/g, '');
    });

    var phoneToCheck = null;
    if (typeof userPhoneOrSession === 'string') {
      phoneToCheck = userPhoneOrSession;
    } else if (userPhoneOrSession && typeof userPhoneOrSession === 'object') {
      if (userPhoneOrSession.is_founder || userPhoneOrSession.role === 'admin' || userPhoneOrSession.role === 'founder') {
        return true;
      }
      phoneToCheck = userPhoneOrSession.phone;
    }

    if (!phoneToCheck) {
      try {
        var sessRaw = localStorage.getItem('rydealot_user_session');
        if (sessRaw) {
          var sess = JSON.parse(sessRaw);
          if (sess.is_founder || sess.role === 'admin' || sess.role === 'founder') return true;
          phoneToCheck = sess.phone;
        }
      } catch(e) {}
    }

    if (!phoneToCheck) {
      try {
        phoneToCheck = localStorage.getItem('rydealot_phone') ||
                       localStorage.getItem('ridelot_phone') ||
                       localStorage.getItem('ridelot_rider_phone') || '';
      } catch(e) {}
    }

    if (!phoneToCheck && typeof document !== 'undefined') {
      var domPhone = document.getElementById('sage-sender-phone') ||
                     document.getElementById('phone') ||
                     document.getElementById('login-phone') ||
                     document.getElementById('sender-phone') ||
                     document.getElementById('rd-rider-phone') ||
                     document.getElementById('cp-offer-phone') ||
                     document.getElementById('book-sender-phone') ||
                     document.getElementById('drv-phone');
      if (domPhone && domPhone.value) phoneToCheck = domPhone.value;
    }

    if (!phoneToCheck) return false;
    var cleanPhone = String(phoneToCheck).trim().replace(/[^0-9]/g, '');
    return whitelist.some(function(wp) {
      return wp.length >= 10 && cleanPhone.endsWith(wp.slice(-10));
    });
  }

  function getMaxPickupKm(serviceType) {
    var cfg = getConfig();
    var meta = resolveServiceMeta(cfg, serviceType);
    var val = Number(meta.config && meta.config.maxPickupKm);
    if (Number.isFinite(val) && val > 0) return val;
    var fallback = (DEFAULT_CONFIG[meta.key] && DEFAULT_CONFIG[meta.key].maxPickupKm) || 6;
    return fallback;
  }

  function checkPickupDistance(serviceType, driverCoords, pickupCoords) {
    var cfg = getConfig();
    var meta = resolveServiceMeta(cfg, serviceType);
    var maxPickupKm = getMaxPickupKm(meta.key);
    if (!driverCoords || driverCoords.lat == null || driverCoords.lng == null ||
        !pickupCoords || pickupCoords.lat == null || pickupCoords.lng == null) {
      return { allowed: true, maxPickupKm: maxPickupKm, distanceKm: 0 };
    }
    var distKm = haversineKm(Number(driverCoords.lat), Number(driverCoords.lng), Number(pickupCoords.lat), Number(pickupCoords.lng));
    if (!cfg.masterEnabled || !meta.config || !meta.config.enabled) {
      return { allowed: true, maxPickupKm: maxPickupKm, distanceKm: distKm };
    }
    return {
      allowed: distKm <= maxPickupKm,
      maxPickupKm: maxPickupKm,
      distanceKm: distKm
    };
  }

  function getLiveServiceZones(serviceType) {
    var cfg = getConfig();
    var meta = resolveServiceMeta(cfg, serviceType);
    return Array.isArray(meta.config && meta.config.zones) ? meta.config.zones : [];
  }

  function isPickupAllowedForService(serviceType, pickupCoords, userPhoneOrSession) {
    var cfg = getConfig();
    var meta = resolveServiceMeta(cfg, serviceType);
    var svcZones = Array.isArray(meta.config && meta.config.zones) ? meta.config.zones : [];
    var liveCities = svcZones.map(function(z) { return (z && z.name) ? z.name : 'Zone'; });

    if (isWhitelistedUser(cfg, userPhoneOrSession)) {
      return {
        allowed: true,
        reason: null,
        isFounderBypass: true,
        serviceType: meta.key,
        serviceName: meta.name,
        liveCities: liveCities,
        message: 'Founder Testing Pass Active'
      };
    }

    if (!cfg.masterEnabled || !meta.config || !meta.config.enabled) {
      return { allowed: true, reason: null, serviceType: meta.key, serviceName: meta.name, liveCities: liveCities };
    }

    if (meta.config.strictSelectedOnly && svcZones.length === 0) {
      return {
        allowed: false,
        reason: 'NO_LIVE_ZONES_CONFIGURED',
        serviceType: meta.key,
        serviceName: meta.name,
        liveCities: [],
        message: meta.name + ' is only enabled for selected cities. No live places are selected yet.'
      };
    }

    if (svcZones.length > 0 && pickupCoords && pickupCoords.lat != null && pickupCoords.lng != null) {
      var inAllowedZone = svcZones.some(function(z) {
        if (!z || z.lat == null || z.lng == null) return false;
        var rKm = Number(z.radiusKm) || meta.config.maxDistanceKm || 25;
        return haversineKm(Number(z.lat), Number(z.lng), pickupCoords.lat, pickupCoords.lng) <= rKm;
      });
      if (!inAllowedZone) {
        var zoneNames = svcZones.map(function(z) { return (z.name || 'Zone') + ' (' + (z.radiusKm || 25) + ' km)'; });
        return {
          allowed: false,
          reason: 'OUTSIDE_SERVICE_ZONE',
          serviceType: meta.key,
          serviceName: meta.name,
          liveCities: liveCities,
          allowedZones: zoneNames,
          message: meta.name + ' is currently live only in: ' + liveCities.join(', ') + '. Expanding to your area soon!'
        };
      }
    } else if (cfg.hub && cfg.hub.enabled && pickupCoords && pickupCoords.lat != null && pickupCoords.lng != null) {
      var distToHub = haversineKm(cfg.hub.lat, cfg.hub.lng, Number(pickupCoords.lat), Number(pickupCoords.lng));
      if (distToHub > cfg.hub.radiusKm) {
        return {
          allowed: false,
          reason: 'OUTSIDE_HUB',
          serviceType: meta.key,
          serviceName: meta.name,
          liveCities: liveCities,
          hubName: cfg.hub.name || 'Operating Hub',
          distToHub: distToHub,
          maxHubRadius: cfg.hub.radiusKm,
          message: 'Rydealot is currently live within ' + (cfg.hub.name || 'our launch zone') + ' (' + cfg.hub.radiusKm + ' km radius). Expanding to your location soon!'
        };
      }
    }

    return { allowed: true, reason: null, serviceType: meta.key, serviceName: meta.name, liveCities: liveCities };
  }

  // Validate a trip for a given service ('bike', 'auto', 'car', 'rides', 'sage', 'cargo')
  // userPhoneOrSession: optional phone string or session object
  function validateTrip(serviceType, pickupCoords, dropCoords, actualDistanceKm, userPhoneOrSession) {
    var cfg = getConfig();
    var meta = resolveServiceMeta(cfg, serviceType);
    var svcConfig = meta.config;

    // 0. FOUNDER & TESTING WHITELIST BYPASS + Zone/Strict/Hub Checks
    var pickupCheck = isPickupAllowedForService(meta.key, pickupCoords, userPhoneOrSession);
    if (pickupCheck.isFounderBypass) {
      return Object.assign({}, pickupCheck, { distanceKm: actualDistanceKm || 0 });
    }





    // 1. Master Bypass or Disabled Service
    if (!cfg.masterEnabled || !svcConfig || !svcConfig.enabled) {
      return { allowed: true, reason: null, distanceKm: actualDistanceKm || 0 };
    }

    var distKm = actualDistanceKm;
    if ((distKm == null || distKm <= 0) && pickupCoords && dropCoords) {
      distKm = haversineKm(pickupCoords.lat, pickupCoords.lng, dropCoords.lat, dropCoords.lng);
    }
    distKm = distKm || 0;

    if (!pickupCheck.allowed) {
      return Object.assign({}, pickupCheck, { distanceKm: distKm });
    }

    // 4. Maximum Trip Distance Cap
    var maxAllowed = svcConfig.maxDistanceKm || 20;
    if (distKm > maxAllowed) {
      var crossSellService = (meta.key === 'sage' || meta.key === 'rides' || meta.key === 'bike' || meta.key === 'auto' || meta.key === 'car') ? 'cargo' : null;

      return {
        allowed: false,
        reason: 'DISTANCE_EXCEEDED',
        serviceType: meta.key,
        serviceName: meta.name,
        distanceKm: distKm,
        maxAllowedKm: maxAllowed,
        crossSell: crossSellService,
        message: meta.name + ' is limited to ' + maxAllowed + ' km intra-city routes (your trip is ' + distKm + ' km).' +
                 (crossSellService ? ' For longer distances, book Along With Cargo!' : '')
      };
    }

    // Trip is within limits
    return {
      allowed: true,
      reason: null,
      distanceKm: distKm,
      maxAllowedKm: maxAllowed
    };
  }

  // Display a friendly warning modal when a trip is outside the geofence
  function showGeofenceModal(result) {
    if (!result || result.allowed) return;

    var existingModal = document.getElementById('geofence-warning-modal');
    if (existingModal) existingModal.remove();

    var modal = document.createElement('div');
    modal.id = 'geofence-warning-modal';
    modal.style.cssText = 'position:fixed; inset:0; background:rgba(15,23,42,0.7); backdrop-filter:blur(6px); z-index:999999; display:flex; align-items:center; justify-content:center; padding:18px; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; animation:fadeIn 0.2s ease;';

    var isDistance = (result.reason === 'DISTANCE_EXCEEDED');
    var icon = isDistance ? '📏' : '📍';
    var title = isDistance ? 'Service Radius Limit' : 'Outside Service Zone';
    var crossSellBtn = '';

    if (result.crossSell === 'cargo') {
      var crossSellLabel = (result.serviceType && result.serviceType !== 'sage')
        ? '🚚 Need Inter-District Freight? Try Along With Cargo →'
        : '🚚 Book Along With Cargo Truck (Up to 250 km) →';
      crossSellBtn = '<a href="alongwith.html" style="display:flex; align-items:center; justify-content:center; gap:8px; width:100%; padding:13px; background:linear-gradient(135deg, #f59e0b, #d97706); color:#000; font-weight:800; font-size:13px; border-radius:12px; text-decoration:none; margin-bottom:10px; box-shadow:0 4px 14px rgba(245,158,11,0.3);">' +
                     '<span>🚚</span> <span>' + crossSellLabel + '</span></a>';
    }

    modal.innerHTML = 
      '<div style="background:#fff; border-radius:22px; max-width:390px; width:100%; padding:24px 20px 20px; text-align:center; box-shadow:0 24px 50px rgba(0,0,0,0.25);">' +
        '<div style="width:58px; height:58px; margin:0 auto 14px; border-radius:50%; background:#FEF3C7; border:2px solid #FDE68A; display:flex; align-items:center; justify-content:center; font-size:28px;">' + icon + '</div>' +
        '<h3 style="font-size:18px; font-weight:900; color:#0F172A; margin:0 0 8px; line-height:1.2;">' + title + '</h3>' +
        '<p style="font-size:13px; color:#64748B; line-height:1.5; margin:0 0 16px;">' + result.message + '</p>' +
        (isDistance ? 
          '<div style="background:#F8FAFC; border:1px solid #E2E8F0; border-radius:12px; padding:10px 14px; margin-bottom:18px; display:flex; justify-content:space-around; font-size:12px;">' +
            '<div><span style="color:#64748B; display:block; font-size:10.5px;">Trip Distance</span><strong style="color:#EF4444; font-size:14px;">' + result.distanceKm + ' km</strong></div>' +
            '<div style="border-right:1px solid #E2E8F0;"></div>' +
            '<div><span style="color:#64748B; display:block; font-size:10.5px;">Max Allowed</span><strong style="color:#10B981; font-size:14px;">' + result.maxAllowedKm + ' km</strong></div>' +
          '</div>' : '') +
        crossSellBtn +
        '<button type="button" id="btn-close-geofence-modal" style="width:100%; padding:12px; background:#F1F5F9; color:#475569; border:none; border-radius:12px; font-weight:700; font-size:13px; cursor:pointer;">' +
          (isDistance ? '✕ Adjust Drop Location' : '✕ Adjust Pickup Location') +
        '</button>' +
      '</div>';

    document.body.appendChild(modal);

    document.getElementById('btn-close-geofence-modal').onclick = function() {
      modal.remove();
    };

    modal.onclick = function(e) {
      if (e.target === modal) modal.remove();
    };
  }

  function isWellnessUser(userPhoneOrSession) {
    return isWhitelistedUser(getConfig(), userPhoneOrSession);
  }

  function isRazorpayEnabled() {
    var cfg = getConfig();
    if (typeof cfg.razorpayEnabled === 'boolean') return cfg.razorpayEnabled;
    try {
      var svc = JSON.parse(localStorage.getItem('rydealot_services_config') || '{}');
      if (svc && typeof svc.razorpay_enabled === 'boolean') return svc.razorpay_enabled;
    } catch (e) {}
    return false;
  }

  function isFreePromoActive(coords, placeText) {
    var cfg = getConfig();
    var p = (cfg && cfg.promo) || DEFAULT_CONFIG.promo;
    var scope = (p.scope || 'off').toLowerCase();
    var label = (p.label && String(p.label).trim()) || 'Festival Offer • ₹0 Platform Fee';
    if (scope === 'all') {
      return { active: true, scope: 'all', label: label, matchedPlace: 'All Areas' };
    }
    if (scope !== 'places' || !Array.isArray(p.places) || p.places.length === 0) {
      return { active: false, scope: scope, label: '', matchedPlace: '' };
    }

    var checkCoords = (coords && coords.lat != null && coords.lng != null) ? coords : null;
    if (!checkCoords) {
      try {
        var latVal = parseFloat(localStorage.getItem('rydealot_lat') || '');
        var lngVal = parseFloat(localStorage.getItem('rydealot_lng') || '');
        if (!isNaN(latVal) && !isNaN(lngVal)) checkCoords = { lat: latVal, lng: lngVal };
      } catch (e) {}
    }
    var needleText = String(placeText || '').toLowerCase();
    if (!needleText) {
      try { needleText = String(localStorage.getItem('rydealot_aw_city') || '').toLowerCase(); } catch (e) {}
    }

    for (var i = 0; i < p.places.length; i++) {
      var z = p.places[i];
      if (!z) continue;
      if (checkCoords && z.lat != null && z.lng != null) {
        var rKm = Number(z.radiusKm) || 25;
        if (haversineKm(Number(z.lat), Number(z.lng), Number(checkCoords.lat), Number(checkCoords.lng)) <= rKm) {
          return { active: true, scope: 'places', label: label, matchedPlace: z.name || 'Selected Zone' };
        }
      }
      if (needleText && z.name) {
        var zName = String(z.name).trim().toLowerCase();
        if (zName && (needleText.indexOf(zName) !== -1 || zName.indexOf(needleText) !== -1)) {
          return { active: true, scope: 'places', label: label, matchedPlace: z.name };
        }
      }
    }
    return { active: false, scope: 'places', label: label, matchedPlace: '' };
  }

  // Public API
  window.RydealotGeofence = {
    haversineKm: haversineKm,
    getConfig: getConfig,
    saveConfig: saveConfig,
    syncCloudConfig: syncCloudConfig,
    isWellnessUser: isWellnessUser,
    isRazorpayEnabled: isRazorpayEnabled,
    isFreePromoActive: isFreePromoActive,
    getMaxPickupKm: getMaxPickupKm,
    checkPickupDistance: checkPickupDistance,
    getLiveServiceZones: getLiveServiceZones,
    isPickupAllowedForService: isPickupAllowedForService,
    validateTrip: validateTrip,
    showGeofenceModal: showGeofenceModal
  };

})(window);

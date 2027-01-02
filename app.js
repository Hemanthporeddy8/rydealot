// ===================== SHARED SUPERMAPS HELPERS (accessible across all app modules) =====================
var SUPERMAPS_NAV_BASE = 'https://maps.rydealot.com';
var SUPERMAPS_PMTILES_URL = (typeof window !== 'undefined' && window.location && /^https?:$/.test(window.location.protocol) && !/(github\.io|pages\.dev)$/i.test(window.location.hostname))
  ? (window.location.origin + '/api/supermaps/api/v1/pmtiles/india.pmtiles')
  : 'https://rydealot-supermaps-api.rydealotmaps.workers.dev/api/v1/pmtiles/india.pmtiles';

function createRydealotTileLayer(options) {
  return L.tileLayer(SUPERMAPS_PMTILES_URL, options || {});
}

function supermapsNavUrlFor(lat, lng, label) {
  if (lat && lng) {
    return SUPERMAPS_NAV_BASE + '/?destLat=' + lat + '&destLng=' + lng + '&name=' + encodeURIComponent(label || 'Destination') + '&nav=true';
  }
  return SUPERMAPS_NAV_BASE + '/?query=' + encodeURIComponent(label || '');
}

function gmapsBackupUrlFor(lat, lng, label) {
  if (lat && lng) {
    return 'https://www.google.com/maps/dir/?api=1&destination=' + lat + ',' + lng + '&travelmode=driving';
  }
  return 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(label || '');
}

function parsePlatformServiceRow(row) {
  if (!row || typeof row !== 'object') return {};
  var merged = Object.assign({}, row);
  if (row.json_data) {
    try {
      var extra = typeof row.json_data === 'string' ? JSON.parse(row.json_data) : row.json_data;
      if (extra && typeof extra === 'object') {
        merged = Object.assign({}, merged, extra);
      }
    } catch (e) {}
  }
  return merged;
}

function toServiceBool(val) {
  if (typeof val === 'boolean') return val;
  if (val === 1 || val === '1' || val === 'true') return true;
  if (val === 0 || val === '0' || val === 'false') return false;
  return undefined;
}

var CLOUDFLARE_D1_WORKER = (typeof window !== 'undefined' && window.location && /^https?:$/.test(window.location.protocol) && !/(github\.io|pages\.dev)$/i.test(window.location.hostname))
  ? (window.location.origin + '/api/d1')
  : 'https://rydealot-api.rydealotoffical.workers.dev';

function isWellnessBypassActive() {
  try {
    if (window.RydealotGeofence && typeof window.RydealotGeofence.isWellnessUser === 'function') {
      return window.RydealotGeofence.isWellnessUser();
    }
    var sessRaw = localStorage.getItem('rydealot_user_session');
    if (sessRaw) {
      var sess = JSON.parse(sessRaw);
      if (sess && (sess.is_founder || sess.role === 'admin' || sess.role === 'founder')) return true;
      var cleanSessPhone = String((sess && sess.phone) || '').replace(/[^0-9]/g, '');
      if (cleanSessPhone.length >= 10) {
        var geoRaw = localStorage.getItem('rydealot_geofence_config');
        var wPhones = geoRaw ? (JSON.parse(geoRaw).whitelistPhones || ['9876543210']) : ['9876543210'];
        return wPhones.some(function(wp) {
          var c = String(wp || '').replace(/[^0-9]/g, '');
          return c.length >= 10 && cleanSessPhone.endsWith(c.slice(-10));
        });
      }
    }
  } catch (e) {}
  return false;
}
window.isWellnessBypassActive = isWellnessBypassActive;

function showGlobalToast(msg, ms) {
  var el = document.getElementById('rd-toast') || document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(el._timer);
  el._timer = setTimeout(function() { el.classList.remove('show'); }, ms || 2500);
}

async function sharedD1PostgrestCall(path, opts, queueOnFailFn) {
  var method = ((opts && opts.method) || 'GET').toUpperCase();
  var headers = { 'Content-Type': 'application/json' };
  if (opts && opts.prefer) headers['Prefer'] = opts.prefer;
  try {
    var res = await fetch(CLOUDFLARE_D1_WORKER + '/rest/v1/' + path, {
      method: method,
      headers: headers,
      body: opts && opts.body ? JSON.stringify(opts.body) : undefined,
      keepalive: (opts && opts.keepalive) || false
    });
    var text = await res.text();
    var parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch (e) { parsed = text; }
    if (!res.ok) {
      var errMsg = (parsed && parsed.error) ? parsed.error : ('HTTP ' + res.status);
      throw new Error(errMsg);
    }
    return parsed;
  } catch (e) {
    console.warn('[D1 Call Failed]:', path, e && e.message ? e.message : e);
    if (typeof queueOnFailFn === 'function' && (method === 'POST' || method === 'PATCH' || method === 'DELETE')) {
      queueOnFailFn('planB', path, method, opts && opts.body);
    }
    if (method !== 'GET') throw e;
    return null;
  }
}

// ===================== CUSTOM AUTHENTICATION & PROFILES MODULE =====================
(function(){
  var CLOUDFLARE_D1_WORKER = (typeof window !== 'undefined' && window.location && /^https?:$/.test(window.location.protocol) && !/(github\.io|pages\.dev)$/i.test(window.location.hostname))
    ? (window.location.origin + '/api/d1')
    : 'https://rydealot-api.rydealotoffical.workers.dev';
  var SUPABASE_URL = CLOUDFLARE_D1_WORKER;
  var SUPABASE_KEY = 'rydealot_d1_edge_key';

  async function hashPassword(str) {
    if (!window.crypto || !window.crypto.subtle) return str;
    var encoder = new TextEncoder();
    var data = encoder.encode(str);
    var hashBuffer = await crypto.subtle.digest('SHA-256', data);
    var hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
  }

  var SYNC_QUEUE_KEY = 'rydealot_persistent_sync_queue';

  function getSyncQueue() {
    try {
      return JSON.parse(localStorage.getItem(SYNC_QUEUE_KEY) || '[]');
    } catch(e) {
      return [];
    }
  }

  function saveSyncQueue(queue) {
    try {
      localStorage.setItem(SYNC_QUEUE_KEY, JSON.stringify(queue.slice(-100)));
    } catch(e) {}
  }

  function queueFailedMutation(target, path, method, body) {
    // OPTIMIZATION: Transient GPS / heartbeat pings must never enter persistent retry queues!
    // Replaying stale location pings causes database write amplification.
    if (path && path.indexOf('riders') !== -1 && body) {
      var keys = Object.keys(body);
      var isTransientGps = keys.length > 0 && keys.every(function(k) {
        return k === 'lat' || k === 'lng' || k === 'updated_at';
      });
      if (isTransientGps) return; // Discard stale location retries
    }

    var queue = getSyncQueue();
    var isDup = queue.some(function(item) {
      return item.target === target && item.path === path && item.method === method && JSON.stringify(item.body) === JSON.stringify(body) && (Date.now() - item.timestamp < 5000);
    });
    if (isDup) return;

    queue.push({
      id: 'sync_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5),
      target: target,
      path: path,
      method: method,
      body: body,
      timestamp: Date.now(),
      retries: 0
    });
    saveSyncQueue(queue);
  }

  var isSyncingQueue = false;
  async function processPersistentSyncQueue() {
    if (isSyncingQueue || !navigator.onLine) return;
    var queue = getSyncQueue();
    if (!queue.length) return;

    isSyncingQueue = true;
    var remaining = [];

    for (var i = 0; i < queue.length; i++) {
      var item = queue[i];
      var success = false;
      try {
        if (item.target === 'planB') {
          var res = await fetch(CLOUDFLARE_D1_WORKER + '/rest/v1/' + item.path, {
            method: item.method,
            headers: { 'Content-Type': 'application/json' },
            body: item.body ? JSON.stringify(item.body) : undefined
          });
          if (res.ok) success = true;
        } else if (item.target === 'planA') {
          var headers = {
            'apikey': SUPABASE_KEY,
            'Authorization': 'Bearer ' + SUPABASE_KEY,
            'Content-Type': 'application/json',
            'Prefer': 'resolution=merge-duplicates'
          };
          var res = await fetch(SUPABASE_URL + '/rest/v1/' + item.path, {
            method: item.method,
            headers: headers,
            body: item.body ? JSON.stringify(item.body) : undefined
          });
          if (res.ok) success = true;
        }
      } catch(err) {
        success = false;
      }

      if (!success) {
        item.retries = (item.retries || 0) + 1;
        if (item.retries < 20) {
          remaining.push(item);
        }
      }
    }

    saveSyncQueue(remaining);
    isSyncingQueue = false;
  }

  setInterval(processPersistentSyncQueue, 10000);
  window.addEventListener('online', processPersistentSyncQueue);

  async function d1PostgrestCall(path, opts) {
    try {
      return await sharedD1PostgrestCall(path, opts, queueFailedMutation);
    } catch (e) {
      return null;
    }
  }

  async function sbAuthFetch(path, opts) {
    return await d1PostgrestCall(path, opts);
  }

  var authState = {
    mode: 'login', // 'login' or 'register'
    role: 'customer', // 'customer' or 'driver'
    currentUser: null
  };

  // Branded Native In-App Confirmation Modal (Replaces browser confirm() dialogs)
  function showAppConfirmModal(opts) {
    return new Promise(function(resolve) {
      opts = opts || {};
      var existing = document.getElementById('rydealot-confirm-modal');
      if (existing) existing.remove();

      var modal = document.createElement('div');
      modal.id = 'rydealot-confirm-modal';
      modal.style.cssText = 'position:fixed; inset:0; background:rgba(15,23,42,0.72); backdrop-filter:blur(8px); -webkit-backdrop-filter:blur(8px); z-index:9999999; display:flex; align-items:center; justify-content:center; padding:18px; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; animation:fadeIn 0.2s cubic-bezier(0.16,1,0.3,1);';

      var icon = opts.icon || '👋';
      var title = opts.title || 'Confirm Action';
      var message = opts.message || 'Are you sure you want to proceed?';
      var confirmText = opts.confirmText || 'Confirm';
      var cancelText = opts.cancelText || 'Cancel';
      var isDanger = opts.danger !== false;

      var confirmBg = isDanger ? 'linear-gradient(135deg, #ef4444, #dc2626)' : 'linear-gradient(135deg, #2563eb, #1d4ed8)';
      var iconBg = isDanger ? '#fee2e2' : '#e0e7ff';
      var iconBorder = isDanger ? '#fecaca' : '#c7d2fe';

      modal.innerHTML = 
        '<div style="background:#ffffff; border-radius:24px; max-width:340px; width:100%; padding:24px 20px 20px; text-align:center; box-shadow:0 25px 60px rgba(0,0,0,0.3);">' +
          '<div style="width:58px; height:58px; margin:0 auto 14px; border-radius:50%; background:' + iconBg + '; border:2px solid ' + iconBorder + '; display:flex; align-items:center; justify-content:center; font-size:26px;">' + icon + '</div>' +
          '<h3 style="font-size:18px; font-weight:900; color:#0f172a; margin:0 0 8px; line-height:1.25;">' + title + '</h3>' +
          '<p style="font-size:13px; color:#64748b; line-height:1.5; margin:0 0 20px;">' + message + '</p>' +
          '<div style="display:flex; flex-direction:column; gap:8px;">' +
            '<button type="button" id="btn-app-modal-confirm" style="width:100%; padding:13px; background:' + confirmBg + '; color:#fff; border:none; border-radius:14px; font-weight:800; font-size:13.5px; cursor:pointer; box-shadow:0 4px 14px rgba(239,68,68,0.25);">' +
              confirmText +
            '</button>' +
            '<button type="button" id="btn-app-modal-cancel" style="width:100%; padding:12px; background:#f1f5f9; color:#475569; border:none; border-radius:14px; font-weight:700; font-size:13px; cursor:pointer;">' +
              cancelText +
            '</button>' +
          '</div>' +
        '</div>';

      document.body.appendChild(modal);

      var cleanup = function(confirmed) {
        modal.remove();
        if (confirmed) {
          if (opts.onConfirm) opts.onConfirm();
          resolve(true);
        } else {
          if (opts.onCancel) opts.onCancel();
          resolve(false);
        }
      };

      document.getElementById('btn-app-modal-cancel').onclick = function() { cleanup(false); };
      document.getElementById('btn-app-modal-confirm').onclick = function() { cleanup(true); };
      modal.onclick = function(e) { if (e.target === modal) cleanup(false); };
    });
  }
  window.showAppConfirmModal = showAppConfirmModal;

  // Auth UI & App Header Initialization
  function initAuthUI() {
    var logoutBtn = document.getElementById('btn-app-logout');
    if (logoutBtn) {
      logoutBtn.onclick = function() {
        showAppConfirmModal({
          icon: '🚪',
          title: 'Log Out of Rydealot?',
          message: 'Are you sure you want to log out? You will need to sign in again to book rides.',
          confirmText: 'Yes, Log Out',
          cancelText: 'Stay Logged In',
          danger: true,
          onConfirm: function() {
            localStorage.removeItem('rydealot_user_session');
            window.location.href = 'login.html?v=54';
          }
        });
      };
    }
  }

  function generateStrongRidePin() {
    var weak = {
      '0000':1,'1111':1,'2222':1,'3333':1,'4444':1,'5555':1,'6666':1,'7777':1,'8888':1,'9999':1,
      '1234':1,'2345':1,'3456':1,'4567':1,'5678':1,'6789':1,'0123':1,
      '9876':1,'8765':1,'7654':1,'6543':1,'5432':1,'4321':1,'3210':1,
      '1122':1,'2211':1,'1212':1,'2121':1,'0007':1,'8598':1,'6309':1,'2026':1
    };
    for (var i = 0; i < 120; i++) {
      var n;
      if (window.crypto && window.crypto.getRandomValues) {
        var a = new Uint32Array(1);
        window.crypto.getRandomValues(a);
        n = 1000 + (a[0] % 9000);
      } else {
        n = Math.floor(1000 + Math.random() * 9000);
      }
      var s = String(n);
      if (!weak[s] && !/^(\d)\1{3}$/.test(s)) return s;
    }
    return String(Math.floor(1000 + Math.random() * 9000));
  }

  function isValidStrongPin(pin) {
    var s = String(pin || '').trim();
    if (!/^\d{4}$/.test(s)) return false;
    if (/^(\d)\1{3}$/.test(s)) return false;
    return ['1234','2345','3456','4567','5678','6789','0123','9876','8765','7654','6543','5432','4321','3210','1122','2211','1212','2121','0007','8598','6309','2026'].indexOf(s) === -1;
  }

  function saveUserSession(userRecord, role) {
    var prevPin = localStorage.getItem('rydealot_ride_pin');
    var candidate = (userRecord && userRecord.permanent_ride_pin) || prevPin;
    var pin = isValidStrongPin(candidate) ? String(candidate) : generateStrongRidePin();

    var sess = {
      id: userRecord.id || ('usr_' + Date.now()),
      name: userRecord.name || 'Rider',
      email: userRecord.email || '',
      phone: userRecord.phone || '',
      role: role || 'customer',
      permanent_ride_pin: pin,
      savedHome: userRecord.home_label || null,
      savedWork: userRecord.work_label || null
    };
    localStorage.setItem('rydealot_user_session', JSON.stringify(sess));
    localStorage.setItem('rydealot_ride_pin', pin);
    authState.currentUser = sess;

    applySession();
  }

  function applySession() {
    var raw = localStorage.getItem('rydealot_user_session');
    var uRoot = document.getElementById('user-app-root');
    var rRoot = document.getElementById('rider-app-root');

    if (!raw) {
      // Standalone index.html passenger booking page: redirect to login.html
      if (uRoot && !rRoot) {
        window.location.href = 'login.html?v=54';
        return;
      }
      if (!uRoot && rRoot && !localStorage.getItem('ridelot_rider_id')) {
        var setupSec = document.getElementById('rd-setup-section');
        var mainSec = document.getElementById('rd-main-section');
        if (setupSec) setupSec.style.display = 'flex';
        if (mainSec) mainSec.style.display = 'none';
      }
      return;
    }
    try {
      var sess = JSON.parse(raw);
      authState.currentUser = sess;

      // Update header avatar & greeting
      var avatarSlot = document.getElementById('user-avatar-slot');
      if (avatarSlot) {
        if (sess.avatar) {
          avatarSlot.innerHTML = '<img src="' + sess.avatar + '" style="width:100%; height:100%; object-fit:cover; border-radius:50%;">';
        } else if (sess.name) {
          avatarSlot.textContent = sess.name.charAt(0).toUpperCase();
        }
      }
      var greetingEl = document.getElementById('user-greeting-text');
      if (greetingEl && sess.name) {
        greetingEl.innerHTML = 'Hey <b>' + sess.name + '</b>! Where are you heading today? 👋';
      }

      // Standalone driver.html page mode
      if (!uRoot && rRoot) {
        if (rRoot !== document.body) {
          rRoot.classList.add('active');
          rRoot.style.display = 'block';
        }
        var driverName = document.getElementById('rd-rider-name');
        var driverPhone = document.getElementById('rd-rider-phone');
        if (driverName && sess.name) driverName.value = sess.name;
        if (driverPhone && sess.phone) driverPhone.value = sess.phone;

        var setupSection = document.getElementById('rd-setup-section');
        var docsSection = document.getElementById('rd-docs-section');
        var mainSection = document.getElementById('rd-main-section');
        var riderId = localStorage.getItem('ridelot_rider_id');
        var displayName = document.getElementById('rd-display-name');
        var hasValidProfile = displayName && displayName.textContent && displayName.textContent !== '-';
        var isEditingProfile = setupSection && (setupSection.style.display === 'block' || setupSection.style.display === 'flex');
        var isViewingDocs = docsSection && (docsSection.style.display === 'block' || docsSection.style.display === 'flex');

        if (isViewingDocs) {
          return;
        }
        if (riderId && hasValidProfile && mainSection && setupSection) {
          if (!isEditingProfile) {
            setupSection.style.display = 'none';
            mainSection.style.display = 'block';
          }
        } else {
          if (setupSection) setupSection.style.display = 'flex';
          if (mainSection) mainSection.style.display = 'none';
        }
        return;
      }

      // Standalone index.html passenger page mode
      if (uRoot && !rRoot) {
        uRoot.classList.add('active');
        uRoot.style.display = 'block';

        var hasActiveBooking = false;
        try {
          var rawBk = localStorage.getItem('rydealot_active_booking');
          if (rawBk) {
            var bk = JSON.parse(rawBk);
            if (bk && bk.bookingId) hasActiveBooking = true;
          }
        } catch(e) {}

        var hasActiveLot = false;
        try {
          var rawLot = localStorage.getItem('rydealot_lot_state');
          if (rawLot) {
            var ls = JSON.parse(rawLot);
            if (ls && ls.active && (Date.now() - (ls.timestamp || 0) < 2 * 60 * 60 * 1000)) hasActiveLot = true;
          }
        } catch(e) {}

        if (hasActiveBooking) {
          var screenLogin = document.getElementById('screen-login');
          if (screenLogin) { screenLogin.classList.remove('active'); screenLogin.style.display = 'none'; }
          var screenTrack = document.getElementById('screen-tracking');
          if (screenTrack) { screenTrack.classList.add('active'); screenTrack.style.display = 'flex'; }
        } else if (!hasActiveLot) {
          var screenLogin = document.getElementById('screen-login');
          if (screenLogin) {
            screenLogin.classList.add('active');
            screenLogin.style.display = 'flex';
          }

          if (typeof window.initSetupMap === 'function') window.initSetupMap();
          setTimeout(function(){ if (typeof state !== 'undefined' && state && state.destMap) state.destMap.invalidateSize(); }, 100);
          setTimeout(function(){ if (typeof state !== 'undefined' && state && state.destMap) state.destMap.invalidateSize(); }, 400);
        }

        var nameInput = document.getElementById('login-name');
        if (nameInput) nameInput.value = sess.name || '';
        var nameWrap = document.getElementById('rd-name-wrapper');
        if (nameWrap && sess.name && sess.name.trim()) nameWrap.style.display = 'none';
        if (typeof state !== 'undefined') state.userName = sess.name || '';
        try {
          localStorage.setItem('rydealot_user', JSON.stringify({ name: sess.name, phone: sess.phone, email: sess.email }));
        } catch(e){}

        var pName = document.getElementById('prof-name');
        var pEmail = document.getElementById('prof-email');
        var pAvatar = document.getElementById('prof-avatar');
        if (pName) pName.textContent = sess.name || 'User';
        if (pEmail) pEmail.textContent = sess.email || '';
        if (pAvatar) pAvatar.textContent = (sess.name || 'U').substring(0, 2).toUpperCase();
        updateSavedPlacesChips(sess);
        return;
      }

      // Combined page mode (if both roots exist on same page)
      if (sess.role === 'customer') {
        if (uRoot) { uRoot.classList.add('active'); uRoot.style.display = 'block'; }
        if (rRoot && rRoot !== document.body) { rRoot.classList.remove('active'); rRoot.style.display = 'none'; }

        var hasActiveBooking2 = false;
        try {
          var rawBk2 = localStorage.getItem('rydealot_active_booking');
          if (rawBk2) {
            var bk2 = JSON.parse(rawBk2);
            if (bk2 && bk2.bookingId) hasActiveBooking2 = true;
          }
        } catch(e) {}

        var hasActiveLot2 = false;
        try {
          var rawLot2 = localStorage.getItem('rydealot_lot_state');
          if (rawLot2) {
            var ls2 = JSON.parse(rawLot2);
            if (ls2 && ls2.active && (Date.now() - (ls2.timestamp || 0) < 2 * 60 * 60 * 1000)) hasActiveLot2 = true;
          }
        } catch(e) {}

        if (hasActiveBooking2) {
          var screenLogin = document.getElementById('screen-login');
          if (screenLogin) { screenLogin.classList.remove('active'); screenLogin.style.display = 'none'; }
          var screenTrack = document.getElementById('screen-tracking');
          if (screenTrack) { screenTrack.classList.add('active'); screenTrack.style.display = 'flex'; }
        } else if (!hasActiveLot2) {
          var screenLogin = document.getElementById('screen-login');
          if (screenLogin) { screenLogin.classList.add('active'); screenLogin.style.display = 'flex'; }

          if (typeof window.initSetupMap === 'function') window.initSetupMap();
          setTimeout(function(){ if (typeof state !== 'undefined' && state && state.destMap) state.destMap.invalidateSize(); }, 100);
          setTimeout(function(){ if (typeof state !== 'undefined' && state && state.destMap) state.destMap.invalidateSize(); }, 400);
        }

        var nameInput = document.getElementById('login-name');
        if (nameInput) nameInput.value = sess.name || '';
        var nameWrap = document.getElementById('rd-name-wrapper');
        if (nameWrap && sess.name && sess.name.trim()) nameWrap.style.display = 'none';
        var pName = document.getElementById('prof-name');
        var pEmail = document.getElementById('prof-email');
        var pAvatar = document.getElementById('prof-avatar');
        if (pName) pName.textContent = sess.name || 'User';
        if (pEmail) pEmail.textContent = sess.email || '';
        if (pAvatar) pAvatar.textContent = (sess.name || 'U').substring(0, 2).toUpperCase();
        updateSavedPlacesChips(sess);
      } else {
        if (rRoot && rRoot !== document.body) { rRoot.classList.add('active'); rRoot.style.display = 'block'; }
        if (uRoot) { uRoot.classList.remove('active'); uRoot.style.display = 'none'; }

        var driverName = document.getElementById('rd-rider-name');
        var driverPhone = document.getElementById('rd-rider-phone');
        if (driverName && sess.name) driverName.value = sess.name;
        if (driverPhone && sess.phone) driverPhone.value = sess.phone;

        var setupSection = document.getElementById('rd-setup-section');
        var docsSection = document.getElementById('rd-docs-section');
        var mainSection = document.getElementById('rd-main-section');
        var riderId = localStorage.getItem('ridelot_rider_id');
        var displayName = document.getElementById('rd-display-name');
        var hasValidProfile = displayName && displayName.textContent && displayName.textContent !== '-';
        var isEditingProfile = setupSection && (setupSection.style.display === 'block' || setupSection.style.display === 'flex');
        var isViewingDocs = docsSection && (docsSection.style.display === 'block' || docsSection.style.display === 'flex');

        if (!isViewingDocs) {
          if (riderId && hasValidProfile && mainSection && setupSection) {
            if (!isEditingProfile) {
              setupSection.style.display = 'none';
              mainSection.style.display = 'block';
            }
          } else {
            if (setupSection) setupSection.style.display = 'flex';
            if (mainSection) mainSection.style.display = 'none';
          }
        }
      }
    } catch(e) { console.error('Session error', e); }
  }

  function updateSavedPlacesChips(sess) {
    var chipHome = document.getElementById('chip-saved-home');
    var chipWork = document.getElementById('chip-saved-work');
    var profHomeLabel = document.getElementById('prof-home-label');
    var profWorkLabel = document.getElementById('prof-work-label');

    if (sess.savedHome && chipHome) {
      chipHome.style.display = 'inline-flex';
      chipHome.textContent = '🏠 ' + sess.savedHome;
      if (profHomeLabel) profHomeLabel.textContent = sess.savedHome;
    }
    if (sess.savedWork && chipWork) {
      chipWork.style.display = 'inline-flex';
      chipWork.textContent = '🏢 ' + sess.savedWork;
      if (profWorkLabel) profWorkLabel.textContent = sess.savedWork;
    }

    if (chipHome) {
      chipHome.onclick = function() {
        document.getElementById('pickup-input').value = sess.savedHome || 'Home';
      };
    }
    if (chipWork) {
      chipWork.onclick = function() {
        document.getElementById('drop-input').value = sess.savedWork || 'Work';
      };
    }
  }

  function initAppAuth() {
    initAuthUI();
    applySession();

    var btnOpenProf = document.getElementById('btn-open-user-profile');
    if (btnOpenProf && btnOpenProf.tagName !== 'A') {
      btnOpenProf.addEventListener('click', function() {
        window.location.href = 'profile.html';
      });
    }

    // Edit Home & Work Place Listeners
    var btnEditHome = document.getElementById('btn-edit-home');
    var btnEditWork = document.getElementById('btn-edit-work');
    if (btnEditHome) {
      btnEditHome.addEventListener('click', async function() {
        var val = prompt('Enter your Home address label (e.g. Hanamkonda Bus Stand):');
        if (val) {
          if (authState.currentUser) {
            authState.currentUser.savedHome = val;
            localStorage.setItem('rydealot_user_session', JSON.stringify(authState.currentUser));
            updateSavedPlacesChips(authState.currentUser);
            try { await sbAuthFetch('users?email=eq.' + encodeURIComponent(authState.currentUser.email), { method: 'PATCH', body: { home_label: val } }); } catch(e){}
          }
        }
      });
    }
    if (btnEditWork) {
      btnEditWork.addEventListener('click', async function() {
        var val = prompt('Enter your Work/College address label (e.g. NIT Warangal Gate 2):');
        if (val) {
          if (authState.currentUser) {
            authState.currentUser.savedWork = val;
            localStorage.setItem('rydealot_user_session', JSON.stringify(authState.currentUser));
            updateSavedPlacesChips(authState.currentUser);
            try { await sbAuthFetch('users?email=eq.' + encodeURIComponent(authState.currentUser.email), { method: 'PATCH', body: { work_label: val } }); } catch(e){}
          }
        }
      });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initAppAuth);
  } else {
    initAppAuth();
  }

})();

// ===================== DRIVER WALLET & FACE CHECK HANDLERS =====================
(function() {
  var btnOpenWallet = document.getElementById('rd-open-wallet-btn');
  var btnBackWallet = document.getElementById('rd-wallet-back-btn');
  var walletSection = document.getElementById('rd-wallet-section');
  var mainSection = document.getElementById('rd-main-section');

  window.openDriverWallet = function() {
    var docsSection = document.getElementById('rd-docs-section');
    if (docsSection) docsSection.style.display = 'none';
    if (typeof window.updateDriverCommissionModeUI === 'function') {
      window.updateDriverCommissionModeUI();
    }
    if (walletSection && mainSection) {
      mainSection.style.display = 'none';
      walletSection.style.display = 'flex';
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  if (btnOpenWallet && walletSection && mainSection) {
    btnOpenWallet.addEventListener('click', function() {
      window.openDriverWallet();
    });
  }
  if (btnBackWallet && walletSection && mainSection) {
    btnBackWallet.addEventListener('click', function() {
      walletSection.style.display = 'none';
      mainSection.style.display = 'block';
    });
  }

  var btnOpenHist = document.getElementById('rd-open-history-btn');
  var btnBackHist = document.getElementById('rd-history-back-btn');
  var histSection = document.getElementById('rd-history-section');

  if (btnOpenHist && histSection && mainSection) {
    btnOpenHist.addEventListener('click', function() {
      var docsSection = document.getElementById('rd-docs-section');
      if (docsSection) docsSection.style.display = 'none';
      mainSection.style.display = 'none';
      histSection.style.display = 'flex';
      if (typeof window.loadDriverTripHistory === 'function') {
        window.loadDriverTripHistory();
      }
    });
  }
  if (btnBackHist && histSection && mainSection) {
    btnBackHist.addEventListener('click', function() {
      histSection.style.display = 'none';
      mainSection.style.display = 'block';
    });
  }

  function isDriverPassPromoFree() {
    if (window.RydealotGeofence && typeof window.RydealotGeofence.isFreePromoActive === 'function') {
      var placeName = localStorage.getItem('ridelot_rider_city') || localStorage.getItem('rydealot_aw_city') || '';
      var promoRes = window.RydealotGeofence.isFreePromoActive({ lat: state.lat, lng: state.lng }, placeName);
      if (promoRes && promoRes.active) return promoRes;
    }
    try {
      var subCfg = JSON.parse(localStorage.getItem('rydealot_sub_config') || '{"promo":"off"}');
      if (subCfg && (subCfg.promo === 'active' || subCfg.promo === 'all')) {
        return { active: true, label: 'Launch Offer • ₹0 Pass' };
      }
    } catch (e) {}
    return { active: false, label: '' };
  }

  function syncSageTrackerBooking(parcel) {
    if (typeof window.DriverTracker === 'undefined') return;
    if (parcel && parcel.id && (parcel.status === 'assigned' || parcel.status === 'picked_up' || parcel.status === 'in_transit')) {
      var trStatus = parcel.status === 'assigned' ? 'accepted' : 'in_progress';
      window.DriverTracker.setActiveBooking(parcel.id, trStatus);
    } else if (!state.activeBookingId) {
      window.DriverTracker.clearActiveBooking();
    }
  }

  Array.prototype.forEach.call(document.querySelectorAll('.btn-sub-pass'), function(btn){
    btn.addEventListener('click', function(){
      var passType = btn.getAttribute('data-pass');
      var subCfg = {};
      try { subCfg = JSON.parse(localStorage.getItem('rydealot_sub_config') || '{"daily":25,"weekly":150,"promo":"off"}'); } catch(e) { subCfg = { daily: 25, weekly: 150, promo: 'off' }; }
      var commCfg = {};
      try { commCfg = JSON.parse(localStorage.getItem('rydealot_comm_config') || '{"perTrip":25,"minBalance":50}'); } catch(e) { commCfg = { perTrip: 25, minBalance: 50 }; }

      var promoCheck = isDriverPassPromoFree();
      var isPromoActive = promoCheck.active;
      var curBal = parseFloat(localStorage.getItem('rydealot_driver_wallet_balance') || '0');
      var price = passType === 'weekly' ? (subCfg.weekly||150) : (passType === 'daily' ? (subCfg.daily||25) : (commCfg.perTrip||25));
      var passName = passType === 'weekly' ? ('Weekly Pass (₹' + price + '/week)') : (passType === 'daily' ? ('Daily Pass (₹' + price + '/day)') : ('Per-Ride Commission (₹' + price + '/trip)'));

      if (!isPromoActive && curBal < price) {
        window.openInsufficientBalModal(curBal, price, passName, passType);
        return;
      }

      if (passType === 'commission') {
        var commEnabled = false;
        try {
          var svcCfgCheck = JSON.parse(localStorage.getItem('rydealot_services_config') || '{}');
          commEnabled = svcCfgCheck.commission === true;
        } catch (e) {}
        if (!commEnabled) {
          showGlobalToast('🟢 Pure SaaS Mode is active (0% Commission). Please select Daily or Weekly Pass.');
          return;
        }
        localStorage.setItem('rydealot_driver_active_plan', 'commission');
        localStorage.removeItem('rydealot_driver_pass_expiry');
        showGlobalToast('✅ Selected Per-Ride Commission Mode! Fixed ₹' + price + ' per trip.');
        if (typeof window.updateDriverPassTimerUI === 'function') window.updateDriverPassTimerUI();
        return;
      }

      var durationMs = passType === 'weekly' ? (7 * 24 * 3600 * 1000) : (24 * 3600 * 1000);
      var expiryTime = Date.now() + durationMs;

      if (!isPromoActive) {
        var newBal = curBal - price;
        localStorage.setItem('rydealot_driver_wallet_balance', newBal);
        syncWalletBalanceDisplay(newBal);
      }

      localStorage.setItem('rydealot_driver_active_plan', passType);
      localStorage.setItem('rydealot_driver_pass_expiry', expiryTime);
      showGlobalToast('✅ ' + passName + ' Activated Successfully!');
      if (typeof window.updateDriverPassTimerUI === 'function') window.updateDriverPassTimerUI();
    });
  });

  function syncWalletBalanceDisplay(bal) {
    var val = Number(bal || 0).toFixed(0);
    ['rd-wallet-balance-display', 'rd-wallet-total-balance', 'rd-wallet-balance-amt'].forEach(function(id) {
      var el = document.getElementById(id);
      if (el) el.textContent = '₹' + val;
    });
  }
  window.syncWalletBalanceDisplay = syncWalletBalanceDisplay;

  function getDriverWalletUid() {
    try {
      var sess = JSON.parse(localStorage.getItem('rydealot_user_session') || 'null');
      if (sess && (sess.phone || sess.email)) return String(sess.phone || sess.email).replace(/[^a-zA-Z0-9]/g, '_');
    } catch (e) {}
    return localStorage.getItem('ridelot_rider_id') || localStorage.getItem('rydealot_device_uuid') || 'driver';
  }

  window.openInsufficientBalModal = function(curBal, reqPrice, passName, passType) {
    var modal = document.getElementById('rd-insufficient-bal-modal');
    var desc = document.getElementById('insufficient-bal-desc');
    if (desc) desc.textContent = 'Your current wallet balance is ₹' + curBal + '. You need ₹' + reqPrice + ' to activate ' + passName + '.';
    window._pendingPassPrice = reqPrice;
    window._pendingPassType = passType || (reqPrice === 150 ? 'weekly' : 'daily');
    if (modal) modal.style.display = 'flex';
  };

  window.closeInsufficientBalModal = function() {
    var modal = document.getElementById('rd-insufficient-bal-modal');
    if (modal) modal.style.display = 'none';
  };

  window.promptRazorpayRecharge = function(suggestedAmt) {
    var modal = document.getElementById('rd-rzp-amount-modal');
    var amt = suggestedAmt || window._pendingPassPrice;
    if (amt) {
      var inp = document.getElementById('input-rzp-custom-amount');
      if (inp) inp.value = amt;
    }
    if (modal) modal.style.display = 'flex';
  };

  window.closeRzpAmountModal = function() {
    var modal = document.getElementById('rd-rzp-amount-modal');
    if (modal) modal.style.display = 'none';
  };

  window.selectRzpChipAmount = function(amt) {
    var inp = document.getElementById('input-rzp-custom-amount');
    if (inp) inp.value = amt;
  };

  window.proceedRzpPayment = function() {
    var inp = document.getElementById('input-rzp-custom-amount');
    var amt = parseFloat(inp ? inp.value : 100);
    if (isNaN(amt) || amt <= 0) {
      showGlobalToast('Please enter a valid recharge amount');
      return;
    }
    window.closeRzpAmountModal();
    startRazorpayRecharge(amt);
  };

  function startRazorpayRecharge(amount) {
    var uid = getDriverWalletUid();
    var driverName = (document.getElementById('rd-rider-name') ? document.getElementById('rd-rider-name').value : '') || 'Driver (' + uid + ')';
    var driverPhone = (document.getElementById('rd-rider-phone') ? document.getElementById('rd-rider-phone').value : '') || '';

    var onWalletPaid = function(response) {
      var curBal = parseFloat(localStorage.getItem('rydealot_driver_wallet_balance') || '0');
      var newBal = curBal + amount;
      localStorage.setItem('rydealot_driver_wallet_balance', newBal);
      var adminRecharges = [];
      try { adminRecharges = JSON.parse(localStorage.getItem('rydealot_upi_recharges') || '[]'); } catch(e) { adminRecharges = []; }
      adminRecharges.unshift({
        driver: driverName + (driverPhone ? ' (' + driverPhone + ')' : ''),
        amount: amount,
        utr: (response && response.razorpay_payment_id) || ('RZP_' + Math.random().toString(36).substr(2, 7).toUpperCase()),
        time: 'Just now (Razorpay PG)',
        status: 'approved'
      });
      localStorage.setItem('rydealot_upi_recharges', JSON.stringify(adminRecharges));
      syncWalletBalanceDisplay(newBal);

      if (window._pendingPassType && window._pendingPassPrice && newBal >= window._pendingPassPrice) {
        var pType = window._pendingPassType;
        var durMs = pType === 'weekly' ? (7 * 24 * 3600 * 1000) : (24 * 3600 * 1000);
        var finalBal = newBal - window._pendingPassPrice;
        localStorage.setItem('rydealot_driver_wallet_balance', finalBal);
        syncWalletBalanceDisplay(finalBal);
        localStorage.setItem('rydealot_driver_active_plan', pType);
        localStorage.setItem('rydealot_driver_pass_expiry', Date.now() + durMs);
        window._pendingPassType = null;
        window._pendingPassPrice = null;
        if (typeof window.updateDriverPassTimerUI === 'function') window.updateDriverPassTimerUI();
        showGlobalToast('🎉 Razorpay Confirmed! ' + pType.toUpperCase() + ' Pass Activated!', 5000);
        return;
      }
      showGlobalToast('🎉 Wallet recharged by ₹' + amount + '!');
    };

    if (window.RydealotRazorpay && typeof window.RydealotRazorpay.openCheckout === 'function') {
      window.RydealotRazorpay.openCheckout({
        service: 'rides',
        amountInr: amount,
        name: 'Rydealot Driver Wallet',
        description: 'Driver Wallet Top-Up (₹' + amount + ')',
        customerName: driverName,
        customerPhone: driverPhone,
        themeColor: '#1d9e75',
        onNotify: function(msg) { showGlobalToast(msg); },
        onSuccess: onWalletPaid,
        onFailure: function() {}
      });
      return;
    }
    showGlobalToast('Payment gateway unavailable. Please use Manual UPI Recharge or try again.');
  }

  window.openUpiRechargeModal = function() {
    var commCfg = {};
    try { commCfg = JSON.parse(localStorage.getItem('rydealot_comm_config') || '{"upiId":"rydealot@upi"}'); } catch(e) { commCfg = { upiId: 'rydealot@upi' }; }
    var upiId = commCfg.upiId || 'rydealot@upi';
    var uid = getDriverWalletUid();
    var driverRefId = 'RD-' + uid;
    var upiUri = 'upi://pay?pa=' + encodeURIComponent(upiId) + '&pn=Rydealot&tr=' + encodeURIComponent(driverRefId) + '&cu=INR';
    var upiQrImg = document.getElementById('rd-upi-qr-img');
    if (upiQrImg) upiQrImg.src = 'https://api.qrserver.com/v1/create-qr-code/?size=180x180&data=' + encodeURIComponent(upiUri);
    var displayUpiId = document.getElementById('rd-display-upi-id');
    if (displayUpiId) displayUpiId.textContent = 'UPI ID: ' + upiId + ' (Ref: ' + driverRefId + ')';
    var modal = document.getElementById('rd-upi-recharge-modal');
    if (modal) modal.style.display = 'flex';
  };

  window.closeUpiRechargeModal = function() {
    var modal = document.getElementById('rd-upi-recharge-modal');
    if (modal) modal.style.display = 'none';
  };

  window.submitUpiRechargeRequest = function() {
    var amount = parseFloat((document.getElementById('input-upi-amount') || {}).value || 0);
    var utr = ((document.getElementById('input-upi-utr') || {}).value || '').trim().toUpperCase();
    var msg = document.getElementById('upi-submit-msg');
    if (amount <= 0 || !utr) {
      if (msg) {
        msg.style.display = 'block';
        msg.style.color = 'var(--red)';
        msg.textContent = 'Please enter valid recharge amount and UTR Transaction ID';
      }
      return;
    }
    var uid = getDriverWalletUid();
    var driverName = (document.getElementById('rd-rider-name') ? document.getElementById('rd-rider-name').value : '') || 'Driver (' + uid + ')';
    var payload = { driver: driverName, amount: amount, utr: utr, time: 'Just now', status: 'pending', timestamp: Date.now() };
    var list = [];
    try { list = JSON.parse(localStorage.getItem('rydealot_upi_recharges') || '[]'); } catch(e) { list = []; }
    list.unshift(payload);
    localStorage.setItem('rydealot_upi_recharges', JSON.stringify(list));
    if (msg) {
      msg.style.display = 'block';
      msg.style.color = 'var(--green)';
      msg.textContent = '✅ Payment submitted! Admin will verify UTR and credit ₹' + amount + ' to your wallet.';
    }
    setTimeout(function() {
      window.closeUpiRechargeModal();
      var utrEl = document.getElementById('input-upi-utr');
      if (utrEl) utrEl.value = '';
      if (msg) msg.style.display = 'none';
    }, 2000);
  };

  function updateDriverPassTimerUI() {
    var timerCard = document.getElementById('rd-active-pass-timer-card');
    var titleEl = document.getElementById('rd-active-plan-title');
    var countdownEl = document.getElementById('rd-active-pass-countdown');
    if (!timerCard) return;

    var plan = localStorage.getItem('rydealot_driver_active_plan');
    var expiryStr = localStorage.getItem('rydealot_driver_pass_expiry');
    var expiryTime = expiryStr ? parseInt(expiryStr, 10) : 0;

    if (plan === 'commission') {
      var commModeOn = false;
      try { commModeOn = JSON.parse(localStorage.getItem('rydealot_services_config') || '{}').commission === true; } catch(e) {}
      if (!commModeOn) {
        localStorage.removeItem('rydealot_driver_active_plan');
        timerCard.style.display = 'none';
        return;
      }
      var perTripRate = 25;
      try {
        var commCfgTimer = JSON.parse(localStorage.getItem('rydealot_comm_config') || '{}');
        if (commCfgTimer && Number(commCfgTimer.perTrip) > 0) perTripRate = Number(commCfgTimer.perTrip);
      } catch(e) {}
      timerCard.style.display = 'flex';
      if (titleEl) titleEl.textContent = '🚗 Per-Ride Commission Mode';
      if (countdownEl) countdownEl.textContent = 'Fixed ₹' + perTripRate + ' / Trip';
      return;
    }

    if (!plan || !expiryTime) {
      timerCard.style.display = 'none';
      return;
    }
    var diffMs = expiryTime - Date.now();
    if (diffMs <= 0) {
      localStorage.removeItem('rydealot_driver_active_plan');
      localStorage.removeItem('rydealot_driver_pass_expiry');
      timerCard.style.display = 'flex';
      if (titleEl) titleEl.textContent = '⚠️ Subscription Pass Expired';
      if (countdownEl) countdownEl.textContent = 'Select Plan to Go Online';
      showGlobalToast('⚠️ Driver Subscription Pass expired! Please activate a new pass.');
      return;
    }
    var totalSec = Math.floor(diffMs / 1000);
    var hrs = Math.floor(totalSec / 3600);
    var mins = Math.floor((totalSec % 3600) / 60);
    var secs = totalSec % 60;
    if (titleEl) titleEl.textContent = plan === 'weekly' ? '🌟 Weekly Pass (0% Commission)' : '🗓️ Daily Pass (0% Commission)';
    if (countdownEl) countdownEl.textContent = (hrs > 0 ? hrs + 'h ' : '') + mins + 'm ' + secs + 's';
    timerCard.style.display = 'flex';
  }
  window.updateDriverPassTimerUI = updateDriverPassTimerUI;

  function getTodaySprintKey() {
    var d = new Date();
    return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
  }

  window.incrementDailySprintCount = function() {
    var riderId = localStorage.getItem('ridelot_rider_id') || 'driver';
    var key = 'rydealot_sprint_' + riderId + '_' + getTodaySprintKey();
    var cur = parseInt(localStorage.getItem(key) || '0', 10) + 1;
    localStorage.setItem(key, cur);
    var bonusesOn = false;
    try { bonusesOn = JSON.parse(localStorage.getItem('rydealot_services_config') || '{}').bonuses === true; } catch(e) {}
    if (bonusesOn) {
      var claimedKey = 'rydealot_sprint_claimed_' + riderId + '_' + getTodaySprintKey();
      if (cur >= 5 && !localStorage.getItem(claimedKey)) {
        localStorage.setItem(claimedKey, 'true');
        var newBal = parseFloat(localStorage.getItem('rydealot_driver_wallet_balance') || '0') + 15;
        localStorage.setItem('rydealot_driver_wallet_balance', newBal);
        syncWalletBalanceDisplay(newBal);
        showGlobalToast('🎉 5 Rides Sprint Complete! ₹15 bonus credited to your wallet! 💰');
      }
    }
    window.updateDriverIncentivesUI();
    return cur;
  };

  window.updateDriverIncentivesUI = function() {
    var card = document.getElementById('rd-bonuses-card');
    var container = document.getElementById('rd-bonus-schemes-list');
    if (!container) return;
    var bonusesOn = false;
    try { bonusesOn = JSON.parse(localStorage.getItem('rydealot_services_config') || '{}').bonuses === true; } catch(e) {}
    if (!bonusesOn) {
      if (card) card.style.display = 'none';
      container.innerHTML = '';
      return;
    }
    var schemes = [];
    try {
      var stored = JSON.parse(localStorage.getItem('rydealot_admin_bonuses') || '[]');
      if (Array.isArray(stored) && stored.length > 0) schemes = stored.filter(function(s) { return s && s.status !== 'inactive'; });
    } catch(e) {}
    if (schemes.length === 0) schemes = [{ title: '5 Rides Daily Sprint', rides: 5, reward: 15 }];
    if (card) card.style.display = 'block';
    var riderId = localStorage.getItem('ridelot_rider_id') || 'driver';
    var sprintCount = parseInt(localStorage.getItem('rydealot_sprint_' + riderId + '_' + getTodaySprintKey()) || '0', 10);
    container.innerHTML = schemes.map(function(s) {
      var target = Math.max(1, parseInt(s.rides, 10) || 5);
      var reward = parseInt(s.reward, 10) || 0;
      var pct = Math.min(100, Math.round((sprintCount / target) * 100));
      var isDone = sprintCount >= target;
      return '<div style="background:var(--card); padding:10px 12px; border-radius:10px; border:1.5px solid ' + (isDone ? '#10b981' : 'var(--border)') + '; display:flex; flex-direction:column; gap:6px;">' +
        '<div style="display:flex; justify-content:space-between; align-items:center;"><span>🌟 <strong>' + (s.title || 'Daily Sprint') + '</strong></span><span style="color:#1d9e75; font-weight:800;">+ ₹' + reward + ' Bonus</span></div>' +
        '<div style="background:#e2e8f0; height:8px; border-radius:99px; overflow:hidden;"><div style="background:linear-gradient(90deg, #10b981, #f59e0b); height:100%; width:' + pct + '%; transition:width 0.4s ease;"></div></div>' +
        '<div style="display:flex; justify-content:space-between; font-size:10.5px; color:var(--text-mute);"><span>' + (isDone ? '🎉 Target reached! ₹' + reward + ' earned' : sprintCount + ' / ' + target + ' trips completed today') + '</span><span style="font-weight:800; color:' + (isDone ? '#10b981' : 'var(--text)') + ';">' + pct + '%</span></div>' +
      '</div>';
    }).join('');
  };

  if (document.getElementById('rd-wallet-section') || document.getElementById('rd-main-section')) {
    syncWalletBalanceDisplay(localStorage.getItem('rydealot_driver_wallet_balance') || '0');
    updateDriverPassTimerUI();
    window.updateDriverIncentivesUI();
    setInterval(updateDriverPassTimerUI, 1000);
    window.addEventListener('storage', function(e) {
      if (e.key === 'rydealot_services_config' || e.key === 'rydealot_admin_bonuses' || e.key === 'rydealot_comm_config') {
        window.updateDriverIncentivesUI();
        if (typeof window.updateDriverCommissionModeUI === 'function') window.updateDriverCommissionModeUI();
      }
      if (e.key === 'rydealot_driver_wallet_balance') {
        syncWalletBalanceDisplay(e.newValue || '0');
      }
    });
  }

  // Driver Biometric Face Check is handled by dedicated driver-kyc.js module
})();

// ============================================================================
// 24/7 DRIVER SOBRIETY & FITNESS REFLEX ENGINE (2-STAGE ROAD TRACER + TIE-BREAKER)
// ============================================================================
(function() {
  'use strict';

  var sobModal = document.getElementById('rd-sobriety-modal');
  var sobTimerBar = document.getElementById('rd-sobriety-timer-bar');
  var sobTimerText = document.getElementById('rd-sobriety-timer-text');
  var sobArena = document.getElementById('rd-sobriety-arena');
  var sobCanvas = document.getElementById('rd-road-canvas');
  var sobNodesLayer = document.getElementById('rd-road-nodes-layer');
  var sobStatus = document.getElementById('rd-sobriety-status');
  var sobActions = document.getElementById('rd-sobriety-actions');
  var sobCancelBtn = document.getElementById('rd-sobriety-cancel-btn');
  var sobRetryBtn = document.getElementById('rd-sobriety-retry-btn');
  var practiceBtn = document.getElementById('rd-practice-sobriety-btn');
  var sobBadge = document.getElementById('rd-sobriety-badge');
  var sobTitle = document.getElementById('rd-sobriety-title');
  var sobDesc = document.getElementById('rd-sobriety-desc');

  var timerInterval = null;
  var TOTAL_TIME_MS = 4000; // 4.0 seconds for Road Tracer
  var timeRemainingMs = TOTAL_TIME_MS;
  var startTime = 0;
  var currentStage = 1; // 1 = Road Tracer, 2 = Tie-Breaker Reflex Tap
  var isGameActive = false;
  var currentOnSuccess = null;
  var currentOnFail = null;
  var isPracticeMode = false;

  // Road Tracer state
  var roadPoints = [];
  var isTracing = false;
  var currentProgressIdx = 0;
  var touchDropTimeout = null;
  var LANE_WIDTH = 48; // generous 48px lane width
  var HIT_TOLERANCE = 34; // max distance from centerline to count inside lane

  // Smart Trigger Evaluator
  function shouldTriggerSobrietyCheck() {
    var now = Date.now();
    var curHour = new Date().getHours();
    
    // 1. Cooling-off lock
    var lockUntil = parseInt(localStorage.getItem('rydealot_sobriety_lock_until') || '0', 10);
    if (lockUntil > now) {
      return { trigger: true, locked: true, remainingMs: lockUntil - now };
    }

    // 2. Late Night Hours (10:00 PM to 5:00 AM) => 100% Mandatory
    if (curHour >= 22 || curHour < 5) {
      return { trigger: true, reason: 'night_shift' };
    }

    // 3. First time going online today
    var lastPass = parseInt(localStorage.getItem('rydealot_last_sobriety_pass') || '0', 10);
    if (!lastPass) {
      return { trigger: true, reason: 'first_shift_today' };
    }

    // 4. Offline Break Duration (> 45 minutes)
    var lastOffline = parseInt(localStorage.getItem('rydealot_driver_last_offline') || '0', 10);
    if (lastOffline && (now - lastOffline > 45 * 60 * 1000)) {
      return { trigger: true, reason: 'extended_break' };
    }

    // 5. Expiry of Pass (> 3 hours)
    if (now - lastPass > 3 * 60 * 60 * 1000) {
      return { trigger: true, reason: 'session_expired' };
    }

    return { trigger: false };
  }

  function stopTimer() {
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
  }

  // Procedural Dynamic Road Generator (4 Topologies + Randomized Directions + Jitter)
  function generateRoadPoints(w, h) {
    var padX = 42;
    var padY = 38;
    var pts = [];
    var SAMPLES = 85;

    // Pick 1 of 4 topology types at random
    var pathType = Math.floor(Math.random() * 4); // 0: S-Curve, 1: Double-Wave, 2: Chicane Slalom, 3: Parabolic Arc
    var flipX = Math.random() > 0.5;
    var flipY = Math.random() > 0.5;

    function applyTransforms(pt) {
      var x = flipX ? (w - pt.x) : pt.x;
      var y = flipY ? (h - pt.y) : pt.y;
      return { x: Math.round(x), y: Math.round(y) };
    }

    if (pathType === 0) {
      // 1. Classic Smooth S-Curve with random curvature amplitude
      var jitterY = (Math.random() - 0.5) * 20;
      var p0 = { x: padX, y: h - padY };
      var p1 = { x: w * 0.38, y: padY + 5 + jitterY };
      var p2 = { x: w * 0.62, y: h - padY - 5 - jitterY };
      var p3 = { x: w - padX, y: padY };

      for (var i = 0; i <= SAMPLES; i++) {
        var t = i / SAMPLES;
        var cx = (1-t)*(1-t)*(1-t)*p0.x + 3*(1-t)*(1-t)*t*p1.x + 3*(1-t)*t*t*p2.x + t*t*t*p3.x;
        var cy = (1-t)*(1-t)*(1-t)*p0.y + 3*(1-t)*(1-t)*t*p1.y + 3*(1-t)*t*t*p2.y + t*t*t*p3.y;
        pts.push(applyTransforms({ x: cx, y: cy }));
      }
    } else if (pathType === 1) {
      // 2. Double Wave (W-Curve / 2 Alternating Peaks)
      var midY = h / 2;
      var waveAmp = (h * 0.32) + (Math.random() * 8);
      for (var i = 0; i <= SAMPLES; i++) {
        var t = i / SAMPLES;
        var cx = padX + t * (w - padX * 2);
        var cy = midY + Math.sin(t * Math.PI * 2) * waveAmp;
        pts.push(applyTransforms({ x: cx, y: cy }));
      }
    } else if (pathType === 2) {
      // 3. Racer Chicane (Zig-Zag Sharp Slalom)
      var waypoints = [
        { x: padX, y: h * 0.75 },
        { x: w * 0.30, y: padY + 10 },
        { x: w * 0.50, y: h - padY - 10 },
        { x: w * 0.70, y: padY + 10 },
        { x: w - padX, y: h * 0.25 }
      ];
      for (var i = 0; i <= SAMPLES; i++) {
        var t = i / SAMPLES;
        var seg = t * (waypoints.length - 1);
        var segIdx = Math.floor(seg);
        var segT = seg - segIdx;
        if (segIdx >= waypoints.length - 1) {
          pts.push(applyTransforms(waypoints[waypoints.length - 1]));
        } else {
          var a = waypoints[segIdx];
          var b = waypoints[segIdx + 1];
          var smoothT = segT * segT * (3 - 2 * segT);
          var cx = a.x + (b.x - a.x) * smoothT;
          var cy = a.y + (b.y - a.y) * smoothT;
          pts.push(applyTransforms({ x: cx, y: cy }));
        }
      }
    } else {
      // 4. Parabolic Sweeping Arc
      var apexY = padY + 10 + (Math.random() * 15);
      var p0 = { x: padX, y: h - padY };
      var p1 = { x: w * 0.5, y: apexY };
      var p2 = { x: w - padX, y: h - padY };
      for (var i = 0; i <= SAMPLES; i++) {
        var t = i / SAMPLES;
        var cx = (1-t)*(1-t)*p0.x + 2*(1-t)*t*p1.x + t*t*p2.x;
        var cy = (1-t)*(1-t)*p0.y + 2*(1-t)*t*p1.y + t*t*p2.y;
        pts.push(applyTransforms({ x: cx, y: cy }));
      }
    }

    return pts;
  }

  // Draw Road on Canvas
  function drawRoad(progressIdx) {
    if (!sobCanvas) return;
    var ctx = sobCanvas.getContext('2d');
    var w = sobCanvas.width;
    var h = sobCanvas.height;
    ctx.clearRect(0, 0, w, h);

    if (!roadPoints || roadPoints.length < 2) return;

    // 1. Asphalt Road Body
    ctx.beginPath();
    ctx.moveTo(roadPoints[0].x, roadPoints[0].y);
    for (var i = 1; i < roadPoints.length; i++) {
      ctx.lineTo(roadPoints[i].x, roadPoints[i].y);
    }
    ctx.lineWidth = LANE_WIDTH;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#1e293b';
    ctx.stroke();

    // 2. Glowing Road Borders (Cyan/Green)
    ctx.lineWidth = LANE_WIDTH + 6;
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.25)';
    ctx.stroke();

    // 3. Completed Road Section Highlight
    if (progressIdx > 0) {
      ctx.beginPath();
      ctx.moveTo(roadPoints[0].x, roadPoints[0].y);
      var endIdx = Math.min(progressIdx, roadPoints.length - 1);
      for (var j = 1; j <= endIdx; j++) {
        ctx.lineTo(roadPoints[j].x, roadPoints[j].y);
      }
      ctx.lineWidth = LANE_WIDTH - 6;
      ctx.strokeStyle = 'rgba(16, 185, 129, 0.45)';
      ctx.stroke();
    }

    // 4. Dashed Centerline
    ctx.beginPath();
    ctx.moveTo(roadPoints[0].x, roadPoints[0].y);
    for (var k = 1; k < roadPoints.length; k++) {
      ctx.lineTo(roadPoints[k].x, roadPoints[k].y);
    }
    ctx.setLineDash([8, 8]);
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = 'rgba(250, 204, 21, 0.6)';
    ctx.stroke();
    ctx.setLineDash([]); // reset dash
  }

  // ===================== STAGE 1: ROAD TRACER =====================
  function startStage1RoadTracer() {
    currentStage = 1;
    stopTimer();
    if (touchDropTimeout) clearTimeout(touchDropTimeout);

    if (sobBadge) sobBadge.innerHTML = '🛡️ STAGE 1: STEADY ROAD TRACER';
    if (sobTitle) sobTitle.textContent = 'Guide Thumb from START to FINISH';
    if (sobDesc) sobDesc.textContent = 'Keep thumb inside the glowing lane. (Cracked screen tolerant).';

    if (sobCanvas) {
      sobCanvas.style.display = 'block';
      sobCanvas.width = sobArena.clientWidth || 320;
      sobCanvas.height = sobArena.clientHeight || 230;
    }
    if (sobNodesLayer) {
      sobNodesLayer.innerHTML = '';
      sobNodesLayer.style.display = 'block';
    }

    roadPoints = generateRoadPoints(sobCanvas.width, sobCanvas.height);
    currentProgressIdx = 0;
    isTracing = false;
    isGameActive = true;
    TOTAL_TIME_MS = 4000; // 4 seconds
    timeRemainingMs = TOTAL_TIME_MS;

    drawRoad(0);

    // Place Start & Finish Markers
    var startPt = roadPoints[0];
    var finishPt = roadPoints[roadPoints.length - 1];

    var startEl = document.createElement('div');
    startEl.className = 'road-marker start';
    startEl.style.left = startPt.x + 'px';
    startEl.style.top = startPt.y + 'px';
    startEl.innerHTML = '<span>🟢</span><span>START</span>';
    sobNodesLayer.appendChild(startEl);

    var finishEl = document.createElement('div');
    finishEl.className = 'road-marker finish';
    finishEl.style.left = finishPt.x + 'px';
    finishEl.style.top = finishPt.y + 'px';
    finishEl.innerHTML = '<span>🏁</span><span>FINISH</span>';
    sobNodesLayer.appendChild(finishEl);

    var cursorEl = document.createElement('div');
    cursorEl.className = 'road-touch-cursor';
    cursorEl.id = 'rd-road-cursor';
    cursorEl.style.display = 'none';
    sobNodesLayer.appendChild(cursorEl);

    if (sobTimerBar) {
      sobTimerBar.style.width = '100%';
      sobTimerBar.style.background = 'linear-gradient(90deg, #10b981, #f59e0b, #ef4444)';
    }
    if (sobTimerText) sobTimerText.textContent = '⏱️ 4.0s remaining';
    if (sobStatus) sobStatus.innerHTML = '<span style="color:#38bdf8;">Place thumb on <strong>🟢 START</strong> to begin tracing!</span>';

    // Touch & Pointer Event Bindings
    sobArena.onpointerdown = handleRoadPointerDown;
    sobArena.onpointermove = handleRoadPointerMove;
    sobArena.onpointerup = handleRoadPointerUp;
    sobArena.onpointercancel = handleRoadPointerUp;
  }

  function getArenaCoords(e) {
    var rect = sobArena.getBoundingClientRect();
    return {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top
    };
  }

  function handleRoadPointerDown(e) {
    if (!isGameActive || currentStage !== 1) return;
    var pos = getArenaCoords(e);
    var startPt = roadPoints[0];
    var d = Math.hypot(pos.x - startPt.x, pos.y - startPt.y);

    // If starting near START or resuming within 150ms near last point
    if (d <= 40 || (currentProgressIdx > 0 && Math.hypot(pos.x - roadPoints[currentProgressIdx].x, pos.y - roadPoints[currentProgressIdx].y) <= 45)) {
      if (touchDropTimeout) {
        clearTimeout(touchDropTimeout);
        touchDropTimeout = null;
      }
      isTracing = true;

      var cursor = document.getElementById('rd-road-cursor');
      if (cursor) {
        cursor.style.display = 'block';
        cursor.style.left = pos.x + 'px';
        cursor.style.top = pos.y + 'px';
      }

      // Start countdown timer on first touch
      if (!timerInterval) {
        startTime = Date.now();
        timerInterval = setInterval(function() {
          var elapsed = Date.now() - startTime;
          timeRemainingMs = Math.max(0, TOTAL_TIME_MS - elapsed);
          var pct = (timeRemainingMs / TOTAL_TIME_MS) * 100;

          if (sobTimerBar) sobTimerBar.style.width = pct + '%';
          if (sobTimerText) sobTimerText.textContent = '⏱️ ' + (timeRemainingMs / 1000).toFixed(1) + 's remaining';

          if (timeRemainingMs <= 0) {
            stopTimer();
            handleStage1Failure('timeout');
          }
        }, 50);
      }
    }
  }

  function handleRoadPointerMove(e) {
    if (!isGameActive || currentStage !== 1 || !isTracing) return;
    var pos = getArenaCoords(e);

    var cursor = document.getElementById('rd-road-cursor');
    if (cursor) {
      cursor.style.left = pos.x + 'px';
      cursor.style.top = pos.y + 'px';
    }

    // Check distance against upcoming road segment
    var lookAhead = Math.min(roadPoints.length - 1, currentProgressIdx + 12);
    var bestDist = Infinity;
    var bestIdx = currentProgressIdx;

    for (var i = Math.max(0, currentProgressIdx - 3); i <= lookAhead; i++) {
      var d = Math.hypot(pos.x - roadPoints[i].x, pos.y - roadPoints[i].y);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }

    // Inside road boundary
    if (bestDist <= HIT_TOLERANCE) {
      if (bestIdx > currentProgressIdx) {
        currentProgressIdx = bestIdx;
        drawRoad(currentProgressIdx);
      }

      // REACHED FINISH LINE!
      if (currentProgressIdx >= roadPoints.length - 3) {
        stopTimer();
        isTracing = false;
        var elapsedSec = ((Date.now() - startTime) / 1000).toFixed(2);
        handleStage1Success(elapsedSec);
      }
    } else if (bestDist > (LANE_WIDTH / 2 + 16)) {
      // Swerved far off the road
      isTracing = false;
      stopTimer();
      handleStage1Failure('off_road');
    }
  }

  function handleRoadPointerUp(e) {
    if (!isGameActive || currentStage !== 1 || !isTracing) return;

    // 150ms Screen-Crack Grace Window
    touchDropTimeout = setTimeout(function() {
      if (isTracing && currentProgressIdx < roadPoints.length - 4) {
        isTracing = false;
        stopTimer();
        handleStage1Failure('finger_lifted');
      }
    }, 150);
  }

  function handleStage1Success(elapsedSec) {
    isGameActive = false;
    try { if (navigator.vibrate) navigator.vibrate(40); } catch(ex){}

    if (!isPracticeMode) {
      localStorage.setItem('rydealot_last_sobriety_pass', Date.now().toString());
      localStorage.removeItem('rydealot_sobriety_lock_until');
      localStorage.removeItem('rydealot_sobriety_fails');
    }

    if (sobTimerBar) {
      sobTimerBar.style.width = '100%';
      sobTimerBar.style.background = '#10b981';
    }
    if (sobTimerText) sobTimerText.textContent = '⚡ Finished in ' + elapsedSec + 's';

    if (sobStatus) {
      sobStatus.innerHTML = '<div style="color:#22c55e; font-size:13.5px; font-weight:800;">✅ Road Tracer Passed (' + elapsedSec + 's)!</div>' +
        '<div style="font-size:11px; color:#86efac; margin-top:2px;">Fine-Motor Steering & Alertness Verified.</div>';
    }

    setTimeout(function() {
      if (sobModal) sobModal.style.display = 'none';
      if (typeof currentOnSuccess === 'function') {
        currentOnSuccess();
      }
    }, 1200);
  }

  function handleStage1Failure(reason) {
    isGameActive = false;
    try { if (navigator.vibrate) navigator.vibrate([60, 40, 60]); } catch(ex){}

    var reasonText = reason === 'timeout' 
      ? '⏱️ Tracing time expired (> 4.0s)' 
      : '⚠️ Road boundary slip detected';

    if (sobStatus) {
      sobStatus.innerHTML = '<div style="color:#f59e0b; font-size:13px; font-weight:800;">' + reasonText + '</div>' +
        '<div style="font-size:11px; color:#cbd5e1; margin-top:2px;">Launching Stage 2: Quick Reflex Tie-Breaker in 1s...</div>';
    }

    // Launch Stage 2 Tie-Breaker after 1s smooth transition
    setTimeout(function() {
      startStage2TieBreaker();
    }, 1100);
  }

  // ===================== STAGE 2: TIE-BREAKER REFLEX TAP =====================
  var expectedStep = 1;

  function startStage2TieBreaker() {
    currentStage = 2;
    stopTimer();
    expectedStep = 1;
    isGameActive = true;
    TOTAL_TIME_MS = 3000; // 3 seconds for 3-tap tie-breaker
    timeRemainingMs = TOTAL_TIME_MS;
    startTime = Date.now();

    if (sobBadge) sobBadge.innerHTML = '🛡️ STAGE 2: SECOND CHANCE TIE-BREAKER';
    if (sobTitle) sobTitle.textContent = 'Tap 1 ➔ 2 ➔ 3 in Numerical Order';
    if (sobDesc) sobDesc.textContent = 'Rapid reaction check to ensure safe dispatch.';

    if (sobCanvas) sobCanvas.style.display = 'none';
    if (sobNodesLayer) {
      sobNodesLayer.innerHTML = '';
      sobNodesLayer.style.display = 'block';
    }

    sobArena.onpointerdown = null;
    sobArena.onpointermove = null;
    sobArena.onpointerup = null;

    if (sobTimerBar) {
      sobTimerBar.style.width = '100%';
      sobTimerBar.style.background = 'linear-gradient(90deg, #10b981, #f59e0b, #ef4444)';
    }
    if (sobTimerText) sobTimerText.textContent = '⏱️ 3.0s remaining';
    if (sobStatus) sobStatus.innerHTML = '<span style="color:#38bdf8;">Tap <strong>1</strong> ➔ <strong>2</strong> ➔ <strong>3</strong> as fast as you can!</span>';

    // 3 Centered Non-Overlapping Coordinates
    var arenaW = sobArena.clientWidth || 320;
    var arenaH = sobArena.clientHeight || 230;
    var coords = [
      { x: Math.round(arenaW * 0.22), y: Math.round(arenaH * 0.5) },
      { x: Math.round(arenaW * 0.5),  y: Math.round(arenaH * 0.28) },
      { x: Math.round(arenaW * 0.78), y: Math.round(arenaH * 0.5) }
    ];

    coords.sort(function() { return Math.random() - 0.5; });

    for (var i = 1; i <= 3; i++) {
      var node = document.createElement('div');
      node.className = 'sobriety-node' + (i === 1 ? ' next-target' : '');
      node.id = 'sob-node-' + i;
      node.dataset.step = i;
      node.textContent = i;
      node.style.left = (coords[i - 1].x - 27) + 'px';
      node.style.top = (coords[i - 1].y - 27) + 'px';

      node.addEventListener('pointerdown', handleStage2NodeTap);
      sobNodesLayer.appendChild(node);
    }

    timerInterval = setInterval(function() {
      var elapsed = Date.now() - startTime;
      timeRemainingMs = Math.max(0, TOTAL_TIME_MS - elapsed);
      var pct = (timeRemainingMs / TOTAL_TIME_MS) * 100;

      if (sobTimerBar) sobTimerBar.style.width = pct + '%';
      if (sobTimerText) sobTimerText.textContent = '⏱️ ' + (timeRemainingMs / 1000).toFixed(1) + 's remaining';

      if (timeRemainingMs <= 0) {
        stopTimer();
        handleStage2FinalFail('timeout');
      }
    }, 50);
  }

  function handleStage2NodeTap(e) {
    if (!isGameActive || currentStage !== 2) return;
    e.preventDefault();
    var step = parseInt(this.dataset.step, 10);

    if (step === expectedStep) {
      try { if (navigator.vibrate) navigator.vibrate(40); } catch(ex){}

      this.classList.remove('next-target');
      this.classList.add('tapped');
      this.innerHTML = '✓';

      expectedStep++;

      if (expectedStep <= 3) {
        var nextNode = document.getElementById('sob-node-' + expectedStep);
        if (nextNode) nextNode.classList.add('next-target');
      } else {
        // SUCCESS: Passed Tie-Breaker!
        stopTimer();
        var elapsedSec = ((Date.now() - startTime) / 1000).toFixed(2);
        handleStage2Success(elapsedSec);
      }
    } else {
      try { if (navigator.vibrate) navigator.vibrate([80, 50, 80]); } catch(ex){}
      this.classList.add('error-shake');
      stopTimer();
      handleStage2FinalFail('wrong_sequence', step);
    }
  }

  function handleStage2Success(elapsedSec) {
    isGameActive = false;

    if (!isPracticeMode) {
      localStorage.setItem('rydealot_last_sobriety_pass', Date.now().toString());
      localStorage.removeItem('rydealot_sobriety_lock_until');
      localStorage.removeItem('rydealot_sobriety_fails');
    }

    if (sobTimerBar) {
      sobTimerBar.style.width = '100%';
      sobTimerBar.style.background = '#10b981';
    }
    if (sobTimerText) sobTimerText.textContent = '⚡ Finished in ' + elapsedSec + 's';

    if (sobStatus) {
      sobStatus.innerHTML = '<div style="color:#22c55e; font-size:13.5px; font-weight:800;">✅ Tie-Breaker Passed (' + elapsedSec + 's)!</div>' +
        '<div style="font-size:11px; color:#86efac; margin-top:2px;">Cognitive Reflexes & Fitness Confirmed.</div>';
    }

    setTimeout(function() {
      if (sobModal) sobModal.style.display = 'none';
      if (typeof currentOnSuccess === 'function') {
        currentOnSuccess();
      }
    }, 1200);
  }

  function handleStage2FinalFail(reason, wrongStep) {
    isGameActive = false;

    var currentFails = 1;
    if (!isPracticeMode) {
      currentFails = parseInt(localStorage.getItem('rydealot_sobriety_fails') || '0', 10) + 1;
      localStorage.setItem('rydealot_sobriety_fails', currentFails.toString());
    }

    var reasonText = reason === 'timeout'
      ? '⏱️ Reaction time expired (> 3.0s)'
      : '❌ Incorrect order (tapped ' + wrongStep + ' instead of ' + expectedStep + ')';

    if (sobTimerBar) {
      sobTimerBar.style.width = '100%';
      sobTimerBar.style.background = '#ef4444';
    }

    if (!isPracticeMode && currentFails >= 2) {
      // 2nd Consecutive Fail: 2 Hours Cooling
      var lockUntil = Date.now() + (2 * 60 * 60 * 1000);
      localStorage.setItem('rydealot_sobriety_lock_until', lockUntil.toString());

      if (sobStatus) {
        sobStatus.innerHTML = '<div style="color:#ef4444; font-size:13px; font-weight:800;">🛑 Safety Cooling-Off Activated (2 Hours)</div>' +
          '<div style="font-size:11px; color:#fca5a5; margin-top:2px;">Both reflex checks missed. Platform policy requires rest before retrying.</div>';
      }

      if (sobActions) sobActions.style.display = 'flex';
      if (sobRetryBtn) sobRetryBtn.style.display = 'none';
    } else {
      if (sobStatus) {
        sobStatus.innerHTML = '<div style="color:#ef4444; font-size:13px; font-weight:800;">' + reasonText + '</div>' +
          '<div style="font-size:11px; color:#cbd5e1; margin-top:2px;">' + (isPracticeMode ? 'Practice run ended. Try again!' : 'Check missed. Take a deep breath and retry.') + '</div>';
      }

      if (sobActions) sobActions.style.display = 'flex';
      if (sobRetryBtn) sobRetryBtn.style.display = 'block';
    }

    if (typeof currentOnFail === 'function') {
      currentOnFail(reason);
    }
  }

  // Trigger from Go Online
  window.triggerDriverSobrietyCheck = function(onSuccess, onFail, isPractice) {
    if (!sobModal || !sobArena) {
      if (typeof onSuccess === 'function') onSuccess();
      return;
    }

    currentOnSuccess = onSuccess;
    currentOnFail = onFail;
    isPracticeMode = !!isPractice;

    var check = shouldTriggerSobrietyCheck();
    if (check.locked && !isPracticeMode) {
      sobModal.style.display = 'flex';
      if (sobActions) sobActions.style.display = 'flex';
      if (sobRetryBtn) sobRetryBtn.style.display = 'none';
      if (sobCanvas) sobCanvas.style.display = 'none';
      if (sobNodesLayer) sobNodesLayer.innerHTML = '';
      if (sobTimerBar) sobTimerBar.style.width = '0%';
      var mins = Math.ceil(check.remainingMs / 60000);
      if (sobStatus) {
        sobStatus.innerHTML = '<div style="color:#ef4444; font-size:13px; font-weight:800;">🛑 Safety Hold Active (' + mins + 'm remaining)</div>' +
          '<div style="font-size:11px; color:#cbd5e1; margin-top:4px;">Consecutive reflex failures detected. Please rest and re-try once cooling period ends.</div>';
      }
      return;
    }

    sobModal.style.display = 'flex';
    if (sobActions) sobActions.style.display = 'none';
    if (sobRetryBtn) sobRetryBtn.style.display = 'none';

    startStage1RoadTracer();
  };

  // Button Listeners
  if (sobCancelBtn) {
    sobCancelBtn.addEventListener('click', function() {
      stopTimer();
      isGameActive = false;
      if (sobModal) sobModal.style.display = 'none';
    });
  }

  if (sobRetryBtn) {
    sobRetryBtn.addEventListener('click', function() {
      if (sobActions) sobActions.style.display = 'none';
      startStage1RoadTracer();
    });
  }

  if (practiceBtn) {
    practiceBtn.addEventListener('click', function() {
      window.triggerDriverSobrietyCheck(function() {
        if (typeof toast === 'function') toast('🎉 Practice Challenge Passed! Ready for live dispatch.');
      }, null, true);
    });
  }

  window.shouldTriggerDriverSobrietyCheck = shouldTriggerSobrietyCheck;
})();

// ===================== app switcher =====================
(function(){
  var rRoot = document.getElementById('rider-app-root');
  var uRoot = document.getElementById('user-app-root');
  if (rRoot && uRoot && rRoot !== document.body && rRoot.parentElement !== document.body) {
    document.body.insertBefore(rRoot, uRoot.nextSibling);
  }

  function showApp(which){
    var rRoot = document.getElementById('rider-app-root');
    var uRoot = document.getElementById('user-app-root');

    if (rRoot && rRoot !== document.body) {
      rRoot.classList.toggle('active', which === 'rider');
      rRoot.style.display = which === 'rider' ? 'block' : 'none';
    }
    if (uRoot) {
      uRoot.classList.toggle('active', which === 'user');
      uRoot.style.display = which === 'user' ? 'block' : 'none';
    }
    
    if (which === 'user') {
      var raw = localStorage.getItem('rydealot_user_session');
      var sess = null;
      try { sess = JSON.parse(raw || '{}'); } catch(e){}
      
      var loginScreen = document.getElementById('screen-login');
      
      var hasActiveBooking = false;
      try {
        var rawBk = localStorage.getItem('rydealot_active_booking');
        if (rawBk) {
          var bk = JSON.parse(rawBk);
          if (bk && bk.bookingId) hasActiveBooking = true;
        }
      } catch(e) {}

      var hasActiveLot = false;
      try {
        var rawLot = localStorage.getItem('rydealot_lot_state');
        if (rawLot) {
          var ls = JSON.parse(rawLot);
          if (ls && ls.active && (Date.now() - (ls.timestamp || 0) < 2 * 60 * 60 * 1000)) hasActiveLot = true;
        }
      } catch(e) {}

      // If user is already logged in, show screen-login; otherwise redirect to login.html
      if (sess && (sess.phone || sess.email || sess.name)) {
        if (hasActiveBooking) {
          if (loginScreen) { loginScreen.classList.remove('active'); loginScreen.style.display = 'none'; }
          var trackScreen = document.getElementById('screen-tracking');
          if (trackScreen) { trackScreen.classList.add('active'); trackScreen.style.display = 'flex'; }
        } else if (!hasActiveLot) {
          if (loginScreen) { loginScreen.classList.add('active'); loginScreen.style.display = 'flex'; }
          if (typeof window.initSetupMap === 'function') window.initSetupMap();
          setTimeout(function(){
            if (typeof state !== 'undefined' && state && state.destMap) state.destMap.invalidateSize();
          }, 100);
          setTimeout(function(){
            if (typeof state !== 'undefined' && state && state.destMap) state.destMap.invalidateSize();
          }, 350);
        }
      } else {
        window.location.href = 'login.html?v=54';
        return;
      }
    } else {
      // Driver side: if already registered with valid profile, show main dashboard; otherwise show setup form
      var setupSection = document.getElementById('rd-setup-section');
      var docsSection = document.getElementById('rd-docs-section');
      var mainSection = document.getElementById('rd-main-section');
      var walletSection = document.getElementById('rd-wallet-section');
      var alongWithSection = document.getElementById('rd-along-with-section');
      var riderId = localStorage.getItem('ridelot_rider_id');

      if (walletSection) walletSection.style.display = 'none';
      if (alongWithSection) alongWithSection.style.display = 'none';
      if (docsSection) docsSection.style.display = 'none';

      var displayName = document.getElementById('rd-display-name');
      var hasValidProfile = displayName && displayName.textContent && displayName.textContent !== '-';
      var isEditingProfile = setupSection && (setupSection.style.display === 'block' || setupSection.style.display === 'flex');

      if (riderId && hasValidProfile && mainSection && setupSection) {
        if (!isEditingProfile) {
          setupSection.style.display = 'none';
          mainSection.style.display = 'block';
        }
      } else {
        if (setupSection) setupSection.style.display = 'flex';
        if (mainSection) mainSection.style.display = 'none';
      }
    }

    window.dispatchEvent(new CustomEvent('roleswitch', { detail: { role: which } }));
  }
  var switchToRiderBtn = document.getElementById('switch-to-rider-btn');
  var switchToUserBtn = document.getElementById('switch-to-user-btn');
  if (switchToRiderBtn) switchToRiderBtn.addEventListener('click', function(e){
    // If it's an <a> link to driver.html, let the browser navigate naturally
    if (switchToRiderBtn.tagName === 'A' && switchToRiderBtn.href) return;
    e.preventDefault();
    showApp('rider');
  });
  if (switchToUserBtn) switchToUserBtn.addEventListener('click', function(e){
    // If it's an <a> link to index.html, let the browser navigate naturally
    if (switchToUserBtn.tagName === 'A' && switchToUserBtn.href) return;
    e.preventDefault();
    showApp('user');
  });
})();

// ===================== RIDER APP (own IIFE, kept separate from user app) =====================
(function(){
  var CLOUDFLARE_D1_WORKER = (typeof window !== 'undefined' && window.location && /^https?:$/.test(window.location.protocol) && !/(github\.io|pages\.dev)$/i.test(window.location.hostname))
    ? (window.location.origin + '/api/d1')
    : 'https://rydealot-api.rydealotoffical.workers.dev';
  var SUPABASE_URL = CLOUDFLARE_D1_WORKER;
  var SUPABASE_ANON_KEY = 'rydealot_d1_edge_key';

  async function d1PostgrestCall(path, opts) {
    try {
      return await sharedD1PostgrestCall(path, opts);
    } catch (e) {
      if (opts && opts.method && opts.method.toUpperCase() !== 'GET') throw e;
      return null;
    }
  }

  async function sbFetch(path, options){
    return await d1PostgrestCall(path, options);
  }

  var rawRiderId = localStorage.getItem('ridelot_rider_id');
  if (rawRiderId === 'undefined' || rawRiderId === 'null' || !rawRiderId) {
    rawRiderId = null;
    localStorage.removeItem('ridelot_rider_id');
  }

  var state = {
    riderId: rawRiderId,
    online: false,
    watchId: null,
    testLocationTimer: null,
    pollTimer: null,
    heartbeatTimer: null,
    map: null,
    driverMarker: null,
    passengerMarker: null
  };

  function toast(msg, ms){
    var t = document.getElementById('rd-toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(t._timer);
    t._timer = setTimeout(function(){ t.classList.remove('show'); }, ms || 2500);
  }

  function haversineKm(lat1, lon1, lat2, lon2){
    var R = 6371.0; // Radius of Earth in km
    var dLat = (lat2 - lat1) * Math.PI / 180.0;
    var dLon = (lon2 - lon1) * Math.PI / 180.0;
    var a = Math.sin(dLat/2) * Math.sin(dLat/2) +
            Math.cos(lat1 * Math.PI / 180.0) * Math.cos(lat2 * Math.PI / 180.0) *
            Math.sin(dLon/2) * Math.sin(dLon/2);
    var c = 2.0 * Math.atan2(Math.sqrt(a), Math.sqrt(1.0-a));
    return R * c;
  }

  function setPill(status){
    var pill = document.getElementById('rd-status-pill');
    if (!pill) return;
    if (status === 'banned' || status === 'suspended') {
      pill.className = 'pill busy';
      pill.style.background = '#7f1d1d';
      pill.style.color = '#fca5a5';
      pill.textContent = status.toUpperCase();
      return;
    }
    pill.style.background = '';
    pill.style.color = '';
    pill.className = 'pill ' + status;
    pill.textContent = status === 'available' ? 'Available' : (status === 'busy' ? 'On a trip' : 'Offline');
  }

  var banTimerInterval = null;

  async function checkDriverBanStatus(profile) {
    var banner = document.getElementById('rd-ban-lock-banner');
    var titleEl = document.getElementById('rd-ban-title');
    var untilEl = document.getElementById('rd-ban-until');
    var reasonEl = document.getElementById('rd-ban-reason');
    var toggleBtn = document.getElementById('rd-toggle-online-btn');

    var isBanned = profile && (profile.status === 'banned' || profile.status === 'suspended');
    
    var riderId = profile ? profile.id : (state.riderId || localStorage.getItem('ridelot_rider_id'));
    var banList = JSON.parse(localStorage.getItem('rydealot_banned_drivers') || '{}');
    var banInfo = banList[riderId] || {};

    if (!isBanned && !banInfo.status && riderId) {
      try {
        var cloudBan = await sbFetch('driver_documents?rider_id=eq.' + riderId + '&doc_type=eq.ban_record');
        if (cloudBan && cloudBan[0]) {
          isBanned = true;
          try {
            var meta = JSON.parse(cloudBan[0].admin_notes);
            banInfo = { status: cloudBan[0].status, reason: meta.reason, until: meta.until };
          } catch(e) {
            banInfo = { status: cloudBan[0].status, reason: cloudBan[0].admin_notes, until: 'Indefinite' };
          }
        }
      } catch(e){}
    }

    if (banner) {
      if (isBanned || banInfo.status) {
        state.isBanned = true;
        state.online = false;
        banner.style.display = 'block';
        setPill(banInfo.status || 'suspended');

        var isPerm = (profile && profile.status === 'banned') || banInfo.status === 'banned' || banInfo.until === 'Permanent';
        if (titleEl) titleEl.textContent = isPerm ? '🚫 Account Permanently Banned' : '⏳ Account Temporarily Suspended';
        if (reasonEl) reasonEl.textContent = banInfo.reason || 'Safety / Policy violation';
        
        if (banTimerInterval) clearInterval(banTimerInterval);

        if (isPerm) {
          if (untilEl) untilEl.textContent = 'Permanent ban applied by Admin.';
        } else if (banInfo.until) {
          var updateCountdown = function() {
            var diff = new Date(banInfo.until).getTime() - new Date().getTime();
            if (diff <= 0) {
              if (untilEl) untilEl.textContent = '✅ Suspension expired — lifting lock...';
              if (banTimerInterval) clearInterval(banTimerInterval);
              try {
                var bMap = JSON.parse(localStorage.getItem('rydealot_banned_drivers') || '{}');
                if (riderId && bMap[riderId]) {
                  delete bMap[riderId];
                  localStorage.setItem('rydealot_banned_drivers', JSON.stringify(bMap));
                }
              } catch (be) {}
              state.isBanned = false;
              banner.style.display = 'none';
              updateOnlineButtonLockState();
              if (riderId) {
                sbFetch('driver_documents?rider_id=eq.' + riderId + '&doc_type=eq.ban_record', { method: 'DELETE' }).catch(function(){});
                sbFetch('riders?id=eq.' + riderId, { method: 'PATCH', body: { status: 'offline' } }).catch(function(){});
              }
              return;
            }
            var d = Math.floor(diff / (1000 * 60 * 60 * 24));
            var h = Math.floor((diff % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
            var m = Math.floor((diff % (1000 * 60 * 60)) / (1000 * 60));
            var s = Math.floor((diff % (1000 * 60)) / 1000);
            var timeStr = (d > 0 ? d + 'd ' : '') + h + 'h ' + m + 'm ' + s + 's remaining';
            if (untilEl) untilEl.innerHTML = '⏱️ <strong>' + timeStr + '</strong><br><span style="font-size:10px; opacity:0.85;">(Until ' + banInfo.until.replace('T', ' ') + ')</span>';
          };
          updateCountdown();
          banTimerInterval = setInterval(updateCountdown, 1000);
        }

        if (toggleBtn) {
          toggleBtn.disabled = true;
          toggleBtn.style.opacity = '0.5';
          toggleBtn.style.cursor = 'not-allowed';
          toggleBtn.textContent = '🚫 Account Suspended';
          toggleBtn.className = 'btn btn-toggle-off';
        }
      } else {
        state.isBanned = false;
        if (banTimerInterval) clearInterval(banTimerInterval);
        banner.style.display = 'none';
        if (typeof updateOnlineButtonLockState === 'function') {
          updateOnlineButtonLockState();
        }
      }
    }
  }

  // ---------- Driver In-App Suspension Appeal Handlers ----------
  window.openDriverAppealModal = function() {
    console.log('Opening driver appeal modal');
    var modal = document.getElementById('rd-appeal-modal');
    if (modal) {
      modal.style.setProperty('display', 'flex', 'important');
      modal.style.visibility = 'visible';
    }
  };

  window.closeDriverAppealModal = function() {
    var modal = document.getElementById('rd-appeal-modal');
    if (modal) {
      modal.style.setProperty('display', 'none', 'important');
    }
  };

  window.submitDriverAppeal = async function() {
    var msgInput = document.getElementById('rd-appeal-message');
    var btn = document.getElementById('rd-submit-appeal-btn');
    var text = (msgInput ? msgInput.value : '').trim();
    if (!text) {
      toast('⚠️ Please write your explanation before submitting.');
      return;
    }
    var riderId = state.riderId || localStorage.getItem('ridelot_rider_id');
    var riderName = document.getElementById('rd-rider-name') ? document.getElementById('rd-rider-name').value : 'Driver';
    var riderPhone = document.getElementById('rd-rider-phone') ? document.getElementById('rd-rider-phone').value : '';

    if (btn) { btn.textContent = '⏳ Sending...'; btn.disabled = true; }

    try {
      // 1. Delete previous appeal
      try { await sbFetch('driver_documents?rider_id=eq.' + riderId + '&doc_type=eq.ban_appeal', { method: 'DELETE' }); } catch(e){}

      // 2. Submit new appeal record
      await sbFetch('driver_documents', {
        method: 'POST',
        body: {
          rider_id: riderId,
          doc_type: 'ban_appeal',
          file_url: 'driver_appeal_msg',
          status: 'pending_review',
          admin_notes: JSON.stringify({
            message: text,
            sent_at: new Date().toISOString(),
            driver_name: riderName,
            driver_phone: riderPhone
          })
        }
      });

      toast('✅ Appeal submitted to Admin! Admin will review shortly.');
      closeDriverAppealModal();
      var openBtn = document.getElementById('rd-open-appeal-btn');
      if (openBtn) {
        openBtn.textContent = '📩 Appeal Under Review';
        openBtn.style.background = '#3b82f6';
      }
    } catch(err) {
      toast('❌ Failed to submit appeal: ' + (err.message || 'Try again'));
    } finally {
      if (btn) { btn.textContent = '📤 Send Appeal'; btn.disabled = false; }
    }
  };

  // ---------- profile setup ----------
  // Early exit: if driver UI elements don't exist on this page, skip entire rider IIFE
  if (!document.getElementById('rd-setup-section')) return;

  // ===== DRIVER PLATFORM SERVICES STATUS SYNC =====
  var DRIVER_PLATFORM_SERVICES = {
    rides: true,
    parcels: true,
    trucks: true,
    bonuses: false,
    commission: false
  };

  function isDriverCommissionEnabled() {
    try {
      var cfg = JSON.parse(localStorage.getItem('rydealot_services_config') || '{}');
      if (typeof cfg.commission === 'boolean') {
        DRIVER_PLATFORM_SERVICES.commission = cfg.commission;
        return cfg.commission;
      }
    } catch (e) {}
    return DRIVER_PLATFORM_SERVICES.commission === true;
  }

  function updateDriverCommissionModeUI() {
    var commEnabled = isDriverCommissionEnabled();
    var commCard = document.getElementById('rd-plan-commission-card');
    var optionsBadge = document.getElementById('rd-plan-options-badge');
    var commTitle = document.getElementById('rd-plan-commission-title');
    var commBtn = document.getElementById('rd-plan-commission-btn');
    var perTrip = 25;
    try {
      var commCfg = JSON.parse(localStorage.getItem('rydealot_comm_config') || '{}');
      if (commCfg && Number(commCfg.perTrip) > 0) perTrip = Number(commCfg.perTrip);
    } catch (e) {}

    if (commCard) commCard.style.display = commEnabled ? 'flex' : 'none';
    if (optionsBadge) optionsBadge.textContent = commEnabled ? 'PASSES + COMMISSION' : '0% COMMISSION • SAAS';
    if (commTitle) commTitle.textContent = '🚗 Per-Ride Commission — ₹' + perTrip + ' / trip';
    if (commBtn) commBtn.textContent = 'Select ₹' + perTrip + '/trip';

    if (!commEnabled && localStorage.getItem('rydealot_driver_active_plan') === 'commission') {
      localStorage.removeItem('rydealot_driver_active_plan');
    }
    if (typeof updateDriverPassTimerUI === 'function') {
      updateDriverPassTimerUI();
    }
  }
  window.updateDriverCommissionModeUI = updateDriverCommissionModeUI;

  async function syncDriverPlatformServices() {
    try {
      var saved = localStorage.getItem('rydealot_services_config');
      if (saved) {
        var parsed = JSON.parse(saved);
        if (typeof parsed.rides === 'boolean') DRIVER_PLATFORM_SERVICES.rides = parsed.rides;
        if (typeof parsed.parcels === 'boolean') DRIVER_PLATFORM_SERVICES.parcels = parsed.parcels;
        if (typeof parsed.trucks === 'boolean') DRIVER_PLATFORM_SERVICES.trucks = parsed.trucks;
        if (typeof parsed.bonuses === 'boolean') DRIVER_PLATFORM_SERVICES.bonuses = parsed.bonuses;
        if (typeof parsed.commission === 'boolean') DRIVER_PLATFORM_SERVICES.commission = parsed.commission;
      }
      var rows = await sbFetch('platform_services?id=eq.default');
      if (rows && rows.length > 0) {
        var r = parsePlatformServiceRow(rows[0]);
        var ridesVal = toServiceBool(r.rides_enabled);
        var parcelsVal = toServiceBool(r.parcels_enabled);
        var trucksVal = toServiceBool(r.trucks_enabled);
        var bonusesVal = toServiceBool(r.bonuses_enabled);
        var commVal = toServiceBool(r.commission_enabled);
        var rzpVal = toServiceBool(r.razorpay_enabled);
        if (typeof ridesVal === 'boolean') DRIVER_PLATFORM_SERVICES.rides = ridesVal;
        if (typeof parcelsVal === 'boolean') DRIVER_PLATFORM_SERVICES.parcels = parcelsVal;
        if (typeof trucksVal === 'boolean') DRIVER_PLATFORM_SERVICES.trucks = trucksVal;
        if (typeof bonusesVal === 'boolean') DRIVER_PLATFORM_SERVICES.bonuses = bonusesVal;
        if (typeof commVal === 'boolean') DRIVER_PLATFORM_SERVICES.commission = commVal;
        var existingCfg = {};
        try { existingCfg = JSON.parse(localStorage.getItem('rydealot_services_config') || '{}') || {}; } catch (e) {}
        var mergedSvc = Object.assign({}, existingCfg, DRIVER_PLATFORM_SERVICES);
        if (typeof rzpVal === 'boolean') mergedSvc.razorpay_enabled = rzpVal;
        localStorage.setItem('rydealot_services_config', JSON.stringify(mergedSvc));
      }
    } catch(e) {}
    applyDriverServiceRestrictionsUI();
  }

  function applyDriverServiceRestrictionsUI() {
    var drvPassengerTab = document.getElementById('rd-tab-passenger');
    var drvPassengerPanel = document.getElementById('rd-passenger-panel');
    var drvSageTab = document.getElementById('rd-tab-sage');
    var drvVtypeSelect = document.getElementById('rd-rider-vtype');
    var drvNotice = document.getElementById('rd-rides-paused-profile-notice');
    if (drvNotice && drvNotice.parentNode) drvNotice.parentNode.removeChild(drvNotice);

    var showRidesForDriver = isWellnessBypassActive() || DRIVER_PLATFORM_SERVICES.rides;

    if (!showRidesForDriver) {
      if (drvPassengerTab) {
        drvPassengerTab.style.display = 'none';
      }
      if (drvPassengerPanel && drvSageTab && currentDispatchMode === 'passenger') {
        if (typeof switchDispatchMode === 'function') {
          switchDispatchMode('sage');
        } else {
          drvSageTab.click();
        }
      }

      if (drvVtypeSelect) {
        var bikeOption = drvVtypeSelect.querySelector('option[value="bike"]');
        var bothOption = drvVtypeSelect.querySelector('option[value="bike_and_sage"]');
        if (bikeOption) {
          bikeOption.disabled = true;
          bikeOption.hidden = true;
        }
        if (bothOption) {
          bothOption.disabled = true;
          bothOption.hidden = true;
        }
        if (drvVtypeSelect.value === 'bike' || drvVtypeSelect.value === 'bike_and_sage') {
          drvVtypeSelect.value = 'sage_only';
          localStorage.setItem('ridelot_rider_vtype', 'sage_only');
        }
      }
    } else {
      if (drvPassengerTab) {
        drvPassengerTab.style.display = '';
        drvPassengerTab.style.opacity = '1';
        drvPassengerTab.title = '';
      }
      if (drvVtypeSelect) {
        var bikeOption = drvVtypeSelect.querySelector('option[value="bike"]');
        var bothOption = drvVtypeSelect.querySelector('option[value="bike_and_sage"]');
        if (bikeOption) {
          bikeOption.disabled = false;
          bikeOption.hidden = false;
          bikeOption.textContent = '🛵 Bike Taxi';
        }
        if (bothOption) {
          bothOption.disabled = false;
          bothOption.hidden = false;
          bothOption.textContent = '🛵📦 Bike Taxi + Sage Parcels';
        }
      }
    }

    if (typeof window.updateDriverIncentivesUI === 'function') {
      window.updateDriverIncentivesUI();
    } else {
      var bonusesCard = document.getElementById('rd-bonuses-card');
      if (bonusesCard) bonusesCard.style.display = DRIVER_PLATFORM_SERVICES.bonuses ? 'block' : 'none';
    }
    updateDriverCommissionModeUI();
  }

  // Trigger sync immediately on load
  syncDriverPlatformServices();

  function updateOnlineButtonLockState() {
    var btn = document.getElementById('rd-toggle-online-btn');
    var helpEl = document.getElementById('rd-location-help');
    var badgeEl = document.getElementById('rd-display-verified-badge');
    if (badgeEl) badgeEl.style.display = state.isKycVerified ? 'inline' : 'none';
    if (!btn) return;

    if (state.isBanned) {
      btn.disabled = true;
      btn.style.opacity = '0.5';
      btn.style.cursor = 'not-allowed';
      btn.textContent = '🚫 Account Suspended';
      btn.className = 'btn btn-toggle-off';
      if (helpEl) helpEl.textContent = 'Account is currently suspended.';
      return;
    }

    if (!state.isKycVerified) {
      var kycInfo = state.kycSummary || { uploadedCount: 0, approvedCount: 0, rejectedCount: 0 };
      btn.disabled = true;
      btn.style.opacity = '0.55';
      btn.style.cursor = 'not-allowed';
      btn.className = 'btn btn-toggle-off';
      if (kycInfo.rejectedCount > 0) {
        btn.textContent = '🔒 Re-upload Rejected Docs to Go Online';
        if (helpEl) helpEl.textContent = 'Fix rejected documents in Driver Documents to unlock Go Online.';
      } else if (kycInfo.uploadedCount >= 4) {
        btn.textContent = '⏳ Awaiting Admin KYC Approval';
        if (helpEl) helpEl.textContent = 'Your 4 KYC documents are under review. Go Online unlocks once approved.';
      } else {
        btn.textContent = '🔒 Complete KYC to Go Online';
        if (helpEl) helpEl.textContent = 'Upload & verify DL, RC, Aadhaar & Live Selfie to go online.';
      }
      return;
    }

    btn.disabled = false;
    btn.style.opacity = '1';
    btn.style.cursor = 'pointer';
    btn.textContent = state.online ? 'Go offline' : 'Go online';
    btn.className = state.online ? 'btn btn-toggle-on' : 'btn btn-toggle-off';
    if (helpEl) helpEl.textContent = 'Going online shares your live location so nearby users can see you.';
  }

  function syncAccountIdentityToDriverSetup() {
    var sess = null;
    try { sess = JSON.parse(localStorage.getItem('rydealot_user_session') || 'null'); } catch(e) {}
    if (!sess) {
      try { sess = JSON.parse(localStorage.getItem('rydealot_session') || 'null'); } catch(e) {}
    }
    if (!sess) {
      try { sess = JSON.parse(localStorage.getItem('rydealot_user') || 'null'); } catch(e) {}
    }
    var nameInput = document.getElementById('rd-rider-name');
    var phoneInput = document.getElementById('rd-rider-phone');
    var nameField = document.getElementById('rd-rider-name-field');
    var phoneField = document.getElementById('rd-rider-phone-field');
    var idCard = document.getElementById('rd-account-identity-card');
    var idNameEl = document.getElementById('rd-account-identity-name');
    var idPhoneEl = document.getElementById('rd-account-identity-phone');

    var acctName = (sess && sess.name && String(sess.name).trim().length >= 2) ? String(sess.name).trim() : '';
    var rawAcctPhone = (sess && sess.phone) ? String(sess.phone).replace(/[\s\-\+\(\)]/g, '').replace(/^91/, '') : '';
    var acctPhone = /^[6-9]\d{9}$/.test(rawAcctPhone) ? rawAcctPhone : '';

    if (acctName && nameInput) {
      nameInput.value = acctName;
      if (nameField) nameField.style.display = 'none';
    } else if (nameField) {
      nameField.style.display = '';
    }

    if (acctPhone && phoneInput) {
      phoneInput.value = acctPhone;
      if (phoneField) phoneField.style.display = 'none';
    } else if (phoneField) {
      phoneField.style.display = '';
    }

    if (idCard) {
      if (acctName || acctPhone) {
        idCard.style.display = 'flex';
        if (idNameEl) idNameEl.textContent = acctName || (nameInput && nameInput.value) || 'Account Holder';
        if (idPhoneEl) {
          idPhoneEl.textContent = acctPhone || '';
          idPhoneEl.style.display = acctPhone ? 'block' : 'none';
        }
      } else {
        idCard.style.display = 'none';
      }
    }
  }

  async function updateDriverRealRatingUI(riderId, profile) {
    var ratingEl = document.getElementById('rd-display-rating');
    if (!ratingEl) return;
    riderId = riderId || state.riderId || localStorage.getItem('ridelot_rider_id');
    if (!riderId) {
      ratingEl.textContent = 'New • 0 trips';
      ratingEl.style.background = '#f1f5f9';
      ratingEl.style.color = '#475569';
      return;
    }

    var completedCount = 0;
    var ratingSum = 0;
    var ratingCount = 0;

    try {
      var rides = await sbFetch('bookings?rider_id=eq.' + encodeURIComponent(riderId) + '&status=eq.completed');
      if (Array.isArray(rides)) {
        completedCount += rides.length;
        rides.forEach(function(r) {
          var rv = parseFloat(r.rating);
          if (!isNaN(rv) && rv > 0 && rv <= 5) {
            ratingSum += rv;
            ratingCount++;
          }
        });
      }
    } catch(e) {}

    try {
      var parcels = await sbFetch('sage_parcels?driver_id=eq.' + encodeURIComponent(riderId) + '&status=eq.delivered');
      if (Array.isArray(parcels)) {
        completedCount += parcels.length;
        parcels.forEach(function(p) {
          var pv = parseFloat(p.rating);
          if (!isNaN(pv) && pv > 0 && pv <= 5) {
            ratingSum += pv;
            ratingCount++;
          }
        });
      }
    } catch(e) {}

    if (completedCount === 0 && profile && Number(profile.total_trips) > 0) {
      completedCount = Number(profile.total_trips);
    }

    if (completedCount === 0) {
      ratingEl.textContent = 'New • 0 trips';
      ratingEl.style.background = '#f1f5f9';
      ratingEl.style.color = '#475569';
    } else if (ratingCount > 0) {
      var avg = (ratingSum / ratingCount).toFixed(1);
      ratingEl.textContent = '★ ' + avg + ' (' + completedCount + (completedCount === 1 ? ' trip)' : ' trips)');
      ratingEl.style.background = '#fef3c7';
      ratingEl.style.color = '#b45309';
    } else {
      ratingEl.textContent = '★ — (' + completedCount + (completedCount === 1 ? ' trip)' : ' trips)');
      ratingEl.style.background = '#f1f5f9';
      ratingEl.style.color = '#475569';
    }
  }

  function parseKycBundleJson(rawStr) {
    if (typeof rawStr !== 'string' || !rawStr.trim().startsWith('{')) return null;
    try {
      var parsed = JSON.parse(rawStr);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch (e) {}
    return null;
  }

  function applyBundleFieldsToDocsMap(targetMap, bundleObj, fallbackUpdatedAt) {
    if (!targetMap || !bundleObj) return;
    ['driving_license', 'vehicle_rc', 'aadhaar', 'selfie'].forEach(function(k) {
      var item = bundleObj[k];
      if (item && item.url) {
        targetMap[k] = {
          url: item.url,
          status: item.status || 'pending',
          notes: item.notes || null,
          type: item.type || null,
          hasFaceVector: !!item.hasFaceVector,
          updated_at: item.updated_at || fallbackUpdatedAt || new Date().toISOString()
        };
      }
    });
  }

  /** Persists all uploaded KYC docs into 1 deterministic D1 kyc_bundle row (0 DELETEs, 1 write total). */
  async function saveDriverKycBundle(targetRiderId, partialUpdates) {
    if (!targetRiderId) return null;
    var allDocs = {};
    try { allDocs = JSON.parse(localStorage.getItem('rydealot_driver_docs') || '{}'); } catch (e) { allDocs = {}; }
    if (!allDocs[targetRiderId]) allDocs[targetRiderId] = {};

    var nowIso = new Date().toISOString();
    Object.keys(partialUpdates || {}).forEach(function(k) {
      var upd = partialUpdates[k];
      if (upd && upd.url) {
        allDocs[targetRiderId][k] = Object.assign({}, allDocs[targetRiderId][k] || {}, upd, { updated_at: nowIso });
      }
    });

    try { localStorage.setItem('rydealot_driver_docs', JSON.stringify(allDocs)); } catch (quotaErr) {
      console.warn('Local storage cache note:', quotaErr);
    }

    var driverDocs = allDocs[targetRiderId];
    var bundlePayload = {};
    var statuses = [];
    ['driving_license', 'vehicle_rc', 'aadhaar', 'selfie'].forEach(function(k) {
      if (driverDocs[k] && driverDocs[k].url) {
        bundlePayload[k] = {
          url: driverDocs[k].url,
          status: driverDocs[k].status || 'pending',
          notes: driverDocs[k].notes || null,
          type: driverDocs[k].type || null,
          hasFaceVector: !!driverDocs[k].hasFaceVector,
          updated_at: driverDocs[k].updated_at || nowIso
        };
        statuses.push(bundlePayload[k].status);
      }
    });

    var aggregateStatus = 'pending';
    if (statuses.indexOf('rejected') !== -1) aggregateStatus = 'rejected';
    else if (statuses.length === 4 && statuses.every(function(s) { return s === 'approved'; })) aggregateStatus = 'approved';

    await sbFetch('driver_documents', {
      method: 'POST',
      body: {
        id: targetRiderId + '_kyc_bundle',
        rider_id: targetRiderId,
        doc_type: 'kyc_bundle',
        file_url: JSON.stringify(bundlePayload),
        status: aggregateStatus
      }
    });

    return driverDocs;
  }
  window.saveDriverKycBundle = saveDriverKycBundle;

  async function updateDriverVerificationStatusUI(riderId, skipCloud) {
    riderId = riderId || state.riderId || localStorage.getItem('ridelot_rider_id');
    if (!riderId) return;
    
    var allDocs = JSON.parse(localStorage.getItem('rydealot_driver_docs') || '{}');
    var myDocs = allDocs[riderId] || {};

    // Cloud sync check (merges legacy individual rows + 1-row kyc_bundle)
    if (!skipCloud) {
      try {
        var cloudDocs = await sbFetch('driver_documents?rider_id=eq.' + riderId);
        if (cloudDocs && cloudDocs.length) {
          if (!allDocs[riderId]) allDocs[riderId] = {};
          cloudDocs.forEach(function(cd) {
            if (cd.doc_type === 'kyc_bundle' && cd.file_url) {
              var bundleObj = parseKycBundleJson(cd.file_url);
              applyBundleFieldsToDocsMap(allDocs[riderId], bundleObj, cd.updated_at);
            } else if (cd.doc_type && cd.file_url) {
              allDocs[riderId][cd.doc_type] = {
                url: cd.file_url,
                status: cd.status || 'pending',
                notes: cd.admin_notes || null,
                updated_at: cd.updated_at
              };
            }
          });
          localStorage.setItem('rydealot_driver_docs', JSON.stringify(allDocs));
          myDocs = allDocs[riderId];
        }
      } catch(e){}
    }
    
    var docKeys = ['dl', 'rc', 'aadhaar', 'selfie'];
    var fullKeys = { dl: 'driving_license', rc: 'vehicle_rc', aadhaar: 'aadhaar', selfie: 'selfie' };
    var docNames = { dl: 'Driving License', rc: 'Vehicle RC', aadhaar: 'Aadhaar Card', selfie: 'Selfie Photo' };
    var uploadedCount = 0;
    var approvedCount = 0;
    var rejectedCount = 0;
    var rejectedDetails = [];

    docKeys.forEach(function(k) {
      var fullK = fullKeys[k];
      var doc = myDocs[fullK];
      var statusEl = document.getElementById('rd-doc-' + k + '-status');
      var name = docNames[k];
      var viewBtn = document.getElementById('rd-doc-' + k + '-view-btn');

      if (doc && doc.url && doc.url.length > 10) {
        if (k === 'selfie') {
          var prevImg = document.getElementById('rd-kyc-preview-img');
          var prevIcon = document.getElementById('rd-kyc-preview-icon');
          if (prevImg) { prevImg.src = doc.url; prevImg.style.display = 'block'; }
          if (prevIcon) prevIcon.style.display = 'none';
        } else {
          var docImg = document.getElementById('rd-doc-' + k + '-preview-img');
          var docIcon = document.getElementById('rd-doc-' + k + '-preview-icon');
          if (docImg) { docImg.src = doc.url; docImg.style.display = 'block'; }
          if (docIcon) docIcon.style.display = 'none';
        }
        if (viewBtn) {
          viewBtn.style.display = 'inline-flex';
          viewBtn.onclick = function() {
            if (typeof window.openDriverDocPreview === 'function') {
              window.openDriverDocPreview(doc.url, name);
            }
          };
        }
      }

      if (statusEl) {
        if (doc && doc.url) {
          uploadedCount++;
          if (doc.status === 'approved') {
            approvedCount++;
            statusEl.innerHTML = '<span style="color:#16a34a; font-weight:800;">✅ Verified &amp; Approved</span>';
          } else if (doc.status === 'rejected') {
            rejectedCount++;
            rejectedDetails.push(name);
            var reuploadMsg = (k === 'selfie') ? 'Tap "Take Live Selfie" above to re-take.' : 'Tap "Choose Photo" above to upload a clear copy.';
            statusEl.innerHTML = '<div style="background:#fef2f2; border:1px solid #f87171; border-radius:6px; padding:6px 10px; margin-top:4px;">' +
              '<span style="color:#b91c1c; font-weight:800; font-size:12px;">❌ Rejected by Admin</span>' +
              (doc.notes ? ('<div style="color:#7f1d1d; font-size:11.5px; margin-top:2px;"><strong>Admin note:</strong> ' + doc.notes + '</div>') : '') +
              '<div style="color:#991b1b; font-size:10.5px; margin-top:2px; font-weight:600;">' + reuploadMsg + '</div>' +
            '</div>';
          } else {
            statusEl.innerHTML = '<span style="color:#d97706; font-weight:700;">⏳ Uploaded (Pending Admin Review)</span>';
          }
        } else {
          statusEl.innerHTML = '<span style="color:var(--amber); font-weight:700;">⏳ ' + (k === 'selfie' ? 'KYC Selfie pending' : 'Upload pending') + '</span>';
        }
      }
    });

    var verifDisplay = document.getElementById('rd-display-verification');
    if (verifDisplay) {
      if (approvedCount === 4) {
        verifDisplay.textContent = '✅ Verified Partner';
        verifDisplay.style.color = '#16a34a';
      } else if (rejectedCount > 0) {
        verifDisplay.textContent = '❌ Action Required (' + rejectedCount + ' Rejected)';
        verifDisplay.style.color = '#dc2626';
      } else if (approvedCount > 0) {
        verifDisplay.textContent = '⏳ ' + approvedCount + '/4 Approved (In Review)';
        verifDisplay.style.color = '#d97706';
      } else if (uploadedCount > 0) {
        verifDisplay.textContent = '⏳ Submitted (Pending Review)';
        verifDisplay.style.color = '#d97706';
      } else {
        verifDisplay.textContent = '⚠️ Not Uploaded';
        verifDisplay.style.color = '#dc2626';
      }
    }

    var banner = document.getElementById('rd-verification-status-banner');
    var iconEl = document.getElementById('rd-verif-icon');
    var titleEl = document.getElementById('rd-verif-title');
    var subEl = document.getElementById('rd-verif-subtitle');

    if (banner && iconEl && titleEl && subEl) {
      if (approvedCount === 4) {
        banner.style.background = 'linear-gradient(135deg, #f0fdf4, #dcfce7)';
        banner.style.border = '1.5px solid #16a34a';
        iconEl.textContent = '✅';
        titleEl.textContent = 'Verified Driver Partner';
        titleEl.style.color = '#15803d';
        subEl.textContent = 'All documents verified by Admin. You are ready to accept rides!';
        subEl.style.color = '#166534';
      } else if (rejectedCount > 0) {
        banner.style.background = 'linear-gradient(135deg, #fef2f2, #fee2e2)';
        banner.style.border = '1.5px solid #ef4444';
        iconEl.textContent = '❌';
        titleEl.textContent = 'Action Required (' + rejectedCount + ' Document' + (rejectedCount > 1 ? 's' : '') + ' Rejected)';
        titleEl.style.color = '#991b1b';
        subEl.textContent = rejectedDetails.join(' • ') + '. Tap below to re-upload clear photos.';
        subEl.style.color = '#b91c1c';
      } else if (approvedCount > 0) {
        banner.style.background = 'linear-gradient(135deg, #fffbeb, #fef3c7)';
        banner.style.border = '1.5px solid #f59e0b';
        iconEl.textContent = '⏳';
        titleEl.textContent = 'Verification in Progress (' + approvedCount + '/4 Approved)';
        titleEl.style.color = '#92400e';
        subEl.textContent = approvedCount + ' of 4 documents approved! Admin is reviewing the remaining documents.';
        subEl.style.color = '#b45309';
      } else if (uploadedCount > 0) {
        banner.style.background = 'linear-gradient(135deg, #fffbeb, #fef3c7)';
        banner.style.border = '1.5px solid #f59e0b';
        iconEl.textContent = '⏳';
        titleEl.textContent = 'Verification in Progress (' + uploadedCount + '/4 Docs Submitted)';
        titleEl.style.color = '#92400e';
        subEl.textContent = 'Admin will verify your documents shortly. Tap below to view or update.';
        subEl.style.color = '#b45309';
      } else {
        banner.style.background = 'linear-gradient(135deg, #fef2f2, #fee2e2)';
        banner.style.border = '1.5px solid #ef4444';
        iconEl.textContent = '⚠️';
        titleEl.textContent = 'Documents Not Uploaded';
        titleEl.style.color = '#991b1b';
        subEl.textContent = 'Please upload your DL, RC, Aadhaar & Selfie for verification.';
        subEl.style.color = '#b91c1c';
      }
    }

    state.isKycVerified = (approvedCount === 4);
    state.kycSummary = { uploadedCount: uploadedCount, approvedCount: approvedCount, rejectedCount: rejectedCount };
    updateOnlineButtonLockState();
  }

  function loadProfileFromCache(){
    var name = localStorage.getItem('ridelot_rider_name');
    var vtype = localStorage.getItem('ridelot_rider_vtype');
    var vlabel = localStorage.getItem('ridelot_rider_vlabel');
    var plate = localStorage.getItem('ridelot_rider_plate');
    var phone = localStorage.getItem('ridelot_rider_phone');
    if (!isWellnessBypassActive() && !DRIVER_PLATFORM_SERVICES.rides && (vtype === 'bike' || vtype === 'bike_and_sage')) {
      vtype = 'sage_only';
      localStorage.setItem('ridelot_rider_vtype', 'sage_only');
    }
    if (name) document.getElementById('rd-rider-name').value = name;
    if (vtype) document.getElementById('rd-rider-vtype').value = vtype;
    if (vlabel) document.getElementById('rd-rider-vlabel').value = vlabel;
    if (plate) document.getElementById('rd-rider-plate').value = plate;
    if (phone) document.getElementById('rd-rider-phone').value = phone;
    syncAccountIdentityToDriverSetup();
    updateDriverVerificationStatusUI();
    checkDriverBanStatus();
    applyDriverServiceRestrictionsUI();
  }

  function loadProfileIntoForm(profile){
    var rawLabel = profile.vehicle_label || '';
    var detectedVtype = profile.vehicle_type || 'bike';
    if (rawLabel.includes('[SAGE_ONLY]')) detectedVtype = 'sage_only';
    else if (rawLabel.includes('[BIKE_AND_SAGE]')) detectedVtype = 'bike_and_sage';
    else if (rawLabel.includes('[BIKE_ONLY]')) detectedVtype = 'bike';
    else if (localStorage.getItem('ridelot_rider_vtype')) detectedVtype = localStorage.getItem('ridelot_rider_vtype');

    if (!isWellnessBypassActive() && !DRIVER_PLATFORM_SERVICES.rides && (detectedVtype === 'bike' || detectedVtype === 'bike_and_sage')) {
      detectedVtype = 'sage_only';
      localStorage.setItem('ridelot_rider_vtype', 'sage_only');
    }

    var cleanLabel = rawLabel.replace(/\s*\[(BIKE_AND_SAGE|SAGE_ONLY|BIKE_ONLY)\]/ig, '').trim();

    document.getElementById('rd-rider-name').value = profile.name || '';
    document.getElementById('rd-rider-vtype').value = detectedVtype;
    document.getElementById('rd-rider-vlabel').value = cleanLabel;
    document.getElementById('rd-rider-plate').value = profile.plate || '';
    document.getElementById('rd-rider-phone').value = profile.phone || '';
    syncAccountIdentityToDriverSetup();
    updateDriverVerificationStatusUI(profile.id);
    checkDriverBanStatus(profile);
    applyDriverServiceRestrictionsUI();
  }

  async function checkDriverBroadcast() {
    var banner = document.getElementById('rd-broadcast-banner');
    var textEl = document.getElementById('rd-broadcast-text');
    if (!banner || !textEl) return;
    try {
      var rows = await sbFetch('driver_documents?doc_type=eq.admin_broadcast&status=eq.active&order=created_at.desc&limit=1');
      if (rows && rows.length > 0) {
        var b = rows[0];
        textEl.textContent = b.admin_notes || b.file_url || 'Alert from Rydealot Operations';
        banner.style.display = 'block';
      } else {
        banner.style.display = 'none';
      }
    } catch(e){}
  }

  var verifPollTimer = null;
  function startVerifPolling(riderId) {
    if (verifPollTimer) clearInterval(verifPollTimer);
    if (state.isKycVerified) return;
    verifPollTimer = setInterval(async function() {
      if (state.isKycVerified) {
        clearInterval(verifPollTimer);
        verifPollTimer = null;
        return;
      }
      var id = state.riderId || riderId || localStorage.getItem('ridelot_rider_id');
      if (id) {
        await updateDriverVerificationStatusUI(id);
      }
    }, 20000);
  }

  function showMain(profile){
    var setupS = document.getElementById('rd-setup-section');
    var docsS = document.getElementById('rd-docs-section');
    if (setupS) setupS.style.display = 'none';
    if (docsS) docsS.style.display = 'none';
    document.getElementById('rd-main-section').style.display = 'block';
    
    var nameEl = document.getElementById('rd-display-name');
    if (nameEl) nameEl.textContent = profile.name || 'Driver';

    var rawLabel = profile.vehicle_label || '';
    var vt = profile.vehicle_type || 'bike';
    if (rawLabel.includes('[SAGE_ONLY]')) vt = 'sage_only';
    else if (rawLabel.includes('[BIKE_AND_SAGE]')) vt = 'bike_and_sage';
    else if (rawLabel.includes('[BIKE_ONLY]')) vt = 'bike';
    else if (localStorage.getItem('ridelot_rider_vtype')) vt = localStorage.getItem('ridelot_rider_vtype');

    var cleanLabel = rawLabel.replace(/\s*\[(BIKE_AND_SAGE|SAGE_ONLY|BIKE_ONLY)\]/ig, '').trim();
    var vtLabel = vt === 'sage_only' ? 'Sage Parcels Only' : (vt === 'bike_and_sage' ? 'Bike Taxi + Parcels' : (vt === 'bike' ? 'Bike Taxi' : vt));

    var vEl = document.getElementById('rd-display-vehicle');
    if (vEl) vEl.textContent = (cleanLabel || 'Vehicle') + ' (' + vtLabel + ')';

    var plateEl = document.getElementById('rd-display-plate');
    if (plateEl) plateEl.textContent = profile.plate || localStorage.getItem('ridelot_rider_plate') || 'TS -- -- ----';

    var vIconEl = document.getElementById('rd-display-vtype-icon');
    if (vIconEl) {
      vIconEl.textContent = (vt === 'sage_only') ? '📦' : ((vt === 'bike' || vt === 'bike_and_sage') ? '🏍️' : (vt === 'auto' ? '🛺' : (vt === 'auto_share' ? '👥' : '🚗')));
    }

    // If driver is parcels-only, default dashboard to Sage panel
    if (vt === 'sage_only') {
      setTimeout(function() { switchDispatchMode('sage'); }, 100);
    }

    // Driver Avatar Selfie rendering
    var avatarImg = document.getElementById('rd-profile-avatar-img');
    var avatarInitials = document.getElementById('rd-profile-avatar-initials');
    var allDocs = JSON.parse(localStorage.getItem('rydealot_driver_docs') || '{}');
    var myDocs = (profile && profile.id) ? (allDocs[profile.id] || {}) : {};
    var selfieUrl = myDocs.selfie ? myDocs.selfie.url : localStorage.getItem('rydealot_driver_live_face');

    if (avatarImg && avatarInitials) {
      if (selfieUrl && selfieUrl.length > 50) {
        avatarImg.src = selfieUrl;
        avatarImg.style.display = 'block';
        avatarInitials.style.display = 'none';
      } else {
        avatarImg.style.display = 'none';
        avatarInitials.style.display = 'block';
        avatarInitials.textContent = (profile.name || 'D').substring(0, 2).toUpperCase();
      }
    }

    setPill(profile.status || 'offline');
    updateDriverVerificationStatusUI(profile.id);
    updateDriverRealRatingUI(profile.id, profile);
    checkDriverBanStatus(profile);
    checkDriverBroadcast();
    startVerifPolling(profile.id);
    if (typeof window.updateDriverIncentivesUI === 'function') window.updateDriverIncentivesUI();

    // Accidental reload recovery (only if KYC verified and not banned)
    var wasOnline = localStorage.getItem('rydealot_driver_online_state') === 'true';
    var lastOnlineTime = parseInt(localStorage.getItem('rydealot_driver_last_online_time') || '0', 10);
    var isWithinWindow = (Date.now() - lastOnlineTime) < (10 * 60 * 1000); // 10 mins

    if (wasOnline && isWithinWindow && !state.isBanned && state.isKycVerified) {
      restoreDriverOnlineSilent();
    }
  }

  async function restoreDriverOnlineSilent() {
    var toggleBtn = document.getElementById('rd-toggle-online-btn');
    var ok = startSharingLocation();
    if (!ok) return;

    try {
      state.online = true;
      localStorage.setItem('rydealot_driver_online_state', 'true');
      localStorage.setItem('rydealot_driver_last_online_time', Date.now().toString());
      recordDriverActivity();
      if (toggleBtn) {
        toggleBtn.textContent = 'Go offline';
        toggleBtn.className = 'btn btn-toggle-on';
      }
      setPill('available');
      startPollingBookings();
      startHeartbeat();
      await sbFetch('riders?id=eq.' + state.riderId, { method:'PATCH', body:{ status: 'available', updated_at: new Date().toISOString() } });
    } catch(e) {
      console.warn('Silent driver online restore error:', e);
    }
  }

  // Helper to read file as base64 with downscaling
  function readFileAsBase64(file) {
    return new Promise(function(resolve, reject) {
      if (!file) return resolve(null);
      var reader = new FileReader();
      reader.onload = function(e) {
        var img = new Image();
        img.onload = function() {
          var canvas = document.createElement('canvas');
          var maxDim = 720;
          var w = img.width, h = img.height;
          if (w > maxDim || h > maxDim) {
            if (w > h) { h = Math.round(h * maxDim / w); w = maxDim; }
            else { w = Math.round(w * maxDim / h); h = maxDim; }
          }
          canvas.width = w;
          canvas.height = h;
          var ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL('image/jpeg', 0.75));
        };
        img.onerror = function() { resolve(e.target.result); };
        img.src = e.target.result;
      };
      reader.onerror = function() { resolve(null); };
      reader.readAsDataURL(file);
    });
  }

  // ==================== CLOUDINARY UPLOAD ENGINE ====================
  var CLOUDINARY_CLOUD_NAME = 'tozbcn77';
  var CLOUDINARY_UPLOAD_PRESET = 'rydealot_upload';

  // Allowed MIME types for legal driver documents (DL, RC, Aadhaar, Selfie)
  var ALLOWED_DOC_MIMES = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
  var MAX_DOC_BYTES = 12 * 1024 * 1024; // 12 MB max raw input

  // Client-side image sanitizer & compression engine
  // Downscales phone camera photos (8MB+) and base64 captures to max 1024px & 72% JPEG (~80-180KB)
  async function compressAndValidateImage(fileOrDataUrl, maxDim, quality) {
    maxDim = maxDim || 1024;
    quality = quality || 0.72;

    if (!fileOrDataUrl) return null;

    // Already a remote hosted HTTPS URL
    if (typeof fileOrDataUrl === 'string' && fileOrDataUrl.startsWith('https://')) {
      return fileOrDataUrl;
    }

    // Base64 Data URL validation + canvas compression
    if (typeof fileOrDataUrl === 'string' && fileOrDataUrl.startsWith('data:')) {
      var isAllowedData = ALLOWED_DOC_MIMES.some(function(m) {
        return fileOrDataUrl.startsWith('data:' + m + ';');
      });
      if (!isAllowedData && !fileOrDataUrl.startsWith('data:image/')) {
        throw new Error('Unsupported image encoding. Only JPG, PNG, and WebP are allowed.');
      }
      return new Promise(function(resolve) {
        var img = new Image();
        img.onload = function() {
          try {
            var width = img.width;
            var height = img.height;
            if (width > maxDim || height > maxDim) {
              if (width > height) {
                height = Math.round((height * maxDim) / width);
                width = maxDim;
              } else {
                width = Math.round((width * maxDim) / height);
                height = maxDim;
              }
            }
            var canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            canvas.getContext('2d').drawImage(img, 0, 0, width, height);
            canvas.toBlob(function(blob) {
              if (blob && blob.size < fileOrDataUrl.length * 0.75) resolve(blob);
              else resolve(canvas.toDataURL('image/jpeg', quality));
            }, 'image/jpeg', quality);
          } catch (e) {
            resolve(fileOrDataUrl);
          }
        };
        img.onerror = function() { resolve(fileOrDataUrl); };
        img.src = fileOrDataUrl;
      });
    }

    // File or Blob validation
    if (fileOrDataUrl instanceof File || fileOrDataUrl instanceof Blob) {
      if (fileOrDataUrl.size > MAX_DOC_BYTES) {
        throw new Error('File exceeds 12MB limit (' + (fileOrDataUrl.size / (1024*1024)).toFixed(1) + 'MB). Please choose a smaller photo.');
      }
      if (fileOrDataUrl.type && !ALLOWED_DOC_MIMES.includes(fileOrDataUrl.type.toLowerCase())) {
        throw new Error('Invalid file format (' + fileOrDataUrl.type + '). Only JPG, PNG, and WebP images are permitted for KYC documents.');
      }

      // Perform canvas compression
      return new Promise(function(resolve, reject) {
        var reader = new FileReader();
        reader.onload = function(e) {
          var img = new Image();
          img.onload = function() {
            try {
              var width = img.width;
              var height = img.height;

              if (width > maxDim || height > maxDim) {
                if (width > height) {
                  height = Math.round((height * maxDim) / width);
                  width = maxDim;
                } else {
                  width = Math.round((width * maxDim) / height);
                  height = maxDim;
                }
              }

              var canvas = document.createElement('canvas');
              canvas.width = width;
              canvas.height = height;
              var ctx = canvas.getContext('2d');
              ctx.drawImage(img, 0, 0, width, height);

              canvas.toBlob(function(blob) {
                if (blob) resolve(blob);
                else resolve(fileOrDataUrl);
              }, 'image/jpeg', quality);
            } catch(compErr) {
              console.warn('Canvas downscaling note:', compErr);
              resolve(fileOrDataUrl);
            }
          };
          img.onerror = function() {
            reject(new Error('Corrupt or unreadable image file.'));
          };
          img.src = e.target.result;
        };
        reader.onerror = function(err) { reject(err); };
        reader.readAsDataURL(fileOrDataUrl);
      });
    }

    return null;
  }

  // Upload an image (File, Blob, or base64 Data URL) to Cloudinary securely
  async function uploadToCloudinary(fileOrDataUrl, folder) {
    if (!fileOrDataUrl) return null;
    try {
      var sanitizedPayload = await compressAndValidateImage(fileOrDataUrl);
      if (!sanitizedPayload) return null;

      if (typeof sanitizedPayload === 'string' && sanitizedPayload.startsWith('https://')) {
        return sanitizedPayload;
      }

      // 1. Optional zero-egress Cloudflare R2 upload route (active once R2_* env vars are configured)
      if (typeof window !== 'undefined' && window.location && /^https?:$/.test(window.location.protocol)) {
        try {
          var dataUrlForR2 = typeof sanitizedPayload === 'string'
            ? sanitizedPayload
            : await readFileAsBase64(sanitizedPayload);
          if (dataUrlForR2 && dataUrlForR2.startsWith('data:image/')) {
            var r2Res = await fetch('/api/uploads/r2', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ dataUrl: dataUrlForR2, folder: folder || 'rydealot/uploads' })
            });
            if (r2Res.ok) {
              var r2Json = await r2Res.json().catch(function() { return {}; });
              if (r2Json && r2Json.url) return r2Json.url;
            }
          }
        } catch (r2Err) {
          // R2 optional endpoint unavailable or unconfigured — fall through to Cloudinary
        }
      }

      var formData = new FormData();
      if (typeof sanitizedPayload === 'string') {
        formData.append('file', sanitizedPayload);
      } else if (sanitizedPayload instanceof Blob) {
        formData.append('file', sanitizedPayload, 'doc_' + Date.now() + '.jpg');
      }

      formData.append('upload_preset', CLOUDINARY_UPLOAD_PRESET);
      if (folder) formData.append('folder', folder);

      var res = await fetch('https://api.cloudinary.com/v1_1/' + CLOUDINARY_CLOUD_NAME + '/image/upload', {
        method: 'POST',
        body: formData
      });

      if (!res.ok) {
        var errBody = await res.json().catch(function() { return {}; });
        throw new Error((errBody.error && errBody.error.message) || 'Cloudinary upload failed (' + res.status + ')');
      }
      var json = await res.json();
      return json.secure_url || json.url;
    } catch(err) {
      console.warn('Cloudinary upload note (fallback to local base64):', err.message || err);
      // Fallback gracefully so driver is never blocked even if network or quota issue arises
      if (typeof fileOrDataUrl === 'string' && fileOrDataUrl.startsWith('data:')) {
        return fileOrDataUrl;
      }
      return await readFileAsBase64(fileOrDataUrl);
    }
  }
  window.uploadToCloudinary = uploadToCloudinary;

  // In-app document image lightbox viewer (supports Cloudinary URLs & local base64 previews)
  window.openDriverDocPreview = function(imgSrc, titleText) {
    var modal = document.getElementById('rd-doc-lightbox-modal');
    var imgEl = document.getElementById('rd-doc-lightbox-img');
    var titleEl = document.getElementById('rd-doc-lightbox-title');
    if (!modal || !imgEl || !imgSrc) return;
    imgEl.src = imgSrc;
    if (titleEl) titleEl.textContent = titleText || 'Document Preview';
    modal.style.display = 'flex';
  };
  var docLightboxCloseBtn = document.getElementById('rd-doc-lightbox-close-btn');
  var docLightboxModal = document.getElementById('rd-doc-lightbox-modal');
  if (docLightboxCloseBtn && docLightboxModal) {
    docLightboxCloseBtn.addEventListener('click', function() {
      docLightboxModal.style.display = 'none';
    });
    docLightboxModal.addEventListener('click', function(e) {
      if (e.target === docLightboxModal) docLightboxModal.style.display = 'none';
    });
  }

  // Visual status & live thumbnail previews on file selection (DL, RC, Aadhaar)
  var docLabelsMap = { dl: 'Driving License (DL)', rc: 'Vehicle Registration (RC)', aadhaar: 'Aadhaar Card' };
  ['dl', 'rc', 'aadhaar'].forEach(function(type) {
    var input = document.getElementById('rd-doc-' + type);
    var status = document.getElementById('rd-doc-' + type + '-status');
    var prevImg = document.getElementById('rd-doc-' + type + '-preview-img');
    var prevIcon = document.getElementById('rd-doc-' + type + '-preview-icon');
    var viewBtn = document.getElementById('rd-doc-' + type + '-view-btn');
    if (input && status) {
      input.addEventListener('change', function() {
        if (input.files && input.files[0]) {
          var f = input.files[0];
          if (f.type && !ALLOWED_DOC_MIMES.includes(f.type.toLowerCase())) {
            status.textContent = '❌ Invalid format: Only JPG, PNG, and WebP photos allowed';
            status.style.color = 'var(--red)';
            input.value = '';
            toast('Only JPG, PNG, and WebP images are permitted');
            return;
          }
          if (f.size > MAX_DOC_BYTES) {
            status.textContent = '❌ File too large: Max 12MB allowed';
            status.style.color = 'var(--red)';
            input.value = '';
            toast('File too large (max 12MB)');
            return;
          }
          var mbSize = (f.size / (1024*1024)).toFixed(1);
          status.textContent = '✅ Ready to save: ' + f.name + ' (' + mbSize + ' MB)';
          status.style.color = 'var(--green)';
          try {
            var reader = new FileReader();
            reader.onload = function(ev) {
              var dataUrl = ev.target && ev.target.result;
              if (dataUrl) {
                if (prevImg) { prevImg.src = dataUrl; prevImg.style.display = 'block'; }
                if (prevIcon) prevIcon.style.display = 'none';
                if (viewBtn) {
                  viewBtn.style.display = 'inline-flex';
                  viewBtn.onclick = function() { window.openDriverDocPreview(dataUrl, docLabelsMap[type]); };
                }
              }
            };
            reader.readAsDataURL(f);
          } catch (rErr) {}
        }
      });
    }
  });

  // Helper to upload & persist any newly chosen documents for targetRiderId
  async function uploadAndSaveDriverDocuments(targetRiderId, btnEl) {
    var dlInput = document.getElementById('rd-doc-dl');
    var rcInput = document.getElementById('rd-doc-rc');
    var aadhaarInput = document.getElementById('rd-doc-aadhaar');
    var selfieFileEl = document.getElementById('rd-doc-selfie') || document.getElementById('rd-doc-selfie-fallback');
    var selfieDataEl = document.getElementById('rd-doc-selfie-data');

    var dlFile = dlInput && dlInput.files ? dlInput.files[0] : null;
    var rcFile = rcInput && rcInput.files ? rcInput.files[0] : null;
    var aadhaarFile = aadhaarInput && aadhaarInput.files ? aadhaarInput.files[0] : null;
    var selfieFile = selfieFileEl && selfieFileEl.files ? selfieFileEl.files[0] : null;
    var selfieData = selfieDataEl ? selfieDataEl.value : null;

    var docsToSave = {};
    var hasDocsToUpload = !!(dlFile || rcFile || aadhaarFile || selfieFile || selfieData);
    if (!hasDocsToUpload) return 0;

    if (btnEl) btnEl.textContent = '🔒 Uploading documents...';

    if (dlFile) docsToSave.driving_license = await uploadToCloudinary(dlFile, 'rydealot/drivers/dl');
    if (rcFile) docsToSave.vehicle_rc = await uploadToCloudinary(rcFile, 'rydealot/drivers/rc');
    if (aadhaarFile) docsToSave.aadhaar = await uploadToCloudinary(aadhaarFile, 'rydealot/drivers/aadhaar');
    if (selfieData) {
      docsToSave.selfie = await uploadToCloudinary(selfieData, 'rydealot/drivers/selfies');
    } else if (selfieFile) {
      docsToSave.selfie = await uploadToCloudinary(selfieFile, 'rydealot/drivers/selfies');
    }

    var savedCount = Object.keys(docsToSave).length;
    if (savedCount > 0 && targetRiderId) {
      var partialUpdates = {};
      Object.keys(docsToSave).forEach(function(k) {
        if (docsToSave[k]) {
          partialUpdates[k] = {
            url: docsToSave[k],
            status: 'pending',
            notes: null
          };
        }
      });

      try {
        await saveDriverKycBundle(targetRiderId, partialUpdates);
      } catch(docErr) {
        console.error('Document bundle sync note:', docErr);
      }

      if (dlInput) dlInput.value = '';
      if (rcInput) rcInput.value = '';
      if (aadhaarInput) aadhaarInput.value = '';
      if (selfieDataEl) selfieDataEl.value = '';
      await updateDriverVerificationStatusUI(targetRiderId, true);
    }
    return savedCount;
  }

  // ===================== 3D MULTI-POSE LIVE KYC LIVENESS REGISTRATION =====================
  // Logic is modularized in dedicated driver-kyc.js for clean separation and reliability

  document.getElementById('rd-save-profile-btn').addEventListener('click', async function(){
    var name = document.getElementById('rd-rider-name').value.trim();
    var vtype = document.getElementById('rd-rider-vtype').value;
    if (!isWellnessBypassActive() && !DRIVER_PLATFORM_SERVICES.rides && (vtype === 'bike' || vtype === 'bike_and_sage')) {
      vtype = 'sage_only';
      document.getElementById('rd-rider-vtype').value = 'sage_only';
      localStorage.setItem('ridelot_rider_vtype', 'sage_only');
    }
    var vlabel = document.getElementById('rd-rider-vlabel').value.trim();
    var plate = document.getElementById('rd-rider-plate').value.trim().toUpperCase();
    var rawPhone = document.getElementById('rd-rider-phone').value.trim();

    if(!name || name.length < 2){
      toast('Please enter your full name');
      return;
    }
    if(!vlabel || vlabel.length < 2){
      toast('Please enter your vehicle model');
      return;
    }

    var cleanPlate = plate.replace(/[^A-Z0-9]/ig, '');
    if (cleanPlate.length < 6 || cleanPlate.length > 13) {
      toast('Please enter a valid vehicle plate number');
      return;
    }

    var cleanPhone = rawPhone.replace(/[\s\-\+\(\)]/g, '').replace(/^91/, '');
    if (!/^[6-9]\d{9}$/.test(cleanPhone)) {
      toast('Please enter a valid 10-digit mobile number');
      return;
    }

    var dbVehicleType = (vtype === 'bike_and_sage' || vtype === 'sage_only') ? 'bike' : vtype;
    var cleanLabel = vlabel.replace(/\s*\[(BIKE_AND_SAGE|SAGE_ONLY|BIKE_ONLY)\]/ig, '').trim();
    var dbLabel = cleanLabel;
    if (vtype === 'sage_only') dbLabel += ' [SAGE_ONLY]';
    else if (vtype === 'bike_and_sage') dbLabel += ' [BIKE_AND_SAGE]';
    else if (vtype === 'bike') dbLabel += ' [BIKE_ONLY]';

    var payload = { name: name, vehicle_type: dbVehicleType, vehicle_label: dbLabel, plate: plate, phone: cleanPhone, status: 'offline' };

    var saveBtn = document.getElementById('rd-save-profile-btn');
    if (saveBtn) { saveBtn.textContent = '⏳ Saving profile...'; saveBtn.disabled = true; }

    try{
      var result, row;
      if(state.riderId){
        result = await sbFetch('riders?id=eq.' + state.riderId, { method:'PATCH', body: payload, prefer:'return=representation' });
      } else {
        result = await sbFetch('riders', { method:'POST', body: payload, prefer:'return=representation' });
      }
      row = (Array.isArray(result) ? result[0] : result) || null;
      var targetRiderId = state.riderId || (row && row.id) || localStorage.getItem('ridelot_rider_id');
      if (row && row.id) {
        state.riderId = row.id;
        targetRiderId = row.id;
      }
      if (targetRiderId) {
        localStorage.setItem('ridelot_rider_id', targetRiderId);
      }
      localStorage.setItem('ridelot_rider_name', name);
      localStorage.setItem('ridelot_rider_vtype', vtype);
      localStorage.setItem('ridelot_rider_vlabel', cleanLabel);
      localStorage.setItem('ridelot_rider_plate', plate);
      localStorage.setItem('ridelot_rider_phone', cleanPhone);

      await uploadAndSaveDriverDocuments(targetRiderId, saveBtn);

      showMain(row || { id: targetRiderId, name: name, vehicle_label: vlabel, vehicle_type: vtype, plate: plate, phone: cleanPhone });
      toast('✅ Profile saved successfully!');
    } catch(err){
      console.error(err);
      toast('Could not save profile: ' + (err.message || 'unknown error'));
    } finally {
      if (saveBtn) { saveBtn.textContent = '💾 Save Profile'; saveBtn.disabled = false; }
    }
  });

  // Dedicated Documents screen navigation & save handler
  var docsReturnTarget = 'dashboard';
  window.openDriverDocumentsSection = function(returnTo) {
    docsReturnTarget = returnTo || (state.riderId || localStorage.getItem('ridelot_rider_id') ? 'dashboard' : 'setup');
    var idsToHide = ['rd-main-section', 'rd-setup-section', 'rd-wallet-section', 'rd-history-section', 'rd-along-with-section', 'rd-tracking-section'];
    idsToHide.forEach(function(id) {
      var el = document.getElementById(id);
      if (el) el.style.display = 'none';
    });
    var docsS = document.getElementById('rd-docs-section');
    if (docsS) {
      docsS.style.display = 'flex';
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
    var id = state.riderId || localStorage.getItem('ridelot_rider_id');
    if (id) updateDriverVerificationStatusUI(id);
  };

  var saveDocsBtn = document.getElementById('rd-save-docs-btn');
  if (saveDocsBtn) {
    saveDocsBtn.addEventListener('click', async function() {
      var targetRiderId = state.riderId || localStorage.getItem('ridelot_rider_id');
      if (!targetRiderId) {
        toast('Please save your basic profile details first');
        var docsS = document.getElementById('rd-docs-section');
        var setupS = document.getElementById('rd-setup-section');
        if (docsS) docsS.style.display = 'none';
        if (setupS) setupS.style.display = 'flex';
        return;
      }

      saveDocsBtn.disabled = true;
      saveDocsBtn.textContent = '⏳ Saving documents...';
      try {
        var count = await uploadAndSaveDriverDocuments(targetRiderId, saveDocsBtn);
        if (count === 0) {
          toast('Select a document photo or take a live selfie first');
        } else {
          toast('✅ ' + count + ' document' + (count > 1 ? 's' : '') + ' saved successfully!');
        }
      } catch (err) {
        console.error(err);
        toast('Could not save documents: ' + (err.message || 'unknown error'));
      } finally {
        saveDocsBtn.disabled = false;
        saveDocsBtn.textContent = '💾 Save Documents';
      }
    });
  }

  var editProfileBtn = document.getElementById('rd-edit-profile-btn');
  if (editProfileBtn) {
    editProfileBtn.addEventListener('click', function(){
      ['rd-main-section', 'rd-docs-section', 'rd-wallet-section', 'rd-history-section', 'rd-along-with-section', 'rd-tracking-section'].forEach(function(id) {
        var el = document.getElementById(id);
        if (el) el.style.display = 'none';
      });
      var setupS = document.getElementById('rd-setup-section');
      if (setupS) {
        setupS.style.display = 'flex';
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
      applyDriverServiceRestrictionsUI();
    });
  }

  var verifUpdateBtn = document.getElementById('rd-verif-update-btn');
  if (verifUpdateBtn) {
    verifUpdateBtn.addEventListener('click', function(){
      window.openDriverDocumentsSection('dashboard');
    });
  }

  var openDocsBtn = document.getElementById('rd-open-docs-btn');
  if (openDocsBtn) {
    openDocsBtn.addEventListener('click', function(){
      window.openDriverDocumentsSection('dashboard');
    });
  }

  var setupOpenDocsBtn = document.getElementById('rd-setup-open-docs-btn');
  if (setupOpenDocsBtn) {
    setupOpenDocsBtn.addEventListener('click', function(){
      window.openDriverDocumentsSection('setup');
    });
  }

  var docsBackBtn = document.getElementById('rd-docs-back-btn');
  if (docsBackBtn) {
    docsBackBtn.addEventListener('click', function(){
      var docsS = document.getElementById('rd-docs-section');
      var setupS = document.getElementById('rd-setup-section');
      var mainS = document.getElementById('rd-main-section');
      if (docsS) docsS.style.display = 'none';
      if (docsReturnTarget === 'setup' || !(state.riderId || localStorage.getItem('ridelot_rider_id'))) {
        if (setupS) setupS.style.display = 'flex';
      } else if (mainS) {
        mainS.style.display = 'block';
      }
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  }

  var setupBackBtn = document.getElementById('rd-setup-back-btn');
  if (setupBackBtn) {
    setupBackBtn.addEventListener('click', function(){
      var setupS = document.getElementById('rd-setup-section');
      var docsS = document.getElementById('rd-docs-section');
      var mainS = document.getElementById('rd-main-section');
      if (setupS) setupS.style.display = 'none';
      if (docsS) docsS.style.display = 'none';
      if (mainS) {
        mainS.style.display = 'block';
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    });
  }

  // ---------- location sharing ----------

  // Fixed test coordinates so testers don't need to share real GPS. Match
  // the same points used in the user app so a rider and a user testing
  // together actually show up near each other.
  var TEST_LOCATIONS = {
    A: { lat: 12.9716, lng: 77.5946 },
    B: { lat: 12.9740, lng: 77.5970 },
    C: { lat: 12.9690, lng: 77.5920 }
  };
  var locationMode = 'real';

  Array.prototype.forEach.call(document.querySelectorAll('.loc-mode-btn'), function(btn){
    btn.addEventListener('click', function(){
      locationMode = btn.getAttribute('data-mode');
      Array.prototype.forEach.call(document.querySelectorAll('.loc-mode-btn'), function(b){
        b.classList.toggle('selected', b === btn);
      });
      var isTest = locationMode === 'test';
      var sel = document.getElementById('rd-test-location-select');
      var help = document.getElementById('rd-test-loc-help');
      if (sel) sel.style.display = isTest ? 'block' : 'none';
      if (help) help.style.display = isTest ? 'block' : 'none';
    });
  });

  function startSharingLocation(){
    if(locationMode === 'test'){
      var sel = document.getElementById('rd-test-location-select');
      var pointKey = sel ? sel.value : 'A';
      var point = TEST_LOCATIONS[pointKey] || TEST_LOCATIONS['A'];
      document.getElementById('rd-display-location').textContent = 'Test Point ' + pointKey + ' (not real GPS)';
      state.lat = point.lat; state.lng = point.lng;
      async function pushTestLocation(){
        try{
          await sbFetch('riders?id=eq.' + state.riderId, { method:'PATCH', body:{ lat: point.lat, lng: point.lng, updated_at: new Date().toISOString() } });
        } catch(err){ console.error('test location update failed', err); }
      }
      pushTestLocation();
      // ZERO DISK WRITE LEAK: Stationary test point is pushed ONCE upon activation.
      // Removed 5-second interval that previously burned 720 writes/hr.
      if (sel && !sel._hasTestChangeListener) {
        sel._hasTestChangeListener = true;
        sel.addEventListener('change', function() {
          var newKey = sel.value;
          var newPoint = TEST_LOCATIONS[newKey] || TEST_LOCATIONS['A'];
          state.lat = newPoint.lat; state.lng = newPoint.lng;
          document.getElementById('rd-display-location').textContent = 'Test Point ' + newKey + ' (not real GPS)';
          sbFetch('riders?id=eq.' + state.riderId, { method:'PATCH', body:{ lat: newPoint.lat, lng: newPoint.lng, updated_at: new Date().toISOString() } }).catch(function(){});
        });
      }
      return true;
    }
    if(!('geolocation' in navigator)){
      document.getElementById('rd-display-location').textContent = 'Error: No Geolocation support.';
      toast('This browser cannot share location');
      return false;
    }
    document.getElementById('rd-display-location').textContent = 'Step 1: Requesting GPS...';

    // Last resort: IP-based location push for laptops (Single push on resolution, ZERO periodic timer writes)
    function useIpLocationForDriver() {
      document.getElementById('rd-display-location').textContent = 'Trying network location...';
      fetch('/api/geo/ip')
        .then(function(r){ return r.ok ? r.json() : null; })
        .then(function(d){
          if(d && d.latitude && d.longitude){
            var lat = d.latitude, lng = d.longitude;
            state.lat = lat; state.lng = lng; // Save driver position in memory
            document.getElementById('rd-display-location').textContent = 'Network location: ' + lat.toFixed(4) + ', ' + lng.toFixed(4);
            sbFetch('riders?id=eq.' + state.riderId, { method:'PATCH', body:{ lat: lat, lng: lng, updated_at: new Date().toISOString() } })
              .catch(function(e){ console.error('IP loc push failed', e); });
            // ZERO DISK WRITE LEAK: Removed 30-second setInterval that previously burned 120 writes/hr on stationary IPs.
          } else {
            document.getElementById('rd-display-location').textContent = '❌ All location methods failed. Enable Location in browser settings.';
          }
        })
        .catch(function(){
          document.getElementById('rd-display-location').textContent = '❌ Network location also failed. Check internet connection.';
        });
    }
    
    state.lastReportedLat = null;
    state.lastReportedLng = null;
    state.lastReportedTime = 0;
    state.activeTripBreadcrumbs = [];

    // Zero-Disk In-Memory GPS Broadcaster (Cloudflare Edge RAM + Firebase RTDB)
    if (typeof window.DriverTracker !== 'undefined' && state.riderId) {
      var driverProfile = {
        name: localStorage.getItem('ridelot_rider_name') || 'Captain',
        phone: localStorage.getItem('ridelot_rider_phone') || '',
        vehicle_type: localStorage.getItem('ridelot_rider_vtype') || 'bike',
        vehicle_label: localStorage.getItem('ridelot_rider_vlabel') || 'Bike Taxi',
        plate: localStorage.getItem('ridelot_rider_plate') || ''
      };
      if (!state._trackerListenerBound) {
        state._trackerListenerBound = true;
        window.DriverTracker.onLocation(function(pos) {
          state.lat = pos.lat;
          state.lng = pos.lng;
        });
      }
      window.DriverTracker.start(state.riderId, driverProfile);
    }

    function calculateHaversineDistance(lat1, lon1, lat2, lon2) {
      if (lat1 == null || lon1 == null || lat2 == null || lon2 == null) return 999999;
      var R = 6371000; // meters
      var dLat = (lat2 - lat1) * Math.PI / 180;
      var dLon = (lon2 - lon1) * Math.PI / 180;
      var a = Math.sin(dLat/2) * Math.sin(dLat/2) +
              Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
              Math.sin(dLon/2) * Math.sin(dLon/2);
      return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
    }

    // Ephemeral In-Memory Location Broadcaster (ZERO DISK WRITES!)
    function streamEphemeralLocation(bookingId, riderId, lat, lng, heading, speed) {
      if (!bookingId) return;
      var payload = {
        bookingId: String(bookingId),
        riderId: riderId,
        lat: lat,
        lng: lng,
        heading: heading || 0,
        speed: speed || 0
      };
      // Send to Cloudflare Edge in-memory tracker (RAM broadcast)
      fetch(CLOUDFLARE_D1_WORKER + '/api/track/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        keepalive: true
      }).catch(function(){});
    }

    function trackDriver(accuracy) {
      if (state.watchId) navigator.geolocation.clearWatch(state.watchId);
      
      state.watchId = navigator.geolocation.watchPosition(async function(pos){
        var lat = pos.coords.latitude, lng = pos.coords.longitude;
        var heading = pos.coords.heading || 0;
        var speed = pos.coords.speed || 0;
        state.lat = lat; state.lng = lng; // Save driver position in memory
        try { if (lat > 5 && lat < 40 && lng > 65 && lng < 100) localStorage.setItem('supermaps_last_location', JSON.stringify([lng, lat])); } catch(e){}

        var displayEl = document.getElementById('rd-display-location');
        if (displayEl) displayEl.textContent = 'Online: ' + lat.toFixed(4) + ', ' + lng.toFixed(4);

        var now = Date.now();
        var dist = calculateHaversineDistance(state.lastReportedLat, state.lastReportedLng, lat, lng);

        // CASE 1: ACTIVE TRIP IN PROGRESS (Rides, Sage Parcel, Along With Cargo)
        // Stream live moving coordinates ephemerally (ZERO DISK WRITES!)
        var activeB = state.currentBooking || state.activeBooking;
        if (activeB && (activeB.status === 'accepted' || activeB.status === 'arrived' || activeB.status === 'in_progress')) {
          // Collect breadcrumb locally in memory for final 1-write route polyline upon completion
          state.activeTripBreadcrumbs.push([Number(lat.toFixed(6)), Number(lng.toFixed(6)), now]);

          // Stream live dot to customer screen via Edge memory (0 D1 writes)
          streamEphemeralLocation(activeB.id, state.riderId, lat, lng, heading, speed);
          return;
        }

        // CASE 2: DRIVER AVAILABLE & IDLE (WAITING FOR BOOKINGS)
        // ZERO DISK WRITES: Broadcast to Cloudflare Edge RAM & Firebase RTDB!
        // Never write to persistent disk (D1) during cruising.
        if (dist >= 10 && (now - state.lastReportedTime > 2500)) {
          state.lastReportedLat = lat;
          state.lastReportedLng = lng;
          state.lastReportedTime = now;
          fetch(CLOUDFLARE_D1_WORKER + '/api/track/update', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              riderId: state.riderId,
              name: localStorage.getItem('ridelot_rider_name') || 'Captain',
              phone: localStorage.getItem('ridelot_rider_phone') || '',
              vehicle_type: localStorage.getItem('ridelot_rider_vtype') || 'bike',
              vehicle_label: localStorage.getItem('ridelot_rider_vlabel') || 'Bike',
              plate: localStorage.getItem('ridelot_rider_plate') || '',
              status: 'available',
              lat: lat,
              lng: lng,
              heading: heading,
              speed: speed,
              heartbeat: true
            }),
            keepalive: true
          }).catch(function(){});
        }
      }, function(err){
        if (accuracy && (err.code === 2 || err.code === 3)) {
          var displayEl = document.getElementById('rd-display-location');
          if (displayEl) displayEl.textContent = 'GPS failed. Trying network location...';
          trackDriver(false);
          return;
        }
        // All GPS methods failed — try IP location
        if(err.code !== 1){
          useIpLocationForDriver();
        } else {
          var displayEl = document.getElementById('rd-display-location');
          if (displayEl) displayEl.textContent = '❌ Location blocked. Open site settings → allow Location for rydealot.vercel.app';
        }
      }, { enableHighAccuracy: accuracy, maximumAge: 10000, timeout: 12000 });
    }

    trackDriver(true);
    return true;
  }

  function stopSharingLocation(){
    if (typeof window.DriverTracker !== 'undefined') {
      window.DriverTracker.stop();
    }
    if(state.watchId !== null){
      navigator.geolocation.clearWatch(state.watchId);
      state.watchId = null;
    }
    clearInterval(state.testLocationTimer);
    clearInterval(state.ipLocTimer);
    document.getElementById('rd-display-location').textContent = 'Not sharing';
  }

  function startHeartbeat(){
    clearInterval(state.heartbeatTimer);
    // ZERO DISK WRITES: Presence is maintained in memory via edge keepalive ping.
    // ZERO DISK WRITES: Presence is maintained in memory via edge keepalive ping.
    // Eliminates 16,000 D1 writes/day across idle drivers!
    state.heartbeatTimer = setInterval(function(){
      if (state.riderId && state.online && !state.activeBooking) {
        fetch(CLOUDFLARE_D1_WORKER + '/api/track/update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            riderId: state.riderId,
            name: localStorage.getItem('ridelot_rider_name') || 'Captain',
            phone: localStorage.getItem('ridelot_rider_phone') || '',
            vehicle_type: localStorage.getItem('ridelot_rider_vtype') || 'bike',
            vehicle_label: localStorage.getItem('ridelot_rider_vlabel') || 'Bike',
            plate: localStorage.getItem('ridelot_rider_plate') || '',
            status: 'available',
            lat: state.lat,
            lng: state.lng,
            heartbeat: true
          }),
          keepalive: true
        }).catch(function(){});
      }
    }, 60000); // 60 seconds ephemeral in-memory keepalive (0 D1 writes)
  }

  function stopHeartbeat(){
    clearInterval(state.heartbeatTimer);
  }

  // ---------- online/offline toggle with Anti-Rage-Click Mutex & Debounce ----------
  var toggleBtn = document.getElementById('rd-toggle-online-btn');
  var isTogglingOnline = false;
  var lastToggleTimestamp = 0;
  var TOGGLE_COOLDOWN_MS = 3000; // 3 seconds cooldown between state transitions

  toggleBtn.addEventListener('click', async function(){
    if (!state.online && !state.isKycVerified) {
      toast('Complete & verify your KYC documents before going online');
      if (typeof window.openDriverDocumentsSection === 'function') {
        window.openDriverDocumentsSection('dashboard');
      }
      return;
    }
    var now = Date.now();
    if (isTogglingOnline || (now - lastToggleTimestamp < TOGGLE_COOLDOWN_MS)) {
      toast('Please wait a moment before changing status...');
      return;
    }
    isTogglingOnline = true;
    toggleBtn.disabled = true;
    toggleBtn.style.opacity = '0.6';

    try {
      if(!state.online){
        var doGoOnline = async function() {
          try{
            var ok = startSharingLocation();
            if(!ok) return;

            // 1. Instant Edge RAM Broadcast (0 D1 writes!)
            fetch(CLOUDFLARE_D1_WORKER + '/api/track/update', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                riderId: state.riderId,
                name: localStorage.getItem('ridelot_rider_name') || 'Captain',
                phone: localStorage.getItem('ridelot_rider_phone') || '',
                vehicle_type: localStorage.getItem('ridelot_rider_vtype') || 'bike',
                vehicle_label: localStorage.getItem('ridelot_rider_vlabel') || 'Bike',
                plate: localStorage.getItem('ridelot_rider_plate') || '',
                status: 'available',
                lat: state.lat,
                lng: state.lng
              }),
              keepalive: true
            }).catch(function(){});

            // 2. Throttled D1 Persistence (Protects against 20x daily toggle rage-clicking)
            var lastD1Sync = parseInt(localStorage.getItem('rydealot_last_d1_online_sync') || '0', 10);
            if (Date.now() - lastD1Sync > 300000) { // Throttled to at most once every 5 minutes
              sbFetch('riders?id=eq.' + state.riderId, { method:'PATCH', body:{ status: 'available', lat: state.lat, lng: state.lng, updated_at: new Date().toISOString() } })
                .then(function(){ localStorage.setItem('rydealot_last_d1_online_sync', Date.now().toString()); })
                .catch(function(){});
            }

            state.online = true;
            localStorage.setItem('rydealot_driver_online_state', 'true');
            localStorage.setItem('rydealot_driver_last_online_time', Date.now().toString());
            recordDriverActivity();
            toggleBtn.textContent = 'Go offline';
            toggleBtn.className = 'btn btn-toggle-on';
            setPill('available');
            toast('You are online and visible to nearby users');
            startPollingBookings();
            startHeartbeat();
          } catch(err){
            toast('Could not go online: ' + err.message);
          }
        };

        var triggerVerificationPipeline = function() {
          var runSobriety = function() {
            if (typeof window.triggerDriverSobrietyCheck === 'function') {
              window.triggerDriverSobrietyCheck(doGoOnline);
            } else {
              doGoOnline();
            }
          };

          if (typeof window.triggerDriverFaceCheck === 'function') {
            window.triggerDriverFaceCheck(runSobriety);
          } else {
            runSobriety();
          }
        };

        await triggerVerificationPipeline();
      } else {
        stopSharingLocation();
        stopHeartbeat();
        destroyRiderMap();

        // 1. Instant Edge RAM Removal (0 D1 writes!)
        fetch(CLOUDFLARE_D1_WORKER + '/api/track/update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ riderId: state.riderId, status: 'offline', offline: true }),
          keepalive: true
        }).catch(function(){});

        // 2. Sync Offline to D1
        try{
          await sbFetch('riders?id=eq.' + state.riderId, { method:'PATCH', body:{ status: 'offline', updated_at: new Date().toISOString() } });
        } catch(err){ console.error(err); }

        state.online = false;
        localStorage.removeItem('rydealot_driver_online_state');
        localStorage.removeItem('rydealot_driver_last_online_time');
        localStorage.setItem('rydealot_driver_last_offline', Date.now().toString());
        toggleBtn.textContent = 'Go online';
        toggleBtn.className = 'btn btn-toggle-off';
        setPill('offline');
        stopPollingBookings();
        toast('You are offline');
      }
    } finally {
      lastToggleTimestamp = Date.now();
      setTimeout(function(){
        isTogglingOnline = false;
        updateOnlineButtonLockState();
      }, TOGGLE_COOLDOWN_MS);
    }
  });

  window.addEventListener('roleswitch', async function(e) {
    if (e.detail.role === 'user') {
      if (state.online) {
        stopSharingLocation();
        stopHeartbeat();
        destroyRiderMap();
        try{
          await sbFetch('riders?id=eq.' + state.riderId, { method:'PATCH', body:{ status: 'offline' } });
        } catch(err){ console.error(err); }
        state.online = false;
        localStorage.removeItem('rydealot_driver_online_state');
        localStorage.removeItem('rydealot_driver_last_online_time');
        localStorage.setItem('rydealot_driver_last_offline', Date.now().toString());
        toggleBtn.textContent = 'Go online';
        toggleBtn.className = 'btn btn-toggle-off';
        setPill('offline');
        stopPollingBookings();
        toast('You went offline as driver');
      }
    }
  });

  // ---------- Preserve online state on accidental page reload ----------
  function setDriverOfflineSync() {
    if (state.riderId && state.online) {
      localStorage.setItem('rydealot_driver_last_online_time', Date.now().toString());
    }
  }

  window.addEventListener('pagehide', setDriverOfflineSync);
  window.addEventListener('beforeunload', setDriverOfflineSync);

  // ---------- 10-Minute Inactivity Auto-Offline Engine ----------
  var lastDriverActivity = Date.now();
  var IDLE_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes

  function recordDriverActivity() {
    lastDriverActivity = Date.now();
  }

  ['touchstart', 'mousedown', 'mousemove', 'keydown', 'scroll'].forEach(function(evt) {
    window.addEventListener(evt, recordDriverActivity, { passive: true });
  });

  setInterval(async function() {
    if (state.online && (Date.now() - lastDriverActivity > IDLE_TIMEOUT_MS)) {
      stopSharingLocation();
      stopHeartbeat();
      destroyRiderMap();
      try {
        await sbFetch('riders?id=eq.' + state.riderId, { method:'PATCH', body:{ status: 'offline', updated_at: new Date().toISOString() } });
      } catch(err){ console.error(err); }
      state.online = false;
      localStorage.removeItem('rydealot_driver_online_state');
      localStorage.removeItem('rydealot_driver_last_online_time');
      localStorage.setItem('rydealot_driver_last_offline', Date.now().toString());
      toggleBtn.textContent = 'Go online';
      toggleBtn.className = 'btn btn-toggle-off';
      setPill('offline');
      stopPollingBookings();
      toast('⚠️ You have been set Offline due to 10 minutes of inactivity.', 5000);
      if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
    }
  }, 30000); // check every 30 seconds

  // ---------- booking requests ----------
  function startPollingBookings(){
    fetchBookings();
    fetchSageParcels();
    if (state.pollTimer) clearInterval(state.pollTimer);
    state.pollTimer = setInterval(function() {
      fetchBookings();
      fetchSageParcels();
    }, 4000);
  }
  function stopPollingBookings(){
    clearInterval(state.pollTimer);
    var el = document.getElementById('rd-bookings-list');
    if (el) el.innerHTML = '<div class="empty-state">No requests yet. Stay online to receive them.</div>';
    var sageEl = document.getElementById('rd-sage-parcels-list');
    if (sageEl) sageEl.innerHTML = '<div class="empty-state">Offline. Go online to receive parcel requests.</div>';
  }

  function destroyRiderMap() {
    if (state.map) {
      try {
        state.map.remove();
      } catch (e) { console.error('Error removing rider map:', e); }
      state.map = null;
      state.driverMarker = null;
      state.passengerMarker = null;
    }
  }

  function isDriverPassActive() {
    var activePlan = localStorage.getItem('rydealot_driver_active_plan');
    if (activePlan === 'daily' || activePlan === 'weekly' || activePlan === 'monthly') {
      var expiry = localStorage.getItem('rydealot_driver_pass_expiry');
      if (!expiry) return { active: true, plan: activePlan };
      var expMs = !isNaN(Number(expiry)) ? Number(expiry) : new Date(expiry).getTime();
      if (expMs > Date.now()) {
        return { active: true, plan: activePlan };
      }
    }
    return { active: false, plan: 'commission' };
  }

  function showDriverCollectFareModal(b) {
    var modal = document.getElementById('rd-collect-fare-modal');
    if (!modal) {
      handleBookingAction('complete', b.id);
      return;
    }

    var fareEl = document.getElementById('rd-collect-fare-amt');
    var modeEl = document.getElementById('rd-collect-payment-mode');
    var nameEl = document.getElementById('rd-collect-passenger-name');
    var dropEl = document.getElementById('rd-collect-drop-loc');
    var commBadge = document.getElementById('rd-collect-commission-badge');
    var doneBtn = document.getElementById('rd-btn-fare-collected');

    var fareAmt = b.fare || '0';
    if (fareEl) fareEl.textContent = '₹' + fareAmt;
    if (nameEl) nameEl.textContent = b.user_name || 'Passenger';
    if (dropEl) dropEl.textContent = b.drop_label || 'Destination';

    var isOnlinePaid = b.payment_method === 'upi' || b.payment_method === 'online' || b.payment_status === 'completed';
    if (modeEl) {
      modeEl.innerHTML = isOnlinePaid ? '📱 Paid Online via UPI' : '💵 Cash Payment';
      modeEl.style.color = isOnlinePaid ? '#4ade80' : '#facc15';
    }

    // Check Pure SaaS mode & Driver Subscription Pass
    var passInfo = isDriverPassActive();
    if (commBadge) {
      if (!isDriverCommissionEnabled()) {
        commBadge.textContent = '₹0 (Pure SaaS — 0% Commission 🎉)';
        commBadge.style.color = '#4ade80';
      } else if (passInfo.active) {
        commBadge.textContent = '₹0 (' + passInfo.plan.toUpperCase() + ' Pass Active 🎉)';
        commBadge.style.color = '#4ade80';
      } else {
        var commCfg = {};
        try { commCfg = JSON.parse(localStorage.getItem('rydealot_comm_config') || '{}'); } catch(e) {}
        var commFee = commCfg.perTrip || 25;
        commBadge.textContent = '₹' + commFee + ' (Per-Trip Wallet)';
        commBadge.style.color = '#f87171';
      }
    }

    modal.style.display = 'flex';

    if (doneBtn) {
      doneBtn.onclick = function() {
        modal.style.display = 'none';
        var trackS = document.getElementById('rd-tracking-section');
        if (trackS) trackS.style.display = 'none';
        var mainS = document.getElementById('rd-main-section');
        if (mainS) mainS.style.display = 'block';
        destroyRiderMap();
        lastTrackedBookingId = null;
        handleBookingAction('complete', b.id);
      };
    }
  }

  async function showRiderTracking(b) {
    var mainS = document.getElementById('rd-main-section');
    var setupS = document.getElementById('rd-setup-section');
    var walletS = document.getElementById('rd-wallet-section');
    var alongS = document.getElementById('rd-along-with-section');
    var trackS = document.getElementById('rd-tracking-section');

    if (mainS) mainS.style.display = 'none';
    if (setupS) setupS.style.display = 'none';
    if (walletS) walletS.style.display = 'none';
    if (alongS) alongS.style.display = 'none';

    if (trackS) {
      trackS.style.display = 'flex';
      trackS.style.flexDirection = 'column';
      trackS.style.gap = '14px';
      trackS.style.width = '100%';
    }

    document.getElementById('rd-track-user-name').textContent = b.user_name || 'Passenger';
    document.getElementById('rd-track-pickup').textContent = b.pickup_label || '-';
    document.getElementById('rd-track-drop').textContent = b.drop_label || '-';
    document.getElementById('rd-track-fare').textContent = 'Rs ' + (b.fare || '-');

    var copyDropBtn = document.getElementById('rd-btn-copy-drop-addr');
    if (copyDropBtn) {
      copyDropBtn.onclick = function() {
        var txt = b.drop_label || '';
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(txt);
          toast('📋 Drop address copied! You can paste in Google Maps.');
        } else {
          prompt('Copy drop address:', txt);
        }
      };
    }

    var gmapsLink = document.getElementById('rd-link-gmaps-direct');
    if (gmapsLink) {
      var targetDropLat = b.drop_lat || (state && state.destLat);
      var targetDropLng = b.drop_lng || (state && state.destLng);
      gmapsLink.href = gmapsBackupUrlFor(targetDropLat, targetDropLng, b.drop_label || 'Destination');
    }

    if (window.RydealotChat && b && b.id) {
      window.RydealotChat.startChat(b.id, 'driver', state.name || 'Driver', b.user_name || 'Passenger');
    }

    var actionsEl = document.getElementById('rd-track-actions');
    var trackSignature = b.id + ':' + b.status;
    var needActionRebuild = (state._lastTrackActionSig !== trackSignature);
    if (needActionRebuild) {
      state._lastTrackActionSig = trackSignature;
      var buttonHtml = '';
      if (b.status === 'accepted') {
        buttonHtml =
          '<div class="maps-link-box" style="margin: 0 0 10px 0; background: var(--bg); border-radius: 12px; padding: 12px; font-size: 13px;">' +
            'Navigate to pickup:' +
            '<a href="' + mapsLinkFor(b) + '" target="_blank" rel="noopener" style="display:block; text-align:center; background:linear-gradient(135deg, #10b981 0%, #059669 100%); border-radius:10px; padding:10px; font-weight:800; color:#fff; text-decoration:none; margin-top:6px; box-shadow:0 4px 12px rgba(16,185,129,0.25);">⚡ Open in Supermaps Navigation</a>' +
            '<a href="' + gmapsLinkFor(b) + '" target="_blank" rel="noopener" style="display:block; text-align:center; font-size:11.5px; font-weight:600; color:var(--text-muted); text-decoration:none; margin-top:6px;">Alternative: Open in Google Maps</a>' +
          '</div>' +
          '<button class="btn" style="background:var(--green); border-color:var(--green); color:#fff;" id="rd-btn-arrived">I have arrived</button>' +
          '<button class="btn btn-outline" style="border-color:#f3d4d4; color:var(--red); background:#fff; margin-top:8px;" id="rd-btn-cancel-trip">Cancel Trip</button>';
      } else if (b.status === 'arrived') {
        buttonHtml =
          '<button class="btn" style="background:var(--signal); border-color:var(--accent); color:var(--accent);" id="rd-btn-start">Start trip</button>' +
          '<button class="btn btn-outline" style="border-color:#f3d4d4; color:var(--red); background:#fff; margin-top:8px;" id="rd-btn-cancel-trip">Cancel Trip</button>';
      } else if (b.status === 'in_progress') {
        var dLat = b.drop_lat || (state && state.destLat);
        var dLng = b.drop_lng || (state && state.destLng);
        var superDrop = supermapsNavUrlFor(dLat, dLng, b.drop_label || 'Destination');
        var gmapsDrop = gmapsBackupUrlFor(dLat, dLng, b.drop_label || 'Destination');
        buttonHtml =
          '<div class="maps-link-box" style="margin: 0 0 10px 0; background: var(--bg); border-radius: 12px; padding: 12px; font-size: 13px;">' +
            'Navigate to drop-off:' +
            '<a href="' + superDrop + '" target="_blank" rel="noopener" style="display:block; text-align:center; background:linear-gradient(135deg, #10b981 0%, #059669 100%); border-radius:10px; padding:10px; font-weight:800; color:#fff; text-decoration:none; margin-top:6px; box-shadow:0 4px 12px rgba(16,185,129,0.25);">⚡ Open in Supermaps Navigation</a>' +
            '<a href="' + gmapsDrop + '" target="_blank" rel="noopener" style="display:block; text-align:center; font-size:11.5px; font-weight:600; color:var(--text-muted); text-decoration:none; margin-top:6px;">Alternative: Open in Google Maps</a>' +
          '</div>' +
          '<button class="btn" style="background:var(--red); border-color:var(--red); color:#fff;" id="rd-btn-complete">Complete trip</button>';
      }
      actionsEl.innerHTML = buttonHtml;

      var arrivedBtn = document.getElementById('rd-btn-arrived');
      var startBtn = document.getElementById('rd-btn-start');
      var completeBtn = document.getElementById('rd-btn-complete');
      var cancelTripBtn = document.getElementById('rd-btn-cancel-trip');

      if (cancelTripBtn) {
        cancelTripBtn.addEventListener('click', function(){
          showAppConfirmModal({
            icon: '⚠️',
            title: 'Cancel this Trip?',
            message: 'Are you sure you want to cancel? This will release the ride back to other drivers.',
            confirmText: 'Yes, Cancel Trip',
            cancelText: 'Keep Trip',
            danger: true,
            onConfirm: async function() {
              if(b.status === 'in_progress' || b.status === 'completed') {
                toast('⚠️ You cannot cancel a trip that is already in progress. Please complete the trip.');
                return;
              }
              try {
                if (window.RydealotChat) window.RydealotChat.stopChat();
                await sbFetch('bookings?id=eq.' + b.id + '&rider_id=eq.' + state.riderId + '&status=in.(accepted,arrived)', { method: 'PATCH', body: { status: 'cancelled' } });
                await sbFetch('riders?id=eq.' + state.riderId, { method: 'PATCH', body: { status: 'available' } });
                setPill('available');
                toast('Trip cancelled');
                destroyRiderMap();
                document.getElementById('rd-tracking-section').style.display = 'none';
                document.getElementById('rd-main-section').style.display = 'block';
                fetchBookings();
              } catch(err) {
                toast('Could not cancel trip: ' + err.message);
              }
            }
          });
        });
      }

      if (arrivedBtn) arrivedBtn.addEventListener('click', function() { handleBookingAction('arrived', b.id); });
      if (startBtn) {
        startBtn.addEventListener('click', function() {
          var pinMatch = b.maps_link ? b.maps_link.match(/[?&]pin=(\d{4})/) : null;
          var correctPin = b.pin_code || (pinMatch ? pinMatch[1] : null);
          if (!correctPin) {
            toast('⚠️ Waiting for passenger PIN code. Please ask the passenger for their 4-digit PIN.');
            return;
          }
          openDriverPinModal(correctPin, function() {
            var dLat = b.drop_lat || (state && state.destLat);
            var dLng = b.drop_lng || (state && state.destLng);
            var navLink = supermapsNavUrlFor(dLat, dLng, b.drop_label || 'Destination');
            window.open(navLink, '_blank');
            handleBookingAction('start', b.id, correctPin);
          });
        });
      }
      if (completeBtn) completeBtn.addEventListener('click', function() { showDriverCollectFareModal(b); });
    }

  function openDriverPinModal(correctPin, onVerified) {
    var modal = document.getElementById('rd-pin-modal');
    var input = document.getElementById('rd-input-pin');
    var errorMsg = document.getElementById('rd-pin-error-msg');
    var cancelBtn = document.getElementById('rd-pin-cancel-btn');
    var verifyBtn = document.getElementById('rd-pin-verify-btn');

    if (!modal || !input) {
      var entered = prompt("Enter 4-digit Ride PIN from passenger's device:");
      if (entered && entered.trim() === correctPin) onVerified();
      return;
    }

    input.value = '';
    if (errorMsg) {
      errorMsg.style.display = 'none';
      errorMsg.textContent = '';
    }
    modal.style.display = 'flex';
    setTimeout(function(){ input.focus(); }, 100);

    function doVerify() {
      var val = (input.value || '').trim();
      if (!val || val.length < 4) {
        if (errorMsg) {
          errorMsg.textContent = '⚠️ Please enter the full 4-digit PIN';
          errorMsg.style.display = 'block';
        }
        return;
      }
      if (val !== correctPin) {
        if (errorMsg) {
          errorMsg.textContent = '❌ Incorrect PIN. Check passenger phone.';
          errorMsg.style.display = 'block';
        }
        input.value = '';
        input.focus();
        return;
      }

      modal.style.display = 'none';
      onVerified();
    }

    function doCancel() {
      modal.style.display = 'none';
    }

    if (verifyBtn) verifyBtn.onclick = doVerify;
    if (cancelBtn) cancelBtn.onclick = doCancel;
    input.onkeydown = function(e) {
      if (e.key === 'Enter') doVerify();
      if (e.key === 'Escape') doCancel();
    };
  }

    try {
      var riderRows = await sbFetch('riders?id=eq.' + state.riderId);
      var r = riderRows[0];
      var dLat = (r && r.lat != null) ? r.lat : b.pickup_lat;
      var dLng = (r && r.lng != null) ? r.lng : b.pickup_lng;
      
      var pLat = b.pickup_lat;
      var pLng = b.pickup_lng;

      if (!state.map) {
        state.map = L.map('rd-map', {
          zoomControl: false,
          attributionControl: false
        }).setView([dLat, dLng], 15);

        createRydealotTileLayer({ subdomains: ['a', 'b', 'c'] }).addTo(state.map);

        var vType = (r && r.vehicle_type) ? r.vehicle_type : 'auto';
        var vIconEmoji = vType === 'bike' ? '🏍️' : (vType === 'auto' ? '🛺' : '🚗');

        var driverIcon = L.divIcon({
          html: '<div style="background:#16181c; color:#fff; padding:5px 10px; border-radius:20px; font-size:11px; font-weight:800; border:2px solid #fff; box-shadow:0 3px 10px rgba(0,0,0,0.4); display:flex; align-items:center; gap:5px; whitespace:nowrap;">' +
                  '<span>' + vIconEmoji + '</span><span>YOU (DRIVER)</span>' +
                '</div>',
          className: 'custom-rider-icon',
          iconSize: [110, 32],
          iconAnchor: [55, 16]
        });
        state.driverMarker = L.marker([dLat, dLng], { icon: driverIcon }).addTo(state.map);

        if (pLat != null && pLng != null) {
          var passengerIcon = L.divIcon({
            html: '<div style="background:#1d9e75; color:#fff; padding:5px 10px; border-radius:20px; font-size:11px; font-weight:800; border:2px solid #fff; box-shadow:0 3px 10px rgba(0,0,0,0.4); display:flex; align-items:center; gap:5px; whitespace:nowrap;">' +
                    '<span>👤</span><span>PASSENGER (PICKUP)</span>' +
                  '</div>',
            className: 'custom-passenger-icon',
            iconSize: [140, 32],
            iconAnchor: [70, 16]
          });
          state.passengerMarker = L.marker([pLat, pLng], { icon: passengerIcon }).addTo(state.map);
        }
      } else {
        if (state.driverMarker) state.driverMarker.setLatLng([dLat, dLng]);
        if (state.passengerMarker && pLat != null && pLng != null) state.passengerMarker.setLatLng([pLat, pLng]);
      }

      if (state.map && needActionRebuild) {
        setTimeout(function() {
          if (state.map) state.map.invalidateSize();
        }, 150);
        if (dLat != null && dLng != null && pLat != null && pLng != null) {
          var bounds = L.latLngBounds([[dLat, dLng], [pLat, pLng]]);
          state.map.fitBounds(bounds, { padding: [25, 25] });
        } else {
          state.map.setView([dLat, dLng], 15);
        }
      }
    } catch (err) {
      console.error('Failed to update driver map:', err);
    }
  }

  function playRideRequestAudioChime() {
    try {
      var ctx = new (window.AudioContext || window.webkitAudioContext)();
      var osc = ctx.createOscillator();
      var gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(880, ctx.currentTime); // A5 note
      osc.frequency.exponentialRampToValueAtTime(1320, ctx.currentTime + 0.3); // E6 note
      gain.gain.setValueAtTime(0.3, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.01, ctx.currentTime + 0.5);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.5);
    } catch(e){}
  }

  function showBrowserPushNotification(title, body) {
    if ('Notification' in window) {
      if (Notification.permission === 'granted') {
        new Notification(title, { body: body, icon: '/icon.svg' });
      } else if (Notification.permission !== 'denied') {
        Notification.requestPermission().then(function(permission) {
          if (permission === 'granted') {
            new Notification(title, { body: body, icon: '/icon.svg' });
          }
        });
      }
    }
  }

  var lastTrackedBookingId = null;

  async function fetchBookings(){
    if(!state.riderId || !state.online) return;

    // Do not interrupt driver if they are in Setup / Edit Profile mode
    var setupS = document.getElementById('rd-setup-section');
    if (setupS && setupS.style.display !== 'none') return;

    try{
      var rows = await sbFetch('bookings?rider_id=eq.' + state.riderId + '&status=in.(requested,accepted,arrived,in_progress)&order=created_at.desc');
      
      var activeBooking = (rows || []).find(function(b){
        return b.status === 'accepted' || b.status === 'arrived' || b.status === 'in_progress';
      });

      if (activeBooking) {
        lastTrackedBookingId = activeBooking.id;
        if (typeof window.DriverTracker !== 'undefined') {
          window.DriverTracker.setActiveBooking(activeBooking.id, activeBooking.status);
        }
        showRiderTracking(activeBooking);
      } else {
        // If driver was previously tracking an active booking and it got cancelled by user
        if (lastTrackedBookingId) {
          var idToCheck = lastTrackedBookingId;
          lastTrackedBookingId = null;
          try {
            var checkRows = await sbFetch('bookings?id=eq.' + idToCheck);
            var chk = checkRows && checkRows[0];
            if (chk && chk.status === 'cancelled') {
              toast('⚠️ Passenger cancelled this trip');
            }
          } catch(e){}
          if (window.RydealotChat) window.RydealotChat.stopChat();
          // Set driver status back to available in DB
          try {
            await sbFetch('riders?id=eq.' + state.riderId, { method: 'PATCH', body: { status: 'available', updated_at: new Date().toISOString() } });
            state.online = true;
            setPill('available');
          } catch(e) { console.error('Reset status failed', e); }
        }

        var trackingS = document.getElementById('rd-tracking-section');
        if (trackingS && trackingS.style.display !== 'none') {
          trackingS.style.display = 'none';
          destroyRiderMap();
          var curSetup = document.getElementById('rd-setup-section');
          var curWallet = document.getElementById('rd-wallet-section');
          var curAlong = document.getElementById('rd-along-with-section');
          if ((!curSetup || curSetup.style.display === 'none') && (!curWallet || curWallet.style.display === 'none') && (!curAlong || curAlong.style.display === 'none')) {
            document.getElementById('rd-main-section').style.display = 'block';
          }
        }
        
        var requests = (rows || []).filter(function(b){ return b.status === 'requested'; });
        // Enforce per-vehicle Driver Max Pickup Radius so a Bike driver isn't pinged 25 km away
        if (window.RydealotGeofence && state.lat && state.lng) {
          requests = requests.filter(function(b) {
            if (!b.pickup_lat || !b.pickup_lng) return true;
            var pChk = window.RydealotGeofence.checkPickupDistance(b.vehicle_type || 'rides', { lat: state.lat, lng: state.lng }, { lat: b.pickup_lat, lng: b.pickup_lng });
            return pChk.allowed;
          });
        }
        if (requests.length > 0 && !window._lastRideReqCount) {
          playRideRequestAudioChime();
          showBrowserPushNotification('🚗 New Ride Request nearby!', 'Tap to open Rydealot and accept booking.');
        }
        window._lastRideReqCount = requests.length;
        var pBadge = document.getElementById('rd-passenger-badge');
        if (pBadge) {
          pBadge.textContent = String(requests.length);
          pBadge.style.display = requests.length > 0 ? 'inline-flex' : 'none';
        }
        renderBookings(requests);
      }
    } catch(err){
      console.error('fetch bookings failed', err);
    }
  }

  // =========================================================================
  // RYDEALOT MAP & NAVIGATION ENGINE — 100% PROPRIETARY SUPERMAPS VECTOR ENGINE
  // Powered by Self-Hosted india.pmtiles (2.42 GB) streamed via Supermaps Edge Proxy
  // Zero OpenStreetMap • Zero 3D Tilt • Zero D1 Database Writes
  // =========================================================================
  var SUPERMAPS_NAV_BASE = 'https://maps.rydealot.com';
  var SUPERMAPS_PMTILES_URL = (typeof window !== 'undefined' && window.location && /^https?:$/.test(window.location.protocol) && !/(github\.io|pages\.dev)$/i.test(window.location.hostname))
    ? (window.location.origin + '/api/supermaps/api/v1/pmtiles/india.pmtiles')
    : 'https://rydealot-supermaps-api.rydealotmaps.workers.dev/api/v1/pmtiles/india.pmtiles';

  function createRydealotTileLayer(options) {
    return L.tileLayer(SUPERMAPS_PMTILES_URL, options || {});
  }

  function supermapsNavUrlFor(lat, lng, label) {
    if (lat && lng) {
      return SUPERMAPS_NAV_BASE + '/?destLat=' + lat + '&destLng=' + lng + '&name=' + encodeURIComponent(label || 'Destination') + '&nav=true';
    }
    return SUPERMAPS_NAV_BASE + '/?query=' + encodeURIComponent(label || '');
  }

  function gmapsBackupUrlFor(lat, lng, label) {
    if (lat && lng) {
      return 'https://www.google.com/maps/dir/?api=1&destination=' + lat + ',' + lng + '&travelmode=driving';
    }
    return 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(label || '');
  }

  function mapsLinkFor(b){
    return supermapsNavUrlFor(b.pickup_lat, b.pickup_lng, b.pickup_label || 'Pickup Location');
  }

  function gmapsLinkFor(b){
    return gmapsBackupUrlFor(b.pickup_lat, b.pickup_lng, b.pickup_label || 'Pickup Location');
  }

  function renderBookings(list){
    var el = document.getElementById('rd-bookings-list');
    if(!list.length){
      el.innerHTML = '<div class="empty-state">No requests yet. Stay online to receive them.</div>';
      return;
    }
    el.innerHTML = list.map(function(b){
      var actions = '';
      if(b.status === 'requested'){
        actions = '<div class="booking-actions">' +
          '<button class="btn btn-decline" data-action="decline" data-id="'+b.id+'">Decline</button>' +
          '<button class="btn" data-action="accept" data-id="'+b.id+'">Accept</button>' +
        '</div>';
      }

      // Calculate distances in real time
      var pickupDistText = '';
      if(state.lat && state.lng && b.pickup_lat && b.pickup_lng){
        var dToPickup = haversineKm(state.lat, state.lng, b.pickup_lat, b.pickup_lng);
        pickupDistText = ' <span style="color:var(--accent); font-weight:700;">(' + dToPickup.toFixed(1) + ' km away)</span>';
      }

      var tripDistText = '';
      if(b.pickup_lat && b.pickup_lng){
        var dLat = b.drop_lat;
        var dLng = b.drop_lng;
        if ((dLat == null || dLng == null) && b.maps_link) {
          var match = b.maps_link.match(/(?:destination=|destLat=)(-?\d+\.\d+)(?:,|&destLng=)(-?\d+\.\d+)/);
          if (match) {
            dLat = parseFloat(match[1]);
            dLng = parseFloat(match[2]);
          }
        }
        if (dLat != null && dLng != null) {
          var dTrip = haversineKm(b.pickup_lat, b.pickup_lng, Number(dLat), Number(dLng));
          tripDistText = ' <span style="color:var(--green); font-weight:700;">(' + dTrip.toFixed(1) + ' km ride)</span>';
        }
      }

      return '<div class="booking-card">' +
        '<h3>'+(b.user_name || 'Rider request')+' \u2014 '+(b.vehicle_type||'')+'</h3>' +
        '<div class="meta" style="line-height:1.6;">' +
          '<strong>Pickup:</strong> '+(b.pickup_label||'-')+pickupDistText+'<br>' +
          '<strong>Drop:</strong> '+(b.drop_label||'-')+tripDistText+'<br>' +
          '<strong>Fare:</strong> Rs '+(b.fare||'-')+'</div>' +
        actions +
      '</div>';
    }).join('');

    Array.prototype.forEach.call(el.querySelectorAll('button[data-action]'), function(btn){
      btn.addEventListener('click', function(){ handleBookingAction(btn.getAttribute('data-action'), btn.getAttribute('data-id')); });
    });
  }

  // Google Encoded Polyline algorithm for 1-write route compression
  function encodePolyline(coords) {
    if (!coords || !coords.length) return '';
    var result = '';
    var prevLat = 0;
    var prevLng = 0;
    function encodeNum(num) {
      num = num < 0 ? ~(num << 1) : (num << 1);
      var str = '';
      while (num >= 0x20) {
        str += String.fromCharCode((0x20 | (num & 0x1f)) + 63);
        num >>= 5;
      }
      str += String.fromCharCode(num + 63);
      return str;
    }
    for (var i = 0; i < coords.length; i++) {
      var lat = Math.round(coords[i][0] * 1e5);
      var lng = Math.round(coords[i][1] * 1e5);
      result += encodeNum(lat - prevLat) + encodeNum(lng - prevLng);
      prevLat = lat;
      prevLng = lng;
    }
    return result;
  }

  async function handleBookingAction(action, bookingId, enteredPin){
    var statusMap = { accept:'accepted', decline:'cancelled', arrived:'arrived', start:'in_progress', complete:'completed' };
    var newStatus = statusMap[action];
    if (!newStatus) return;
    
    // Immediate UI transition on complete/decline so driver never gets stuck on tracking screen
    if(action === 'complete' || action === 'decline'){
      lastTrackedBookingId = null;
      if (window.RydealotChat) window.RydealotChat.stopChat();
      destroyRiderMap();
      var trackingS = document.getElementById('rd-tracking-section');
      if (trackingS) trackingS.style.display = 'none';
      var mainS = document.getElementById('rd-main-section');
      if (mainS) mainS.style.display = 'block';
      state.online = true;
      setPill('available');
    }

    if(action === 'start' || action === 'accept'){
      state.activeTripBreadcrumbs = [];
    }

    // ANTI-HIJACK & STATE-MACHINE ENFORCEMENT:
    var queryPath = 'bookings?id=eq.' + bookingId;
    if (action === 'accept') {
      // Must be requested to accept; prevents race conditions / double acceptance
      queryPath += '&status=eq.requested';
    } else if (action === 'arrived') {
      // Must belong to this driver and be currently accepted
      queryPath += '&rider_id=eq.' + state.riderId + '&status=eq.accepted';
    } else if (action === 'start') {
      // Must belong to this driver and be arrived or accepted
      queryPath += '&rider_id=eq.' + state.riderId + '&status=in.(accepted,arrived)';
      if (enteredPin) queryPath += '&pin_code=eq.' + enteredPin;
    } else if (action === 'complete') {
      // Must belong to this driver and be in_progress
      queryPath += '&rider_id=eq.' + state.riderId + '&status=eq.in_progress';
    } else if (action === 'decline') {
      queryPath += '&rider_id=eq.' + state.riderId;
    }

    try{
      var patchBody = { status: newStatus, updated_at: new Date().toISOString() };
      if (action === 'accept') {
        patchBody.rider_id = state.riderId;
      }
      if (action === 'complete') {
        var poly = null;
        if (typeof window.DriverTracker !== 'undefined') {
          poly = window.DriverTracker.getEncodedPolyline();
        }
        if (!poly && state.activeTripBreadcrumbs && state.activeTripBreadcrumbs.length > 0) {
          try {
            poly = encodePolyline(state.activeTripBreadcrumbs);
          } catch(e){}
        }
        if (poly) patchBody.route_polyline = poly;
      }

      var patchRes;
      try {
        patchRes = await sbFetch(queryPath, { method:'PATCH', body: patchBody });
      } catch (err) {
        if (patchBody.route_polyline) {
          delete patchBody.route_polyline;
          patchRes = await sbFetch(queryPath, { method:'PATCH', body: patchBody });
        } else {
          throw err;
        }
      }

      // Notify DriverTracker of state transition (Edge RAM + WebSocket + Firebase RTDB)
      if (typeof window.DriverTracker !== 'undefined') {
        if (action === 'accept') {
          window.DriverTracker.setActiveBooking(bookingId, 'accepted');
        } else if (action === 'arrived') {
          window.DriverTracker.setActiveBooking(bookingId, 'arrived');
        } else if (action === 'start') {
          window.DriverTracker.setActiveBooking(bookingId, 'in_progress');
        } else if (action === 'complete' || action === 'decline') {
          window.DriverTracker.clearActiveBooking();
          window.DriverTracker.clearBreadcrumbs();
        }
      }

      // Cleanup ephemeral edge tracking session on completion/cancellation
      if (action === 'complete' || action === 'decline') {
        fetch(CLOUDFLARE_D1_WORKER + '/api/track/update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ bookingId: String(bookingId), ended: true, status: newStatus }),
          keepalive: true
        }).catch(function(){});
        state.activeTripBreadcrumbs = [];
      }

      var nowIso = new Date().toISOString();
      if(action === 'accept'){
        await sbFetch('riders?id=eq.' + state.riderId, { method:'PATCH', body:{ status: 'busy', updated_at: nowIso } });
        setPill('busy');
      }
      if(action === 'complete' || action === 'decline'){
        await sbFetch('riders?id=eq.' + state.riderId, { method:'PATCH', body:{ status: 'available', updated_at: nowIso } });
      }
      if(action === 'complete'){
        if (typeof window.incrementDailySprintCount === 'function') {
          window.incrementDailySprintCount();
        }
        var passInfo = isDriverPassActive();
        if (!isDriverCommissionEnabled()) {
          toast('🎉 Pure SaaS Active: ₹0 commission deducted! Keep 100% of fare.');
        } else if (passInfo.active) {
          toast('🎉 ' + passInfo.plan.toUpperCase() + ' Pass Active: ₹0 commission deducted!');
        } else {
          var commCfg = JSON.parse(localStorage.getItem('rydealot_comm_config') || '{"perTrip":25}');
          var commFee = commCfg.perTrip || 25;
          var curBal = parseFloat(localStorage.getItem('rydealot_driver_wallet_balance') || '0');
          var newBal = Math.max(0, curBal - commFee);
          localStorage.setItem('rydealot_driver_wallet_balance', newBal);
          if (typeof window.syncWalletBalanceDisplay === 'function') window.syncWalletBalanceDisplay(newBal);
          toast('💸 Per-Trip Commission ₹' + commFee + ' deducted from wallet.');
        }
      }
      toast(action === 'complete' ? '✅ Trip marked Completed!' : 'Updated');
      fetchBookings();
    } catch(err){
      toast('Could not update: ' + err.message);
      fetchBookings();
    }
  }

  // ============================================================================
  // SAGE COURIER PARCEL DISPATCH ENGINE
  // ============================================================================
  var currentDispatchMode = 'passenger'; // 'passenger' | 'sage'
  var currentActiveSageParcel = null;
  var currentSageParcelsList = [];
  var lastSageCount = 0;

  var tabPassenger = document.getElementById('rd-tab-passenger');
  var tabSage = document.getElementById('rd-tab-sage');
  var panelPassenger = document.getElementById('rd-passenger-panel');
  var panelSage = document.getElementById('rd-sage-panel');

  function switchDispatchMode(mode) {
    currentDispatchMode = mode;
    if (mode === 'passenger') {
      if (tabPassenger) {
        tabPassenger.style.background = '#fff';
        tabPassenger.style.color = '#0f172a';
        tabPassenger.style.boxShadow = '0 2px 5px rgba(0,0,0,0.06)';
      }
      if (tabSage) {
        tabSage.style.background = 'transparent';
        tabSage.style.color = '#64748b';
        tabSage.style.boxShadow = 'none';
      }
      if (panelPassenger) panelPassenger.style.display = 'block';
      if (panelSage) panelSage.style.display = 'none';
    } else {
      if (tabPassenger) {
        tabPassenger.style.background = 'transparent';
        tabPassenger.style.color = '#64748b';
        tabPassenger.style.boxShadow = 'none';
      }
      if (tabSage) {
        tabSage.style.background = '#10b981';
        tabSage.style.color = '#fff';
        tabSage.style.boxShadow = '0 2px 8px rgba(16,185,129,0.3)';
      }
      if (panelPassenger) panelPassenger.style.display = 'none';
      if (panelSage) panelSage.style.display = 'block';
      fetchSageParcels();
    }
  }

  if (tabPassenger) {
    tabPassenger.addEventListener('click', function() {
      if (!isWellnessBypassActive() && !DRIVER_PLATFORM_SERVICES.rides) {
        toast('⚠️ Passenger bike taxi rides are currently paused by Admin.');
        return;
      }
      switchDispatchMode('passenger');
    });
  }
  if (tabSage) tabSage.addEventListener('click', function() { switchDispatchMode('sage'); });

  var sageRefreshBtn = document.getElementById('rd-sage-refresh-btn');
  if (sageRefreshBtn) {
    sageRefreshBtn.addEventListener('click', function() {
      fetchSageParcels();
      toast('🔄 Updated Sage parcel orders');
    });
  }

  function getCategoryEmoji(cat) {
    var map = {
      documents: '📄 Documents',
      food: '🍱 Food / Lunch',
      keys: '🔑 Keys',
      medicine: '💊 Medicine',
      clothes: '👕 Clothes',
      repeat: '🔁 Repeat / Stock',
      box: '📦 Box / Parcel',
      electronics: '📱 Electronics'
    };
    return map[cat] || ('📦 ' + (cat || 'Package'));
  }

  function cleanSageDisplayNote(rawNotes) {
    return String(rawNotes || '')
      .replace(/\[HANDOVER_PIN:[^\]]+\]/g, '')
      .replace(/\[PAYMENT_BY:[^\]]+\]/g, '')
      .replace(/\[PHOTO:[^\]]+\]/g, '')
      .replace(/\bReceiver Drop PIN:\s*\d{4}/gi, '')
      .replace(/\s*\|\s*/g, ' • ')
      .replace(/^[\s•]+|[\s•]+$/g, '')
      .trim();
  }

  function escSageNoteHtml(str) {
    return String(str || '').replace(/[&<>"']/g, function(ch) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch];
    });
  }

  async function fetchSageParcels() {
    var rId = state.riderId || localStorage.getItem('ridelot_rider_id');
    try {
      // 1. Fetch available pending parcels created within the last 4 hours (avoid stale/cached orders)
      var recentCutoff = new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString();
      var pendingParcels = await sbFetch('sage_parcels?status=eq.pending&created_at=gte.' + recentCutoff + '&order=created_at.desc&limit=20') || [];

      // Sort pending parcels by proximity to driver if GPS is known
      if (state.lat && state.lng && pendingParcels.length > 0 && typeof haversineKm === 'function') {
        pendingParcels.sort(function(a, b) {
          var da = (a.pickup_lat && a.pickup_lng) ? haversineKm(state.lat, state.lng, a.pickup_lat, a.pickup_lng) : 9999;
          var db = (b.pickup_lat && b.pickup_lng) ? haversineKm(state.lat, state.lng, b.pickup_lat, b.pickup_lng) : 9999;
          return da - db;
        });
      }

      // 2. Fetch any assigned or in-transit delivery for this captain
      var activeParcels = [];
      if (rId) {
        activeParcels = await sbFetch('sage_parcels?driver_id=eq.' + rId + '&status=in.(assigned,picked_up,in_transit)&order=created_at.desc&limit=5') || [];
      }

      currentActiveSageParcel = (activeParcels && activeParcels.length > 0) ? activeParcels[0] : null;
      currentSageParcelsList = pendingParcels;
      syncSageTrackerBooking(currentActiveSageParcel);

      // Update badge
      var sageBadge = document.getElementById('rd-sage-badge');
      if (sageBadge) {
        var totalCount = pendingParcels.length + (currentActiveSageParcel ? 1 : 0);
        sageBadge.textContent = totalCount > 0 ? totalCount : '0';
        sageBadge.style.background = currentActiveSageParcel ? '#f59e0b' : '#10b981';
      }

      var statAvail = document.getElementById('rd-sage-stat-avail');
      if (statAvail) statAvail.textContent = pendingParcels.length + ' Orders';

      var statActive = document.getElementById('rd-sage-stat-active');
      if (statActive) statActive.textContent = (activeParcels.length > 0 ? activeParcels.length : 0) + ' In Progress';

      // Chime if new available order arrived
      if (pendingParcels.length > lastSageCount && lastSageCount !== 0) {
        playRideRequestAudioChime();
        if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
        toast('📦 New Sage Parcel delivery request available!');
      }
      lastSageCount = pendingParcels.length;

      renderSageParcelsUI();
    } catch(err) {
      console.warn('fetchSageParcels note:', err);
    }
  }

  function renderSageParcelsUI() {
    var activeContainer = document.getElementById('rd-sage-active-container');
    var listContainer = document.getElementById('rd-sage-parcels-list');

    // 1. Render Active Delivery Card
    if (activeContainer) {
      if (currentActiveSageParcel) {
        var p = currentActiveSageParcel;
        var isPickedUp = p.status === 'picked_up' || p.status === 'in_transit';

        // Extract handover PIN from notes if available
        var handoverPin = '';
        if (p.notes) {
          var m = p.notes.match(/\[HANDOVER_PIN:\s*(\d{4})\]/);
          if (m) handoverPin = m[1];
        }

        var isPaymentByReceiver = (p.notes && p.notes.includes('[PAYMENT_BY: RECEIVER'));
        var activeCleanNote = cleanSageDisplayNote(p.notes);

        var pickupNavUrl = p.pickup_lat && p.pickup_lng
          ? ('https://www.google.com/maps/dir/?api=1&destination=' + p.pickup_lat + ',' + p.pickup_lng)
          : ('https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(p.pickup_address || ''));

        var dropNavUrl = p.drop_lat && p.drop_lng
          ? ('https://www.google.com/maps/dir/?api=1&destination=' + p.drop_lat + ',' + p.drop_lng)
          : ('https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(p.drop_address || ''));

        activeContainer.style.display = 'block';
        activeContainer.innerHTML =
          '<div style="background:#fff; border:2px solid #10b981; border-radius:16px; padding:16px; box-shadow:0 4px 18px rgba(16,185,129,0.15);">' +
            '<div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:12px; border-bottom:1px solid #e2e8f0; padding-bottom:10px;">' +
              '<div>' +
                '<span style="font-size:10.5px; font-weight:800; background:' + (isPickedUp ? '#10b981' : '#f59e0b') + '; color:#fff; padding:3px 8px; border-radius:99px; text-transform:uppercase;">' +
                  (isPickedUp ? '🚀 IN TRANSIT TO DROP' : '🛵 HEADING TO PICKUP') +
                '</span>' +
                '<h3 style="margin:6px 0 0; font-size:15px; font-weight:900; color:#0f172a;">' + getCategoryEmoji(p.package_category) + '</h3>' +
              '</div>' +
              '<div style="text-align:right;">' +
                '<span style="font-size:10px; font-weight:700; color:#64748b;">EARNINGS</span>' +
                '<div style="font-size:20px; font-weight:900; color:#10b981;">₹' + (p.fare || '0') + '</div>' +
              '</div>' +
            '</div>' +

            // Step 1: Pickup Info
            '<div style="background:#f8fafc; border:1px solid ' + (isPickedUp ? '#cbd5e1' : '#10b981') + '; border-radius:12px; padding:12px; margin-bottom:10px;">' +
              '<div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">' +
                '<strong style="font-size:12px; color:#0f172a;">📍 1. Pickup Door (Sender)</strong>' +
                (isPickedUp ? '<span style="color:#10b981; font-weight:800; font-size:11px;">✅ Picked Up</span>' : '<span style="color:#f59e0b; font-weight:800; font-size:11px;">Active Step</span>') +
              '</div>' +
              '<div style="font-size:12px; color:#334155; margin-bottom:4px;">' + (p.pickup_address || 'Pickup location') + '</div>' +
              '<div style="font-size:11.5px; color:#64748b;">Sender: <strong>' + (p.sender_name || 'Sender') + '</strong> ' + (p.sender_phone ? ('(' + p.sender_phone + ')') : '') + '</div>' +
              (activeCleanNote ? ('<div style="background:#fffbeb; border:1px solid #fde68a; border-radius:8px; padding:7px 9px; margin-top:6px; font-size:11px; font-weight:700; color:#92400e; word-break:break-word;">📋 ' + escSageNoteHtml(activeCleanNote) + '</div>') : '') +

              (!isPickedUp ? (
                // Payment prompt at pickup
                (!isPaymentByReceiver
                  ? '<div style="background:#ecfdf5; border:1.5px solid #10b981; border-radius:8px; padding:8px 10px; margin-top:8px; font-size:12px; font-weight:900; color:#064e3b; display:flex; align-items:center; gap:6px;"><span>💰 Collect ₹' + (p.fare || '0') + ' from SENDER at pickup (Cash/UPI)</span></div>'
                  : '<div style="background:#f8fafc; border:1px solid #cbd5e1; border-radius:8px; padding:7px 10px; margin-top:8px; font-size:11px; font-weight:700; color:#475569;">ℹ️ Do NOT collect money at pickup. Fare will be collected from RECEIVER at drop.</div>'
                ) +
                '<div style="display:flex; gap:8px; margin-top:10px;">' +
                  (p.sender_phone ? ('<a href="tel:' + p.sender_phone + '" style="flex:1; background:#0f172a; color:#fff; text-decoration:none; padding:8px; border-radius:8px; font-size:11px; font-weight:800; text-align:center;">📞 Call Sender</a>') : '') +
                  '<a href="' + pickupNavUrl + '" target="_blank" style="flex:1; background:#3b82f6; color:#fff; text-decoration:none; padding:8px; border-radius:8px; font-size:11px; font-weight:800; text-align:center;">🗺️ Maps Directions</a>' +
                '</div>' +
                '<div style="margin-top:12px; padding-top:10px; border-top:1px dashed #cbd5e1;">' +
                  '<label style="font-size:11px; font-weight:800; color:#0f172a; display:block; margin-bottom:4px;">🔑 Ask Sender for 4-Digit Pickup PIN</label>' +
                  '<div style="display:flex; gap:8px;">' +
                    '<input type="tel" id="rd-input-sage-pickup-pin" maxlength="4" placeholder="e.g. 1234" style="flex:1; padding:8px 12px; border:1.5px solid #94a3b8; border-radius:8px; font-size:15px; font-weight:800; letter-spacing:3px; text-align:center;">' +
                    '<button type="button" id="rd-btn-sage-confirm-pickup" style="flex:1.5; background:#10b981; color:#fff; border:none; border-radius:8px; font-size:12px; font-weight:800; cursor:pointer;">Confirm Pickup</button>' +
                  '</div>' +
                  '<div id="rd-sage-pickup-err" style="color:#ef4444; font-size:10.5px; font-weight:700; margin-top:4px; display:none;"></div>' +
                '</div>'
              ) : '') +
            '</div>' +

            // Step 2: Drop Info
            '<div style="background:' + (isPickedUp ? '#ecfdf5' : '#f8fafc') + '; border:1.5px solid ' + (isPickedUp ? '#10b981' : '#e2e8f0') + '; border-radius:12px; padding:12px; margin-bottom:12px;">' +
              '<div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:4px;">' +
                '<strong style="font-size:12px; color:#0f172a;">🎯 2. Drop Door (Receiver)</strong>' +
                (isPickedUp ? '<span style="color:#10b981; font-weight:800; font-size:11px;">Deliver Now</span>' : '<span style="color:#94a3b8; font-weight:700; font-size:11px;">Pending Pickup</span>') +
              '</div>' +
              '<div style="font-size:12px; color:#334155; margin-bottom:4px;">' + (p.drop_address || 'Drop location') + '</div>' +
              '<div style="font-size:11.5px; color:#64748b;">Receiver: <strong>' + (p.receiver_name || 'Receiver') + '</strong> ' + (p.receiver_phone ? ('(' + p.receiver_phone + ')') : '') + '</div>' +

              (isPickedUp ? (
                // Payment prompt at drop
                (isPaymentByReceiver
                  ? '<div style="background:#fef3c7; border:1.5px solid #f59e0b; border-radius:8px; padding:8px 10px; margin-top:8px; font-size:12px; font-weight:900; color:#92400e; display:flex; align-items:center; gap:6px;"><span>💰 Collect ₹' + (p.fare || '0') + ' Cash/UPI from RECEIVER before handover!</span></div>'
                  : '<div style="background:#f1f5f9; border:1px solid #cbd5e1; border-radius:8px; padding:7px 10px; margin-top:8px; font-size:11px; font-weight:800; color:#0f172a;">✅ Fare already collected from Sender — DO NOT ask receiver for cash.</div>'
                ) +
                '<div style="display:flex; gap:8px; margin-top:10px;">' +
                  (p.receiver_phone ? ('<a href="tel:' + p.receiver_phone + '" style="flex:1; background:#0f172a; color:#fff; text-decoration:none; padding:8px; border-radius:8px; font-size:11px; font-weight:800; text-align:center;">📞 Call Receiver</a>') : '') +
                  '<a href="' + dropNavUrl + '" target="_blank" style="flex:1; background:#3b82f6; color:#fff; text-decoration:none; padding:8px; border-radius:8px; font-size:11px; font-weight:800; text-align:center;">🗺️ Maps Directions</a>' +
                '</div>' +
                '<div style="margin-top:12px; padding-top:10px; border-top:1px dashed #a7f3d0;">' +
                  '<label style="font-size:11px; font-weight:800; color:#064e3b; display:block; margin-bottom:4px;">🔒 Ask Receiver for 4-Digit Handover PIN</label>' +
                  '<div style="display:flex; gap:8px;">' +
                    '<input type="tel" id="rd-input-sage-drop-pin" maxlength="4" placeholder="e.g. 5678" style="flex:1; padding:8px 12px; border:1.5px solid #10b981; border-radius:8px; font-size:15px; font-weight:800; letter-spacing:3px; text-align:center;">' +
                    '<button type="button" id="rd-btn-sage-confirm-delivery" style="flex:1.5; background:#047857; color:#fff; border:none; border-radius:8px; font-size:12px; font-weight:800; cursor:pointer;">Complete Delivery</button>' +
                  '</div>' +
                  '<div id="rd-sage-drop-err" style="color:#ef4444; font-size:10.5px; font-weight:700; margin-top:4px; display:none;"></div>' +
                '</div>'
              ) : '') +
            '</div>' +

            // Radar & Actions Footer
            '<div style="display:flex; justify-content:space-between; align-items:center; font-size:11px;">' +
              '<a href="track.html?id=' + p.id + '" target="_blank" style="color:#3b82f6; font-weight:700; text-decoration:none;">🗺️ Open Live Radar Tracking &rarr;</a>' +
              '<button type="button" id="rd-btn-sage-cancel-del" style="background:transparent; border:none; color:#ef4444; font-size:11px; font-weight:700; cursor:pointer;">Cancel Delivery</button>' +
            '</div>' +
          '</div>';

        // Wire pickup confirmation button
        var confPickupBtn = document.getElementById('rd-btn-sage-confirm-pickup');
        if (confPickupBtn) {
          confPickupBtn.addEventListener('click', async function() {
            var pinInput = document.getElementById('rd-input-sage-pickup-pin');
            var errEl = document.getElementById('rd-sage-pickup-err');
            var entered = (pinInput ? pinInput.value : '').trim();
            var expected = (p.permanent_ride_pin || '').trim();

            if (expected && entered !== expected) {
              if (errEl) {
                errEl.textContent = '❌ Incorrect PIN. Ask sender for 4-digit Pickup PIN.';
                errEl.style.display = 'block';
              }
              return;
            }

            try {
              confPickupBtn.textContent = '⏳ Confirming...';
              confPickupBtn.disabled = true;
              await sbFetch('sage_parcels?id=eq.' + p.id, {
                method: 'PATCH',
                body: { status: 'in_transit' }
              });
              syncSageTrackerBooking({ id: p.id, status: 'in_transit' });
              toast('✅ Pickup verified! Now deliver to drop location.');
              fetchSageParcels();
            } catch(e) {
              alert('Error confirming pickup: ' + e.message);
              confPickupBtn.textContent = 'Confirm Pickup';
              confPickupBtn.disabled = false;
            }
          });
        }

        // Wire delivery completion button
        var confDelBtn = document.getElementById('rd-btn-sage-confirm-delivery');
        if (confDelBtn) {
          confDelBtn.addEventListener('click', async function() {
            var pinInput = document.getElementById('rd-input-sage-drop-pin');
            var errEl = document.getElementById('rd-sage-drop-err');
            var entered = (pinInput ? pinInput.value : '').trim();

            if (handoverPin && entered !== handoverPin) {
              if (errEl) {
                errEl.textContent = '❌ Incorrect Handover PIN. Ask receiver for 4-digit PIN.';
                errEl.style.display = 'block';
              }
              return;
            }

            try {
              confDelBtn.textContent = '⏳ Completing...';
              confDelBtn.disabled = true;

              // 1. Mark parcel as delivered in Supabase
              await sbFetch('sage_parcels?id=eq.' + p.id, {
                method: 'PATCH',
                body: { status: 'delivered' }
              });
              syncSageTrackerBooking(null);

              // 2. Set driver status available in riders
              if (state.riderId) {
                await sbFetch('riders?id=eq.' + state.riderId, {
                  method: 'PATCH',
                  body: { status: 'available', updated_at: new Date().toISOString() }
                });
                setPill('available');
              }

              // 3. Credit fare to Driver Wallet (0% commission for pass holders)
              var fareNum = parseFloat(p.fare || 0);
              var curBal = parseFloat(localStorage.getItem('rydealot_driver_wallet_balance') || '0');
              var passInfo = isDriverPassActive();
              var commFee = 0;
              if (!isDriverCommissionEnabled() || passInfo.active) {
                // Pure SaaS or Pass Active: 0% commission
                commFee = 0;
              } else {
                var commCfg = JSON.parse(localStorage.getItem('rydealot_comm_config') || '{"perTrip":25}');
                commFee = Math.min(Math.round(fareNum * 0.1), commCfg.perTrip || 25);
              }
              var netEarning = Math.max(0, fareNum - commFee);
              var newBal = curBal + netEarning;
              localStorage.setItem('rydealot_driver_wallet_balance', newBal.toFixed(0));
              if (typeof window.syncWalletBalanceDisplay === 'function') window.syncWalletBalanceDisplay(newBal);

              // Daily trip increment
              if (typeof window.incrementDailySprintCount === 'function') {
                window.incrementDailySprintCount();
              }

              if (commFee === 0) {
                toast('🎉 Delivery Complete! Full ₹' + fareNum + ' earned (0% Commission Pass Active)!', 5000);
              } else {
                toast('🎉 Delivery Complete! ₹' + netEarning + ' added to wallet (Platform fee: ₹' + commFee + ').', 5000);
              }
              if (navigator.vibrate) navigator.vibrate([100, 50, 100, 50, 200]);
              fetchSageParcels();
            } catch(e) {
              alert('Error completing delivery: ' + e.message);
              confDelBtn.textContent = 'Complete Delivery';
              confDelBtn.disabled = false;
            }
          });
        }

        // Wire cancel delivery button
        var cancelDelBtn = document.getElementById('rd-btn-sage-cancel-del');
        if (cancelDelBtn) {
          cancelDelBtn.addEventListener('click', function() {
            showAppConfirmModal({
              icon: '📦',
              title: 'Cancel Parcel Delivery?',
              message: 'Are you sure you want to cancel this parcel delivery? It will be released for another captain.',
              confirmText: 'Yes, Cancel Delivery',
              cancelText: 'Keep Delivery',
              danger: true,
              onConfirm: async function() {
                try {
                  await sbFetch('sage_parcels?id=eq.' + p.id, {
                    method: 'PATCH',
                    body: { status: 'pending', driver_id: null, driver_name: null, driver_phone: null, driver_vehicle: null }
                  });
                  syncSageTrackerBooking(null);
                  if (state.riderId) {
                    await sbFetch('riders?id=eq.' + state.riderId, {
                      method: 'PATCH',
                      body: { status: 'available', updated_at: new Date().toISOString() }
                    });
                    setPill('available');
                  }
                  toast('Delivery cancelled and released for dispatch.');
                  fetchSageParcels();
                } catch(e) {
                  toast('Could not cancel: ' + e.message);
                }
              }
            });
          });
        }
      } else {
        activeContainer.style.display = 'none';
        activeContainer.innerHTML = '';
      }
    }

    // 2. Render Available Parcels List
    if (listContainer) {
      if (!currentSageParcelsList || currentSageParcelsList.length === 0) {
        listContainer.innerHTML = '<div class="empty-state">No parcel orders nearby right now. Stay online to receive incoming requests.</div>';
        return;
      }

      listContainer.innerHTML = currentSageParcelsList.map(function(p) {
        var isNearby = false;
        var pickupDistText = '';
        if (state.lat && state.lng && p.pickup_lat && p.pickup_lng) {
          var d = haversineKm(state.lat, state.lng, p.pickup_lat, p.pickup_lng);
          isNearby = d <= 2.5;
          pickupDistText = ' <span style="color:#3b82f6; font-weight:700;">(' + d.toFixed(1) + ' km away)</span>';
        }

        var isPaymentByReceiver = (p.notes && p.notes.includes('[PAYMENT_BY: RECEIVER'));
        var paymentBadge = isPaymentByReceiver
          ? '<span style="background:#fef3c7; color:#92400e; font-size:10px; font-weight:800; padding:2px 6px; border-radius:4px; border:1px solid #fde68a;">🎯 Receiver Pays (COD)</span>'
          : '<span style="background:#eff6ff; color:#1e40af; font-size:10px; font-weight:800; padding:2px 6px; border-radius:4px; border:1px solid #bfdbfe;">🟢 Sender Pays</span>';

        var cleanNote = cleanSageDisplayNote(p.notes);

        return '<div style="background:#fff; border:1.5px solid ' + (isNearby ? '#10b981' : 'var(--border)') + '; border-radius:14px; padding:14px; margin-bottom:10px; box-shadow:0 2px 8px rgba(0,0,0,0.03);">' +
          '<div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">' +
            '<div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">' +
              '<span style="font-size:13px; font-weight:900; color:#0f172a;">' + getCategoryEmoji(p.package_category) + '</span>' +
              paymentBadge +
              (isNearby ? '<span style="background:#ecfdf5; color:#047857; font-size:10px; font-weight:800; padding:2px 6px; border-radius:4px; border:1px solid #a7f3d0;">⚡ Nearby (&le;2.5 km)</span>' : '') +
            '</div>' +
            '<span style="font-size:16px; font-weight:900; color:#10b981;">₹' + (p.fare || '0') + '</span>' +
          '</div>' +
          '<div style="font-size:11.5px; color:#334155; line-height:1.5; margin-bottom:10px;">' +
            '<div><strong>📍 Pickup:</strong> ' + (p.pickup_address || 'Pickup location') + pickupDistText + '</div>' +
            '<div><strong>🎯 Drop:</strong> ' + (p.drop_address || 'Drop location') + '</div>' +
            (cleanNote ? ('<div style="color:#64748b; font-size:10.5px; margin-top:2px;"><em>Note: ' + escSageNoteHtml(cleanNote) + '</em></div>') : '') +
          '</div>' +
          '<button type="button" class="btn btn-accept-sage" data-id="' + p.id + '" style="background:#10b981; color:#fff; border:none; padding:10px; border-radius:10px; font-size:12.5px; font-weight:900; cursor:pointer; width:100%; display:flex; align-items:center; justify-content:center; gap:6px;">' +
            '<span>🚀 Accept Delivery (₹' + (p.fare || '0') + ')</span>' +
          '</button>' +
        '</div>';
      }).join('');

      // Wire accept buttons
      Array.prototype.forEach.call(listContainer.querySelectorAll('.btn-accept-sage'), function(btn) {
        btn.addEventListener('click', async function() {
          var parcelId = btn.getAttribute('data-id');
          if (!state.riderId) {
            toast('Please complete your driver profile first.');
            return;
          }
          if (state.isBanned) {
            toast('🚫 Suspended accounts cannot accept parcel deliveries.');
            return;
          }
          if (!state.isKycVerified) {
            toast('🔒 Complete & verify KYC documents before accepting deliveries.');
            return;
          }
          if (currentActiveSageParcel) {
            toast('⚠️ You already have an active parcel delivery in progress!');
            return;
          }

          var passInfo = isDriverPassActive();
          var subCfg = {};
          try { subCfg = JSON.parse(localStorage.getItem('rydealot_sub_config') || '{"daily":25,"weekly":150,"promo":"off"}'); } catch(e) { subCfg = { daily: 25, weekly: 150, promo: 'off' }; }
          var isPromo = isDriverPassPromoFree().active;
          var curBal = parseFloat(localStorage.getItem('rydealot_driver_wallet_balance') || '0');

          if (!passInfo.active && !isPromo && curBal < (subCfg.daily || 25)) {
            toast('⚠️ Active Delivery Pass required to accept Sage Parcels! Activate Daily Pass (₹25) or Weekly Pass (₹150).', 4500);
            if (typeof window.openDriverWallet === 'function') {
              window.openDriverWallet();
            }
            return;
          }

          var captName = localStorage.getItem('ridelot_rider_name') || 'Captain';
          var captPhone = localStorage.getItem('ridelot_rider_phone') || '';
          var captVehicle = (localStorage.getItem('ridelot_rider_vlabel') || 'Bike') + ' (' + (localStorage.getItem('ridelot_rider_plate') || '') + ')';

          btn.textContent = '⏳ Accepting...';
          btn.disabled = true;

          try {
            var pRes = await sbFetch('sage_parcels?id=eq.' + parcelId + '&status=eq.pending', {
              method: 'PATCH',
              body: {
                status: 'assigned',
                driver_id: state.riderId,
                driver_name: captName,
                driver_phone: captPhone,
                driver_vehicle: captVehicle
              }
            });
            if (pRes && typeof pRes.updated === 'number' && pRes.updated === 0) {
              toast('⚠️ Another captain already accepted this parcel.');
              btn.disabled = false;
              fetchSageParcels();
              return;
            }

            await sbFetch('riders?id=eq.' + state.riderId, {
              method: 'PATCH',
              body: { status: 'busy', updated_at: new Date().toISOString() }
            });
            setPill('busy');
            syncSageTrackerBooking({ id: parcelId, status: 'assigned' });

            toast('✅ Parcel accepted! Proceed to pickup door.');
            switchDispatchMode('sage');
            fetchSageParcels();
          } catch(err) {
            alert('Could not accept parcel: ' + err.message);
            btn.textContent = 'Accept Delivery';
            btn.disabled = false;
            fetchSageParcels();
          }
        });
      });
    }
  }

  async function loadDriverTripHistory() {
    var listEl = document.getElementById('rd-trips-history-list');
    var totalTripsEl = document.getElementById('rd-hist-total-trips');
    var totalEarningsEl = document.getElementById('rd-hist-total-earnings');
    if (!listEl) return;
    listEl.innerHTML = '<div style="text-align:center; padding:30px; color:var(--text-mute); font-size:12px;">⏳ Loading your trip history...</div>';

    var rId = state.riderId || localStorage.getItem('ridelot_rider_id');
    if (!rId) {
      listEl.innerHTML = '<div class="empty-state">No active driver profile found.</div>';
      return;
    }

    try {
      var rows = await sbFetch('bookings?rider_id=eq.' + rId + '&order=created_at.desc&limit=40');
      if (!rows || rows.length === 0) {
        listEl.innerHTML = '<div class="empty-state">No trips recorded yet. Complete rides to view them here!</div>';
        if (totalTripsEl) totalTripsEl.textContent = '0';
        if (totalEarningsEl) totalEarningsEl.textContent = '₹0';
        return;
      }

      var completedTrips = rows.filter(function(r){ return r.status === 'completed'; });
      var totalEarnings = completedTrips.reduce(function(sum, r){ return sum + parseFloat(r.fare || 0); }, 0);

      if (totalTripsEl) totalTripsEl.textContent = completedTrips.length;
      if (totalEarningsEl) totalEarningsEl.textContent = '₹' + totalEarnings.toFixed(0);

      var html = '';
      rows.forEach(function(b) {
        var dateStr = new Date(b.created_at).toLocaleDateString('en-IN', {
          day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'
        });
        var statusColor = b.status === 'completed' ? '#10b981' : (b.status === 'cancelled' ? '#ef4444' : '#3b82f6');
        var statusBg = b.status === 'completed' ? '#ecfdf5' : (b.status === 'cancelled' ? '#fef2f2' : '#eff6ff');
        var vLabel = b.vehicle_type === 'bike' ? '🏍️ Bike' : (b.vehicle_type === 'auto' ? '🛺 Auto' : (b.vehicle_type === 'auto_share' ? '👥 Auto Share' : '🚗 Cab'));

        html += '<div style="background:var(--card); border:1.5px solid var(--border); border-radius:12px; padding:12px; display:flex; flex-direction:column; gap:6px;">' +
          '<div style="display:flex; justify-content:space-between; align-items:center;">' +
            '<span style="font-size:12.5px; font-weight:800; color:var(--text);">' + vLabel + ' • ' + (b.user_name || 'Passenger') + '</span>' +
            '<span style="font-size:10px; font-weight:800; padding:2px 7px; border-radius:99px; background:' + statusBg + '; color:' + statusColor + '; text-transform:uppercase;">' + b.status + '</span>' +
          '</div>' +
          '<div style="font-size:12px; font-weight:700; color:var(--text);">' + (b.pickup_label || 'Pickup') + ' &rarr; ' + (b.drop_label || 'Destination') + '</div>' +
          '<div style="display:flex; justify-content:space-between; align-items:center; font-size:11px; color:var(--text-mute); border-top:1px solid var(--border); padding-top:6px; margin-top:2px;">' +
            '<span>🕐 ' + dateStr + '</span>' +
            '<span style="font-size:14px; font-weight:900; color:#10b981;">₹' + (b.fare || '0') + '</span>' +
          '</div>' +
        '</div>';
      });

      listEl.innerHTML = html;
    } catch(e) {
      listEl.innerHTML = '<div class="empty-state" style="color:var(--red);">Could not load trips.</div>';
    }
  }
  window.loadDriverTripHistory = loadDriverTripHistory;

  // ---------- init ----------
  async function init(){
    await syncDriverPlatformServices();
    loadProfileFromCache();
    if(state.riderId){
      try{
        var rows = await sbFetch('riders?id=eq.' + state.riderId);
        var row = rows && rows[0];
        if(!row){
          localStorage.removeItem('ridelot_rider_id');
          state.riderId = null;
          var setupS = document.getElementById('rd-setup-section');
          var mainS = document.getElementById('rd-main-section');
          if (setupS) setupS.style.display = 'flex';
          if (mainS) mainS.style.display = 'none';
        } else {
          loadProfileIntoForm(row);
          showMain(row);
          return;
        }
      } catch(err){
        console.error('Rider init note:', err);
        localStorage.removeItem('ridelot_rider_id');
        state.riderId = null;
        var setupS2 = document.getElementById('rd-setup-section');
        var mainS2 = document.getElementById('rd-main-section');
        if (setupS2) setupS2.style.display = 'flex';
        if (mainS2) mainS2.style.display = 'none';
      }
    } else {
      var setupS3 = document.getElementById('rd-setup-section');
      var mainS3 = document.getElementById('rd-main-section');
      if (setupS3) setupS3.style.display = 'flex';
      if (mainS3) mainS3.style.display = 'none';
    }
    fetchSageParcels();
  }
  init();
})();

// ===================== USER APP (own IIFE, kept separate from rider app) =====================
(function(){
  var CLOUDFLARE_D1_WORKER = (typeof window !== 'undefined' && window.location && /^https?:$/.test(window.location.protocol) && !/(github\.io|pages\.dev)$/i.test(window.location.hostname))
    ? (window.location.origin + '/api/d1')
    : 'https://rydealot-api.rydealotoffical.workers.dev';
  var SUPABASE_URL = CLOUDFLARE_D1_WORKER;
  var SUPABASE_ANON_KEY = 'rydealot_d1_edge_key';

  async function d1PostgrestCall(path, opts) {
    try {
      return await sharedD1PostgrestCall(path, opts);
    } catch (e) {
      if (opts && opts.method && opts.method.toUpperCase() !== 'GET') throw e;
      return null;
    }
  }

  async function sbFetch(path, options){
    return await d1PostgrestCall(path, options);
  }

  // Early exit: if user/passenger UI elements don't exist on this page (e.g. driver.html), skip passenger IIFE
  if (!document.getElementById('user-app-root') && !document.getElementById('screen-login')) return;

  // ---------------- inline icon library (no external font dependency) ----------------
  var ICONS = {
    'arrow-left': '<path d="M19 12H5M12 19l-7-7 7-7"/>',
    'bell': '<path d="M6 8a6 6 0 1112 0c0 3 1 4 1.5 5.5H4.5C5 12 6 11 6 8z"/><path d="M9.5 17a2.5 2.5 0 005 0"/>',
    'car': '<path d="M3 13l1.5-4.5A2 2 0 016.4 7h11.2a2 2 0 011.9 1.5L21 13"/><rect x="2.5" y="13" width="19" height="5.5" rx="1.5"/><circle cx="7" cy="18.5" r="1.5"/><circle cx="17" cy="18.5" r="1.5"/>',
    'cash': '<rect x="2.5" y="6" width="19" height="12" rx="2"/><circle cx="12" cy="12" r="3"/><path d="M6 9v0M18 15v0"/>',
    'check': '<path d="M5 12l5 5L20 7"/>',
    'chevron-right': '<path d="M9 6l6 6-6 6"/>',
    'circle-check': '<circle cx="12" cy="12" r="9"/><path d="M8.5 12.5l2.3 2.3L16 10"/>',
    'clock': '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/>',
    'credit-card': '<rect x="2.5" y="5.5" width="19" height="13" rx="2"/><path d="M2.5 10h19"/><path d="M6 14.5h4"/>',
    'headset': '<path d="M4 13a8 8 0 0116 0"/><rect x="3" y="13" width="4" height="6" rx="1.5"/><rect x="17" y="13" width="4" height="6" rx="1.5"/><path d="M19 19v1a3 3 0 01-3 3h-3"/>',
    'home': '<path d="M4 11.5L12 4l8 7.5"/><path d="M6 10v9.5a1 1 0 001 1h10a1 1 0 001-1V10"/><path d="M10 20v-5h4v5"/>',
    'logout': '<path d="M9 7V5.5A1.5 1.5 0 0110.5 4h6A1.5 1.5 0 0118 5.5v13a1.5 1.5 0 01-1.5 1.5h-6A1.5 1.5 0 019 18.5V17"/><path d="M3 12h11.5"/><path d="M11.5 8.5L15 12l-3.5 3.5"/>',
    'map-pin': '<path d="M12 21s7-6.2 7-11.5a7 7 0 10-14 0C5 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>',
    'message-circle': '<path d="M4 12a8 8 0 1114.5 4.6L20 20l-4-1.2A8 8 0 014 12z"/>',
    'motorbike': '<circle cx="6" cy="17" r="3"/><circle cx="18" cy="17" r="3"/><path d="M6 17l3-7h4l1 3M13 10l2.5 7M9 17h9"/><circle cx="15.5" cy="7" r="1.2"/>',
    'phone': '<path d="M5 4.5h3.5L10 9l-2 1.5a11 11 0 005.5 5.5L15 14l4.5 1.5V19a1.5 1.5 0 01-1.5 1.5C10.5 20.5 3.5 13.5 3.5 6A1.5 1.5 0 015 4.5z"/>',
    'qrcode': '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM19 14h2v2M14 19h2v2M19 19h2v2"/>',
    'user': '<circle cx="12" cy="8" r="3.5"/><path d="M5 20c0-3.5 3-6 7-6s7 2.5 7 6"/>',
    'user-circle': '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="10" r="2.7"/><path d="M6.5 18a6 6 0 0111 0"/>',
    'x': '<path d="M6 6l12 12M18 6L6 18"/>'
  };

  function iconSvg(name){
    var inner = ICONS[name] || '';
    return '<svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" style="display:inline-block;vertical-align:-0.15em;">'+inner+'</svg>';
  }

  function replaceIconPlaceholders(){
    Array.prototype.forEach.call(document.querySelectorAll('i.ti'), function(el){
      var cls = el.className.match(/ti-([a-z0-9-]+)/);
      if(!cls) return;
      var name = cls[1];
      var holder = document.createElement('span');
      holder.className = el.className;
      if(el.getAttribute('style')) holder.setAttribute('style', el.getAttribute('style'));
      holder.innerHTML = iconSvg(name);
      holder.style.color = 'inherit';
      if(el.hasAttribute('aria-hidden')) holder.setAttribute('aria-hidden','true');
      el.replaceWith(holder);
    });
  }
  replaceIconPlaceholders();

  // ---------------- app state ----------------
  var state = {
    userName: '',
    pickup: 'Pickup point',
    drop: 'Drop point',
    lat: null,
    lng: null,
    selectedRideType: 'bike',
    selectedEscortPlan: 'none',
    realRiderCount: 0,
    activeBookingId: null,
    activeRider: null,
    activeType: null,
    activePrice: null,
    currentRider: null,
    currentType: null,
    currentFare: null,
    lastKnownStatus: null,
    exitAnimationPlayed: false,
    trackAnimPlayed: false,
    bookingPollTimer: null,
    map: null,
    driverMarker: null,
    passengerMarker: null,
    destLat: null,
    destLng: null,
    destMap: null,
    destMarker: null,
    isBookingInProgress: false
  };

  function saveLotState() {
    try {
      localStorage.setItem('rydealot_lot_state', JSON.stringify({
        active: true,
        userName: state.userName,
        pickup: state.pickup,
        drop: state.drop,
        lat: state.lat,
        lng: state.lng,
        destLat: state.destLat,
        destLng: state.destLng,
        tripDistanceKm: state.tripDistanceKm,
        tripDurationMin: state.tripDurationMin,
        selectedRideType: state.selectedRideType || 'bike',
        timestamp: Date.now()
      }));
    } catch(e) {}
  }

  function clearLotState() {
    try {
      localStorage.removeItem('rydealot_lot_state');
    } catch(e) {}
  }

  function toast(msg, ms){
    var t = document.getElementById('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(t._timer);
    t._timer = setTimeout(function(){ t.classList.remove('show'); }, ms || 2200);
  }

  // ---------------- screen navigation ----------------
  function showScreen(id){
    Array.prototype.forEach.call(document.querySelectorAll('.screen'), function(s){
      s.classList.remove('active');
      s.style.display = 'none';
    });
    var target = document.getElementById(id);
    if (target) {
      target.classList.add('active');
      target.style.display = 'flex';
    }
    if (id === 'screen-login') {
      if (typeof window.initSetupMap === 'function') window.initSetupMap();
      setTimeout(function(){
        if (typeof state !== 'undefined' && state && state.destMap) state.destMap.invalidateSize();
      }, 100);
    }
    if (id === 'screen-lot') {
      if (typeof window.setLotViewMode === 'function') {
        window.setLotViewMode(localStorage.getItem('rydealot_lot_view_mode') || 'lot');
      }
    }
  }

  function setActiveTab(name){
    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function(t){
      t.classList.toggle('active', t.getAttribute('data-tab') === name);
    });
  }

  // Fixed test coordinates so testers don't need to share their real GPS.
  // Close together (a few hundred metres apart) so a rider and a user who
  // both pick the same test point actually show up near each other.
  var TEST_LOCATIONS = {
    A: { lat: 12.9716, lng: 77.5946 },
    B: { lat: 12.9740, lng: 77.5970 },
    C: { lat: 12.9690, lng: 77.5920 }
  };
  var locationMode = 'real';

  Array.prototype.forEach.call(document.querySelectorAll('.loc-mode-btn'), function(btn){
    btn.addEventListener('click', function(){
      locationMode = btn.getAttribute('data-mode');
      Array.prototype.forEach.call(document.querySelectorAll('.loc-mode-btn'), function(b){
        b.classList.toggle('selected', b === btn);
      });
      var isTest = locationMode === 'test';
      var sel = document.getElementById('test-location-select');
      var help = document.getElementById('test-loc-help');
      if (sel) sel.style.display = isTest ? 'block' : 'none';
      if (help) help.style.display = isTest ? 'block' : 'none';
      
      var loginBtn = document.getElementById('login-btn');
      if (loginBtn) {
        loginBtn.textContent = isTest
          ? 'Use test location and find riders'
          : 'Share my location and find riders';
      }
      
      if(isTest) {
        var pointKey = sel ? sel.value : 'A';
        var point = TEST_LOCATIONS[pointKey] || TEST_LOCATIONS['A'];
        state.lat = point.lat;
        state.lng = point.lng;
        document.getElementById('pickup-input').value = 'Test Point ' + pointKey;
        updateSetupMapMarkers();
      } else {
        autoFindLocation();
      }
    });
  });

  var testLocSelect = document.getElementById('test-location-select');
  if (testLocSelect) {
    testLocSelect.addEventListener('change', function(){
      if (locationMode === 'test') {
        var pointKey = this.value;
        var point = TEST_LOCATIONS[pointKey] || TEST_LOCATIONS['A'];
        state.lat = point.lat;
        state.lng = point.lng;
        document.getElementById('pickup-input').value = 'Test Point ' + pointKey;
        updateSetupMapMarkers();
      }
    });
  }

  // ---- Setup Map Initialization and Update Functions ----
  var setupMapInitialized = false;
  var currentSetupMapTheme = 'light';
  var setupMapTileLayer = null;

  var SETUP_MAP_THEMES = {
    light: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
    dark: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png'
  };

  function setSetupMapTheme(theme) {
    if (!state.destMap) return;
    currentSetupMapTheme = theme;
    if (typeof state.destMap.setTheme === 'function') {
      state.destMap.setTheme(theme);
    }
    var mapContainer = document.getElementById('setup-map');
    if (mapContainer) {
      if (theme === 'dark') {
        mapContainer.classList.add('map-dark-theme');
      } else {
        mapContainer.classList.remove('map-dark-theme');
      }
    }
    var btn = document.getElementById('btn-toggle-map-theme');
    if (btn) btn.textContent = (theme === 'dark' || theme === 'gold') ? '☀️ Light' : '🌙 Dark';
  }

  function autoSaveCustomerLandmark(name, lat, lng) {
    // Disabled Supabase auto-save to keep database completely clean and free
    return;
  }

  // ===== FULLSCREEN DRAG-TO-PIN DROP PICKER ENGINE =====
  var dropPickerMap = null;
  var tempDropCoord = { lat: 17.9961, lng: 79.5509, address: 'Selected Destination' };
  var dropPickerMoveTimer = null;

  function openDropMapPicker() {
    var modal = document.getElementById('drop-picker-modal');
    if (!modal) return;
    modal.style.display = 'flex';

    var startLat = state.destLat || state.lat || 17.9961;
    var startLng = state.destLng || state.lng || 79.5509;

    if (!dropPickerMap && typeof L !== 'undefined') {
      dropPickerMap = L.map('drop-picker-map', {
        zoomControl: false,
        attributionControl: false
      }).setView([startLat, startLng], 16);

      createRydealotTileLayer().addTo(dropPickerMap);

      dropPickerMap.on('movestart dragstart', function() {
        var addrEl = document.getElementById('drop-picker-address-display');
        if (addrEl) addrEl.textContent = '📍 Dragging map...';
      });

      dropPickerMap.on('moveend', function() {
        var center = dropPickerMap.getCenter();
        tempDropCoord.lat = center.lat;
        tempDropCoord.lng = center.lng;
        reverseGeocodeDropPicker(center.lat, center.lng);
      });
    } else if (dropPickerMap) {
      dropPickerMap.setView([startLat, startLng], 16);
      setTimeout(function(){ dropPickerMap.invalidateSize(); }, 200);
    }

    reverseGeocodeDropPicker(startLat, startLng);

    // Search input inside drop picker (Supermaps 210k places + landmarks + API fallback)
    var searchInput = document.getElementById('drop-picker-search-input');
    var suggBox = document.getElementById('drop-picker-suggestions');
    if (searchInput && suggBox) {
      searchInput.value = '';
      var dpTimer = null;
      searchInput.oninput = function() {
        var rawQ = searchInput.value.trim();
        clearTimeout(dpTimer);
        if (rawQ.length < 2) {
          suggBox.style.display = 'none';
          return;
        }
        dpTimer = setTimeout(async function() {
          var matches = await searchPlacesUnified(rawQ, 6);
          if (matches.length > 0) {
            suggBox.innerHTML = matches.map(function(m) {
              var sub = m.detail || (m.display_name ? m.display_name.split(',').slice(1, 3).join(',').trim() : 'India');
              return '<div class="autocomplete-item" data-lat="' + m.lat + '" data-lng="' + (m.lon || m.lng) + '" data-name="' + String(m.name || rawQ).replace(/"/g, '&quot;') + '">' +
                '<strong>' + m.name + '</strong> <span style="font-size:11px;color:#888;">' + sub + '</span>' +
              '</div>';
            }).join('');
            suggBox.style.display = 'block';

            suggBox.querySelectorAll('.autocomplete-item').forEach(function(item) {
              item.onclick = function() {
                var lat = parseFloat(item.getAttribute('data-lat'));
                var lng = parseFloat(item.getAttribute('data-lng'));
                var name = item.getAttribute('data-name');
                tempDropCoord.lat = lat;
                tempDropCoord.lng = lng;
                tempDropCoord.address = name;
                if (dropPickerMap) dropPickerMap.flyTo([lat, lng], 17);
                var addrEl = document.getElementById('drop-picker-address-display');
                if (addrEl) addrEl.textContent = name;
                suggBox.style.display = 'none';
                searchInput.value = name;
              };
            });
          } else {
            suggBox.style.display = 'none';
          }
        }, 180);
      };
    }
  }

  function reverseGeocodeDropPicker(lat, lng) {
    clearTimeout(dropPickerMoveTimer);
    var addrEl = document.getElementById('drop-picker-address-display');
    dropPickerMoveTimer = setTimeout(async function() {
      var resolved = await supermapsReverseFirst(lat, lng);
      tempDropCoord.address = resolved ? resolved.friendly : ('Pin (' + lat.toFixed(4) + ', ' + lng.toFixed(4) + ')');
      if (addrEl) addrEl.textContent = tempDropCoord.address;
    }, 250);
  }

  var confirmDropBtn = document.getElementById('btn-confirm-drop-pin');
  if (confirmDropBtn) {
    confirmDropBtn.addEventListener('click', function() {
      var modal = document.getElementById('drop-picker-modal');
      if (modal) modal.style.display = 'none';
      state.destLat = tempDropCoord.lat;
      state.destLng = tempDropCoord.lng;
      state.drop = tempDropCoord.address;
      var dropInput = document.getElementById('drop-input');
      if (dropInput) dropInput.value = tempDropCoord.address;
      if (typeof updateSetupMapMarkers === 'function') updateSetupMapMarkers();
      if (typeof updateTripDistanceAndFares === 'function') updateTripDistanceAndFares();
      toast('✅ Drop destination set: ' + tempDropCoord.address);
    });
  }

  var closeDropBtn = document.getElementById('btn-close-drop-picker');
  if (closeDropBtn) {
    closeDropBtn.addEventListener('click', function() {
      var modal = document.getElementById('drop-picker-modal');
      if (modal) modal.style.display = 'none';
    });
  }

  function initSetupMap() {
    if (typeof L === 'undefined') {
      setTimeout(initSetupMap, 300);
      return;
    }
    if (setupMapInitialized) {
      if (state.destMap) {
        setTimeout(function(){ state.destMap.invalidateSize(); }, 150);
      }
      return;
    }
    
    var defaultLat = 17.9961;
    var defaultLng = 79.5509; // Kazipet / Hanamakonda area center
    
    state.destMap = L.map('setup-map', { zoomControl: true }).setView([defaultLat, defaultLng], 13);
    
    setupMapTileLayer = createRydealotTileLayer({ maxZoom: 19 }).addTo(state.destMap);

    var btnTheme = document.getElementById('btn-toggle-map-theme');
    if (btnTheme) {
      btnTheme.addEventListener('click', function(){
        if (state.destMap && typeof state.destMap.toggleTheme === 'function') {
          state.destMap.toggleTheme();
          currentSetupMapTheme = state.destMap.currentTheme;
        } else {
          var next = currentSetupMapTheme === 'dark' ? 'light' : 'dark';
          setSetupMapTheme(next);
        }
      });
    }

    var btnPickDrop = document.getElementById('btn-pick-drop-on-map');
    if (btnPickDrop) {
      btnPickDrop.addEventListener('click', function(){
        openDropMapPicker();
      });
    }

    // Clicking anywhere on the map pins the Destination (Drop point)
    state.destMap.on('click', function(e) {
      var lat = e.latlng.lat;
      var lng = e.latlng.lng;
      state.destLat = lat;
      state.destLng = lng;
      updateSetupMapMarkers();
      
      var dropInput = document.getElementById('drop-input');
      dropInput.value = 'Locating place...';
      updateMapAddressPill(lat, lng, true);
    });

    setupMapInitialized = true;
    renderSetupMapLandmarks();
    updateSetupMapMarkers();
  }
  window.initSetupMap = initSetupMap;

  async function supermapsReverseFirst(lat, lng) {
    if (window.SupermapsPackEngine && typeof window.SupermapsPackEngine.reverseGeocodeLocalFirst === 'function') {
      try {
        var localLabel = await window.SupermapsPackEngine.reverseGeocodeLocalFirst(lng, lat);
        if (localLabel) return { friendly: localLabel, full: localLabel };
      } catch (e) {}
    }
    try {
      var r = await fetch('/api/geo/reverse?lat=' + encodeURIComponent(lat) + '&lon=' + encodeURIComponent(lng));
      var data = r.ok ? await r.json() : null;
      if (data && data.display_name) {
        var addr = data.address || {};
        var mainStr = addr.road || addr.suburb || addr.neighbourhood || addr.village || data.display_name.split(',')[0];
        var subStr = [addr.city || addr.town || addr.county, addr.state, addr.postcode].filter(Boolean).join(', ');
        var fullFriendly = mainStr + (addr.city || addr.town ? ', ' + (addr.city || addr.town) : '');
        if (window.SupermapsPackEngine && typeof window.SupermapsPackEngine.cacheReverseGeocode === 'function') {
          window.SupermapsPackEngine.cacheReverseGeocode(lng, lat, fullFriendly).catch(function() {});
        }
        return { friendly: fullFriendly, full: mainStr + (subStr ? ', ' + subStr : '') };
      }
    } catch (e) {}
    return null;
  }

  var reverseGeoTimer = null;
  function updateMapAddressPill(lat, lng, isDest) {
    var pill = document.getElementById('map-address-pill');
    var txt = document.getElementById('map-address-text');
    if (!pill || !txt) return;

    pill.style.display = 'flex';
    txt.textContent = 'Locating street address...';

    clearTimeout(reverseGeoTimer);
    reverseGeoTimer = setTimeout(async function(){
      var resolved = await supermapsReverseFirst(lat, lng);
      if (resolved) {
        txt.textContent = resolved.full;
        if (isDest) {
          var dropInput = document.getElementById('drop-input');
          if (dropInput && (!dropInput.value || dropInput.value.indexOf('Locating') === 0 || dropInput.value.indexOf('Pinned Destination') === 0)) {
            dropInput.value = resolved.friendly;
            state.drop = resolved.friendly;
          } else if (dropInput && dropInput.value) {
            state.drop = dropInput.value;
          }
        }
      } else {
        txt.textContent = lat.toFixed(4) + ', ' + lng.toFixed(4);
        if (isDest) {
          var dropInput = document.getElementById('drop-input');
          if (dropInput && (!dropInput.value || dropInput.value.indexOf('Locating') === 0)) {
            dropInput.value = 'Pinned Destination (' + lat.toFixed(4) + ', ' + lng.toFixed(4) + ')';
            state.drop = dropInput.value;
          }
        }
      }
      updateTripDistanceAndFares();
    }, 280);
  }

  function renderSetupMapLandmarks() {
    // Kept clean so vector map labels, Pickup/Drop pins, and route polyline stay unobstructed.
    return;
  }

  // ── RESILIENT MULTI-PROVIDER ROUTING ENGINE (Zero Rate Limits & Auto-Failover) ──
  async function fetchRydealotRoute(pLng, pLat, dLng, dLat, options) {
    var opts = options || {};
    var profile = opts.profile || 'driving';
    var overview = opts.overview || 'full';
    var query = '?overview=' + overview + '&geometries=geojson' + (opts.steps ? '&steps=true' : '');
    var coords = pLng + ',' + pLat + ';' + dLng + ',' + dLat;

    if (window.SupermapsPackEngine && typeof window.SupermapsPackEngine.computeRouteInWorker === 'function') {
      try {
        var workerRes = await window.SupermapsPackEngine.computeRouteInWorker([Number(pLng), Number(pLat)], [Number(dLng), Number(dLat)], profile === 'bike' ? 'bike' : 'car');
        if (workerRes && !workerRes.fallbackRequired && workerRes.routes && workerRes.routes.length > 0) {
          return workerRes;
        }
      } catch (e) {}
    }

    var supermapsBase = (typeof window !== 'undefined' && window.location && /^https?:$/.test(window.location.protocol) && !/(github\.io|pages\.dev)$/i.test(window.location.hostname))
      ? (window.location.origin + '/api/supermaps')
      : 'https://rydealot-supermaps-api.rydealotmaps.workers.dev';
    var endpoints = [
      supermapsBase + '/route/v1/' + profile + '/' + coords + query,
      'https://routing.openstreetmap.de/routed-car/route/v1/driving/' + coords + query,
      'https://router.project-osrm.org/route/v1/driving/' + coords + query
    ];

    for (var i = 0; i < endpoints.length; i++) {
      try {
        var controller = new AbortController();
        var timeoutId = setTimeout(function() { controller.abort(); }, 3200);
        var res = await fetch(endpoints[i], { signal: controller.signal });
        clearTimeout(timeoutId);
        if (res && res.ok) {
          var data = await res.json();
          if (data && data.routes && data.routes.length > 0) {
            return data;
          }
        }
      } catch(e) {}
    }
    return null;
  }

  function updateSetupMapMarkers() {
    if (!state.destMap) return;

    // 1. Pickup Marker (GPS Bullseye Pin)
    if (state.lat && state.lng) {
      if (!state.setupPickupMarker) {
        state.setupPickupMarker = L.marker([state.lat, state.lng], {
          icon: L.divIcon({
            html: '<div title="Pickup Location" style="width:22px; height:22px; border-radius:50%; background:rgba(16,185,129,0.22); display:flex; align-items:center; justify-content:center; position:relative; z-index:20;"><div style="width:13px; height:13px; border-radius:50%; background:#10b981; border:2.5px solid #fff; box-shadow:0 2px 8px rgba(16,185,129,0.55); display:flex; align-items:center; justify-content:center;"><div style="width:4px; height:4px; border-radius:50%; background:#fff;"></div></div></div>',
            className: 'custom-pickup-pin',
            iconSize: [22, 22],
            iconAnchor: [11, 11]
          })
        }).addTo(state.destMap);
      } else {
        state.setupPickupMarker.setLatLng([state.lat, state.lng]);
      }
    } else {
      if (state.setupPickupMarker) {
        state.destMap.removeLayer(state.setupPickupMarker);
        state.setupPickupMarker = null;
      }
    }

    // 2. Drop Marker (Crimson Pin)
    if (state.destLat && state.destLng) {
      if (!state.setupDropMarker) {
        state.setupDropMarker = L.marker([state.destLat, state.destLng], {
          icon: L.divIcon({
            html: '<div title="Destination" style="width:20px; height:20px; border-radius:6px; background:#ef4444; border:2.5px solid #fff; box-shadow:0 4px 12px rgba(239,68,68,0.55); display:flex; align-items:center; justify-content:center; position:relative; z-index:21;"><div style="width:6px; height:6px; border-radius:50%; background:#fff;"></div></div>',
            className: 'custom-drop-pin',
            iconSize: [20, 20],
            iconAnchor: [10, 10]
          })
        }).addTo(state.destMap);
      } else {
        state.setupDropMarker.setLatLng([state.destLat, state.destLng]);
      }
      updateMapAddressPill(state.destLat, state.destLng, true);
    } else {
      if (state.setupDropMarker) {
        state.destMap.removeLayer(state.setupDropMarker);
        state.setupDropMarker = null;
      }
      if (state.lat && state.lng) updateMapAddressPill(state.lat, state.lng, false);
    }

    // 3. Polyline and Bounds Fitting (Real Hex WebGL Color + fitBounds)
    if (state.lat && state.lng && state.destLat && state.destLng) {
      fetchRydealotRoute(state.lng, state.lat, state.destLng, state.destLat, { overview: 'full' })
        .then(function(data) {
          if (data && data.routes && data.routes.length > 0) {
            var coords = data.routes[0].geometry.coordinates;
            var path = coords.map(function(c) { return [c[1], c[0]]; });
            if (state.setupPolyline) {
              state.setupPolyline.setLatLngs(path);
              state.setupPolyline.setStyle({ color: '#2563EB', dashArray: null, weight: 5, opacity: 0.92 });
            } else {
              state.setupPolyline = L.polyline(path, {
                color: '#2563EB',
                weight: 5,
                opacity: 0.92
              }).addTo(state.destMap);
            }
            state.destMap.fitBounds(L.latLngBounds(path), { padding: [55, 55] });
          } else {
            drawStraightLine();
          }
        })
        .catch(function() {
          drawStraightLine();
        });
    } else {
      if (state.setupPolyline) {
        state.destMap.removeLayer(state.setupPolyline);
        state.setupPolyline = null;
      }
      if (state.lat && state.lng) {
        state.destMap.setView([state.lat, state.lng], 14);
      } else if (state.destLat && state.destLng) {
        state.destMap.setView([state.destLat, state.destLng], 14);
      }
    }

    function drawStraightLine() {
      var points = [
        [state.lat, state.lng],
        [state.destLat, state.destLng]
      ];
      if (state.setupPolyline) {
        state.setupPolyline.setLatLngs(points);
        state.setupPolyline.setStyle({ color: '#D97706', dashArray: '4, 6', weight: 3.5, opacity: 0.9 });
      } else {
        state.setupPolyline = L.polyline(points, {
          color: '#D97706',
          dashArray: '4, 6',
          weight: 3.5,
          opacity: 0.9
        }).addTo(state.destMap);
      }
      state.destMap.fitBounds(L.latLngBounds(points), { padding: [55, 55] });
    }
  }

  function autoFindLocation() {
    document.getElementById('loc-status').textContent = 'Locating you...';
    
    function tryLocation(highAccuracy) {
      var watchId = navigator.geolocation.watchPosition(function(pos){
        state.lat = pos.coords.latitude;
        state.lng = pos.coords.longitude;
        try { if (state.lat > 5 && state.lat < 40 && state.lng > 65 && state.lng < 100) localStorage.setItem('supermaps_last_location', JSON.stringify([state.lng, state.lat])); } catch(e){}
        navigator.geolocation.clearWatch(watchId);
        
        var pickupInput = document.getElementById('pickup-input');
        if(!pickupInput.value || pickupInput.value.startsWith('Current Location') || pickupInput.value.startsWith('Test Point')) {
          pickupInput.value = 'Current Location';
        }
        document.getElementById('loc-status').textContent = '🟢 Location active';
        updateSetupMapMarkers();
      }, function(err){
        navigator.geolocation.clearWatch(watchId);
        if(highAccuracy && (err.code === 2 || err.code === 3)){
          document.getElementById('loc-status').textContent = 'GPS failed. Trying network location...';
          tryLocation(false);
          return;
        }
        if(err.code !== 1){
          document.getElementById('loc-status').textContent = 'Trying network location (IP-based)...';
          fetch('/api/geo/ip')
            .then(function(r){ return r.ok ? r.json() : null; })
            .then(function(d){
              if(d && d.latitude && d.longitude){
                state.lat = d.latitude;
                state.lng = d.longitude;
                var pickupInput = document.getElementById('pickup-input');
                if(!pickupInput.value || pickupInput.value.startsWith('Current Location') || pickupInput.value.startsWith('Test Point')) {
                  pickupInput.value = 'Current Location (approx)';
                }
                document.getElementById('loc-status').textContent = '🟢 Network location active';
                updateSetupMapMarkers();
              } else {
                document.getElementById('loc-status').textContent = '❌ Could not get location. Try enabling GPS.';
              }
            })
            .catch(function(){
              document.getElementById('loc-status').textContent = '❌ All location methods failed.';
            });
        } else {
          document.getElementById('loc-status').textContent = '❌ Location blocked. Allow location access in browser.';
        }
      }, { enableHighAccuracy: highAccuracy, timeout: 10000, maximumAge: 10000 });
    }
    
    tryLocation(true);
  }

  // ---- Place autocomplete using TELANGANA_LANDMARKS + GPS Bounded OpenStreetMap ----
  var TELANGANA_LANDMARKS = [
    // Warangal Tri-Cities (Kazipet, Hanamkonda, Warangal)
    { name: 'Kazipet Junction Railway Station', aliases: ['kazipet', 'kazipet station', 'kazipet junction'], lat: 17.9754, lng: 79.5123, type: 'station', detail: 'Kazipet, Telangana' },
    { name: 'Warangal Railway Station', aliases: ['warangal station', 'warangal rly'], lat: 17.9620, lng: 79.6050, type: 'station', detail: 'Warangal Station Rd' },
    { name: 'Hanamkonda Central Bus Stand', aliases: ['hanamkonda bus stand', 'hanamkonda bs', 'bs hanamkonda'], lat: 17.9950, lng: 79.5520, type: 'bus_stop', detail: 'Hanamkonda Bus Station' },
    { name: 'MGM Government Hospital', aliases: ['mgm', 'mgm hospital', 'warangal mgm'], lat: 17.9810, lng: 79.5240, type: 'hospital', detail: 'MGM Hospital Rd, Warangal' },
    { name: 'NIT Warangal (National Institute of Technology)', aliases: ['nit', 'nit warangal', 'nitw'], lat: 17.9840, lng: 79.5310, type: 'school', detail: 'Kazipet Main Rd' },
    { name: 'Kakatiya University (KU)', aliases: ['ku', 'kakatiya university', 'ku cross roads'], lat: 18.0180, lng: 79.5490, type: 'school', detail: 'KU Cross Roads, Hanamkonda' },
    { name: 'Bhadrakali Temple', aliases: ['bhadrakali', 'bhadrakali temple', 'bhadrakali lake'], lat: 17.9870, lng: 79.5780, type: 'temple', detail: 'Bhadrakali Temple Rd' },
    { name: 'Thousand Pillar Temple', aliases: ['thousand pillar', 'veye stambhala gudi'], lat: 17.9940, lng: 79.5740, type: 'temple', detail: 'Hanamkonda' },
    { name: 'Warangal Fort', aliases: ['warangal fort', 'fort warangal', 'kila warangal'], lat: 17.9540, lng: 79.6170, type: 'place', detail: 'Kila Warangal' },
    { name: 'Subedari', aliases: ['subedari', 'subedari hanamkonda', 'subedari water tank'], lat: 17.9930, lng: 79.5480, type: 'place', detail: 'Hanamkonda' },
    { name: 'Naimnagar', aliases: ['naimnagar', 'naim nagar'], lat: 17.9990, lng: 79.5430, type: 'place', detail: 'Hanamkonda' },
    { name: 'Hunter Road', aliases: ['hunter road', 'hunter rd'], lat: 17.9780, lng: 79.5580, type: 'place', detail: 'Hanamkonda' },
    { name: 'Waddepally Lake', aliases: ['waddepally', 'waddepalli', 'waddepally tank'], lat: 17.9880, lng: 79.5390, type: 'place', detail: 'Waddepally, Hanamkonda' },
    { name: 'Chowrasta Hanamkonda', aliases: ['chowrasta', 'hanamkonda chowrasta'], lat: 17.9970, lng: 79.5600, type: 'place', detail: 'Hanamkonda Center' },
    { name: 'Subedari Collectorate', aliases: ['collectorate', 'warangal collectorate'], lat: 17.9910, lng: 79.5460, type: 'place', detail: 'Subedari, Hanamkonda' },

    // Hyderabad & Cyberabad IT Hubs
    { name: 'Rajiv Gandhi International Airport (RGIA)', aliases: ['shamshabad airport', 'rgia', 'hyderabad airport'], lat: 17.2403, lng: 78.4294, type: 'station', detail: 'Shamshabad, Hyderabad' },
    { name: 'Secunderabad Junction Railway Station', aliases: ['secunderabad station', 'secunderabad rly'], lat: 17.4339, lng: 78.5017, type: 'station', detail: 'Secunderabad' },
    { name: 'Hyderabad Deccan Station (Nampally)', aliases: ['nampally station', 'hyderabad station'], lat: 17.3930, lng: 78.4680, type: 'station', detail: 'Nampally, Hyderabad' },
    { name: 'JBS Bus Station (Jubilee Bus Station)', aliases: ['jbs', 'jubilee bus station'], lat: 17.4470, lng: 78.4980, type: 'bus_stop', detail: 'Secunderabad' },
    { name: 'MGBS (Mahatma Gandhi Bus Station)', aliases: ['mgbs', 'imlibun bus stand'], lat: 17.3780, lng: 78.4810, type: 'bus_stop', detail: 'Gowliguda, Hyderabad' },
    { name: 'Hitec City Metro Station / Cyber Towers', aliases: ['hitec city', 'cyber towers', 'hitech city'], lat: 17.4504, lng: 78.3811, type: 'station', detail: 'Madhapur, Hitec City' },
    { name: 'Mindspace IT Park', aliases: ['mindspace', 'mind space raheja'], lat: 17.4435, lng: 78.3770, type: 'place', detail: 'Hitec City, Hyderabad' },
    { name: 'Gachibowli DLF Cybercity', aliases: ['gachibowli', 'dlf gachibowli', 'dlf cybercity'], lat: 17.4490, lng: 78.3610, type: 'place', detail: 'Gachibowli, Hyderabad' },
    { name: 'Charminar', aliases: ['charminar', 'old city charminar'], lat: 17.3616, lng: 78.4747, type: 'place', detail: 'Old City, Hyderabad' },
    { name: 'Ameerpet Metro Station', aliases: ['ameerpet', 'ameerpet metro'], lat: 17.4357, lng: 78.4487, type: 'station', detail: 'Ameerpet, Hyderabad' },
    { name: 'Koti Commercial Center', aliases: ['koti', 'koti market'], lat: 17.3850, lng: 78.4840, type: 'place', detail: 'Koti, Hyderabad' },
    { name: 'Pista House Gachibowli', aliases: ['pista house', 'pista house biryani'], lat: 17.4440, lng: 78.3660, type: 'restaurant', detail: 'Gachibowli, Hyderabad' },
    { name: 'Hotel Bawarchi RTC X Roads', aliases: ['bawarchi', 'bawarchi biryani', 'rtc x roads bawarchi'], lat: 17.4086, lng: 78.4925, type: 'restaurant', detail: 'RTC X Roads, Hyderabad' },
    { name: 'Paradise Biryani Secunderabad', aliases: ['paradise', 'paradise biryani'], lat: 17.4410, lng: 78.4950, type: 'restaurant', detail: 'SD Road, Secunderabad' },
    { name: 'Shah Ghouse Hotel Gachibowli', aliases: ['shah ghouse', 'shah ghouse biryani'], lat: 17.4380, lng: 78.3640, type: 'restaurant', detail: 'Gachibowli, Hyderabad' }
  ];

  async function searchPlacesUnified(rawQ, limit) {
    var q = String(rawQ || '').trim().toLowerCase();
    var out = [];
    var seen = new Set();
    var maxItems = limit || 8;

    function addCandidate(item) {
      var k = String(item.name || '').toLowerCase() + '|' + Number(item.lat).toFixed(3) + '|' + Number(item.lon || item.lng).toFixed(3);
      if (seen.has(k)) return;
      seen.add(k);
      out.push(item);
    }

    if (typeof TELANGANA_LANDMARKS !== 'undefined') {
      TELANGANA_LANDMARKS.forEach(function(lm) {
        if (lm.name.toLowerCase().includes(q) || (lm.aliases && lm.aliases.some(function(al) { return al.includes(q); }))) {
          addCandidate({
            lat: lm.lat,
            lon: lm.lng,
            name: lm.name,
            detail: lm.detail,
            display_name: lm.name + ', ' + lm.detail,
            type: lm.type,
            address: { state: 'Telangana' }
          });
        }
      });
    }

    var userLat = state.lat || 17.9961;
    var userLng = state.lng || 79.5509;
    var bias = [Number(userLng), Number(userLat)];
    if (window.SupermapsPackEngine) {
      try {
        if (typeof window.SupermapsPackEngine.hasTownsIndex === 'function' && !window.SupermapsPackEngine.hasTownsIndex()) {
          await window.SupermapsPackEngine.ensureTownsIndex().catch(function() { return false; });
        }
        if (typeof window.SupermapsPackEngine.ensureCityForLocation === 'function') {
          window.SupermapsPackEngine.ensureCityForLocation(bias[0], bias[1]);
        }
        if (typeof window.SupermapsPackEngine.searchLocalCityPlaces === 'function') {
          var smHits = window.SupermapsPackEngine.searchLocalCityPlaces(rawQ, bias, maxItems) || [];
          smHits.forEach(function(p) {
            var parts = String(p.display_name || '').split(',').map(function(s) { return s.trim(); }).filter(Boolean);
            addCandidate({
              lat: Number(p.lat),
              lon: Number(p.lon),
              name: parts[0] || rawQ,
              detail: parts.slice(1).join(', ') || 'India',
              display_name: p.display_name || parts[0] || rawQ,
              type: p.type || 'place',
              _source: p._source || 'supermaps'
            });
          });
        }
      } catch (e) {}
    }

    if (out.length < 3) {
      try {
        var params = new URLSearchParams({ q: rawQ, limit: '6', lat: String(userLat), lon: String(userLng) });
        var res = await fetch('/api/geo/search?' + params.toString());
        var rows = (res && res.ok) ? await res.json() : [];
        if (Array.isArray(rows)) {
          rows.forEach(function(r) {
            var addr = r.address || {};
            var rName = r.name || addr.road || addr.neighbourhood || String(r.display_name || '').split(',')[0];
            addCandidate({
              lat: Number(r.lat),
              lon: Number(r.lon || r.lng),
              name: rName,
              display_name: r.display_name || rName,
              type: r.type || r.class || 'place',
              address: addr
            });
          });
        }
      } catch (e) {}
    }
    return out.slice(0, maxItems);
  }

  (function(){
    var acTimers = {};

    function setupAutocomplete(inputId, suggestionsId, onSelect) {
      var input = document.getElementById(inputId);
      var dropdown = document.getElementById(suggestionsId);
      if (!input || !dropdown) return;

      input.addEventListener('input', function(){
        var rawQ = input.value.trim();
        var q = rawQ.toLowerCase();
        clearTimeout(acTimers[inputId]);
        if (q.length < 2) { dropdown.innerHTML = ''; dropdown.classList.remove('open'); return; }

        dropdown.innerHTML = '<div class="ac-loading">Searching Supermaps across India...</div>';
        dropdown.classList.add('open');

        acTimers[inputId] = setTimeout(async function(){
          try {
            var results = await searchPlacesUnified(rawQ, 8);
            if (!results.length) {
              dropdown.innerHTML = '<div class="ac-loading">No places found. Tap map above to set exact pin 📍</div>';
              return;
            }
            renderSuggestions(results);
          } catch (e) {
            dropdown.innerHTML = '<div class="ac-loading">Search failed. Tap map above to set exact pin 📍</div>';
          }
        }, 180);

        function renderSuggestions(results) {
          dropdown.innerHTML = results.map(function(place){
            var addr = place.address || {};
            var name = place.name || addr.road || addr.neighbourhood || place.display_name.split(',')[0];
            var detail = [addr.suburb||addr.neighbourhood||addr.village, addr.city||addr.town||addr.county, addr.state].filter(Boolean).join(', ');
            var type = place.type || place.class || 'place';
            var icon = type === 'bus_stop' ? '🚌' : type === 'railway_station' || type === 'station' ? '🚆' : type === 'hospital' ? '🏥' : type === 'school' || type === 'college' ? '🏫' : type === 'hotel' ? '🏨' : type === 'restaurant' || type === 'cafe' ? '🍽️' : '📍';
            return '<div class="ac-item" data-lat="' + place.lat + '" data-lng="' + (place.lon || place.lng) + '" data-name="' + (name||'').replace(/"/g,'&quot;') + '" data-display="' + place.display_name.replace(/"/g,'&quot;') + '">' +
              '<div class="ac-icon">' + icon + '</div>' +
              '<div><div class="ac-name">' + name + '</div><div class="ac-addr">' + (detail || place.display_name.split(',').slice(1,3).join(',').trim()) + '</div></div>' +
            '</div>';
          }).join('');
          
          dropdown.classList.add('open');

          Array.prototype.forEach.call(dropdown.querySelectorAll('.ac-item'), function(item){
            item.addEventListener('mousedown', function(e){
              e.preventDefault();
              var selectedName = item.getAttribute('data-name');
              var displayName = item.getAttribute('data-display');
              input.value = selectedName;
              dropdown.innerHTML = '';
              dropdown.classList.remove('open');
              if(onSelect) onSelect(parseFloat(item.getAttribute('data-lat')), parseFloat(item.getAttribute('data-lng')), selectedName, displayName);
            });
          });
        }
      });

      document.addEventListener('click', function(e){
        if (!input.contains(e.target) && !dropdown.contains(e.target)) {
          dropdown.classList.remove('open');
        }
      });

      input.addEventListener('focus', function(){
        if (dropdown.innerHTML && dropdown.querySelectorAll('.ac-item').length) {
          dropdown.classList.add('open');
        }
      });
    }

    // Pickup: fills coordinates and updates setup map
    setupAutocomplete('pickup-input', 'pickup-suggestions', function(lat, lng){
      state.lat = lat;
      state.lng = lng;
      try { if (lat > 5 && lat < 40 && lng > 65 && lng < 100) localStorage.setItem('supermaps_last_location', JSON.stringify([lng, lat])); } catch(e){}
      updateSetupMapMarkers();
    });

    var useCurrentLocBtn = document.getElementById('btn-use-current-loc');
    if (useCurrentLocBtn) {
      useCurrentLocBtn.addEventListener('click', function(){
        useCurrentLocBtn.style.opacity = '0.6';
        useCurrentLocBtn.textContent = '⌛ Detecting...';
        navigator.geolocation.getCurrentPosition(function(pos){
          var lat = pos.coords.latitude;
          var lng = pos.coords.longitude;
          state.lat = lat;
          state.lng = lng;
          try { if (lat > 5 && lat < 40 && lng > 65 && lng < 100) localStorage.setItem('supermaps_last_location', JSON.stringify([lng, lat])); } catch(e){}
          updateSetupMapMarkers();
          document.getElementById('pickup-input').value = 'Current Location (GPS)';
          toast('📍 Pickup set to Current Location (GPS)');
          useCurrentLocBtn.style.opacity = '1';
          useCurrentLocBtn.textContent = '📍 GPS';
        }, function(err){
          useCurrentLocBtn.style.opacity = '1';
          useCurrentLocBtn.textContent = '📍 GPS';
          if (state.lat && state.lng) {
            document.getElementById('pickup-input').value = 'Current Location (GPS)';
            toast('📍 Pickup set to Current Location (GPS)');
          } else {
            toast('❌ Could not get GPS location. Enable Location in browser.');
          }
        }, { enableHighAccuracy: true, timeout: 10000 });
      });
    }

    // Drop: fills coordinates, label, and updates setup map
    setupAutocomplete('drop-input', 'drop-suggestions', function(lat, lng){
      state.destLat = lat;
      state.destLng = lng;
      var clearBtn = document.getElementById('btn-clear-drop');
      if (clearBtn) clearBtn.style.display = 'inline-block';
      updateSetupMapMarkers();
      updateTripDistanceAndFares();
    });

    var dropInputEl = document.getElementById('drop-input');
    var clearDropBtn = document.getElementById('btn-clear-drop');
    if (dropInputEl && clearDropBtn) {
      var syncClearBtn = function() {
        clearDropBtn.style.display = dropInputEl.value.trim() ? 'inline-block' : 'none';
      };
      dropInputEl.addEventListener('input', syncClearBtn);
      clearDropBtn.addEventListener('click', function() {
        dropInputEl.value = '';
        state.drop = '';
        state.destLat = null;
        state.destLng = null;
        clearDropBtn.style.display = 'none';
        updateSetupMapMarkers();
        updateTripDistanceAndFares();
      });
    }

    // Swap Pickup <-> Drop button
    var swapBtn = document.getElementById('btn-swap-route');
    if (swapBtn) {
      swapBtn.addEventListener('click', function(){
        var pInp = document.getElementById('pickup-input');
        var dInp = document.getElementById('drop-input');
        if (!pInp || !dInp) return;
        var tmpVal = pInp.value;
        pInp.value = dInp.value;
        dInp.value = tmpVal;
        var tmpLat = state.lat, tmpLng = state.lng;
        state.lat = state.destLat; state.lng = state.destLng;
        state.destLat = tmpLat; state.destLng = tmpLng;
        updateSetupMapMarkers();
        updateTripDistanceAndFares();
      });
    }
  })();

  document.getElementById('login-btn').addEventListener('click', async function(){
    if (typeof PLATFORM_SERVICES !== 'undefined' && !PLATFORM_SERVICES.rides) {
      toast('📦 Passenger rides are paused. Redirecting to Parcels & Trucks...');
      setTimeout(function() {
        window.location.href = 'alongwith.html';
      }, 700);
      return;
    }
    var sessNameFallback = '';
    try {
      var _sObj = JSON.parse(localStorage.getItem('rydealot_user_session') || 'null');
      if (_sObj && _sObj.name) sessNameFallback = _sObj.name;
    } catch (e) {}
    var name = document.getElementById('login-name').value.trim() || sessNameFallback || 'Rider';
    var pickup = document.getElementById('pickup-input').value.trim();
    var drop = document.getElementById('drop-input').value.trim();
    if(!name){
      toast('Please enter your name');
      return;
    }
    if(!state.lat || !state.lng){
      toast('Please wait for location to load, or select Test Location.');
      return;
    }
    state.userName = name;
    state.pickup = pickup || 'Current Location';
    state.drop = drop || 'Destination';

    // Auto-index new customer landmarks into dataset & Supabase map_places
    autoSaveCustomerLandmark(state.drop, state.destLat || state.lat, state.destLng || state.lng);
    autoSaveCustomerLandmark(state.pickup, state.lat, state.lng);

    // Calculate real street route distance & fares dynamically
    await updateTripDistanceAndFares();

    document.getElementById('lot-title').textContent = state.pickup + ' \u2192 ' + state.drop;
    document.getElementById('lot-place-name').textContent = state.pickup;
    if (state.lat && state.lng) {
      document.getElementById('lot-coords-display').textContent = 'GPS Active: ' + state.lat.toFixed(5) + ', ' + state.lng.toFixed(5);
      document.getElementById('lot-coords-display-container').style.display = 'flex';
    } else {
      document.getElementById('lot-coords-display-container').style.display = 'none';
    }
    try {
      localStorage.setItem('rydealot_last_search', JSON.stringify({
        pickup: state.pickup,
        drop: state.drop
      }));
    } catch(e) {}
    saveLotState();
    showScreen('screen-lot');
    resetLot();
  });

  function highlightVehiclesInLot(type) {
    if (typeof window.AppAnimations !== 'undefined' && window.AppAnimations.highlightLotVehicles) {
      window.AppAnimations.highlightLotVehicles(svg, slotType, type);
    } else {
      if (!svg) return;
      var slots = svg.querySelectorAll('.slot-wrap');
      Array.prototype.forEach.call(slots, function(slotEl) {
        slotEl.style.opacity = '1';
        var sId = slotEl.getAttribute('data-slot');
        var sType = slotType && slotType[sId];
        if (type && sType === type) {
          slotEl.classList.add('lot-highlight');
        } else {
          slotEl.classList.remove('lot-highlight');
        }
      });
    }
  }

  Array.prototype.forEach.call(document.querySelectorAll('.ride-type-card'), function(card){
    card.addEventListener('click', function(){
      var type = card.getAttribute('data-type');
      state.selectedRideType = type;

      Array.prototype.forEach.call(document.querySelectorAll('.ride-type-card'), function(c){
        var isTarget = (c === card);
        c.classList.toggle('selected', isTarget);
        c.classList.remove('card-just-selected');
        var icon = c.querySelector('.rt-icon');
        if (icon) icon.classList.remove('anim-vehicle-bounce');
      });

      card.classList.add('card-just-selected');
      setTimeout(function() { card.classList.remove('card-just-selected'); }, 400);

      var icon = card.querySelector('.rt-icon');
      if (icon) {
        void icon.offsetWidth; // trigger reflow
        icon.classList.add('anim-vehicle-bounce');
      }

      highlightVehiclesInLot(type);
      updateBookButton();
      saveLotState();
    });
  });

  document.getElementById('lot-back').addEventListener('click', function(){
    clearInterval(pollTimer);
    clearLotState();
    showScreen('screen-login');
  });

  // ===================== LOT VIEW VS SIMPLE VIEW TOGGLE =====================
  var currentLotViewMode = localStorage.getItem('rydealot_lot_view_mode') || 'lot';

  function setLotViewMode(mode) {
    currentLotViewMode = mode;
    localStorage.setItem('rydealot_lot_view_mode', mode);
    var btnLot = document.getElementById('btn-view-lot');
    var btnSimple = document.getElementById('btn-view-simple');
    var lotWrap = document.getElementById('lot-wrap-element');
    var simpleContainer = document.getElementById('simple-view-container');
    var recentTitle = document.querySelector('#screen-lot .recent-title');
    var rideTypeRow = document.getElementById('ride-type-row');
    var lotHint = document.querySelector('#screen-lot .hint');

    if (mode === 'simple') {
      if (btnLot) { btnLot.style.background = 'transparent'; btnLot.style.color = 'var(--text-mute)'; btnLot.style.boxShadow = 'none'; }
      if (btnSimple) { btnSimple.style.background = '#fff'; btnSimple.style.color = 'var(--text)'; btnSimple.style.boxShadow = '0 2px 6px rgba(0,0,0,0.1)'; }
      if (lotWrap) lotWrap.style.display = 'none';
      if (simpleContainer) simpleContainer.style.display = 'flex';
      if (recentTitle) recentTitle.style.display = 'none';
      if (rideTypeRow) rideTypeRow.style.display = 'none';
      if (lotHint) lotHint.style.display = 'none';
      updateSimpleViewPrices();
    } else {
      if (btnSimple) { btnSimple.style.background = 'transparent'; btnSimple.style.color = 'var(--text-mute)'; btnSimple.style.boxShadow = 'none'; }
      if (btnLot) { btnLot.style.background = '#fff'; btnLot.style.color = 'var(--text)'; btnLot.style.boxShadow = '0 2px 6px rgba(0,0,0,0.1)'; }
      if (lotWrap) lotWrap.style.display = 'block';
      if (simpleContainer) simpleContainer.style.display = 'none';
      if (recentTitle) recentTitle.style.display = 'block';
      if (rideTypeRow) rideTypeRow.style.display = 'flex';
      if (lotHint) lotHint.style.display = 'block';
    }
  }
  window.setLotViewMode = setLotViewMode;

  function updateSimpleViewPrices() {
    ['bike', 'auto', 'auto_share', 'car'].forEach(function(t){
      var tKey = t.replace('_', '-');
      var info = getRideCardDisplayState(t);
      var priceEl = document.getElementById('simple-price-' + t) || document.getElementById('simple-price-' + tKey);
      if (priceEl) priceEl.textContent = info.priceText;
      var etaEl = document.getElementById('simple-eta-' + tKey);
      if (etaEl) {
        if (info.isBlocked) etaEl.textContent = info.subText;
        else if (info.isEmpty) etaEl.textContent = 'No riders nearby';
        else {
          var firstId = nearestId(t);
          var firstRider = firstId && riderAssign && riderAssign[firstId];
          etaEl.textContent = (firstRider && firstRider.eta) ? (firstRider.eta + ' away') : '2 mins away';
        }
      }
      var card = document.querySelector('.simple-ride-card[data-type="' + t + '"]');
      if (card) {
        var lockBadgeId = 'simple-zone-lock-' + tKey;
        var existingLock = document.getElementById(lockBadgeId);
        if (info.isBlocked || info.isEmpty) {
          card.style.opacity = info.isBlocked ? '0.55' : '0.68';
          var badgeText = info.isBlocked
            ? ((info.geoStatus.liveCities && info.geoStatus.liveCities.length)
                ? ('📍 Live only in: ' + info.geoStatus.liveCities.join(', '))
                : ('📍 ' + info.subText))
            : 'No riders nearby';
          if (!existingLock) {
            var badge = document.createElement('div');
            badge.id = lockBadgeId;
            badge.style.cssText = 'font-size:10px; font-weight:800; color:#b45309; background:#fef3c7; border:1px solid #fde68a; border-radius:6px; padding:2px 6px; margin-top:4px; display:inline-block;';
            badge.textContent = badgeText;
            var metaCol = card.querySelector('div > div:last-child');
            if (metaCol) metaCol.appendChild(badge);
          } else {
            existingLock.textContent = badgeText;
            existingLock.style.display = 'inline-block';
          }
        } else {
          card.style.opacity = '1';
          if (existingLock) existingLock.style.display = 'none';
        }
        if (state.selectedRideType === t) {
          card.classList.add('active');
          card.style.border = '2px solid var(--accent)';
          card.style.background = '#ecfdf5';
        } else {
          card.classList.remove('active');
          card.style.border = '1.5px solid var(--border)';
          card.style.background = 'var(--card)';
        }
      }
    });
  }

  var btnViewLot = document.getElementById('btn-view-lot');
  var btnViewSimple = document.getElementById('btn-view-simple');
  if (btnViewLot) {
    btnViewLot.addEventListener('click', function() { setLotViewMode('lot'); });
  }
  if (btnViewSimple) {
    btnViewSimple.addEventListener('click', function() { setLotViewMode('simple'); });
  }

  Array.prototype.forEach.call(document.querySelectorAll('.simple-ride-card'), function(card){
    card.addEventListener('click', function(){
      var type = card.getAttribute('data-type');
      state.selectedRideType = type;
      updateSimpleViewPrices();
      updateBookButton();
      highlightVehiclesInLot(type);
      saveLotState();
    });
  });

  // ===================== CUSTOMER RIDE HISTORY =====================
  async function loadCustomerRides() {
    var listEl = document.getElementById('customer-rides-list');
    if (!listEl) return;
    listEl.innerHTML = '<div style="text-align:center; padding:40px 20px; color:var(--text-mute); font-size:13px;">⏳ Loading your past rides...</div>';

    var userName = state.userName || (JSON.parse(localStorage.getItem('rydealot_user') || '{}')).name || '';
    if (!userName) {
      listEl.innerHTML = '<div class="empty-state" style="text-align:center; padding:40px 20px; color:var(--text-mute);">Please enter your name on the home screen to view your past rides.</div>';
      return;
    }

    try {
      var rows = await sbFetch('bookings?user_name=eq.' + encodeURIComponent(userName) + '&order=created_at.desc&limit=30');
      if (!rows || rows.length === 0) {
        listEl.innerHTML = '<div class="empty-state" style="text-align:center; padding:40px 20px; color:var(--text-mute); font-size:13px;">No past rides found for <strong>' + userName + '</strong>.<br>Book your first ride!</div>';
        return;
      }

      var countEl = document.getElementById('prof-rides-count');
      if (countEl) countEl.textContent = rows.filter(function(r){ return r.status === 'completed'; }).length;

      var html = '';
      rows.forEach(function(b) {
        var dateStr = new Date(b.created_at).toLocaleDateString('en-IN', {
          day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'
        });
        var vIcon = b.vehicle_type === 'bike' ? '🏍️ Bike Taxi' : (b.vehicle_type === 'auto' ? '🛺 Auto Direct' : (b.vehicle_type === 'auto_share' ? '👥 Auto Share' : '🚗 Cab'));
        var statusColor = b.status === 'completed' ? '#10b981' : (b.status === 'cancelled' ? '#ef4444' : '#3b82f6');
        var statusBg = b.status === 'completed' ? '#ecfdf5' : (b.status === 'cancelled' ? '#fef2f2' : '#eff6ff');

        html += '<div style="background:var(--card); border:1.5px solid var(--border); border-radius:14px; padding:14px; display:flex; flex-direction:column; gap:8px;">' +
          '<div style="display:flex; justify-content:space-between; align-items:center;">' +
            '<span style="font-size:12.5px; font-weight:800; color:var(--text);">' + vIcon + '</span>' +
            '<span style="font-size:10.5px; font-weight:800; padding:2px 8px; border-radius:99px; background:' + statusBg + '; color:' + statusColor + '; text-transform:uppercase;">' + b.status + '</span>' +
          '</div>' +
          '<div style="font-size:13px; font-weight:700; color:var(--text);">' + (b.pickup_label || 'Pickup') + ' &rarr; ' + (b.drop_label || 'Destination') + '</div>' +
          '<div style="display:flex; justify-content:space-between; align-items:center; font-size:11.5px; color:var(--text-mute); border-top:1px solid var(--border); padding-top:8px; margin-top:2px;">' +
            '<span>🕐 ' + dateStr + '</span>' +
            '<span style="font-size:14px; font-weight:900; color:var(--accent);">Rs ' + (b.fare || '0') + '</span>' +
          '</div>' +
        '</div>';
      });

      listEl.innerHTML = html;
    } catch(e) {
      listEl.innerHTML = '<div style="text-align:center; padding:30px; color:var(--red);">Could not load rides. Please try again.</div>';
    }
  }
  window.loadCustomerRides = loadCustomerRides;

  // btn-open-my-rides navigates directly to unified orders.html (Rides, Sage, Along With, Goodz, Rentals, Escort)

  var btnProfViewRides = document.getElementById('btn-profile-view-rides');
  if (btnProfViewRides) {
    btnProfViewRides.addEventListener('click', function(){
      showScreen('screen-customer-rides');
      loadCustomerRides();
    });
  }

  var btnRidesBack = document.getElementById('rides-back');
  if (btnRidesBack) {
    btnRidesBack.addEventListener('click', function(){
      showScreen('screen-login');
    });
  }

  function getUserIdentifier() {
    if (typeof authState !== 'undefined' && authState.currentUser) {
      return (authState.currentUser.phone || authState.currentUser.email || 'user_guest').replace(/[^a-zA-Z0-9]/g, '_');
    }
    var deviceId = localStorage.getItem('rydealot_device_uuid');
    if (!deviceId) {
      deviceId = 'dev_' + Math.random().toString(36).substr(2, 9);
      localStorage.setItem('rydealot_device_uuid', deviceId);
    }
    return deviceId;
  }

  function getUsedCouponsForUser() {
    var uid = getUserIdentifier();
    var stored = localStorage.getItem('rydealot_used_coupons_' + uid);
    return stored ? JSON.parse(stored) : [];
  }

  function markCouponUsedForUser(code) {
    if (!code) return;
    var uid = getUserIdentifier();
    var usedList = getUsedCouponsForUser();
    if (!usedList.includes(code)) {
      usedList.push(code);
      localStorage.setItem('rydealot_used_coupons_' + uid, JSON.stringify(usedList));
    }
  }

  // ===== REFER & EARN ENGINE =====
  function getUserReferralCode() {
    var uid = getUserIdentifier();
    var key = 'rydealot_ref_code_' + uid;
    var code = localStorage.getItem(key);
    if (!code) {
      var hash = Math.random().toString(36).substr(2, 5).toUpperCase();
      code = 'RYDE-' + hash;
      localStorage.setItem(key, code);
    }
    return code;
  }

  window.copyUserRefCode = function() {
    var code = getUserReferralCode();
    if (navigator.clipboard) {
      navigator.clipboard.writeText(code);
      toast('📋 Referral Code ' + code + ' copied to clipboard!');
    } else {
      toast('Your Code: ' + code);
    }
  };

  window.shareRefOnWhatsApp = function() {
    var code = getUserReferralCode();
    var text = encodeURIComponent('🎉 Join me on Rydealot Bike Taxi & Auto! Use my referral code *' + code + '* to get ₹30 OFF your ride! Download & ride: https://rydealot.vercel.app');
    window.open('https://api.whatsapp.com/send?text=' + text, '_blank');
  };

  window.claimFriendRefCode = function() {
    var input = document.getElementById('input-friend-ref-code');
    var msg = document.getElementById('ref-status-msg');
    var code = (input.value || '').trim().toUpperCase();
    var myCode = getUserReferralCode();

    if (!code) {
      msg.style.display = 'block';
      msg.style.color = 'var(--red)';
      msg.textContent = 'Enter a valid friend referral code';
      return;
    }

    if (code === myCode) {
      msg.style.display = 'block';
      msg.style.color = 'var(--red)';
      msg.textContent = '❌ You cannot claim your own referral code!';
      return;
    }

    var uid = getUserIdentifier();
    var claimedKey = 'rydealot_claimed_ref_' + uid;
    if (localStorage.getItem(claimedKey)) {
      msg.style.display = 'block';
      msg.style.color = 'var(--red)';
      msg.textContent = '❌ You have already claimed a friend referral bonus!';
      return;
    }

    var refCfg = JSON.parse(localStorage.getItem('rydealot_referral_config') || '{"inviter":50,"friend":30}');
    var friendReward = refCfg.friend || 30;

    localStorage.setItem(claimedKey, code);
    
    // Grant current user ₹30 Welcome Bonus
    var unlockedCount = parseInt(localStorage.getItem('rydealot_unlocked_rides_' + uid) || '0') + 1;
    localStorage.setItem('rydealot_unlocked_rides_' + uid, unlockedCount);

    // Save referral entry to admin referrals table
    var adminRefs = JSON.parse(localStorage.getItem('rydealot_admin_referrals') || '[]');
    var existingInviter = adminRefs.find(function(r){ return r.code === code; });
    if (existingInviter) {
      existingInviter.friends = (existingInviter.friends || 0) + 1;
      existingInviter.unlocked = (existingInviter.unlocked || 0) + 1;
    } else {
      adminRefs.push({ user: 'User (' + code + ')', code: code, friends: 1, unlocked: 1, totalVal: refCfg.inviter || 50 });
    }
    localStorage.setItem('rydealot_admin_referrals', JSON.stringify(adminRefs));

    msg.style.display = 'block';
    msg.style.color = 'var(--green)';
    msg.textContent = '🎉 Bonus Claimed! You unlocked ₹' + friendReward + ' OFF your next ride!';

    var promoInput = document.getElementById('input-promo-code');
    if (promoInput) promoInput.value = 'REFER50';
    var applyBtn = document.getElementById('btn-apply-promo');
    if (applyBtn) applyBtn.click();

    updateReferralCardUI();
  };

  function updateReferralCardUI() {
    var displayEl = document.getElementById('user-ref-code-display');
    if (displayEl) displayEl.textContent = getUserReferralCode();
    
    var uid = getUserIdentifier();
    var count = parseInt(localStorage.getItem('rydealot_unlocked_rides_' + uid) || '0');
    var badge = document.getElementById('user-unlocked-coupons-badge');
    if (badge) badge.textContent = count > 0 ? ('🎉 ' + count + ' Ride' + (count>1?'s':'') + ' Unlocked!') : '0 Unlocked';
  }

  // Driver Wallet / Pass / Bonus UI handlers live in top-level Driver Wallet IIFE above.

  var btnApplyPromo = document.getElementById('btn-apply-promo');
  if (btnApplyPromo) {
    btnApplyPromo.addEventListener('click', async function(){
      var input = document.getElementById('input-promo-code');
      var msg = document.getElementById('promo-status-msg');
      var code = (input.value || '').trim().toUpperCase();

      if (!code) {
        msg.style.display = 'block';
        msg.style.color = 'var(--red)';
        msg.textContent = 'Enter a valid coupon code';
        return;
      }

      msg.style.display = 'block';
      msg.style.color = 'var(--text-mute)';
      msg.textContent = 'Verifying coupon code...';

      // SINGLE-USE CHECK: Check if customer has already used this coupon code
      var usedCoupons = getUsedCouponsForUser();
      if (usedCoupons.includes(code)) {
        msg.style.color = 'var(--red)';
        msg.textContent = '❌ You have already redeemed coupon';
        appliedPromoCode = null;
        appliedPromoDiscountVal = 0;
        refreshSurgeAndFares();
        updateBookButton();
        return;
      }

      var validCoupon = null;
      try {
        var remoteCoupons = await sbFetch('map_coupons?code=eq.' + encodeURIComponent(code) + '&status=eq.active');
        if (remoteCoupons && remoteCoupons.length > 0) validCoupon = remoteCoupons[0];
      } catch(e) {}

      if (!validCoupon) {
        var localCoupons = JSON.parse(localStorage.getItem('rydealot_admin_coupons') || '[]');
        validCoupon = localCoupons.find(function(c){ return c.code === code && c.status === 'active'; });
      }

      if (!validCoupon) {
        if (code === 'FIRST3') validCoupon = { code:'FIRST3', type:'percentage', value:50, max_cap:30 };
        else if (code === 'WARANGAL') validCoupon = { code:'WARANGAL', type:'flat', value:10 };
        else if (code === 'STUDENT' || code === 'NITW') validCoupon = { code:'STUDENT', type:'flat', value:15 };
        else if (code === 'REFER' || code === 'REFERRAL' || code === 'REFER50') validCoupon = { code:'REFER50', type:'flat', value:50 };
      }

      if (validCoupon) {
        appliedPromoCode = validCoupon.code;
        appliedPromoType = validCoupon.type;
        appliedPromoDiscountVal = validCoupon.value;
        appliedPromoMaxCap = validCoupon.max_cap || 0;

        msg.style.color = 'var(--green)';
        var label = validCoupon.type === 'percentage' ? validCoupon.value + '% Off' + (validCoupon.max_cap ? ' (Max ₹' + validCoupon.max_cap + ')' : '') : 'Flat ₹' + validCoupon.value + ' Off';
        msg.textContent = '🎉 Coupon ' + validCoupon.code + ' applied! ' + label;
      } else {
        appliedPromoCode = null;
        appliedPromoDiscountVal = 0;
        msg.style.color = 'var(--red)';
        msg.textContent = '❌ Invalid or expired coupon code!';
      }

      refreshSurgeAndFares();
      updateBookButton();
    });
  }

  // ---------------- parking lot (vehicle icons + booking) ----------------

  function bikeMarkup(id, colorBody, colorAccent){
    return (
      '<g class="vehicle-shape" data-id="'+id+'" data-type="bike" tabindex="0" role="button" aria-label="Bike, tap for rider details">' +
        '<rect x="-6.5" y="20" width="13" height="22" rx="5" fill="#202225"/>' +
        '<rect x="-5" y="21.5" width="10" height="19" rx="4" fill="#3a3d42"/>' +
        '<rect x="-9" y="-4" width="18" height="28" rx="7" fill="'+colorBody+'"/>' +
        '<ellipse cx="0" cy="-14" rx="8.5" ry="11" fill="'+colorBody+'"/>' +
        '<ellipse cx="0" cy="-15" rx="5.5" ry="7" fill="rgba(255,255,255,0.25)"/>' +
        '<rect x="-13" y="-26" width="26" height="5.5" rx="2.5" fill="'+colorAccent+'"/>' +
        '<rect x="-1.6" y="-28" width="3.2" height="10" rx="1.4" fill="'+colorAccent+'"/>' +
        '<rect x="-6.5" y="-36" width="13" height="14" rx="4.5" fill="#202225"/>' +
        '<rect x="-5" y="-34.5" width="10" height="11" rx="3.5" fill="#3a3d42"/>' +
      '</g>'
    );
  }

  function carMarkup(id, colorBody, colorGlass){
    return (
      '<g class="vehicle-shape" data-id="'+id+'" data-type="car" tabindex="0" role="button" aria-label="Car, tap for rider details">' +
        '<rect x="-22" y="-44" width="44" height="88" rx="13" fill="#2b2e33"/>' +
        '<rect x="-19.5" y="-41" width="39" height="82" rx="11" fill="'+colorBody+'"/>' +
        '<rect x="-15" y="-30" width="30" height="22" rx="5" fill="'+colorGlass+'" opacity="0.85"/>' +
        '<rect x="-15" y="9" width="30" height="20" rx="5" fill="'+colorGlass+'" opacity="0.85"/>' +
        '<rect x="-22.5" y="-14" width="4" height="11" rx="2" fill="#1c1e21"/>' +
        '<rect x="18.5" y="-14" width="4" height="11" rx="2" fill="#1c1e21"/>' +
        '<line x1="-19.5" y1="0" x2="19.5" y2="0" stroke="rgba(255,255,255,0.25)" stroke-width="1.5"/>' +
      '</g>'
    );
  }

  function autoMarkup(id, colorBody){
    return (
      '<g class="vehicle-shape" data-id="'+id+'" data-type="auto" tabindex="0" role="button" aria-label="Auto rickshaw, tap for rider details">' +
        '<rect x="-15" y="14" width="11" height="16" rx="4" fill="#202225"/>' +
        '<rect x="4" y="14" width="11" height="16" rx="4" fill="#202225"/>' +
        '<rect x="-13" y="16" width="9" height="11" rx="3" fill="#3a3d42"/>' +
        '<rect x="6" y="16" width="9" height="11" rx="3" fill="#3a3d42"/>' +
        '<path d="M-17 18 L-17 -10 A17 17 0 0117 -10 L17 18 Z" fill="'+colorBody+'"/>' +
        '<rect x="-13" y="-6" width="26" height="20" rx="4" fill="rgba(255,255,255,0.3)"/>' +
        '<rect x="-3" y="-24" width="6" height="16" rx="2.5" fill="#202225"/>' +
        '<rect x="-15" y="-28" width="30" height="6" rx="3" fill="'+colorBody+'"/>' +
        '<circle cx="0" cy="-30" r="3" fill="'+colorBody+'"/>' +
      '</g>'
    );
  }

  var bikePalette = [
    { body:'#1f6fb0', accent:'#16181c' },
    { body:'#1d9e75', accent:'#16181c' },
    { body:'#c97a17', accent:'#16181c' },
    { body:'#d23c3c', accent:'#16181c' }
  ];
  var carPalette = [
    { body:'#3c3489', glass:'#aab4c2' },
    { body:'#16181c', glass:'#aab4c2' },
    { body:'#9a3b3b', glass:'#aab4c2' },
    { body:'#1f5f8b', glass:'#aab4c2' }
  ];
  var autoPalette = [
    { body:'#c9a227' },
    { body:'#3c8f5c' },
    { body:'#1f6fb0' },
    { body:'#9a3b3b' }
  ];

  // Two facing rows across a center aisle — bikes, autos, and cars can all
  // park in any slot in either row. Each slot just holds a position; the
  // vehicle type living there is decided when that slot gets filled.
  var slotXs = [40, 100, 160, 220, 280, 340];
  var topY = 76;
  var bottomY = 184;
  var REST_ROT = 0; // set per-row at render time (top row faces down, bottom row faces up)

  // Slots only hold a position + which row they're in. Each slot is filled
  // with a REAL rider fetched from Supabase, not fake data — if more riders
  // are online than there are slots, only the closest ones shown here are
  // displayed; the rest still exist and can be found by widening search.
  var slotDefs = [];
  slotXs.forEach(function(x, i){ slotDefs.push({ id:'top'+i, x:x, y:topY, row:'top' }); });
  slotXs.forEach(function(x, i){ slotDefs.push({ id:'bot'+i, x:x, y:bottomY, row:'bottom' }); });

  var present, riderAssign, slotType, pollTimer;
  var svg = document.getElementById('lot-svg');

  function haversineKm(lat1, lon1, lat2, lon2){
    var R = 6371;
    var dLat = (lat2 - lat1) * Math.PI / 180;
    var dLon = (lon2 - lon1) * Math.PI / 180;
    var a = Math.sin(dLat/2)*Math.sin(dLat/2) + Math.cos(lat1*Math.PI/180)*Math.cos(lat2*Math.PI/180)*Math.sin(dLon/2)*Math.sin(dLon/2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
  }

  // Pulls real available riders from Supabase, sorts by real distance from
  // the user, and maps the closest ones onto the slot grid for display.
  function withTimeout(promise, ms){
    return Promise.race([
      promise,
      new Promise(function(_, reject){
        setTimeout(function(){ reject(new Error('Request timed out')); }, ms);
      })
    ]);
  }

  async function fetchRealRiders(){
    try{
      var rows = [];

      // 1. HYBRID PRESENCE CHECK: Query Edge RAM First (Sub-2ms, ZERO Database Reads/Writes)
      try {
        var ramRes = await withTimeout(fetch(CLOUDFLARE_D1_WORKER + '/api/track/available-drivers'), 2000);
        if (ramRes && ramRes.ok) {
          var ramJson = await ramRes.json();
          if (ramJson && Array.isArray(ramJson.drivers) && ramJson.drivers.length > 0) {
            rows = ramJson.drivers;
          }
        }
      } catch(ramErr) {
        // Seamless fallback to D1 Database if Edge RAM was restarted
      }

      // 2. HYBRID FALLBACK: Query Cloudflare D1 Database if Edge RAM was empty
      if (!rows || rows.length === 0) {
        rows = await withTimeout(sbFetch('riders?status=eq.available'), 8000);
      }

      // Active Shift Window: Drivers remain visible throughout their shift (4 hours)
      // without requiring 90-second SQL heartbeat writes to D1!
      var activeShiftCutoff = new Date(Date.now() - 4 * 60 * 60 * 1000);
      var nearbyInZone = [];
      var expandedZone = [];

      (rows || []).forEach(function(r){
        if (r.lat == null || r.lng == null) return;
        // Do NOT match parcel-only drivers for passenger taxi rides
        if (r.vehicle_type === 'sage_only' || (r.vehicle_label && r.vehicle_label.includes('[SAGE_ONLY]'))) return;
        if (r.updated_at) {
          var updatedAt = new Date(r.updated_at);
          if (updatedAt < activeShiftCutoff) return;
        }
        r._distanceKm = (state.lat != null) ? haversineKm(state.lat, state.lng, r.lat, r.lng) : 99999.0;
        var maxPickupForVeh = (window.RydealotGeofence && typeof window.RydealotGeofence.getMaxPickupKm === 'function')
          ? window.RydealotGeofence.getMaxPickupKm(r.vehicle_type || 'rides')
          : 5.0;
        var geoCfg = (window.RydealotGeofence && typeof window.RydealotGeofence.getConfig === 'function') ? window.RydealotGeofence.getConfig() : null;
        var vehCfg = geoCfg ? (geoCfg[r.vehicle_type] || geoCfg.rides) : null;
        var enforcePick = !!(geoCfg && geoCfg.masterEnabled && vehCfg && vehCfg.enabled);
        if (enforcePick && r._distanceKm > maxPickupForVeh) return;

        if (r._distanceKm <= maxPickupForVeh) {
          nearbyInZone.push(r);
        } else if (r._distanceKm <= 12.0) {
          expandedZone.push(r);
        }
      });

      nearbyInZone.sort(function(a, b){ return a._distanceKm - b._distanceKm; });
      expandedZone.sort(function(a, b){ return a._distanceKm - b._distanceKm; });

      var countLabel = document.getElementById('count-label');
      var bonusBanner = document.getElementById('bonus-banner');
      var bonusText = document.getElementById('bonus-text');

      if (nearbyInZone.length > 0) {
        if (countLabel) countLabel.textContent = nearbyInZone.length + ' drivers in 5 km zone (ETA < 6 mins)';
        if (bonusBanner) bonusBanner.style.display = 'none';
        return nearbyInZone;
      } else if (expandedZone.length > 0) {
        // Remote / temple area expansion
        if (countLabel) countLabel.textContent = expandedZone.length + ' drivers in 12 km zone';
        if (bonusBanner) {
          bonusBanner.style.display = 'flex';
          if (bonusText) bonusText.textContent = 'Remote area detected. Matched nearest driver ' + expandedZone[0]._distanceKm.toFixed(1) + ' km away with transparent upfront pickup allowance.';
        }
        return expandedZone;
      } else {
        var allGeoBlocked = false;
        var blockedCitiesHint = '';
        if (window.RydealotGeofence && typeof window.RydealotGeofence.isPickupAllowedForService === 'function' && state.lat && state.lng) {
          var pCoords = { lat: state.lat, lng: state.lng };
          var cPhone = state.phone || state.userPhone;
          var checks = ['bike', 'auto', 'car'].map(function(vt) {
            return window.RydealotGeofence.isPickupAllowedForService(vt, pCoords, cPhone);
          });
          allGeoBlocked = checks.every(function(c) { return !c.allowed; });
          var liveSet = checks.find(function(c) { return c.liveCities && c.liveCities.length > 0; });
          if (liveSet) blockedCitiesHint = ' Live only in: ' + liveSet.liveCities.join(', ') + '.';
        }
        if (allGeoBlocked) {
          if (countLabel) countLabel.textContent = 'No service in this area';
          if (bonusBanner) {
            bonusBanner.style.display = 'flex';
            if (bonusText) bonusText.textContent = '📍 No service in this area yet.' + blockedCitiesHint;
          }
        } else {
          if (countLabel) countLabel.textContent = 'No drivers available nearby';
          if (bonusBanner) {
            bonusBanner.style.display = 'flex';
            if (bonusText) bonusText.textContent = 'No drivers active within 12 km. Searching nearby highway corridors...';
          }
        }
        return [];
      }
    } catch(err){
      console.error('fetch riders failed', err);
      toast('Could not load nearby riders: ' + err.message);
      return [];
    }
  }

  function mapRidersOntoSlots(riders){
    present = {};
    riderAssign = {};
    slotType = {};
    slotDefs.forEach(function(s, i){
      var r = riders[i];
      if(r){
        present[s.id] = true;
        var isBike = (r.vehicle_type === 'bike' || r.vehicle_type === 'bike_and_sage' || (r.vehicle_label && r.vehicle_label.includes('[BIKE_AND_SAGE]')));
        slotType[s.id] = isBike ? 'bike' : r.vehicle_type;
        var cleanLabel = (r.vehicle_label || '').replace(/\s*\[(BIKE_AND_SAGE|SAGE_ONLY|BIKE_ONLY)\]/ig, '').trim();
        riderAssign[s.id] = {
          dbId: r.id,
          name: r.name,
          phone: r.phone || '',
          initials: (r.name || '?').trim().split(/\s+/).map(function(p){ return p[0]; }).slice(0,2).join('').toUpperCase(),
          vehicleLabel: r.vehicle_label,
          plate: r.plate,
          distance: r._distanceKm.toFixed(1) + ' km',
          eta: Math.max(1, Math.round(r._distanceKm * 4)) + ' min'
        };
      } else {
        present[s.id] = false;
      }
    });
  }

  async function resetLot(){
    var riders = await fetchRealRiders();
    state.realRiderCount = riders.length;
    mapRidersOntoSlots(riders);
    document.getElementById('bonus-banner').classList.remove('show');
    document.getElementById('book-btn').disabled = false;
    document.getElementById('book-btn').style.opacity = '1';
    render();
    updateStatus();
    refreshSurgeAndFares();
    clearInterval(pollTimer);
    var isLotAnimating = false;
    pollTimer = setInterval(async function(){
      if (isLotAnimating) return;
      var freshRiders = await fetchRealRiders();
      state.realRiderCount = freshRiders.length;

      // Detect vehicles booked by other passengers or gone offline
      var freshDbIds = freshRiders.map(function(r){ return r.id; });
      var departingSlots = [];
      if (riderAssign) {
        Object.keys(riderAssign).forEach(function(slotId){
          var prevRider = riderAssign[slotId];
          if (prevRider && prevRider.dbId && freshDbIds.indexOf(prevRider.dbId) === -1 && present && present[slotId]) {
            departingSlots.push(slotId);
          }
        });
      }

      if (departingSlots.length > 0) {
        isLotAnimating = true;
        var pendingCount = departingSlots.length;
        departingSlots.forEach(function(slotId){
          removeVehicle(slotId, function(){
            pendingCount--;
            if (pendingCount <= 0) {
              isLotAnimating = false;
              mapRidersOntoSlots(freshRiders);
              render();
              updateStatus();
              refreshSurgeAndFares();
            }
          });
        });
      } else {
        mapRidersOntoSlots(freshRiders);
        render();
        updateStatus();
        refreshSurgeAndFares();
      }
    }, 4000);
  }

  function paletteFor(slotId, type){
    var idx = parseInt(slotId.replace(/\D/g,''), 10) || 0;
    if(type === 'bike') return bikePalette[idx % bikePalette.length];
    if(type === 'auto' || type === 'auto_share') return autoPalette[idx % autoPalette.length];
    return carPalette[idx % carPalette.length];
  }

  function drawLotFrame(){
    var bg = '';
    var dividerXs = [20, 70, 130, 190, 250, 310, 370];
    dividerXs.forEach(function(x){
      bg += '<line x1="'+x+'" y1="40" x2="'+x+'" y2="112" stroke="#6a6e74" stroke-width="2" stroke-dasharray="6 6" opacity="0.5"/>';
    });
    dividerXs.forEach(function(x){
      bg += '<line x1="'+x+'" y1="148" x2="'+x+'" y2="220" stroke="#6a6e74" stroke-width="2" stroke-dasharray="6 6" opacity="0.5"/>';
    });
    bg += '<line x1="10" y1="130" x2="390" y2="130" stroke="#f4f4f4" stroke-width="2" stroke-dasharray="10 8" opacity="0.5"/>';
    return bg;
  }

  function render(){
    var html = drawLotFrame();
    slotDefs.forEach(function(s){
      if(present[s.id]){
        var type = slotType[s.id];
        var rotation = s.row === 'top' ? 180 : 0;
        var pal = paletteFor(s.id, type);
        var inner = type === 'bike' ? bikeMarkup(s.id, pal.body, pal.accent)
                  : (type === 'auto' || type === 'auto_share') ? autoMarkup(s.id, pal.body)
                  : carMarkup(s.id, pal.body, pal.glass);
        html += '<g transform="translate('+s.x+','+s.y+') rotate('+rotation+')" class="slot-wrap" data-slot="'+s.id+'" data-x="'+s.x+'" data-y="'+s.y+'" data-rot="'+rotation+'" style="opacity:1;">' + inner + '</g>';
      }
    });
    svg.innerHTML = html;

    Array.prototype.forEach.call(svg.querySelectorAll('.vehicle-shape'), function(el){
      el.addEventListener('click', function(){
        openDetail(el.getAttribute('data-id'));
      });
      el.addEventListener('keydown', function(e){
        if(e.key === 'Enter' || e.key === ' '){ openDetail(el.getAttribute('data-id')); }
      });
    });

    highlightVehiclesInLot(state.selectedRideType || 'bike');
  }

  function countPresent(){
    if(!present) return 0;
    return Object.keys(present).filter(function(k){ return present[k]; }).length;
  }

  // ===== PLATFORM SERVICES MASTER CONFIG =====
  var PLATFORM_SERVICES = {
    bike: true,
    auto: true,
    car: true,
    rides: true,
    parcels: true,
    trucks: true,
    rentals: false,
    carpool: true,
    promos: false,
    referrals: false
  };

  async function loadPlatformServicesConfig() {
    var prevConfigStr = '';
    try {
      var saved = localStorage.getItem('rydealot_services_config');
      if (saved) {
        var parsed = JSON.parse(saved);
        if (typeof parsed.bike === 'boolean') PLATFORM_SERVICES.bike = parsed.bike;
        if (typeof parsed.auto === 'boolean') PLATFORM_SERVICES.auto = parsed.auto;
        if (typeof parsed.car === 'boolean') PLATFORM_SERVICES.car = parsed.car;
        if (typeof parsed.rides === 'boolean') PLATFORM_SERVICES.rides = parsed.rides;
        if (typeof parsed.parcels === 'boolean') PLATFORM_SERVICES.parcels = parsed.parcels;
        if (typeof parsed.trucks === 'boolean') PLATFORM_SERVICES.trucks = parsed.trucks;
        if (typeof parsed.rentals === 'boolean') PLATFORM_SERVICES.rentals = parsed.rentals;
        if (typeof parsed.carpool === 'boolean') PLATFORM_SERVICES.carpool = parsed.carpool;
        if (typeof parsed.promos === 'boolean') PLATFORM_SERVICES.promos = parsed.promos;
        if (typeof parsed.referrals === 'boolean') PLATFORM_SERVICES.referrals = parsed.referrals;
      }
      prevConfigStr = JSON.stringify(PLATFORM_SERVICES);
    } catch(e) {}

    // Render cached/default service tabs immediately with zero network wait
    applyServiceRestrictionsUI();

    try {
      var rows = await sbFetch('platform_services?id=eq.default');
      if (rows && rows.length > 0) {
        var r = parsePlatformServiceRow(rows[0]);
        var bikeVal = toServiceBool(r.bike_enabled);
        var autoVal = toServiceBool(r.auto_enabled);
        var carVal = toServiceBool(r.car_enabled);
        var ridesVal = toServiceBool(r.rides_enabled);
        var parcelsVal = toServiceBool(r.parcels_enabled);
        var trucksVal = toServiceBool(r.trucks_enabled);
        var rentalsVal = toServiceBool(r.rentals_enabled);
        var goodzVal = toServiceBool(r.goodz_enabled);
        var carpoolVal = toServiceBool(r.carpool_enabled);
        var promosVal = toServiceBool(r.promos_enabled);
        var referralsVal = toServiceBool(r.referrals_enabled);
        if (typeof bikeVal === 'boolean') PLATFORM_SERVICES.bike = bikeVal;
        if (typeof autoVal === 'boolean') PLATFORM_SERVICES.auto = autoVal;
        if (typeof carVal === 'boolean') PLATFORM_SERVICES.car = carVal;
        if (typeof ridesVal === 'boolean') PLATFORM_SERVICES.rides = ridesVal;
        else if (typeof bikeVal === 'boolean' || typeof autoVal === 'boolean' || typeof carVal === 'boolean') {
          PLATFORM_SERVICES.rides = !!(PLATFORM_SERVICES.bike || PLATFORM_SERVICES.auto || PLATFORM_SERVICES.car);
        }
        if (typeof parcelsVal === 'boolean') PLATFORM_SERVICES.parcels = parcelsVal;
        if (typeof trucksVal === 'boolean') PLATFORM_SERVICES.trucks = trucksVal;
        if (typeof rentalsVal === 'boolean') PLATFORM_SERVICES.rentals = rentalsVal;
        if (typeof goodzVal === 'boolean') PLATFORM_SERVICES.goodz = goodzVal;
        if (typeof carpoolVal === 'boolean') PLATFORM_SERVICES.carpool = carpoolVal;
        if (typeof promosVal === 'boolean') PLATFORM_SERVICES.promos = promosVal;
        if (typeof referralsVal === 'boolean') PLATFORM_SERVICES.referrals = referralsVal;
        var existingCfg = {};
        try { existingCfg = JSON.parse(localStorage.getItem('rydealot_services_config') || '{}') || {}; } catch (e) {}
        localStorage.setItem('rydealot_services_config', JSON.stringify(Object.assign({}, existingCfg, PLATFORM_SERVICES)));
        if (JSON.stringify(PLATFORM_SERVICES) !== prevConfigStr) {
          applyServiceRestrictionsUI();
        }
      }
    } catch(e) {}
  }

  window.openRidesComingSoonModal = function() {
    var modal = document.getElementById('rides-coming-soon-modal');
    if (modal) modal.style.display = 'flex';
  };

  window.closeRidesComingSoonModal = function() {
    var modal = document.getElementById('rides-coming-soon-modal');
    if (modal) modal.style.display = 'none';
  };

  function renderServiceSwitcherButtons(switcherBar, ridesActive, isCarpoolEnabled, isRentalsEnabled) {
    if (!switcherBar) return;
    switcherBar.style.background = 'transparent';
    switcherBar.style.padding = '2px 0';
    switcherBar.style.gap = '6px';
    var uaNav = navigator.userAgent || '';
    var isNativeShell = uaNav.indexOf('RydealotNative') !== -1 || uaNav.indexOf('; wv)') !== -1;

    var ridesBtn = ridesActive
      ? '<a id="tab-link-rides" href="index.html" class="svc-switch-btn svc-switch-btn-active"><img src="assets/mascot-moving.png" referrerpolicy="no-referrer" alt="Rides" style="width:24px; height:24px; object-fit:contain; flex-shrink:0;"><span>Rides</span></a>'
      : '<button type="button" id="tab-link-rides" onclick="openRidesComingSoonModal()" class="svc-switch-btn svc-switch-btn-soon"><img src="assets/mascot-moving.png" referrerpolicy="no-referrer" alt="Rides" style="width:24px; height:24px; object-fit:contain; opacity:0.75; flex-shrink:0;"><span style="display:inline-flex; align-items:center; gap:2px;">Rides <small style="font-size:7.5px; background:#FEF3C7; color:#B45309; padding:1px 3px; border-radius:4px; font-weight:800;">Soon</small></span></button>';

    var sageBtn = '<a id="tab-link-sage" href="sage.html" class="svc-switch-btn' + (ridesActive ? '' : ' svc-switch-btn-active') + '"><img src="assets/mascot-sage.png" referrerpolicy="no-referrer" alt="Sage" style="width:24px; height:24px; object-fit:contain; flex-shrink:0;"><span>Sage</span></a>';
    var carpoolBtn = isCarpoolEnabled
      ? '<a id="tab-link-carpool" href="carpool.html" class="svc-switch-btn svc-switch-btn-teal"><img src="assets/mascot-carpool.png?v=2" referrerpolicy="no-referrer" alt="Carpool" style="width:24px; height:24px; object-fit:contain; flex-shrink:0;"><span>Carpool</span></a>'
      : '';
    var cargoBtn = '<a id="tab-link-along" href="alongwith.html" class="svc-switch-btn"><img src="/src/assets/images/mascot_cargo_1797579290861.jpg" referrerpolicy="no-referrer" alt="Cargo" style="width:24px; height:24px; object-fit:contain; mix-blend-mode:multiply; flex-shrink:0;"><span>Cargo</span></a>';
    var rentalsBtn = isRentalsEnabled
      ? '<a id="tab-link-rentals" href="rentals.html" class="svc-switch-btn"><img src="/src/assets/images/mascot_rentals_1797579290415.jpg" referrerpolicy="no-referrer" alt="Rentals" style="width:24px; height:24px; object-fit:contain; mix-blend-mode:multiply; flex-shrink:0;"><span>Rentals</span></a>'
      : '';
    var driverBtn = '<a id="tab-link-driver" href="driver.html" class="svc-switch-btn"><img src="/src/assets/images/mascot_driver_captain_1797587494875.jpg" referrerpolicy="no-referrer" alt="Driver" style="width:24px; height:24px; object-fit:contain; mix-blend-mode:multiply; flex-shrink:0;"><span>Driver</span></a>';

    switcherBar.innerHTML = ridesActive
      ? (ridesBtn + carpoolBtn + sageBtn + cargoBtn + rentalsBtn + driverBtn)
      : (sageBtn + carpoolBtn + cargoBtn + rentalsBtn + driverBtn + ridesBtn);
  }

  function applyServiceRestrictionsUI() {
    // Rider App (index.html) gatekeeping
    var mapContainer = document.getElementById('setup-map');
    var namasteHero = document.getElementById('home-namaste-hero');
    var banner = document.getElementById('rd-service-alert-banner');
    var fieldsContainer = document.getElementById('ride-booking-fields-container');
    var logisticsHub = document.getElementById('home-logistics-hub-container');
    var headerRidesBtn = document.getElementById('btn-open-my-rides');
    var switcherBar = document.getElementById('service-switcher-bar');
    var mascotImg = document.getElementById('home-mascot-img');
    var greetingText = document.getElementById('user-greeting-text');

    var sessName = '';
    try {
      var sessRaw = localStorage.getItem('rydealot_user_session');
      if (sessRaw) {
        var sess = JSON.parse(sessRaw);
        if (sess && sess.name) sessName = sess.name;
      }
    } catch(e){}

    // Check Escort service availability from Admin switches
    var isEscortEnabled = false;
    try {
      var rawCfg = localStorage.getItem('rydealot_services_config');
      if (rawCfg) {
        var cfg = JSON.parse(rawCfg);
        if (cfg.escort === true || cfg.escort_plan1 === true || cfg.escort_plan2 === true) {
          isEscortEnabled = true;
        }
      }
    } catch(e){}

    var isWellness = isWellnessBypassActive();

    var escortCard = document.getElementById('escort-addon-card');
    if (escortCard) {
      escortCard.style.display = (isWellness || isEscortEnabled) ? 'block' : 'none';
    }

    // Carpooling feature gatekeeping
    var isCarpoolEnabled = isWellness || (PLATFORM_SERVICES.carpool !== false);
    var carpoolCard = document.getElementById('home-carpool-card');
    if (carpoolCard) {
      carpoolCard.style.display = isCarpoolEnabled ? 'flex' : 'none';
    }

    // Rentals feature gatekeeping
    var isRentalsEnabled = isWellness || (PLATFORM_SERVICES.rentals === true);
    var rentalsCard = document.getElementById('home-rentals-card');
    if (rentalsCard) {
      rentalsCard.style.display = isRentalsEnabled ? 'flex' : 'none';
    }
    if (document.documentElement) {
      if (isRentalsEnabled) {
        document.documentElement.classList.add('rentals-enabled');
      } else {
        document.documentElement.classList.remove('rentals-enabled');
      }
    }

    var isRidesVisible = isWellness || PLATFORM_SERVICES.rides;

    if (!isRidesVisible) {
      if (document.documentElement) document.documentElement.classList.add('rides-disabled');

      // Replace map with the welcoming Namaste Hero
      if (mapContainer) mapContainer.style.display = 'none';
      if (namasteHero) namasteHero.style.display = 'flex';

      // Hide old blue banner on map
      if (banner) banner.style.display = 'none';

      // Hide active ride inputs and display active logistics hub
      if (fieldsContainer) fieldsContainer.style.display = 'none';
      if (logisticsHub) logisticsHub.style.display = 'flex';

      // Hide small mascot in header to prevent duplicate visuals
      if (mascotImg) mascotImg.style.display = 'none';

      if (greetingText) {
        greetingText.innerHTML = sessName 
          ? ('Choose an express service below, <b>' + sessName + '</b>: 👇')
          : 'Choose an express service below: 👇';
      }

      if (headerRidesBtn) {
        headerRidesBtn.textContent = '🕒 History';
        headerRidesBtn.title = 'Order & Ride History';
        headerRidesBtn.setAttribute('href', 'orders.html');
      }

      // Switcher buttons when rides are paused:
      if (switcherBar) {
        renderServiceSwitcherButtons(switcherBar, false, isCarpoolEnabled, isRentalsEnabled);
      }
    } else {
      if (document.documentElement) document.documentElement.classList.remove('rides-disabled');

      // Restore map and Leaflet layout
      if (mapContainer) {
        mapContainer.style.display = 'block';
        if (state.destMap) {
          setTimeout(function() { state.destMap.invalidateSize(); }, 150);
        } else if (typeof initSetupMap === 'function') {
          setTimeout(function() { initSetupMap(); }, 100);
        }
      }
      if (namasteHero) namasteHero.style.display = 'none';

      if (banner) {
        var hasAnyPausedPublicSvc = !PLATFORM_SERVICES.rides ||
          PLATFORM_SERVICES.bike === false ||
          PLATFORM_SERVICES.auto === false ||
          PLATFORM_SERVICES.car === false;
        if (isWellness && hasAnyPausedPublicSvc) {
          banner.style.display = 'block';
          banner.textContent = '👑 Wellness Mode Active: Viewing paused services (hidden for customers)';
        } else {
          banner.style.display = 'none';
        }
      }
      if (fieldsContainer) fieldsContainer.style.display = 'block';
      if (logisticsHub) logisticsHub.style.display = 'none';

      // Restore waving mascot and heading greeting
      if (mascotImg) {
        mascotImg.style.display = 'inline-block';
        mascotImg.src = 'assets/mascot-waving.png';
      }
      if (greetingText) {
        greetingText.innerHTML = sessName 
          ? ('Hey <b>' + sessName + '</b>! Where are you heading today? 👋')
          : 'Hey there! Where are you heading today? 👋';
      }

      if (headerRidesBtn) {
        headerRidesBtn.textContent = '🕒 History';
        headerRidesBtn.title = 'Ride & Order History';
        headerRidesBtn.setAttribute('href', 'orders.html');
      }

      // Restore active Rides switcher buttons
      if (switcherBar) {
        renderServiceSwitcherButtons(switcherBar, true, isCarpoolEnabled, isRentalsEnabled);
      }

      // Gate Promo Codes & Referral Card by Admin flags (unlocked for Wellness account)
      var promoBox = document.getElementById('promo-field-container');
      if (promoBox) promoBox.style.display = (isWellness || PLATFORM_SERVICES.promos === true) ? 'block' : 'none';
      var refBox = document.getElementById('referral-card-container');
      if (refBox) refBox.style.display = (isWellness || PLATFORM_SERVICES.referrals === true) ? 'block' : 'none';

      // Per-vehicle card visibility (Bike / Auto / Car) across Simple View & Lot Grid
      document.querySelectorAll('.simple-ride-card[data-type], .ride-type-card[data-type]').forEach(function(card) {
        if (isWellness) { card.style.display = 'flex'; return; }
        var dt = card.getAttribute('data-type');
        if (dt === 'bike') card.style.display = (PLATFORM_SERVICES.bike === false) ? 'none' : 'flex';
        else if (dt === 'auto' || dt === 'auto_share') card.style.display = (PLATFORM_SERVICES.auto === false) ? 'none' : 'flex';
        else if (dt === 'car') card.style.display = (PLATFORM_SERVICES.car === false) ? 'none' : 'flex';
      });
    }

    // Driver App (driver.html) gatekeeping
    var drvPassengerTab = document.getElementById('rd-tab-passenger');
    var drvPassengerPanel = document.getElementById('rd-passenger-panel');
    var drvSageTab = document.getElementById('rd-tab-sage');
    var drvVtypeSelect = document.getElementById('rd-rider-vtype');
    var drvNotice = document.getElementById('rd-rides-paused-profile-notice');
    if (drvNotice && drvNotice.parentNode) drvNotice.parentNode.removeChild(drvNotice);

    if (!isRidesVisible) {
      if (drvPassengerTab) {
        drvPassengerTab.style.display = 'none';
      }
      if (drvPassengerPanel && drvSageTab) {
        drvSageTab.click();
      }

      if (drvVtypeSelect) {
        var bikeOption = drvVtypeSelect.querySelector('option[value="bike"]');
        var bothOption = drvVtypeSelect.querySelector('option[value="bike_and_sage"]');
        if (bikeOption) {
          bikeOption.disabled = true;
          bikeOption.hidden = true;
        }
        if (bothOption) {
          bothOption.disabled = true;
          bothOption.hidden = true;
        }
        if (drvVtypeSelect.value === 'bike' || drvVtypeSelect.value === 'bike_and_sage') {
          drvVtypeSelect.value = 'sage_only';
          localStorage.setItem('ridelot_rider_vtype', 'sage_only');
        }
      }
    } else {
      if (drvPassengerTab) {
        drvPassengerTab.style.display = '';
        drvPassengerTab.style.opacity = '1';
        drvPassengerTab.title = '';
      }
      if (drvVtypeSelect) {
        var bikeOption = drvVtypeSelect.querySelector('option[value="bike"]');
        var bothOption = drvVtypeSelect.querySelector('option[value="bike_and_sage"]');
        if (bikeOption) {
          bikeOption.disabled = false;
          bikeOption.hidden = false;
          bikeOption.textContent = '🛵 Bike Taxi';
        }
        if (bothOption) {
          bothOption.disabled = false;
          bothOption.hidden = false;
          bothOption.textContent = '🛵📦 Bike Taxi + Sage Parcels';
        }
      }
    }
  }

  window.addEventListener('storage', function(e) {
    if (e.key === 'rydealot_services_config' && e.newValue) {
      try {
        var updated = JSON.parse(e.newValue);
        if (typeof updated.rides === 'boolean') PLATFORM_SERVICES.rides = updated.rides;
        if (typeof updated.parcels === 'boolean') PLATFORM_SERVICES.parcels = updated.parcels;
        if (typeof updated.trucks === 'boolean') PLATFORM_SERVICES.trucks = updated.trucks;
        if (typeof updated.rentals === 'boolean') PLATFORM_SERVICES.rentals = updated.rentals;
        if (typeof updated.carpool === 'boolean') PLATFORM_SERVICES.carpool = updated.carpool;
        applyServiceRestrictionsUI();
      } catch (err) {}
    }
  });

  // ===== DYNAMIC ADMIN FARE ENGINE =====
  var FARE_CONFIG = {
    bike: { base: 25, perKm: 7 },
    auto: { base: 35, perKm: 12 },
    auto_share: { base: 20, perKm: 6 },
    car: { base: 60, perKm: 16 },
    surgeMode: 'off',
    manualSurge: 1.0,
    nightSurge: 1.2
  };

  async function loadFareConfig(){
    try {
      var saved = localStorage.getItem('rydealot_fare_config');
      if(saved){
        var parsed = JSON.parse(saved);
        if(parsed.bike) FARE_CONFIG.bike = parsed.bike;
        if(parsed.auto) FARE_CONFIG.auto = parsed.auto;
        if(parsed.auto_share) FARE_CONFIG.auto_share = parsed.auto_share;
        if(parsed.car) FARE_CONFIG.car = parsed.car;
        if(parsed.surgeMode) FARE_CONFIG.surgeMode = parsed.surgeMode;
        if(parsed.manualSurge) FARE_CONFIG.manualSurge = parsed.manualSurge;
        if(parsed.nightSurge) FARE_CONFIG.nightSurge = parsed.nightSurge;
      }
      var rows = await sbFetch('fare_settings?id=eq.default');
      if(rows && rows.length > 0){
        var remote = parsePlatformServiceRow(rows[0]);
        FARE_CONFIG.bike = { base: remote.bike_base || 25, perKm: remote.bike_km || 7 };
        FARE_CONFIG.auto = { base: remote.auto_base || 35, perKm: remote.auto_km || 12 };
        FARE_CONFIG.auto_share = { base: remote.auto_share_base || 20, perKm: remote.auto_share_km || 6 };
        FARE_CONFIG.car = { base: remote.car_base || 60, perKm: remote.car_km || 16 };
        FARE_CONFIG.surgeMode = remote.surge_mode || 'off';
        FARE_CONFIG.manualSurge = remote.manual_surge || 1.0;
        FARE_CONFIG.nightSurge = remote.night_surge || 1.2;
        localStorage.setItem('rydealot_fare_config', JSON.stringify(FARE_CONFIG));
      }
    } catch(e){
      console.log('Fare config sync note:', e.message);
    }
  }

  function getEstimatedTripDistanceKm(){
    if (state.tripDistanceKm && state.tripDistanceKm > 0) {
      return state.tripDistanceKm;
    }
    if(state.lat && state.lng && state.destLat && state.destLng){
      var dist = haversineKm(state.lat, state.lng, state.destLat, state.destLng);
      return Math.max(1.0, Math.round(dist * 1.35 * 10) / 10);
    }
    return 3.0; // 3 KM default for initial estimation
  }

  async function updateTripDistanceAndFares() {
    var distDisplay = document.getElementById('lot-trip-distance-display');
    if (!state.lat || !state.lng) return;

    // Auto-match drop text to landmark if destLat is missing
    if (!state.destLat || !state.destLng) {
      var dropTxt = (document.getElementById('drop-input').value || '').toLowerCase().trim();
      if (dropTxt && typeof TELANGANA_LANDMARKS !== 'undefined') {
        var match = TELANGANA_LANDMARKS.find(function(lm){
          return lm.name.toLowerCase().includes(dropTxt) || lm.aliases.some(function(a){ return a.includes(dropTxt); });
        });
        if (match) {
          state.destLat = match.lat;
          state.destLng = match.lng;
        }
      }
    }

    if (state.lat && state.lng && state.destLat && state.destLng) {
      var hDist = haversineKm(state.lat, state.lng, state.destLat, state.destLng);
      state.tripDistanceKm = Math.max(1.0, Math.round(hDist * 1.35 * 10) / 10);
      state.tripDurationMin = Math.max(3, Math.round(state.tripDistanceKm * 3));

      // Try Multi-Provider Real Street Route (Cloudflare Edge -> OSM Mirror -> OSRM)
      try {
        var data = await fetchRydealotRoute(state.lng, state.lat, state.destLng, state.destLat, { overview: 'false' });
        if (data && data.routes && data.routes.length > 0) {
          var r = data.routes[0];
          state.tripDistanceKm = Math.max(1.0, Math.round((r.distance / 1000) * 10) / 10);
          state.tripDurationMin = Math.max(2, Math.round(r.duration / 60));
        }
      } catch(e) {}
    } else {
      state.tripDistanceKm = 3.0;
      state.tripDurationMin = 10;
    }

    if (distDisplay) {
      distDisplay.textContent = '📏 ' + state.tripDistanceKm + ' km (' + state.tripDurationMin + ' mins)';
    }

    refreshSurgeAndFares();
    updateBookButton();
  }

  function surgeMultiplierFor(type){
    if(FARE_CONFIG.surgeMode === 'off') return 1.0;
    if(FARE_CONFIG.surgeMode === 'manual'){
      return FARE_CONFIG.manualSurge || 1.0;
    }
    // During peak hours (8:30 AM - 10:30 AM & 5:30 PM - 8:30 PM) apply modest peak demand
    var hr = new Date().getHours();
    var min = new Date().getMinutes();
    var timeDec = hr + (min / 60);
    var isMorningPeak = (timeDec >= 8.5 && timeDec <= 10.5);
    var isEveningPeak = (timeDec >= 17.5 && timeDec <= 20.5);

    var mult = 1.0;
    if (isMorningPeak || isEveningPeak) {
      mult = 1.2; // 20% Peak Demand Multiplier (MoRTH compliant)
    }

    return Math.round(mult * 100) / 100;
  }

  var appliedPromoCode = null;
  var appliedPromoType = 'flat';
  var appliedPromoDiscountVal = 0;
  var appliedPromoMaxCap = 0;

  // ===== TIERED SLAB FARE ENGINE =====
  // 1. Short City Rides (0-8 km): Standard fair base rate
  // 2. Medium Distance (8-15 km): Tapered per-km rate
  // 3. Long Highway Trips (>15 km): Economy highway slab to beat Rapido/Ola while maximizing driver cash
  function calculateTieredBaseFare(type, distKm) {
    var d = Math.max(1.0, distKm || 1.0);
    
    var slabs = {
      bike:       { base: 25, slab1: 7.0,  slab2: 5.8, slab3: 4.8 },
      auto:       { base: 35, slab1: 11.5, slab2: 9.5, slab3: 8.0 },
      auto_share: { base: 20, slab1: 5.5,  slab2: 4.5, slab3: 3.8 },
      car:        { base: 60, slab1: 15.0, slab2: 13.5, slab3: 11.5 }
    };

    var s = slabs[type] || slabs.bike;

    if (d <= 2.0) {
      return s.base;
    }

    var fare = s.base;
    var remaining = d - 2.0;

    // Slab 1: 2 km to 8 km (up to 6 km)
    var d1 = Math.min(remaining, 6.0);
    fare += d1 * s.slab1;
    remaining -= d1;

    // Slab 2: 8 km to 15 km (up to 7 km)
    if (remaining > 0) {
      var d2 = Math.min(remaining, 7.0);
      fare += d2 * s.slab2;
      remaining -= d2;
    }

    // Slab 3: Beyond 15 km (long highway distance)
    if (remaining > 0) {
      fare += remaining * s.slab3;
    }

    return Math.round(fare);
  }

  function currentPriceFor(type){
    var distKm = getEstimatedTripDistanceKm();
    var baseAmount = calculateTieredBaseFare(type, distKm);

    var mult = surgeMultiplierFor(type);

    // Night surge check (10 PM to 6 AM: only when surgeMode is not OFF)
    var hr = new Date().getHours();
    if(FARE_CONFIG.surgeMode !== 'off' && (hr >= 22 || hr < 6)){
      mult = mult * (FARE_CONFIG.nightSurge || 1.2);
    }

    var total = Math.round(baseAmount * mult);

    // 1. High Supply / Off-Peak Discount (when count >= 3 vehicles waiting)
    var count = countByType(type);
    if (count >= 3 && mult === 1.0) {
      total = Math.round(total * 0.90); // 10% Off-Peak Supply Discount
    }

    // 2. Promo Code Discount Subtraction
    if (appliedPromoDiscountVal > 0) {
      if (appliedPromoType === 'percentage') {
        var pctAmt = Math.round(total * (appliedPromoDiscountVal / 100));
        if (appliedPromoMaxCap > 0 && pctAmt > appliedPromoMaxCap) pctAmt = appliedPromoMaxCap;
        total = Math.max(15, total - pctAmt);
      } else {
        total = Math.max(15, total - appliedPromoDiscountVal);
      }
    }

    return Math.max(15, total);
  }

  function getVehicleGeofenceStatus(type) {
    if (!window.RydealotGeofence) return { allowed: true };
    var pCoords = (state.lat && state.lng) ? { lat: state.lat, lng: state.lng } : null;
    var clientPhone = state.phone || state.userPhone;
    if (typeof window.RydealotGeofence.isPickupAllowedForService === 'function') {
      var res = window.RydealotGeofence.isPickupAllowedForService(type, pCoords, clientPhone);
      if (!res.allowed) return res;
    }
    if (state.destLat && state.destLng && typeof window.RydealotGeofence.validateTrip === 'function') {
      var dCoords = { lat: state.destLat, lng: state.destLng };
      var tripRes = window.RydealotGeofence.validateTrip(type, pCoords, dCoords, state.tripDistanceKm, clientPhone);
      if (!tripRes.allowed) return tripRes;
    }
    return { allowed: true };
  }

  function getRideCardDisplayState(type) {
    var count = countByType(type);
    var price = currentPriceFor(type);
    var mult = surgeMultiplierFor(type);
    var geoStatus = getVehicleGeofenceStatus(type);
    var isBlocked = !geoStatus.allowed;
    var isEmpty = !isBlocked && count <= 0;

    if (isBlocked) {
      return {
        count: count,
        price: price,
        mult: mult,
        geoStatus: geoStatus,
        isBlocked: true,
        isEmpty: false,
        opacity: '0.52',
        subText: geoStatus.reason === 'DISTANCE_EXCEEDED' ? ('Max ' + geoStatus.maxAllowedKm + ' km') : 'No service in area',
        subColor: '#dc2626',
        subWeight: '800',
        priceText: 'Unavailable',
        hasSurge: false
      };
    }
    if (isEmpty) {
      return {
        count: 0,
        price: price,
        mult: mult,
        geoStatus: geoStatus,
        isBlocked: false,
        isEmpty: true,
        opacity: '0.62',
        subText: 'No riders nearby',
        subColor: '#64748b',
        subWeight: '700',
        priceText: '--',
        hasSurge: false
      };
    }
    return {
      count: count,
      price: price,
      mult: mult,
      geoStatus: geoStatus,
      isBlocked: false,
      isEmpty: false,
      opacity: '1',
      subText: count + ' nearby',
      subColor: '',
      subWeight: '',
      priceText: 'Rs ' + price,
      hasSurge: mult > 1
    };
  }

  function refreshSurgeAndFares(){
    var types = ['bike', 'auto', 'auto_share', 'car'];
    var anySurge = false;
    types.forEach(function(type){
      var info = getRideCardDisplayState(type);
      if(info.hasSurge) anySurge = true;

      var cardEl = document.getElementById('ridetype-' + type);
      var countEl = document.getElementById('rt-count-' + type);
      var priceEl = document.getElementById('rt-price-' + type);

      if (cardEl) cardEl.style.opacity = info.opacity;
      if (countEl) {
        countEl.textContent = info.subText;
        countEl.style.color = info.subColor;
        countEl.style.fontWeight = info.subWeight;
      }
      if (priceEl) {
        priceEl.textContent = info.priceText;
        priceEl.classList.toggle('surge', info.hasSurge);
      }
    });
    updateReferralCardUI();
    updateDriverIncentivesUI();

    var surgeBanner = document.getElementById('surge-banner');
    var surgeText = document.getElementById('surge-text');
    if(anySurge){
      surgeBanner.classList.add('show');
      surgeText.textContent = 'Demand is high right now \u2014 prices have gone up';
    } else {
      surgeBanner.classList.remove('show');
    }

    updateBookButton();
    if (typeof updateSimpleViewPrices === 'function') {
      updateSimpleViewPrices();
    }
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('rydealot_geofence_updated', function() {
      if (typeof applyServiceRestrictionsUI === 'function') applyServiceRestrictionsUI();
      if (typeof applyDriverServiceRestrictionsUI === 'function') applyDriverServiceRestrictionsUI();
      if (typeof refreshSurgeAndFares === 'function') refreshSurgeAndFares();
    });
  }

  function updateBookButton(){
    var btn = document.getElementById('book-btn');
    if (!btn) return;
    var type = state.selectedRideType || 'bike';
    var info = getRideCardDisplayState(type);
    var typeLabel = vehicleLabelOf(type);

    if (info.isBlocked) {
      btn.textContent = (info.geoStatus.reason === 'DISTANCE_EXCEEDED')
        ? ('🚫 ' + typeLabel + ' limit ' + info.geoStatus.maxAllowedKm + ' km — Tap for Cargo')
        : ('🚫 No ' + typeLabel + ' service in this area');
      btn.style.opacity = '0.78';
      btn.classList.remove('btn-pop-anim');
      return;
    }

    if (info.isEmpty) {
      btn.textContent = 'No ' + typeLabel + ' riders nearby';
      btn.style.opacity = '0.78';
      btn.classList.remove('btn-pop-anim');
      return;
    }

    btn.style.opacity = '1';
    var escortFee = 0;
    var escortTag = '';
    if (state.selectedEscortPlan === 'plan1') {
      escortFee = 29;
      escortTag = ' + AI Escort';
    } else if (state.selectedEscortPlan === 'plan2') {
      escortFee = 49;
      escortTag = ' + Standby Escort';
    }
    var totalPrice = info.price + escortFee;

    btn.textContent = 'Book ' + typeLabel + escortTag + ' \u2014 Rs ' + totalPrice;
    btn.classList.remove('btn-pop-anim');
    void btn.offsetWidth;
    btn.classList.add('btn-pop-anim');
  }

  window.selectEscortPlan = function(plan) {
    state.selectedEscortPlan = plan || 'none';

    var pillNone = document.getElementById('escort-pill-none');
    var pillPlan1 = document.getElementById('escort-pill-plan1');
    var pillPlan2 = document.getElementById('escort-pill-plan2');
    var descEl = document.getElementById('escort-plan-detail-text');

    if (pillNone) {
      pillNone.style.borderColor = plan === 'none' ? '#38bdf8' : '#334155';
      pillNone.style.background = plan === 'none' ? 'rgba(56,189,248,0.15)' : '#0f172a';
    }
    if (pillPlan1) {
      pillPlan1.style.borderColor = plan === 'plan1' ? '#38bdf8' : '#334155';
      pillPlan1.style.background = plan === 'plan1' ? 'rgba(56,189,248,0.15)' : '#0f172a';
    }
    if (pillPlan2) {
      pillPlan2.style.borderColor = plan === 'plan2' ? '#f59e0b' : '#334155';
      pillPlan2.style.background = plan === 'plan2' ? 'rgba(245,158,11,0.15)' : '#0f172a';
    }

    if (descEl) {
      if (plan === 'plan1') {
        descEl.innerHTML = '🛡️ <b>Plan 1 Active (+₹29):</b> Continuous AI corridor tracking, silent 1-tap safety confirmation, Telugu/Hindi voice driver verification on dark stops.';
      } else if (plan === 'plan2') {
        descEl.innerHTML = '🏍️ <b>Plan 2 Active (+₹49):</b> Autonomous guardian + Standby bike captain dispatched for immediate physical intercept if driver detours.';
      } else {
        descEl.innerHTML = 'Standard ride without escort observation.';
      }
    }

    updateBookButton();
  };

  function updateStatus(){
    var n = countPresent();
    var label = document.getElementById('count-label');
    if(n > 0){
      label.textContent = n + (n === 1 ? ' vehicle waiting' : ' vehicles waiting');
      label.className = 'count ok';
    } else {
      label.textContent = 'No vehicles waiting';
      label.className = 'count empty';
    }
  }

  // Vehicles rest already facing right, so leaving is simple: back up to the
  // left first (a clear, slow beat), pause, then drive straight out to the
  // right and off the edge. No turning, so it can never cross into another
  // column's vehicles.
  // Vehicles rest facing the aisle (front pointing toward the center line).
  // Leaving: back out of the bay first (clear, slow beat), then cut diagonally
  // into the dedicated transit margin above the top row / below the bottom
  // row — fully clear of every other parked vehicle in either row — then
  // drive straight right and off the edge.
  function removeVehicle(id, onDone){
    present[id] = false;
    delete riderAssign[id];
    delete slotType[id];
    updateStatus();

    if (typeof window.AppAnimations !== 'undefined' && window.AppAnimations.playLotDeparture) {
      window.AppAnimations.playLotDeparture(svg, id, function(){
        updateStatus();
        if(onDone) onDone();
      });
    } else {
      var wrap = svg ? svg.querySelector('.slot-wrap[data-slot="'+id+'"]') : null;
      if (wrap && wrap.parentNode) wrap.parentNode.removeChild(wrap);
      updateStatus();
      if(onDone) onDone();
    }
  }

  function nearestId(type){
    if(!present) return null;
    var ids = Object.keys(present).filter(function(k){ return present[k] && (!type || slotType[k] === type); });
    return ids.length ? ids[0] : null;
  }

  function countByType(type){
    if(!present) return 0;
    return Object.keys(present).filter(function(k){ return present[k] && slotType[k] === type; }).length;
  }

  function openDetail(id){
    var rider = riderAssign[id];
    if(!rider) return;
    var type = slotType[id];
    var typeLabel = vehicleLabelOf(type);
    var price = currentPriceFor(type);
    var mult = surgeMultiplierFor(type);
    var card = document.getElementById('detail-card');
    card.innerHTML =
      '<div class="detail-top">' +
        '<span class="detail-vehicle-tag '+type+'">'+typeLabel+'</span>' +
        '<button class="close-x" id="close-detail" aria-label="Close">&#10005;</button>' +
      '</div>' +
      '<div class="rider-row">' +
        '<div class="avatar">'+rider.initials+'</div>' +
        '<div>' +
          '<p class="rider-name">'+rider.name+'</p>' +
        '</div>' +
      '</div>' +
      '<div class="detail-grid">' +
        '<div class="detail-stat"><p class="k">Vehicle</p><p class="v">'+rider.vehicleLabel+'</p></div>' +
        '<div class="detail-stat"><p class="k">Plate</p><p class="v">'+rider.plate+'</p></div>' +
        '<div class="detail-stat"><p class="k">Distance away</p><p class="v">'+rider.distance+'</p></div>' +
        '<div class="detail-stat"><p class="k">Arrives in</p><p class="v">~'+rider.eta+'</p></div>' +
      '</div>' +
      '<div class="fare-row" style="margin:0 0 16px;">' +
        '<p class="k">Fare for this ride'+(mult > 1 ? ' (surge '+mult+'x)' : '')+'</p>' +
        '<p class="v">Rs '+price+'</p>' +
      '</div>' +
      '<button class="btn" id="detail-book-btn">Request this rider &mdash; Rs '+price+'</button>';

    document.getElementById('overlay').classList.add('show');
    document.getElementById('close-detail').addEventListener('click', closeDetail);
    document.getElementById('detail-book-btn').addEventListener('click', function(){
      closeDetail();
      confirmBooking(id, rider, type, price);
    });
  }

  function closeDetail(){
    document.getElementById('overlay').classList.remove('show');
  }

  document.getElementById('overlay').addEventListener('click', function(e){
    if(e.target.id === 'overlay') closeDetail();
  });

  // Creates a REAL booking row in Supabase and waits for the rider's own
  // app to accept it — plays realistic vehicle departure animation before switching screens
  async function confirmBooking(id, rider, type, price){
    if(state.activeBookingId || state.isBookingInProgress) return;

    // Operational Geofencing & Service Radius Check (with Founder/Wellness Whitelist bypass)
    if (window.RydealotGeofence) {
      var pCoords = (state.lat && state.lng) ? { lat: state.lat, lng: state.lng } : null;
      var dCoords = (state.destLat && state.destLng) ? { lat: state.destLat, lng: state.destLng } : null;
      var clientPhone = state.phone || state.userPhone;
      var vResult = window.RydealotGeofence.validateTrip(type || 'rides', pCoords, dCoords, state.tripDistanceKm, clientPhone);
      if (!vResult.allowed) {
        window.RydealotGeofence.showGeofenceModal(vResult);
        return;
      }
    }

    state.isBookingInProgress = true;

    var btn = document.getElementById('book-btn');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Departing lot... 🚗';
    }
    var detailBtn = document.getElementById('detail-book-btn');
    if (detailBtn) {
      detailBtn.disabled = true;
      detailBtn.textContent = 'Departing lot... 🚗';
    }

    // Play departure animation: vehicle reverses out of stall, turns right, and drives out
    var animFinished = false;
    var bookingResult = null;

    var tryProceedToTracking = function(){
      if(animFinished && bookingResult){
        goToTracking(rider, type, price, bookingResult.pin);
      }
    };

    if(id && present && present[id]){
      removeVehicle(id, function(){
        animFinished = true;
        tryProceedToTracking();
      });
    } else {
      animFinished = true;
    }

    try{
      var pin = Math.floor(1000 + Math.random() * 9000);
      var mapsLink = '';
      if(state.destLat && state.destLng){
        mapsLink = SUPERMAPS_NAV_BASE + '/?destLat=' + state.destLat + '&destLng=' + state.destLng + '&name=' + encodeURIComponent(state.drop || 'Destination') + '&nav=true&pin=' + pin;
      } else {
        var query = state.drop || '';
        mapsLink = SUPERMAPS_NAV_BASE + '/?query=' + encodeURIComponent(query) + '&pin=' + pin;
      }
      var escortPlan = state.selectedEscortPlan || 'none';
      var escortFee = escortPlan === 'plan1' ? 29 : (escortPlan === 'plan2' ? 49 : 0);
      var totalFare = price + escortFee;

      var rows = await sbFetch('bookings', {
        method: 'POST',
        prefer: 'return=representation',
        body: {
          rider_id: rider.dbId,
          user_name: state.userName,
          pickup_lat: state.lat,
          pickup_lng: state.lng,
          drop_lat: state.destLat || null,
          drop_lng: state.destLng || null,
          pickup_label: state.pickup,
          drop_label: state.drop,
          vehicle_type: type,
          fare: totalFare,
          escort_plan: escortPlan,
          escort_fee: escortFee,
          status: 'requested',
          maps_link: mapsLink,
          pin_code: String(pin),
          created_at: new Date().toISOString()
        }
      });
      var row = Array.isArray(rows) ? rows[0] : rows;
      state.activeBookingId = row.id;
      state.activeRider = rider;
      state.activeType = type;
      state.activePrice = totalFare;
      state.lastKnownStatus = 'requested';
      state.pendingPromoToConsume = appliedPromoCode || null;
      startRideSearchCountdown(120, row.id);

      // Save active booking to localStorage for instant reload/refresh persistence!
      try {
        localStorage.setItem('rydealot_active_booking', JSON.stringify({
          bookingId: row.id,
          rider: rider,
          type: type,
          price: totalFare,
          escortPlan: escortPlan,
          escortFee: escortFee,
          pin: pin,
          pickup: state.pickup,
          drop: state.drop,
          lat: state.lat,
          lng: state.lng,
          destLat: state.destLat,
          destLng: state.destLng,
          createdAt: Date.now()
        }));
      } catch(e) { console.error('Could not save booking to cache:', e); }

      clearLotState();

      // Clear active promo inputs (consumed when a captain accepts, so expired/declined rides don't burn it)
      if (appliedPromoCode) {
        appliedPromoCode = null;
        appliedPromoDiscountVal = 0;
        var promoInp = document.getElementById('input-promo-code');
        if (promoInp) promoInp.value = '';
        var promoMsgEl = document.getElementById('promo-status-msg');
        if (promoMsgEl) promoMsgEl.style.display = 'none';
      }
      clearInterval(pollTimer);
      toast('Request sent to ' + rider.name);
      bookingResult = { pin: pin };
      tryProceedToTracking();
    } catch(err){
      toast('Could not send request: ' + err.message);
      state.isBookingInProgress = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Book nearest ' + type + ' \u2014 Rs ' + price;
      }
      if (detailBtn) {
        detailBtn.disabled = false;
        detailBtn.textContent = 'Request this rider \u2014 Rs ' + price;
      }
    }
  }

  document.getElementById('book-btn').addEventListener('click', function(){
    var type = state.selectedRideType || 'bike';
    var geoStatus = getVehicleGeofenceStatus(type);
    if (!geoStatus.allowed) {
      if (window.RydealotGeofence && typeof window.RydealotGeofence.showGeofenceModal === 'function') {
        window.RydealotGeofence.showGeofenceModal(geoStatus);
      } else {
        toast('🚫 No ' + vehicleLabelOf(type) + ' service in this area');
      }
      return;
    }
    var id = nearestId(type);
    if(!id){
      document.getElementById('bonus-text').textContent = 'No ' + type + 's nearby right now. Try a different vehicle type, or check back shortly.';
      document.getElementById('bonus-banner').classList.add('show');
      return;
    }
    var rider = riderAssign[id];
    var price = currentPriceFor(type);
    confirmBooking(id, rider, type, price);
  });

  // ---------------- tracking screen ----------------

  function vehicleIconSvg(type, color){
    var col = color || '#16181c';
    var bodyMarkup = '';
    if(type === 'bike'){
      bodyMarkup =
        '<rect x="-6.5" y="20" width="13" height="22" rx="5" fill="#202225" transform="translate(0,-2)"/>' +
        '<rect x="-5" y="21.5" width="10" height="19" rx="4" fill="#3a3d42" transform="translate(0,-2)"/>' +
        '<rect x="-9" y="-4" width="18" height="28" rx="7" fill="'+col+'" transform="translate(0,-2)"/>' +
        '<ellipse cx="0" cy="-16" rx="8.5" ry="11" fill="'+col+'"/>' +
        '<ellipse cx="0" cy="-17" rx="5.5" ry="7" fill="rgba(255,255,255,0.25)"/>' +
        '<rect x="-13" y="-28" width="26" height="5.5" rx="2.5" fill="'+col+'"/>' +
        '<rect x="-1.6" y="-30" width="3.2" height="10" rx="1.4" fill="'+col+'"/>' +
        '<rect x="-6.5" y="-38" width="13" height="14" rx="4.5" fill="#202225"/>' +
        '<rect x="-5" y="-36.5" width="10" height="11" rx="3.5" fill="#3a3d42"/>';
    } else if(type === 'auto' || type === 'auto_share'){
      bodyMarkup =
        '<rect x="-15" y="14" width="11" height="16" rx="4" fill="#202225"/>' +
        '<rect x="4" y="14" width="11" height="16" rx="4" fill="#202225"/>' +
        '<path d="M-17 18 L-17 -10 A17 17 0 0117 -10 L17 18 Z" fill="'+col+'"/>' +
        '<rect x="-13" y="-6" width="26" height="20" rx="4" fill="rgba(255,255,255,0.25)"/>' +
        '<rect x="-3" y="-24" width="6" height="16" rx="2.5" fill="#202225"/>' +
        '<rect x="-15" y="-28" width="30" height="6" rx="3" fill="'+col+'"/>';
    } else {
      bodyMarkup =
        '<rect x="-19.5" y="-41" width="39" height="82" rx="11" fill="'+col+'"/>' +
        '<rect x="-15" y="-30" width="30" height="22" rx="5" fill="#aab4c2" opacity="0.85"/>' +
        '<rect x="-15" y="9" width="30" height="20" rx="5" fill="#aab4c2" opacity="0.85"/>' +
        '<rect x="-22.5" y="-14" width="4" height="11" rx="2" fill="#1c1e21"/>' +
        '<rect x="18.5" y="-14" width="4" height="11" rx="2" fill="#1c1e21"/>' +
        '<line x1="-19.5" y1="0" x2="19.5" y2="0" stroke="rgba(255,255,255,0.25)" stroke-width="1.5"/>';
    }
    return '<svg viewBox="-26 -46 52 92" xmlns="http://www.w3.org/2000/svg">'+bodyMarkup+'</svg>';
  }

  function vehicleLabelOf(type){
    if(type === 'bike') return 'Bike';
    if(type === 'auto') return 'Auto (Direct)';
    if(type === 'auto_share') return 'Auto Share';
    return 'Car / Cab';
  }

  function destroyMap() {
    if (state.map) {
      try {
        state.map.remove();
      } catch (e) { console.error('Error removing map:', e); }
      state.map = null;
      state.driverMarker = null;
      state.passengerMarker = null;
    }
  }

  function goToTracking(rider, type, price, pin){
    rider = rider || state.activeRider || state.currentRider || {};
    if (!rider.name) rider.name = 'Driver';
    if (!rider.initials) rider.initials = (rider.name || 'D').substring(0, 2).toUpperCase();
    if (!rider.vehicleLabel) rider.vehicleLabel = vehicleLabelOf(type || 'bike');
    if (!rider.plate) rider.plate = '';

    state.currentRider = rider;
    state.currentType = type;
    state.currentFare = price;
    document.getElementById('track-avatar').textContent = rider.initials;
    document.getElementById('track-name').textContent = rider.name;
    document.getElementById('track-vehicle-info').textContent = rider.vehicleLabel + ' \u00b7 ' + rider.plate;

    var currentStage = state.lastKnownStatus || 'requested';
    var stageCol = currentStage === 'accepted' ? '#10b981' : (currentStage === 'arrived' ? '#f59e0b' : (currentStage === 'in_progress' ? '#3b82f6' : '#1d9e75'));
    var vMarkup = vehicleIconSvg(type, stageCol);
    if (typeof window.AppAnimations !== 'undefined' && window.AppAnimations.setTrackingStage) {
      window.AppAnimations.setTrackingStage(currentStage, type, vMarkup);
    } else {
      document.getElementById('confirm-vehicle-icon').innerHTML = vMarkup;
    }

    var bannerTitle = document.querySelector('#screen-tracking .confirm-banner h3');
    var radarCont = document.getElementById('track-search-radar-container');
    var fallbackCard = document.getElementById('track-expired-fallback-card');
    var driverCard = document.querySelector('#screen-tracking .driver-card');
    var pinDisplay = document.getElementById('pwa-pin-display-container');
    var tripProgress = document.querySelector('#screen-tracking .trip-progress');

    if (currentStage === 'in_progress') {
      if (bannerTitle) bannerTitle.textContent = 'Trip In Progress 🚀';
      document.getElementById('tracking-sub').textContent = 'Trip in progress to ' + (state.drop || 'destination');
      document.getElementById('track-step-2').textContent = 'Trip in progress to ' + (state.drop || 'destination');
      document.getElementById('cancel-trip-btn').style.display = 'none';
      if (radarCont) radarCont.style.display = 'none';
      if (fallbackCard) fallbackCard.style.display = 'none';
      if (driverCard) driverCard.style.display = 'flex';
      if (pinDisplay) pinDisplay.style.display = 'block';
      if (tripProgress) tripProgress.style.display = 'block';
    } else if (currentStage === 'arrived') {
      if (bannerTitle) bannerTitle.textContent = 'Driver Arrived! 📍';
      document.getElementById('tracking-sub').textContent = rider.name + ' has arrived at ' + (state.pickup || 'pickup');
      document.getElementById('track-step-2').textContent = 'Driver at pickup location';
      if (radarCont) radarCont.style.display = 'none';
      if (fallbackCard) fallbackCard.style.display = 'none';
      if (driverCard) driverCard.style.display = 'flex';
      if (pinDisplay) pinDisplay.style.display = 'block';
      if (tripProgress) tripProgress.style.display = 'block';
    } else if (currentStage === 'accepted') {
      if (bannerTitle) bannerTitle.textContent = 'Driver Accepted! 🎉';
      document.getElementById('tracking-sub').textContent = rider.name + ' accepted \u2014 heading to ' + (state.pickup || 'pickup');
      document.getElementById('track-step-2').textContent = 'Rider heading to ' + (state.pickup || 'pickup');
      if (radarCont) radarCont.style.display = 'none';
      if (fallbackCard) fallbackCard.style.display = 'none';
      if (driverCard) driverCard.style.display = 'flex';
      if (pinDisplay) pinDisplay.style.display = 'block';
      if (tripProgress) tripProgress.style.display = 'block';
    } else {
      if (bannerTitle) bannerTitle.textContent = 'Booking Requested';
      document.getElementById('tracking-sub').textContent = 'Waiting for ' + rider.name + ' to accept...';
      document.getElementById('track-step-2').textContent = 'Waiting for rider to accept';
      document.getElementById('cancel-trip-btn').style.display = 'block';
      document.getElementById('cancel-trip-btn').disabled = false;
      if (radarCont) radarCont.style.display = 'block';
      if (fallbackCard) fallbackCard.style.display = 'none';
      if (driverCard) driverCard.style.display = 'none';
      if (pinDisplay) pinDisplay.style.display = 'none';
      if (tripProgress) tripProgress.style.display = 'none';
    }

    // Show PIN immediately — no need to wait for DB polling
    if(pin){
      document.getElementById('track-pin-code').textContent = String(pin);
    }

    // Escort Status Badge in Tracking
    var escortBadge = document.getElementById('track-escort-status-badge');
    if (escortBadge) {
      var activePlan = state.selectedEscortPlan || 'none';
      if (activePlan === 'plan1') {
        escortBadge.style.display = 'flex';
        var eIcon = document.getElementById('track-escort-icon');
        var eTitle = document.getElementById('track-escort-title');
        var eDesc = document.getElementById('track-escort-desc');
        if (eIcon) eIcon.textContent = '🛡️';
        if (eTitle) eTitle.textContent = 'AI Ride Observer Active (Plan 1)';
        if (eDesc) eDesc.textContent = 'Continuous 50m corridor route deviation monitoring';
      } else if (activePlan === 'plan2') {
        escortBadge.style.display = 'flex';
        var eIcon = document.getElementById('track-escort-icon');
        var eTitle = document.getElementById('track-escort-title');
        var eDesc = document.getElementById('track-escort-desc');
        if (eIcon) eIcon.textContent = '🏍️';
        if (eTitle) eTitle.textContent = 'Standby Rider Intercept Active (Plan 2)';
        if (eDesc) eDesc.textContent = 'Autonomous guardian & standby intercept bike captain ready';
      } else {
        escortBadge.style.display = 'none';
      }
    }

    showScreen('screen-tracking');
    if (window.RydealotChat && state.activeBookingId) {
      window.RydealotChat.startChat(state.activeBookingId, 'customer', state.userName || 'Passenger', (rider && rider.name) || 'Driver');
    }

    // Initialize Leaflet Map
    try {
      destroyMap();
      if (state.lat != null && state.lng != null) {
        state.map = L.map('map', {
          zoomControl: false,
          attributionControl: false
        }).setView([state.lat, state.lng], 15);

        createRydealotTileLayer({ subdomains: ['a', 'b', 'c'] }).addTo(state.map);

        var passengerIcon = L.divIcon({
          html: '<div style="background-color:#1d9e75; width:12px; height:12px; border-radius:50%; border:2px solid white; box-shadow:0 0 4px rgba(0,0,0,0.5);"></div>',
          className: 'custom-passenger-icon',
          iconSize: [12, 12],
          iconAnchor: [6, 6]
        });
        state.passengerMarker = L.marker([state.lat, state.lng], { icon: passengerIcon }).addTo(state.map);
        
        var driverIcon = L.divIcon({
          html: '<div style="background-color:#16181c; color:#fff; width:22px; height:22px; border-radius:50%; border:2px solid white; display:flex; align-items:center; justify-content:center; font-size:10px; font-weight:bold; box-shadow:0 1px 4px rgba(0,0,0,0.4);">' + (type === 'bike' ? 'B' : (type === 'auto' ? 'A' : 'C')) + '</div>',
          className: 'custom-driver-icon',
          iconSize: [22, 22],
          iconAnchor: [11, 11]
        });
        state.driverMarker = L.marker([state.lat, state.lng], { icon: driverIcon }).addTo(state.map);
        
        state.map.fitBounds(L.latLngBounds([[state.lat, state.lng]]));
      }
    } catch (err) {
      console.error('Failed to initialize Leaflet Map:', err);
    }

    startBookingStatusPoll();
  }

  state.rideSearchCountdownTimer = null;
  state.rideSearchTimeRemaining = 120;

  function startRideSearchCountdown(seconds, bookingId) {
    if (state.rideSearchCountdownTimer) clearInterval(state.rideSearchCountdownTimer);
    state.rideSearchTimeRemaining = seconds;

    var radarCont = document.getElementById('track-search-radar-container');
    var progressFill = document.getElementById('track-search-progress-fill');
    var timerText = document.getElementById('track-search-timer-text');
    var waveLabel = document.getElementById('track-search-wave-label');
    var fallbackCard = document.getElementById('track-expired-fallback-card');
    var driverCard = document.querySelector('#screen-tracking .driver-card');
    var pinDisplay = document.getElementById('pwa-pin-display-container');

    if (radarCont) radarCont.style.display = 'block';
    if (fallbackCard) fallbackCard.style.display = 'none';
    if (driverCard) driverCard.style.display = 'none';
    if (pinDisplay) pinDisplay.style.display = 'none';

    function updateDisplay(s) {
      var mins = Math.floor(s / 60);
      var secs = s % 60;
      var timeStr = (mins < 10 ? '0' : '') + mins + ':' + (secs < 10 ? '0' : '') + secs;
      if (timerText) timerText.textContent = timeStr;
      if (progressFill) progressFill.style.width = Math.min(100, Math.max(0, (s / 120) * 100)) + '%';

      if (waveLabel) {
        if (s > 80) {
          waveLabel.textContent = '📡 Pinging nearest captains within 1.5 km...';
        } else if (s > 40) {
          waveLabel.textContent = '⚡ Expanding to 3.5 km radius...';
        } else {
          waveLabel.textContent = '🚀 Reaching 5 km radius captains...';
        }
      }
    }

    updateDisplay(state.rideSearchTimeRemaining);

    state.rideSearchCountdownTimer = setInterval(async function() {
      state.rideSearchTimeRemaining--;
      if (state.rideSearchTimeRemaining <= 0) {
        clearInterval(state.rideSearchCountdownTimer);
        state.rideSearchCountdownTimer = null;
        updateDisplay(0);

        if (state.bookingPollTimer) clearInterval(state.bookingPollTimer);
        localStorage.removeItem('rydealot_active_booking');

        if (bookingId) {
          try {
            await sbFetch('bookings?id=eq.' + bookingId, {
              method: 'PATCH',
              body: { status: 'expired' }
            });
          } catch(e){}
        }

        showRideExpiredFallbackState();
      } else {
        updateDisplay(state.rideSearchTimeRemaining);
      }
    }, 1000);
  }

  function showRideExpiredFallbackState() {
    var radarCont = document.getElementById('track-search-radar-container');
    var fallbackCard = document.getElementById('track-expired-fallback-card');
    var driverCard = document.querySelector('#screen-tracking .driver-card');
    var pinDisplay = document.getElementById('pwa-pin-display-container');
    var tripProgress = document.querySelector('#screen-tracking .trip-progress');
    var bannerTitle = document.querySelector('#screen-tracking .confirm-banner h3');
    var sub = document.getElementById('tracking-sub');

    if (bannerTitle) bannerTitle.textContent = '⏱️ Search Expired';
    if (sub) sub.textContent = 'No Captains accepted within the 2-minute search window.';
    if (radarCont) radarCont.style.display = 'none';
    if (fallbackCard) fallbackCard.style.display = 'block';
    if (driverCard) driverCard.style.display = 'none';
    if (pinDisplay) pinDisplay.style.display = 'none';
    if (tripProgress) tripProgress.style.display = 'none';
  }

  window.cancelRideAndDismiss = function() {
    if (state.rideSearchCountdownTimer) clearInterval(state.rideSearchCountdownTimer);
    if (state.bookingPollTimer) clearInterval(state.bookingPollTimer);
    localStorage.removeItem('rydealot_active_booking');
    state.activeBookingId = null;
    state.isBookingInProgress = false;
    destroyMap();
    showScreen('screen-lot');
    resetLot();
  };

  window.retryRideStandard = async function() {
    if (state.rideSearchCountdownTimer) clearInterval(state.rideSearchCountdownTimer);
    if (state.bookingPollTimer) clearInterval(state.bookingPollTimer);
    localStorage.removeItem('rydealot_active_booking');
    state.activeBookingId = null;
    state.isBookingInProgress = false;
    destroyMap();
    showScreen('screen-lot');
    var type = state.selectedRideType || 'bike';
    if (!present || !nearestId(type)) await resetLot();
    var id = nearestId(type);
    if (!id) {
      toast('No ' + type + ' captains available right now.');
      return;
    }
    var rider = (riderAssign && riderAssign[id]) || state.activeRider || state.currentRider || { name: 'Driver', dbId: null };
    var price = currentPriceFor(type);
    confirmBooking(id, rider, type, price);
  };

  window.retryRideWithTip = async function(tipAmt) {
    if (state.rideSearchCountdownTimer) clearInterval(state.rideSearchCountdownTimer);
    if (state.bookingPollTimer) clearInterval(state.bookingPollTimer);
    localStorage.removeItem('rydealot_active_booking');
    state.activeBookingId = null;
    state.isBookingInProgress = false;
    destroyMap();
    showScreen('screen-lot');
    tipAmt = tipAmt || 20;
    toast('⚡ Added ₹' + tipAmt + ' Priority Tip! Re-broadcasting...');
    var type = state.selectedRideType || 'bike';
    if (!present || !nearestId(type)) await resetLot();
    var id = nearestId(type);
    if (!id) {
      toast('No ' + type + ' captains available right now.');
      return;
    }
    var rider = (riderAssign && riderAssign[id]) || state.activeRider || state.currentRider || { name: 'Driver', dbId: null };
    var price = currentPriceFor(type) + tipAmt;
    confirmBooking(id, rider, type, price);
  };

  function startBookingStatusPoll(){
    clearInterval(state.bookingPollTimer);
    pollBookingStatus();
    state.bookingPollTimer = setInterval(pollBookingStatus, 3000);
  }

  async function pollBookingStatus(){
    if(!state.activeBookingId) return;
    try{
      var rows = await sbFetch('bookings?id=eq.' + state.activeBookingId);
      var b = rows[0];
      if(!b) return;

      var prevStatus = state.lastKnownStatus;
      state.lastKnownStatus = b.status;

      if(b.maps_link){
        var pinMatch = b.maps_link.match(/[?&]pin=(\d{4})/);
        if(pinMatch){
          document.getElementById('track-pin-code').textContent = pinMatch[1];
        }
      }
      var sub = document.getElementById('tracking-sub');
      var step2 = document.getElementById('track-step-2');
      var bannerTitle = document.querySelector('#screen-tracking .confirm-banner h3');
      var radarCont = document.getElementById('track-search-radar-container');
      var fallbackCard = document.getElementById('track-expired-fallback-card');
      var driverCard = document.querySelector('#screen-tracking .driver-card');
      var pinDisplay = document.getElementById('pwa-pin-display-container');
      var tripProgress = document.querySelector('#screen-tracking .trip-progress');

      // Update vehicle stage animation in confirm-banner
      if (typeof window.AppAnimations !== 'undefined' && window.AppAnimations.setTrackingStage) {
        var stageCol = b.status === 'accepted' ? '#10b981' : (b.status === 'arrived' ? '#f59e0b' : (b.status === 'in_progress' ? '#3b82f6' : '#1d9e75'));
        window.AppAnimations.setTrackingStage(b.status, state.currentType || 'bike', vehicleIconSvg(state.currentType || 'bike', stageCol));
      }

      if(b.status === 'requested'){
        if (bannerTitle) bannerTitle.textContent = 'Booking Requested';
        sub.textContent = 'Waiting for ' + (state.currentRider.name || 'driver') + ' to accept...';
        if (radarCont) radarCont.style.display = 'block';
        if (fallbackCard) fallbackCard.style.display = 'none';
        if (driverCard) driverCard.style.display = 'none';
        if (pinDisplay) pinDisplay.style.display = 'none';
        if (tripProgress) tripProgress.style.display = 'none';
      } else if(b.status === 'accepted'){
        if (state.pendingPromoToConsume) {
          markCouponUsedForUser(state.pendingPromoToConsume);
          state.pendingPromoToConsume = null;
        }
        if (state.rideSearchCountdownTimer) {
          clearInterval(state.rideSearchCountdownTimer);
          state.rideSearchCountdownTimer = null;
        }
        if (radarCont) radarCont.style.display = 'none';
        if (fallbackCard) fallbackCard.style.display = 'none';
        if (driverCard) driverCard.style.display = 'flex';
        if (pinDisplay) pinDisplay.style.display = 'block';
        if (tripProgress) tripProgress.style.display = 'block';

        if (bannerTitle) bannerTitle.textContent = 'Driver Accepted! 🎉';
        sub.textContent = (state.currentRider.name || 'Driver') + ' accepted \u2014 heading to ' + state.pickup;
        step2.textContent = 'Rider heading to ' + state.pickup;

        // In-app celebration notification on status transition
        if (prevStatus && prevStatus !== 'accepted' && typeof window.AppAnimations !== 'undefined') {
          window.AppAnimations.showInAppNotification({
            type: 'accepted',
            icon: '🎉',
            title: 'Driver Accepted!',
            message: (state.currentRider.name || 'Driver') + ' accepted your ride and is heading to pickup'
          });
        }
        
        // In-Memory Edge Driver Live Position (ZERO DISK READS!)
        try {
          var livePos = null;
          try {
            var liveRes = await fetch(CLOUDFLARE_D1_WORKER + '/api/track/latest?bookingId=' + b.id);
            var liveData = await liveRes.json();
            if (liveData && liveData.found && liveData.data && liveData.data.lat != null) {
              livePos = liveData.data;
            }
          } catch(e){}

          if (!livePos) {
            var riderRows = await sbFetch('riders?id=eq.' + state.currentRider.dbId);
            livePos = riderRows && riderRows[0];
          }

          if (livePos && livePos.lat != null && livePos.lng != null && state.map && state.driverMarker) {
            state.driverMarker.setLatLng([livePos.lat, livePos.lng]);
            var bounds = L.latLngBounds([[state.lat, state.lng], [livePos.lat, livePos.lng]]);
            state.map.fitBounds(bounds, { padding: [30, 30] });
          }
        } catch (e) { console.error('Failed to update driver marker location', e); }

      } else if(b.status === 'arrived'){
        if (state.rideSearchCountdownTimer) {
          clearInterval(state.rideSearchCountdownTimer);
          state.rideSearchCountdownTimer = null;
        }
        if (radarCont) radarCont.style.display = 'none';
        if (fallbackCard) fallbackCard.style.display = 'none';
        if (driverCard) driverCard.style.display = 'flex';
        if (pinDisplay) pinDisplay.style.display = 'block';
        if (tripProgress) tripProgress.style.display = 'block';

        if (bannerTitle) bannerTitle.textContent = 'Driver Arrived! 📍';
        sub.textContent = (state.currentRider.name || 'Driver') + ' has arrived at ' + state.pickup;
        step2.textContent = 'Driver at pickup location';

        // In-app arrival notification on status transition
        if (prevStatus && prevStatus !== 'arrived' && typeof window.AppAnimations !== 'undefined') {
          window.AppAnimations.showInAppNotification({
            type: 'arrived',
            icon: '📍',
            title: 'Driver Arrived!',
            message: (state.currentRider.name || 'Driver') + ' is waiting at your pickup point'
          });
        }

        if (state.map && state.driverMarker) {
          state.driverMarker.setLatLng([state.lat, state.lng]);
        }
      } else if(b.status === 'in_progress'){
        if (state.rideSearchCountdownTimer) {
          clearInterval(state.rideSearchCountdownTimer);
          state.rideSearchCountdownTimer = null;
        }
        if (radarCont) radarCont.style.display = 'none';
        if (fallbackCard) fallbackCard.style.display = 'none';
        if (driverCard) driverCard.style.display = 'flex';
        if (pinDisplay) pinDisplay.style.display = 'block';
        if (tripProgress) tripProgress.style.display = 'block';

        if (bannerTitle) bannerTitle.textContent = 'Trip In Progress 🚀';
        sub.textContent = 'Trip in progress to ' + state.drop;
        step2.textContent = 'Trip in progress to ' + state.drop;
        var cancelBtn = document.getElementById('cancel-trip-btn');
        if (cancelBtn) cancelBtn.style.display = 'none';

        // In-app trip started notification on status transition
        if (prevStatus && prevStatus !== 'in_progress' && typeof window.AppAnimations !== 'undefined') {
          window.AppAnimations.showInAppNotification({
            type: 'in_progress',
            icon: '🚀',
            title: 'Trip Started!',
            message: 'Heading to ' + (state.drop || 'destination') + '. Enjoy your ride!'
          });
        }

        // Continue displaying live driver coordinates from in-memory Edge broadcast
        try {
          var livePos = null;
          try {
            var liveRes = await fetch(CLOUDFLARE_D1_WORKER + '/api/track/latest?bookingId=' + b.id);
            var liveData = await liveRes.json();
            if (liveData && liveData.found && liveData.data && liveData.data.lat != null) {
              livePos = liveData.data;
            }
          } catch(e){}

          if (!livePos) {
            var riderRows = await sbFetch('riders?id=eq.' + state.currentRider.dbId);
            livePos = riderRows && riderRows[0];
          }

          if (livePos && livePos.lat != null && livePos.lng != null && state.map && state.driverMarker) {
            state.driverMarker.setLatLng([livePos.lat, livePos.lng]);
            state.map.panTo([livePos.lat, livePos.lng]);
          }
        } catch (e) { console.error(e); }

      } else if(b.status === 'completed'){
        if (state.pendingPromoToConsume) {
          markCouponUsedForUser(state.pendingPromoToConsume);
          state.pendingPromoToConsume = null;
        }
        state.lastCompletedBookingId = b.id;
        if (state.rideSearchCountdownTimer) {
          clearInterval(state.rideSearchCountdownTimer);
          state.rideSearchCountdownTimer = null;
        }
        if (window.RydealotChat) window.RydealotChat.stopChat();
        clearInterval(state.bookingPollTimer);
        destroyMap();
        localStorage.removeItem('rydealot_active_booking');
        
        document.getElementById('payment-amount').textContent = 'Rs ' + (b.fare || '0');
        document.getElementById('payment-options-container').style.display = 'flex';
        document.getElementById('upi-loading-container').style.display = 'none';
        document.getElementById('payment-done-btn').style.display = 'none';
        
        showScreen('screen-payment');
      } else if(b.status === 'expired'){
        if (state.rideSearchCountdownTimer) {
          clearInterval(state.rideSearchCountdownTimer);
          state.rideSearchCountdownTimer = null;
        }
        if (window.RydealotChat) window.RydealotChat.stopChat();
        clearInterval(state.bookingPollTimer);
        state.activeBookingId = null;
        state.isBookingInProgress = false;
        localStorage.removeItem('rydealot_active_booking');
        showRideExpiredFallbackState();
        return;
      } else if(b.status === 'cancelled'){
        if (state.rideSearchCountdownTimer) {
          clearInterval(state.rideSearchCountdownTimer);
          state.rideSearchCountdownTimer = null;
        }
        if (radarCont) radarCont.style.display = 'none';
        if (window.RydealotChat) window.RydealotChat.stopChat();
        sub.textContent = 'This request was cancelled or declined.';
        clearInterval(state.bookingPollTimer);
        state.activeBookingId = null;
        state.isBookingInProgress = false;
        localStorage.removeItem('rydealot_active_booking');
        var btn = document.getElementById('book-btn');
        if (btn) {
          btn.disabled = false;
          btn.textContent = 'Book nearest ' + state.selectedRideType + ' \u2014 Rs ' + currentPriceFor(state.selectedRideType);
        }
        if (typeof window.AppAnimations !== 'undefined') {
          window.AppAnimations.showInAppNotification({
            type: 'cancelled',
            icon: '⚠️',
            title: 'Trip Cancelled',
            message: 'Trip was cancelled or declined. You can request another rider.'
          });
        }
        setTimeout(async function(){
          showScreen('screen-lot');
          await resetLot();
        }, 1800);
      }
    } catch(err){
      console.error('poll booking failed', err);
    }
  }

  document.getElementById('cancel-trip-btn').addEventListener('click', async function(){
    if (state.lastKnownStatus === 'in_progress' || state.lastKnownStatus === 'completed') {
      toast('⚠️ Trip is already in progress and cannot be cancelled. Use SOS in an emergency.');
      return;
    }
    if(!state.activeBookingId){
      if (state.rideSearchCountdownTimer) clearInterval(state.rideSearchCountdownTimer);
      clearInterval(state.bookingPollTimer);
      destroyMap();
      localStorage.removeItem('rydealot_active_booking');
      if (window.RydealotChat) window.RydealotChat.stopChat();
      showScreen('screen-lot');
      await resetLot();
      return;
    }
    try{
      if (state.rideSearchCountdownTimer) clearInterval(state.rideSearchCountdownTimer);
      var bRows = await sbFetch('bookings?id=eq.' + state.activeBookingId);
      var b = bRows && bRows[0];
      if (b && (b.status === 'in_progress' || b.status === 'completed')) {
        toast('⚠️ Trip is already in progress and cannot be cancelled. Use SOS in an emergency.');
        return;
      }
      clearInterval(state.bookingPollTimer);
      destroyMap();
      localStorage.removeItem('rydealot_active_booking');
      if (window.RydealotChat) window.RydealotChat.stopChat();
      await sbFetch('bookings?id=eq.' + state.activeBookingId + '&status=in.(requested,accepted,arrived)', { method: 'PATCH', body: { status: 'cancelled' } });
      if (b && b.rider_id) {
        await sbFetch('riders?id=eq.' + b.rider_id, { method: 'PATCH', body: { status: 'available', updated_at: new Date().toISOString() } });
      }
    } catch(err){ console.error(err); }
    var feeApplies = state.lastKnownStatus === 'arrived';
    toast(feeApplies ? 'Trip cancelled. A cancellation fee of Rs 20 applies.' : 'Trip cancelled \u2014 no charge.');
    document.getElementById('cancel-trip-btn').style.display = 'none';
    state.activeBookingId = null;
    state.isBookingInProgress = false;
    state.exitAnimationPlayed = false;
    state.trackAnimPlayed = false;
    showScreen('screen-lot');
    await resetLot();
  });

  var custCallBtn = document.getElementById('btn-customer-call');
  if (custCallBtn) {
    custCallBtn.addEventListener('click', async function() {
      var phone = (state.currentRider && state.currentRider.phone) || '';
      if (!phone && state.currentRider && state.currentRider.dbId) {
        try {
          var rRows = await sbFetch('riders?id=eq.' + state.currentRider.dbId);
          if (rRows && rRows[0] && rRows[0].phone) {
            phone = rRows[0].phone;
            state.currentRider.phone = phone;
          }
        } catch(e) {}
      }
      if (phone) {
        window.location.href = 'tel:' + phone;
      } else {
        toast('📞 Captain phone not available yet. Use Chat to message.');
      }
    });
  }

  document.getElementById('tracking-close').addEventListener('click', async function(){
    if (state.lastKnownStatus === 'in_progress') {
      toast('⚠️ Trip is currently in progress. Cannot exit live tracking.');
      return;
    }
    if (state.rideSearchCountdownTimer) clearInterval(state.rideSearchCountdownTimer);
    clearInterval(state.bookingPollTimer);
    destroyMap();
    if (window.RydealotChat) window.RydealotChat.stopChat();
    if (state.activeBookingId && (!state.lastKnownStatus || state.lastKnownStatus === 'requested' || state.lastKnownStatus === 'accepted')) {
      try {
        await sbFetch('bookings?id=eq.' + state.activeBookingId + '&status=in.(requested,accepted,arrived)', { method: 'PATCH', body: { status: 'cancelled' } });
        if (state.currentRider && state.currentRider.dbId) {
          await sbFetch('riders?id=eq.' + state.currentRider.dbId, { method: 'PATCH', body: { status: 'available', updated_at: new Date().toISOString() } });
        }
      } catch(e) {}
    }
    state.activeBookingId = null;
    state.isBookingInProgress = false;
    localStorage.removeItem('rydealot_active_booking');
    showScreen('screen-login');
  });

  // ---- Payment Screen Logic ----
  document.getElementById('btn-pay-cash').addEventListener('click', function(){
    document.getElementById('payment-options-container').style.display = 'none';
    document.getElementById('upi-loading-container').style.display = 'flex';
    document.getElementById('upi-status-text').innerHTML = 'Cash Payment Confirmed! 💵<br><span style="font-size:12px;color:var(--text-mute);">Thank the driver and have a great day!</span>';
    document.getElementById('upi-spinner').style.display = 'none';
    document.getElementById('payment-done-btn').style.display = 'block';
  });

  document.getElementById('btn-pay-upi').addEventListener('click', function(){
    var amtVal = parseFloat((document.getElementById('payment-amount').textContent || '').replace(/[^\d.]/g, '')) || state.activePrice || 0;
    var loadingContainer = document.getElementById('upi-loading-container');
    var statusText = document.getElementById('upi-status-text');
    var spinner = document.getElementById('upi-spinner');
    var optsContainer = document.getElementById('payment-options-container');
    var doneBtn = document.getElementById('payment-done-btn');

    var pgLive = !window.RydealotRazorpay.isOnlineCheckoutEnabled || window.RydealotRazorpay.isOnlineCheckoutEnabled();
    if (pgLive && window.RydealotRazorpay && typeof window.Razorpay !== 'undefined' && amtVal >= 1) {
      window.RydealotRazorpay.openCheckout({
        service: 'rides',
        requestId: state.lastCompletedBookingId || state.activeBookingId || '',
        amountInr: amtVal,
        name: 'Rydealot Ride Payment',
        description: 'Fare Payment (Rs ' + amtVal + ')',
        customerName: state.userName || 'Passenger',
        customerPhone: state.phone || state.userPhone || '',
        themeColor: '#1d9e75',
        onNotify: function(m) { toast(m); },
        onSuccess: function(resp) {
          if (optsContainer) optsContainer.style.display = 'none';
          if (loadingContainer) loadingContainer.style.display = 'flex';
          if (spinner) spinner.style.display = 'none';
          if (statusText) statusText.innerHTML = 'Online UPI Payment Verified! ✅<br><span style="font-size:12px;color:var(--green);font-weight:bold;">Ref: ' + (resp.razorpay_payment_id || 'Confirmed') + '</span>';
          if (doneBtn) doneBtn.style.display = 'block';
          var bId = state.lastCompletedBookingId || state.activeBookingId;
          if (bId) sbFetch('bookings?id=eq.' + bId, { method: 'PATCH', body: { payment_method: 'upi', payment_status: 'completed' } }).catch(function(){});
        },
        onFailure: function() {}
      });
      return;
    }

    if (optsContainer) optsContainer.style.display = 'none';
    if (loadingContainer) loadingContainer.style.display = 'flex';
    if (spinner) spinner.style.display = 'none';
    if (statusText) statusText.innerHTML = 'Pay ₹' + amtVal + ' directly to your captain via GPay / PhonePe / Paytm UPI QR. 📱';
    if (doneBtn) doneBtn.style.display = 'block';
  });

  document.getElementById('payment-done-btn').addEventListener('click', function(){
    state.activeBookingId = null;
    state.exitAnimationPlayed = false;
    state.trackAnimPlayed = false;
    localStorage.removeItem('rydealot_active_booking');
    showScreen('screen-login');
  });

  // 1-Tap WhatsApp Ride Sharing
  var shareWaBtn = document.getElementById('btn-share-whatsapp-ride');
  if (shareWaBtn) {
    shareWaBtn.addEventListener('click', function(){
      var driverName = (state.currentRider && state.currentRider.name) ? state.currentRider.name : 'Rydealot Captain';
      var vehicleInfo = (state.currentRider && state.currentRider.vehicleLabel) ? state.currentRider.vehicleLabel : 'Bike';
      var plate = (state.currentRider && state.currentRider.plate) ? ' (' + state.currentRider.plate + ')' : '';
      var dropLoc = state.drop || 'Destination';
      var pin = (document.getElementById('track-pin-code') ? document.getElementById('track-pin-code').textContent : '') || '';

      var msg = "🚕 *I'm riding with Rydealot!*\n" +
                "👤 Driver: " + driverName + "\n" +
                "🛵 Vehicle: " + vehicleInfo + plate + "\n" +
                "📍 Destination: " + dropLoc + "\n" +
                (pin ? "🔐 Ride PIN: " + pin + "\n" : "") +
                "\nTrack live on Rydealot: https://rydealot.com";
      var waUrl = "https://api.whatsapp.com/send?text=" + encodeURIComponent(msg);
      window.open(waUrl, '_blank');
    });
  }

  // 5-Star Rating & Compliments in Customer App
  var starRatingRow = document.getElementById('cust-star-rating');
  if (starRatingRow) {
    var stars = starRatingRow.querySelectorAll('.cust-star');
    var labelEl = document.getElementById('cust-rating-label');
    var ratingLabels = {
      1: 'Poor Experience 😞',
      2: 'Below Average 😐',
      3: 'Good Ride 👍',
      4: 'Great Driver! ⭐',
      5: 'Excellent Experience! 🌟'
    };
    stars.forEach(function(star) {
      star.addEventListener('click', function() {
        var val = parseInt(star.getAttribute('data-star') || '5', 10);
        stars.forEach(function(s, idx) {
          if (idx < val) {
            s.style.color = '#f59e0b';
          } else {
            s.style.color = '#cbd5e1';
          }
        });
        if (labelEl) labelEl.textContent = ratingLabels[val] || 'Thank you! 😊';
        var bId = state.lastCompletedBookingId || state.activeBookingId;
        if (bId) {
          sbFetch('bookings?id=eq.' + bId, { method: 'PATCH', body: { rating: val } }).catch(function(){});
        }
        toast('⭐ Thank you for rating ' + val + ' stars!');
      });
    });
  }

  var compChips = document.getElementById('cust-compliment-chips');
  if (compChips) {
    compChips.querySelectorAll('.compliment-chip').forEach(function(chip) {
      chip.addEventListener('click', function() {
        chip.classList.toggle('selected');
      });
    });
  }

  // init: fill in the static ride-type icons right away; the lot itself
  // only loads real data once the user submits their name and location.
  if(document.getElementById('rt-icon-bike')) document.getElementById('rt-icon-bike').innerHTML = vehicleIconSvg('bike', '#16181c');
  if(document.getElementById('rt-icon-auto')) document.getElementById('rt-icon-auto').innerHTML = vehicleIconSvg('auto', '#16181c');
  if(document.getElementById('rt-icon-auto_share')) document.getElementById('rt-icon-auto_share').innerHTML = vehicleIconSvg('auto_share', '#16181c');
  if(document.getElementById('rt-icon-car')) document.getElementById('rt-icon-car').innerHTML = vehicleIconSvg('car', '#16181c');

  loadPlatformServicesConfig();
  loadFareConfig();

  // ===== AUTOMATIC ACTIVE RIDE RESTORATION ON REFRESH =====
  async function restoreActiveCustomerBooking() {
    try {
      var raw = localStorage.getItem('rydealot_active_booking');
      if (!raw) return false;
      var saved = JSON.parse(raw);
      if (!saved || !saved.bookingId) return false;

      // Immediate local check: if ride was still requested and createdAt is older than 120s, expire immediately!
      if (saved.createdAt && (Date.now() - saved.createdAt > 120 * 1000) && (!state.lastKnownStatus || state.lastKnownStatus === 'requested')) {
        localStorage.removeItem('rydealot_active_booking');
        try {
          sbFetch('bookings?id=eq.' + saved.bookingId, { method: 'PATCH', body: { status: 'expired' } });
        } catch(e){}
        showRideExpiredFallbackState();
        return true;
      }

      // Ensure rider object has all needed properties safely
      var rider = saved.rider || {};
      if (!rider.name) rider.name = 'Driver';
      if (!rider.initials) rider.initials = (rider.name || 'D').substring(0, 2).toUpperCase();
      if (!rider.vehicleLabel) rider.vehicleLabel = vehicleLabelOf(saved.type || 'bike');
      if (!rider.plate) rider.plate = '';

      state.activeBookingId = saved.bookingId;
      state.activeRider = rider;
      state.currentRider = rider;
      state.activeType = saved.type;
      state.activePrice = saved.price;
      state.pickup = saved.pickup || 'Pickup';
      state.drop = saved.drop || 'Drop';
      state.lat = saved.lat;
      state.lng = saved.lng;
      state.destLat = saved.destLat;
      state.destLng = saved.destLng;
      if (saved.escortPlan) state.selectedEscortPlan = saved.escortPlan;

      // Immediately display tracking screen with cached data so NO BLANK OR HOME FLASH
      goToTracking(rider, saved.type, saved.price, saved.pin);

      // Background query to Supabase to verify live status and update UI
      try {
        var rows = await sbFetch('bookings?id=eq.' + saved.bookingId);
        var b = rows && rows[0];
        if (b) {
          if (b.status === 'completed') {
            if (window.RydealotChat) window.RydealotChat.stopChat();
            localStorage.removeItem('rydealot_active_booking');
            clearInterval(state.bookingPollTimer);
            destroyMap();
            document.getElementById('payment-amount').textContent = 'Rs ' + (b.fare || saved.price || '0');
            document.getElementById('payment-options-container').style.display = 'flex';
            document.getElementById('upi-loading-container').style.display = 'none';
            document.getElementById('payment-done-btn').style.display = 'none';
            showScreen('screen-payment');
            return true;
          } else if (b.status === 'cancelled') {
            if (window.RydealotChat) window.RydealotChat.stopChat();
            localStorage.removeItem('rydealot_active_booking');
            clearInterval(state.bookingPollTimer);
            state.activeBookingId = null;
            state.isBookingInProgress = false;
            toast('This trip was cancelled.');
            showScreen('screen-lot');
            resetLot();
            return false;
          } else if (b.status === 'expired') {
            if (window.RydealotChat) window.RydealotChat.stopChat();
            localStorage.removeItem('rydealot_active_booking');
            clearInterval(state.bookingPollTimer);
            state.activeBookingId = null;
            state.isBookingInProgress = false;
            showRideExpiredFallbackState();
            return true;
          } else {
            if (b.status === 'requested') {
              var t = b.created_at ? new Date(b.created_at).getTime() : (saved && saved.createdAt);
              var ageSec = (!isNaN(t) && t > 0) ? ((Date.now() - t) / 1000) : 9999;
              if (ageSec > 120 || isNaN(ageSec)) {
                try {
                  await sbFetch('bookings?id=eq.' + b.id, {
                    method: 'PATCH',
                    body: { status: 'expired' }
                  });
                } catch(e){}
                if (window.RydealotChat) window.RydealotChat.stopChat();
                localStorage.removeItem('rydealot_active_booking');
                clearInterval(state.bookingPollTimer);
                state.activeBookingId = null;
                state.isBookingInProgress = false;
                showRideExpiredFallbackState();
                return true;
              } else {
                var remaining = Math.max(1, Math.round(120 - ageSec));
                startRideSearchCountdown(remaining, b.id);
              }
            }

            // Live active trip (requested, accepted, arrived, in_progress)
            if (window.RydealotChat && b.id) {
              window.RydealotChat.startChat(b.id, 'customer', state.userName || 'Passenger', (rider && rider.name) || 'Driver');
            }
            state.lastKnownStatus = b.status;
            if (b.maps_link) {
              var pinMatch = b.maps_link.match(/[?&]pin=(\d{4})/);
              if (pinMatch) document.getElementById('track-pin-code').textContent = pinMatch[1];
            }

            var sub = document.getElementById('tracking-sub');
            var step2 = document.getElementById('track-step-2');
            var cancelBtn = document.getElementById('cancel-trip-btn');

            if (b.status === 'in_progress') {
              if (sub) sub.textContent = 'Trip in progress to ' + state.drop;
              if (step2) step2.textContent = 'Trip in progress to ' + state.drop;
              if (cancelBtn) cancelBtn.style.display = 'none';
            } else if (b.status === 'arrived') {
              if (sub) sub.textContent = rider.name + ' has arrived at ' + state.pickup;
              if (step2) step2.textContent = 'Rider has arrived at pickup';
            } else if (b.status === 'accepted') {
              if (sub) sub.textContent = rider.name + ' accepted \u2014 heading to ' + state.pickup;
              if (step2) step2.textContent = 'Rider heading to ' + state.pickup;
            }
          }
        }
      } catch(netErr) {
        console.warn('Background status sync skipped (offline or slow network):', netErr);
      }

      return true;
    } catch(e) {
      console.error('Error in restoreActiveCustomerBooking:', e);
      return false;
    }
  }

  // ===== AUTOMATIC PARKING LOT RESTORATION ON ACCIDENTAL REFRESH =====
  async function restoreLotState() {
    try {
      var raw = localStorage.getItem('rydealot_lot_state');
      if (!raw) return false;
      var saved = JSON.parse(raw);
      if (!saved || !saved.active) return false;

      // Expire if older than 2 hours
      if (Date.now() - (saved.timestamp || 0) > 2 * 60 * 60 * 1000) {
        localStorage.removeItem('rydealot_lot_state');
        return false;
      }

      if (saved.userName) state.userName = saved.userName;
      state.pickup = saved.pickup || 'Current Location';
      state.drop = saved.drop || 'Destination';
      if (saved.lat && saved.lng) {
        state.lat = saved.lat;
        state.lng = saved.lng;
      }
      if (saved.destLat && saved.destLng) {
        state.destLat = saved.destLat;
        state.destLng = saved.destLng;
      }
      state.tripDistanceKm = saved.tripDistanceKm || 3.0;
      state.tripDurationMin = saved.tripDurationMin || 10;
      state.selectedRideType = saved.selectedRideType || 'bike';

      // Prefill input fields on screen-login so if they go back, inputs are preserved!
      var nameInput = document.getElementById('login-name');
      var pickupInput = document.getElementById('pickup-input');
      var dropInput = document.getElementById('drop-input');
      if (nameInput && saved.userName) nameInput.value = saved.userName;
      if (pickupInput && saved.pickup) pickupInput.value = saved.pickup;
      if (dropInput && saved.destLat && saved.destLng && saved.drop && saved.drop !== 'Destination') {
        dropInput.value = saved.drop;
      } else if (dropInput) {
        dropInput.value = '';
      }

      // Update lot screen header & info
      var lotTitle = document.getElementById('lot-title');
      if (lotTitle) lotTitle.textContent = state.pickup + ' \u2192 ' + state.drop;
      var lotPlace = document.getElementById('lot-place-name');
      if (lotPlace) lotPlace.textContent = state.pickup;

      if (state.lat && state.lng) {
        var coordsEl = document.getElementById('lot-coords-display');
        if (coordsEl) coordsEl.textContent = 'GPS Active: ' + state.lat.toFixed(5) + ', ' + state.lng.toFixed(5);
        var coordsCont = document.getElementById('lot-coords-display-container');
        if (coordsCont) coordsCont.style.display = 'flex';
      }

      var distDisplay = document.getElementById('lot-trip-distance-display');
      if (distDisplay) {
        distDisplay.textContent = '📏 ' + state.tripDistanceKm + ' km (' + state.tripDurationMin + ' mins)';
      }

      // Set active ride type card
      Array.prototype.forEach.call(document.querySelectorAll('.ride-type-card'), function(c){
        c.classList.toggle('selected', c.getAttribute('data-type') === state.selectedRideType);
      });

      // Show lot screen and refresh vehicles & fares
      showScreen('screen-lot');
      await resetLot();
      return true;
    } catch(e) {
      console.error('Error restoring lot state:', e);
      return false;
    }
  }

  // Automatic startup triggers for passenger side map & location or active ride/lot restore
  restoreActiveCustomerBooking().then(async function(restored) {
    if (!restored) {
      var lotRestored = await restoreLotState();
      if (!lotRestored) {
        try {
          var lastSearch = JSON.parse(localStorage.getItem('rydealot_last_search') || '{}');
          var pInp = document.getElementById('pickup-input');
          var dInp = document.getElementById('drop-input');
          if (pInp && !pInp.value && lastSearch.pickup) pInp.value = lastSearch.pickup;
          if (dInp && !dInp.value && lastSearch.drop) dInp.value = lastSearch.drop;
        } catch(e) {}

        setTimeout(function(){
          initSetupMap();
          autoFindLocation();
        }, 300);
      }
    }
  });

  // Re-initialize setup map if roles switch
  window.addEventListener('roleswitch', function(e){
    if (e.detail.role === 'user') {
      setTimeout(function(){
        initSetupMap();
        updateSetupMapMarkers();
      }, 150);
    }
  });
})();

// ===================== PWA Installation & Service Worker Registration =====================
(function() {
  if ('serviceWorker' in navigator) {
    var _isPreviewHost = /^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname) || /^ais-(dev|pre)-/i.test(window.location.hostname);
    window.addEventListener('load', function() {
      if (_isPreviewHost) {
        navigator.serviceWorker.getRegistrations().then(function(regs) {
          regs.forEach(function(r) { r.unregister().catch(function(){}); });
        }).catch(function(){});
        return;
      }
      navigator.serviceWorker.register('./sw.js').then(function(reg) {
        console.log('ServiceWorker registration successful with scope: ', reg.scope);
      }).catch(function(err) {
        console.log('ServiceWorker registration skipped (Incognito or blocked): ', err.message);
      });
    });
  }

  // Loop prevention: completely suppress install prompts when running inside the installed APK / PWA
  var isInstalledApp = (window.matchMedia && (window.matchMedia('(display-mode: standalone)').matches || window.matchMedia('(display-mode: fullscreen)').matches))
    || window.navigator.standalone 
    || (document.referrer && document.referrer.indexOf('android-app://') !== -1)
    || (window.location && window.location.search.indexOf('source=pwa') !== -1);

  var deferredPrompt = null;
  var installButtons = document.querySelectorAll('.pwa-install-btn');
  var apkDownloadEls = document.querySelectorAll('.apk-download-container, .apk-download-btn');

  if (isInstalledApp) {
    installButtons.forEach(function(btn) {
      btn.style.display = 'none';
    });
    apkDownloadEls.forEach(function(el) {
      el.style.display = 'none';
    });
    return;
  }

  window.addEventListener('beforeinstallprompt', function(e) {
    e.preventDefault();
    deferredPrompt = e;
    installButtons.forEach(function(btn) {
      btn.style.display = 'inline-block';
    });
  });

  installButtons.forEach(function(btn) {
    btn.addEventListener('click', function() {
      if (!deferredPrompt) return;
      deferredPrompt.prompt();
      deferredPrompt.userChoice.then(function(choiceResult) {
        if (choiceResult.outcome === 'accepted') {
          console.log('User accepted the install prompt');
        } else {
          console.log('User dismissed the install prompt');
        }
        deferredPrompt = null;
        installButtons.forEach(function(b) {
          b.style.display = 'none';
        });
      });
    });
  });

  window.addEventListener('appinstalled', function(e) {
    console.log('App successfully installed on home screen');
    installButtons.forEach(function(b) {
      b.style.display = 'none';
    });
  });
})();

// ===================== RYDEALOT IN-APP CHAT (CLOUDFLARE EDGE RAM + WEBSOCKET — ZERO FIREBASE) =====================
var RydealotChat = (function() {
  var currentBookingId = null;
  var currentRole = null; // 'customer' or 'driver'
  var myName = '';
  var wsClient = null;
  var pollTimer = null;
  var renderedMsgIds = {};
  var unreadCount = 0;
  var isModalOpen = false;

  // Pleasant Web Audio synthesizer notification chime (no external audio files needed)
  function playChatChime() {
    try {
      var AudioContext = window.AudioContext || window.webkitAudioContext;
      if (!AudioContext) return;
      var ctx = new AudioContext();
      if (ctx.state === 'suspended') {
        ctx.resume();
      }
      var now = ctx.currentTime;
      
      // Tone 1: 587Hz (D5)
      var osc1 = ctx.createOscillator();
      var gain1 = ctx.createGain();
      osc1.type = 'sine';
      osc1.frequency.setValueAtTime(587.33, now);
      gain1.gain.setValueAtTime(0.18, now);
      gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.18);
      osc1.connect(gain1);
      gain1.connect(ctx.destination);
      osc1.start(now);
      osc1.stop(now + 0.18);

      // Tone 2: 880Hz (A5)
      var osc2 = ctx.createOscillator();
      var gain2 = ctx.createGain();
      osc2.type = 'sine';
      osc2.frequency.setValueAtTime(880.0, now + 0.09);
      gain2.gain.setValueAtTime(0.22, now + 0.09);
      gain2.gain.exponentialRampToValueAtTime(0.001, now + 0.32);
      osc2.connect(gain2);
      gain2.connect(ctx.destination);
      osc2.start(now + 0.09);
      osc2.stop(now + 0.32);
    } catch(e) {
      // Audio autoplay policy might silently block before first user gesture
    }
  }

  function handleIncomingMessage(msg, isHistory) {
    if (!msg || !msg.text) return;
    var msgId = msg.id || (msg.sender + '_' + msg.timestamp + '_' + msg.text);
    if (renderedMsgIds[msgId]) return;
    renderedMsgIds[msgId] = true;

    renderBubble(msg);

    if (!isHistory && msg.sender !== currentRole) {
      playChatChime();
      if (!isModalOpen) {
        unreadCount++;
        updateUnreadBadge();
      }
    }
  }

  function fetchChatMessagesHttp() {
    if (!currentBookingId || typeof CLOUDFLARE_D1_WORKER === 'undefined') return;
    fetch(CLOUDFLARE_D1_WORKER + '/api/chat/messages?bookingId=' + encodeURIComponent(currentBookingId))
      .then(function(r) { return r.ok ? r.json() : null; })
      .then(function(data) {
        if (data && Array.isArray(data.messages)) {
          data.messages.forEach(function(m) { handleIncomingMessage(m, false); });
        }
      })
      .catch(function(){});
  }

  function connectChatWebSocket() {
    if (!currentBookingId || typeof CLOUDFLARE_D1_WORKER === 'undefined') return;
    try {
      var wsBase = CLOUDFLARE_D1_WORKER.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
      var wsUrl = wsBase + '/api/track/ws?bookingId=' + encodeURIComponent(currentBookingId);
      wsClient = new WebSocket(wsUrl);

      wsClient.onmessage = function(evt) {
        try {
          var payload = JSON.parse(evt.data);
          if (payload.type === 'chat_history' && Array.isArray(payload.messages)) {
            payload.messages.forEach(function(m) { handleIncomingMessage(m, true); });
          } else if (payload.type === 'chat' && payload.data) {
            handleIncomingMessage(payload.data, false);
          }
        } catch(e){}
      };

      wsClient.onclose = function() {
        wsClient = null;
      };
    } catch(e) {
      wsClient = null;
    }
  }

  function startChat(bookingId, role, senderName, partnerTitle) {
    if (!bookingId) return;

    if (currentBookingId === String(bookingId) && (wsClient || pollTimer)) {
      return;
    }

    stopChat();

    currentBookingId = String(bookingId);
    currentRole = role; // 'customer' or 'driver'
    myName = senderName || (role === 'customer' ? 'Passenger' : 'Driver');
    renderedMsgIds = {};
    unreadCount = 0;
    isModalOpen = false;

    updateUnreadBadge();

    var titleEl = document.getElementById(role === 'customer' ? 'cust-chat-title' : 'rd-chat-title');
    if (titleEl && partnerTitle) {
      titleEl.textContent = 'Chat with ' + partnerTitle;
    }

    var streamEl = document.getElementById(role === 'customer' ? 'cust-chat-stream' : 'rd-chat-stream');
    if (streamEl) {
      streamEl.innerHTML = '<div class="chat-empty-hint">Messages are delivered instantly via Edge RAM. Say hi! 👋</div>';
    }

    connectChatWebSocket();
    fetchChatMessagesHttp();

    // Backup poll runs ONLY when WebSocket is disconnected (zero D1 writes!)
    pollTimer = setInterval(function() {
      if (!wsClient || wsClient.readyState !== 1) {
        fetchChatMessagesHttp();
      }
    }, 4500);
  }

  function renderBubble(msg) {
    var streamEl = document.getElementById(currentRole === 'customer' ? 'cust-chat-stream' : 'rd-chat-stream');
    if (!streamEl) return;

    var hint = streamEl.querySelector('.chat-empty-hint');
    if (hint) hint.remove();

    var isMine = msg.sender === currentRole;
    var bubble = document.createElement('div');
    bubble.className = 'chat-bubble ' + (isMine ? 'mine' : 'theirs');

    var timeStr = '';
    try {
      var d = msg.timestamp ? new Date(msg.timestamp) : new Date();
      timeStr = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch(e) { timeStr = ''; }

    bubble.innerHTML = '<div style="font-weight:700; font-size:11px; margin-bottom:2px; opacity:0.85;">' + 
      escapeHtml(isMine ? 'You' : msg.senderName || (msg.sender === 'driver' ? 'Driver' : 'Passenger')) + 
      '</div>' +
      '<div>' + escapeHtml(msg.text) + '</div>' +
      '<span class="chat-time">' + timeStr + '</span>';

    streamEl.appendChild(bubble);
    streamEl.scrollTop = streamEl.scrollHeight;
  }

  function escapeHtml(str) {
    if (!str) return '';
    return String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function sendMessage(text) {
    if (!text || !text.trim()) return;
    text = text.trim();
    if (!currentBookingId) return;

    var msgObj = {
      id: 'msg_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      bookingId: currentBookingId,
      sender: currentRole,
      senderName: myName,
      text: text,
      timestamp: Date.now()
    };

    // Instant optimistic local render
    handleIncomingMessage(msgObj, false);

    // Send via Cloudflare WebSocket if open, else HTTP POST to Edge RAM
    var sentViaWs = false;
    if (wsClient && wsClient.readyState === 1) {
      try {
        wsClient.send(JSON.stringify({ type: 'chat', data: msgObj }));
        sentViaWs = true;
      } catch(e) { sentViaWs = false; }
    }

    if (!sentViaWs && typeof CLOUDFLARE_D1_WORKER !== 'undefined') {
      fetch(CLOUDFLARE_D1_WORKER + '/api/chat/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(msgObj),
        keepalive: true
      }).catch(function(err) {
        console.error('Edge chat send error:', err);
      });
    }
  }

  function updateUnreadBadge() {
    var badgeEl = document.getElementById(currentRole === 'customer' ? 'cust-chat-badge' : 'rd-chat-badge');
    if (!badgeEl) return;
    if (unreadCount > 0) {
      badgeEl.textContent = unreadCount > 9 ? '9+' : unreadCount;
      badgeEl.style.display = 'flex';
    } else {
      badgeEl.style.display = 'none';
    }
  }

  function openModal() {
    isModalOpen = true;
    unreadCount = 0;
    updateUnreadBadge();
    var modalEl = document.getElementById(currentRole === 'customer' ? 'customer-chat-modal' : 'driver-chat-modal');
    if (modalEl) modalEl.style.display = 'flex';

    var streamEl = document.getElementById(currentRole === 'customer' ? 'cust-chat-stream' : 'rd-chat-stream');
    if (streamEl) streamEl.scrollTop = streamEl.scrollHeight;

    var inputEl = document.getElementById(currentRole === 'customer' ? 'cust-chat-input' : 'rd-chat-input');
    if (inputEl) setTimeout(function() { inputEl.focus(); }, 150);
  }

  function closeModal() {
    isModalOpen = false;
    var modalEl = document.getElementById(currentRole === 'customer' ? 'customer-chat-modal' : 'driver-chat-modal');
    if (modalEl) modalEl.style.display = 'none';
  }

  function stopChat() {
    if (wsClient) {
      try { wsClient.close(); } catch(e) {}
      wsClient = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    currentBookingId = null;
    renderedMsgIds = {};
    unreadCount = 0;
    updateUnreadBadge();
    closeModal();
  }

  function setupUIBindings() {
    // Customer Open / Close
    var btnCustChat = document.getElementById('btn-customer-chat');
    if (btnCustChat) {
      btnCustChat.addEventListener('click', function(e) {
        e.preventDefault();
        openModal();
      });
    }
    var btnCloseCust = document.getElementById('btn-close-cust-chat');
    if (btnCloseCust) {
      btnCloseCust.addEventListener('click', closeModal);
    }
    var custOverlay = document.getElementById('customer-chat-modal');
    if (custOverlay) {
      custOverlay.addEventListener('click', function(e) {
        if (e.target === custOverlay) closeModal();
      });
    }

    // Driver Open / Close
    var btnRdChat = document.getElementById('rd-btn-open-chat');
    if (btnRdChat) {
      btnRdChat.addEventListener('click', function(e) {
        e.preventDefault();
        openModal();
      });
    }
    var btnCloseRd = document.getElementById('btn-close-rd-chat');
    if (btnCloseRd) {
      btnCloseRd.addEventListener('click', closeModal);
    }
    var rdOverlay = document.getElementById('driver-chat-modal');
    if (rdOverlay) {
      rdOverlay.addEventListener('click', function(e) {
        if (e.target === rdOverlay) closeModal();
      });
    }

    // Customer Form Submit
    var custForm = document.getElementById('cust-chat-form');
    var custInput = document.getElementById('cust-chat-input');
    if (custForm && custInput) {
      custForm.addEventListener('submit', function(e) {
        e.preventDefault();
        var txt = custInput.value;
        if (txt) {
          sendMessage(txt);
          custInput.value = '';
        }
      });
    }

    // Driver Form Submit
    var rdForm = document.getElementById('rd-chat-form');
    var rdInput = document.getElementById('rd-chat-input');
    if (rdForm && rdInput) {
      rdForm.addEventListener('submit', function(e) {
        e.preventDefault();
        var txt = rdInput.value;
        if (txt) {
          sendMessage(txt);
          rdInput.value = '';
        }
      });
    }

    // Quick Chips (Customer)
    var custChips = document.querySelectorAll('#cust-chat-chips .chat-chip');
    custChips.forEach(function(chip) {
      chip.addEventListener('click', function() {
        var msg = this.getAttribute('data-text');
        if (msg) sendMessage(msg);
      });
    });

    // Quick Chips (Driver)
    var rdChips = document.querySelectorAll('#rd-chat-chips .chat-chip');
    rdChips.forEach(function(chip) {
      chip.addEventListener('click', function() {
        var msg = this.getAttribute('data-text');
        if (msg) sendMessage(msg);
      });
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', setupUIBindings);
  } else {
    setupUIBindings();
  }

  return {
    startChat: startChat,
    stopChat: stopChat,
    sendMessage: sendMessage,
    openModal: openModal,
    closeModal: closeModal
  };
})();
window.RydealotChat = RydealotChat;

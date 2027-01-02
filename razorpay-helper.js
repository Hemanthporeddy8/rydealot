/* Rydealot Shared Razorpay Checkout Helper
 * Resolves publishable key from server (/api/payment-config) or Admin config (localStorage.rydealot_comm_config.rzpKey).
 * Supports server-side order creation & HMAC signature verification when configured on the server.
 */
(function (window) {
  'use strict';

  var WORKER_BASE = (typeof window !== 'undefined' && window.location && /^https?:$/.test(window.location.protocol) && !/(github\.io|pages\.dev)$/i.test(window.location.hostname))
    ? (window.location.origin + '/api/d1')
    : 'https://rydealot-api.rydealotoffical.workers.dev';

  var cachedConfig = null;

  function readAdminKey() {
    try {
      var raw = localStorage.getItem('rydealot_comm_config');
      if (!raw) return '';
      var cfg = JSON.parse(raw);
      return (cfg && typeof cfg.rzpKey === 'string') ? cfg.rzpKey.trim() : '';
    } catch (e) {
      return '';
    }
  }

  async function fetchPaymentEndpoint(pathSuffix, options) {
    var endpoints = [WORKER_BASE + pathSuffix, pathSuffix];
    if (pathSuffix === '/api/razorpay/config') {
      endpoints.push(WORKER_BASE + '/api/payment-config', '/api/payment-config');
    } else if (pathSuffix === '/api/razorpay/verify-signature') {
      endpoints.push(WORKER_BASE + '/api/razorpay/verify', '/api/razorpay/verify');
    }
    var lastRes = null;
    for (var i = 0; i < endpoints.length; i++) {
      try {
        var r = await fetch(endpoints[i], options);
        lastRes = r;
        if (r && r.status !== 404 && r.status !== 405 && r.status !== 502) return r;
      } catch (e) {}
    }
    return lastRes;
  }

  async function fetchServerPaymentConfig() {
    if (cachedConfig) return cachedConfig;
    try {
      var res = await fetchPaymentEndpoint('/api/razorpay/config', { method: 'GET' });
      if (res && res.ok) {
        var json = await res.json();
        if (json && typeof json === 'object') {
          cachedConfig = {
            razorpayKeyId: (typeof json.razorpayKeyId === 'string') ? json.razorpayKeyId.trim() : '',
            ridesKeyId: (typeof json.ridesKeyId === 'string') ? json.ridesKeyId.trim() : '',
            serverOrderEnabled: Boolean(json.serverOrderEnabled)
          };
          return cachedConfig;
        }
      }
    } catch (e) {}
    return { razorpayKeyId: '', ridesKeyId: '', serverOrderEnabled: false };
  }

  function cleanPhone(phone) {
    var digits = String(phone || '').replace(/\D/g, '');
    if (digits.length >= 10) return digits.slice(-10);
    return digits;
  }

  function notifyUser(onNotify, message, type) {
    if (typeof onNotify === 'function') {
      onNotify(message, type || 'error');
      return;
    }
    if (typeof window.showToast === 'function') {
      window.showToast(message);
    }
  }

  function isOnlineCheckoutEnabled() {
    if (window.RydealotGeofence && typeof window.RydealotGeofence.isRazorpayEnabled === 'function') {
      return window.RydealotGeofence.isRazorpayEnabled();
    }
    try {
      var gfRaw = localStorage.getItem('rydealot_geofence_config');
      if (gfRaw) {
        var gf = JSON.parse(gfRaw);
        if (gf && typeof gf.razorpayEnabled === 'boolean') return gf.razorpayEnabled;
      }
      var svcRaw = localStorage.getItem('rydealot_services_config');
      if (svcRaw) {
        var svc = JSON.parse(svcRaw);
        if (svc && typeof svc.razorpay_enabled === 'boolean') return svc.razorpay_enabled;
      }
    } catch (e) {}
    return false;
  }

  function getPromoStatus(coords, placeText) {
    if (window.RydealotGeofence && typeof window.RydealotGeofence.isFreePromoActive === 'function') {
      return window.RydealotGeofence.isFreePromoActive(coords, placeText);
    }
    return { active: false, scope: 'off', label: '', matchedPlace: '' };
  }

  async function openCheckout(opts) {
    opts = opts || {};
    var amountInr = Number(opts.amountInr);
    var onSuccess = typeof opts.onSuccess === 'function' ? opts.onSuccess : function () {};
    var onFailure = typeof opts.onFailure === 'function' ? opts.onFailure : function () {};
    var onNotify = typeof opts.onNotify === 'function' ? opts.onNotify : null;

    if (!isOnlineCheckoutEnabled()) {
      notifyUser(onNotify, 'Online Razorpay payments are currently turned off. Please use Cash / Direct UPI / Counter payment.', 'info');
      onFailure('razorpay_disabled');
      return;
    }

    if (!Number.isFinite(amountInr) || amountInr < 1) {
      notifyUser(onNotify, 'Please set valid trip/booking details so fare is greater than ₹0 before paying.');
      onFailure('invalid_amount');
      return;
    }

    if (typeof window.Razorpay === 'undefined') {
      notifyUser(onNotify, 'Razorpay gateway is still loading or blocked offline. Please retry or choose Pay on Pickup/Handover.');
      onFailure('sdk_unavailable');
      return;
    }

    var serverCfg = await fetchServerPaymentConfig();
    var rzpKey = serverCfg.razorpayKeyId || readAdminKey() || serverCfg.ridesKeyId;

    if (!rzpKey) {
      notifyUser(onNotify, 'Razorpay Key ID not found in Rides/Admin settings. Update it in Admin Panel or choose Pay on Handover/Counter.');
      onFailure('missing_key');
      return;
    }

    var orderId = null;
    if (serverCfg.serverOrderEnabled) {
      try {
        var orderPayload = {
          service: opts.service || 'sage',
          amountInr: amountInr,
          description: opts.description || ''
        };
        if (opts.requestId) orderPayload.requestId = String(opts.requestId);
        var orderRes = await fetchPaymentEndpoint('/api/razorpay/create-order', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(orderPayload)
        });
        var orderJson = await orderRes.json().catch(function () { return {}; });
        if (orderRes.ok && orderJson.order_id) {
          orderId = orderJson.order_id;
          if (orderJson.key_id) rzpKey = orderJson.key_id;
          if (typeof orderJson.amount === 'number' && orderJson.amount >= 100) {
            amountInr = orderJson.amount / 100;
          }
        } else if (!orderJson.fallback) {
          notifyUser(onNotify, orderJson.error || 'Could not initiate secure payment order. Please try again.');
          onFailure('order_failed');
          return;
        }
      } catch (e) {
        notifyUser(onNotify, 'Could not reach payment server. Please check connection and retry.');
        onFailure('network_error');
        return;
      }
    }

    var settled = false;
    var rzpOptions = {
      key: rzpKey,
      amount: Math.round(amountInr * 100),
      currency: 'INR',
      name: opts.name || 'Rydealot',
      description: opts.description || 'Rydealot Service Payment',
      image: 'logo.png',
      prefill: {
        name: (opts.customerName || 'Rydealot User').trim().slice(0, 60),
        contact: cleanPhone(opts.customerPhone)
      },
      theme: {
        color: opts.themeColor || '#2563EB'
      },
      handler: async function (response) {
        if (settled) return;
        if (orderId && response && response.razorpay_signature) {
          try {
            var verifyRes = await fetchPaymentEndpoint('/api/razorpay/verify-signature', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                razorpay_order_id: response.razorpay_order_id || orderId,
                razorpay_payment_id: response.razorpay_payment_id,
                razorpay_signature: response.razorpay_signature
              })
            });
            var verifyJson = await verifyRes.json().catch(function () { return {}; });
            if (!verifyRes.ok || !verifyJson.verified) {
              settled = true;
              notifyUser(onNotify, verifyJson.error || 'Payment verification failed. Contact support if money was debited.');
              onFailure('verify_failed');
              return;
            }
            response.verified = true;
          } catch (err) {
            settled = true;
            notifyUser(onNotify, 'Could not verify payment with server. Please contact support if charged.');
            onFailure('verify_network_error');
            return;
          }
        }
        settled = true;
        onSuccess(response || {});
      },
      modal: {
        ondismiss: function () {
          if (!settled) {
            settled = true;
            notifyUser(onNotify, 'Payment cancelled.', 'info');
            onFailure('dismissed');
          }
        }
      }
    };

    if (orderId) {
      rzpOptions.order_id = orderId;
    }

    try {
      var rzp = new window.Razorpay(rzpOptions);
      rzp.on('payment.failed', function (resp) {
        if (!settled) {
          settled = true;
          var errMsg = (resp && resp.error && resp.error.description) ? resp.error.description : 'Payment failed or cancelled.';
          notifyUser(onNotify, 'Payment failed: ' + errMsg);
          onFailure('payment_failed');
        }
      });
      rzp.open();
    } catch (err) {
      if (!settled) {
        settled = true;
        notifyUser(onNotify, 'Could not open Razorpay checkout.');
        onFailure('open_error');
      }
    }
  }

  window.RydealotRazorpay = {
    openCheckout: openCheckout,
    fetchServerPaymentConfig: fetchServerPaymentConfig,
    isOnlineCheckoutEnabled: isOnlineCheckoutEnabled,
    getPromoStatus: getPromoStatus
  };
})(window);

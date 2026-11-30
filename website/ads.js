/*
 * TurboCraft Launcher — fixed AdFlex popunder loader.
 *
 * Why this exists:
 *   The original AdFlex SDK (https://adflex.network/ads.js) requested the ad
 *   inside the click handler and then called window.open() from an ASYNC
 *   fetch().then() callback. Browsers treat that call as "not user-initiated"
 *   and the popup blocker silently kills it, so no ad ever appears.
 *
 * Fix:
 *   1. On page load, request each zone's ad up front and cache the redirect URL.
 *   2. On a real user gesture (click / tap / Enter / Space), open the cached
 *      ad with window.open() SYNCHRONOUSLY inside the event handler, which the
 *      popup blocker allows.
 *   3. If the popup was blocked anyway, fall back to a hidden iframe so the
 *      popunder still shows.
 *   4. Only ONE zone fires per gesture (the first zone with a cached ad),
 *      so a single click never opens several ads at once.
 *   5. Same zone IDs, same AdFlex API endpoints, same localStorage capping
 *      (adflex1_<zone>_day/count/last) and same event reporting as the SDK,
 *      so reporting and frequency caps keep working.
 */
(function () {
  'use strict';

  var ORIGIN = 'https://adflex.network';

  // Same zone IDs that were in the original page.
  var ZONES = [
    '5811da3dcddc727b',
    '86caf23d3b45749e',
    '1c64c674b7789cf0',
    '94ed429fff65c823',
    'f200e4b2bcf078d9'
  ];

  function fetchJson(url, body) {
    var opts = {
      method: 'POST',
      mode: 'cors',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' }
    };
    if (body) opts.body = JSON.stringify(body);
    return fetch(url, opts).then(function (res) {
      if (!res.ok) return null;
      return res.json().catch(function () { return null; });
    }).catch(function () { return null; });
  }

  function tokenFromGo(goUrl) {
    var m = /\/go\/([a-f0-9]{48})/.exec(goUrl || '');
    return m ? m[1] : null;
  }

  function Zone(key) {
    this.key = key;
    this.config = null;
    this.armed = false;
    this.opened = false;
    this.goUrl = null;
    this.token = null;
    this.rearmTimer = null;
    this.requestTimer = null;
    this.attempts = 0;
  }

  Zone.prototype.storageKey = function (suffix) {
    return 'adflex1_' + this.key + '_' + suffix;
  };

  Zone.prototype.localCapped = function () {
    try {
      var today = new Date().toISOString().slice(0, 10);
      var day = localStorage.getItem(this.storageKey('day'));
      var count = parseInt(localStorage.getItem(this.storageKey('count')) || '0', 10) || 0;
      var last = parseInt(localStorage.getItem(this.storageKey('last')) || '0', 10) || 0;
      if (day !== today) {
        localStorage.setItem(this.storageKey('day'), today);
        localStorage.setItem(this.storageKey('count'), '0');
        count = 0;
      }
      var freqMinutes = this.config ? (this.config.freq_cap_minutes || 60) : 60;
      var maxPerDay = this.config ? (this.config.max_ads_per_day || 5) : 5;
      if (count >= maxPerDay) return true;
      if (Date.now() - last < freqMinutes * 60000) return true;
    } catch (e) { /* private mode etc. */ }
    return false;
  };

  Zone.prototype.markShown = function () {
    try {
      var today = new Date().toISOString().slice(0, 10);
      var count = parseInt(localStorage.getItem(this.storageKey('count')) || '0', 10) || 0;
      if (localStorage.getItem(this.storageKey('day')) !== today) {
        count = 0;
        localStorage.setItem(this.storageKey('day'), today);
      }
      localStorage.setItem(this.storageKey('count'), String(count + 1));
      localStorage.setItem(this.storageKey('last'), String(Date.now()));
    } catch (e) { /* ignore */ }
  };

  Zone.prototype.report = function (type, token) {
    var payload = { zone: this.key, type: type };
    if (token) payload.token = token;
    try {
      fetch(ORIGIN + '/api/v1/ad-event', {
        method: 'POST',
        mode: 'cors',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        keepalive: true
      }).catch(function () {});
    } catch (e) { /* ignore */ }
  };

  // Pull a fresh ad for this zone and cache it until used / expired.
  // Zones with no campaign right now keep retrying while armed.
  Zone.prototype.requestAd = function () {
    var self = this;
    this.attempts += 1;
    fetchJson(ORIGIN + '/api/v1/ad-request', {
      zone: this.key,
      ref: location.hostname
    }).then(function (res) {
      if (res && res.status === 'ok' && res.go) {
        self.goUrl = res.go;
        self.token = tokenFromGo(res.go);
        return;
      }
      if (self.armed && self.attempts < 120) {
        clearTimeout(self.requestTimer);
        self.requestTimer = setTimeout(function () { self.requestAd(); }, 30000);
      }
    });
  };

  Zone.prototype.arm = function () {
    if (this.armed || this.opened) return;
    this.armed = true;
    this.requestAd();
  };

  // Opens the cached ad SYNCHRONOUSLY (popup-blocker safe). If window.open is
  // blocked anyway, falls back to a hidden iframe so the ad still shows.
  Zone.prototype.trigger = function () {
    var self = this;
    this.armed = false;
    this.opened = true;
    clearTimeout(this.requestTimer);

    var popup = null;
    try {
      popup = window.open(this.goUrl, '_blank', 'noopener');
    } catch (e) {
      popup = null;
    }

    if (popup) {
      popup.blur();
      window.focus();
      this.markShown();
      this.report('opened', this.token);
    } else if (this.makeIframeFallback(this.goUrl)) {
      // Popup blocker killed window.open — iframe fallback keeps the ad visible.
      this.markShown();
      this.report('opened', this.token);
    } else {
      this.report('blocked', this.token);
      this.opened = false;
    }

    this.rearmTimer = setTimeout(function () {
      self.opened = false;
      self.goUrl = null;
      self.token = null;
      self.attempts = 0;
      self.arm();
    }, 30000);
  };

  Zone.prototype.makeIframeFallback = function (url) {
    try {
      var iframe = document.createElement('iframe');
      iframe.setAttribute('aria-hidden', 'true');
      iframe.setAttribute('tabindex', '-1');
      iframe.setAttribute('title', '');
      iframe.style.cssText =
        'position:fixed;right:0;bottom:0;width:1px;height:1px;border:0;' +
        'margin:0;padding:0;overflow:hidden;clip:rect(0 0 0 0);clip-path:inset(50%);' +
        'z-index:2147483647;pointer-events:none;';
      iframe.src = url;
      document.body.appendChild(iframe);
      setTimeout(function () {
        try { iframe.remove(); } catch (e) { /* ignore */ }
      }, 300000);
      return true;
    } catch (e) {
      return false;
    }
  };

  var zones = [];

  // First zone (in page order) that is armed, has a cached ad and is not
  // frequency-capped wins the gesture. One ad per click, never several.
  function pickZone() {
    for (var i = 0; i < zones.length; i++) {
      var zone = zones[i];
      if (zone.armed && !zone.opened && !zone.localCapped() && zone.goUrl) {
        return zone;
      }
    }
    return null;
  }

  function onGesture(evt) {
    if (evt.type === 'click' && evt.button !== undefined && evt.button !== 0) {
      return; // ignore right/middle clicks
    }
    if (evt.type === 'keydown' && evt.key !== 'Enter' && evt.key !== ' ') {
      return; // only Enter/Space
    }
    var zone = pickZone();
    if (zone) zone.trigger();
  }

  function boot() {
    ZONES.forEach(function (key) {
      var zone = new Zone(key);
      zones.push(zone);
      fetchJson(ORIGIN + '/api/v1/ad-config', { zone: key }).then(function (cfg) {
        if (!cfg || cfg.status !== 'ok' || !cfg.enabled) return;
        zone.config = cfg.zone || {};
        zone.arm();
      }).catch(function () {});
    });

    // One shared gesture listener for all zones; window.open runs
    // synchronously inside the event handler, so popup blockers allow it.
    document.addEventListener('click', onGesture, true);
    document.addEventListener('touchstart', onGesture, true);
    document.addEventListener('keydown', onGesture, true);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();

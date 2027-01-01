/*
 * One wake of the Tesserae client: decide what to do, do it, and return the
 * sleep plan. Device-specific work goes through an injected `platform`:
 *
 *   platform.identity()            -> Promise<{mac, model, firmware}>
 *   platform.telemetry()           -> Promise<{battery_pct?, battery_mv?, charging?, rssi?, ip?}>
 *   platform.showFrame(bytes, env, opts) -> Promise   paint a frame (PNG etc.); opts.stale: a line to draw over it
 *   platform.showPage(page)        -> Promise   draw a status page {kind, title, lines[]}
 *   platform.onExternalPower()     -> Promise<boolean>
 *
 * Optional `cache` (framecache.js): the last frame, kept on the panel. Every
 * start finds a blank glass, so the copy is what an unchanged dashboard (304)
 * is repainted from, and what is shown when Tesserae cannot be reached.
 *
 *   cache.put(meta, bytes) -> Promise<boolean>     cache.get() -> Promise<{meta, bytes}|null>
 *   cache.clear()          -> Promise
 *
 * Sleeping is NOT done here: runWake resolves a plan {sleepS, reason, stayAwake}
 * and main.js hands it to platform.sleep(). That keeps this file pure enough
 * to unit-test in Node with fakes.
 *
 * Persistent state (store.get()/store.set(obj)) survives deep sleep and app
 * restarts: server URL, token, device id, ETag, backoff stage, what is on the glass.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./tesserae-client.js'));
  else root.TesseraeCycle = factory(root.TesseraeClient);
})(typeof self !== 'undefined' ? self : this, function (TC) {
  'use strict';

  var DEFAULTS = {
    kind: 'samsung_em32dx',
    fallbackKind: 'circuitpython_generic',
    deviceId: 'em32dx',
    name: 'Samsung EM32DX',
    fwVersion: '0.1.0',
    panelW: 2560,            // native framebuffer: the Tizen page is 2560x1440 landscape
    panelH: 1440,
    rotation: 270,            // portrait mount, panel turned 90° anticlockwise from its desk position (confirmed on the panel 2026-12-11); Tesserae turns the frame server-side
    gamut: 'spectra_6',
    sleepMinS: 60,
    sleepMaxS: 7 * 24 * 3600,
    sleepDefaultS: 900,
    // After a failed wake. Waits under 5 min are spent awake; every longer one ends in a cold
    // boot (over 1 % of the battery), so a long outage must not be met every 30 min for ever.
    backoffS: [60, 120, 300, 900, 1800, 3600, 10800, 21600],
    backoffMainsMaxS: 1800,   // on external power a wake costs nothing: never wait longer than this
    pairPollS: 30,
    pairAwakeBudgetS: 600,    // on battery, stay awake polling /discover this long, then sleep between tries
    pairSleepS: [300, 900, 1800, 3600, 10800, 21600],  // on battery, between tries once that window is over (a number: always that long)
    authRejectsToUnpair: 3,   // Tesserae must reject the token this many wakes in a row before the pairing is dropped
    staleAfterFailures: 2,    // failed wakes in a row before the kept frame is shown on a blank glass
    wakeBudgetS: 360,         // a wake still running after this is treated as failed, so a sleep is always planned
    powerButton: 'power',     // the Tesserae button a power-button wake is sent as ('' : none)
    wakeLeadS: 20,            // wake this much early to cover boot + Wi-Fi association
    maxFrameBytes: 32 * 1024 * 1024
  };

  function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }

  function merge(a, b) {
    var o = {}, k;
    for (k in a) if (Object.prototype.hasOwnProperty.call(a, k)) o[k] = a[k];
    for (k in b) if (Object.prototype.hasOwnProperty.call(b, k) && b[k] !== undefined) o[k] = b[k];
    return o;
  }

  function slugify(s) {
    s = String(s || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^[^a-z]+/, '');
    return s.slice(0, 32);
  }

  /** Default device id: em32dx_<last 6 hex of MAC>, so two panels never collide. */
  function defaultDeviceId(base, mac) {
    var tail = String(mac || '').replace(/[^0-9a-f]/gi, '').slice(-6).toLowerCase();
    var id = slugify(base + (tail ? '_' + tail : ''));
    return TC.DEVICE_ID_RE.test(id) ? id : 'em32dx';
  }

  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  /** "1 Jan 14:05" at the server's UTC offset (the panel's own zone is not to be trusted). */
  function stamp(ms, offsetS) {
    var off = typeof offsetS === 'number' ? offsetS : -new Date(ms).getTimezoneOffset() * 60;
    var d = new Date(ms + off * 1000);
    function two(n) { return (n < 10 ? '0' : '') + n; }
    return d.getUTCDate() + ' ' + MONTHS[d.getUTCMonth()] + ' ' + two(d.getUTCHours()) + ':' + two(d.getUTCMinutes());
  }

  function human(seconds) {
    if (seconds < 3600) return Math.max(1, Math.round(seconds / 60)) + ' min';
    var h = Math.round(seconds / 360) / 10;
    return h + (h === 1 ? ' hour' : ' hours');
  }

  /**
   * Why the panel is checking in, as Tesserae's battery chart reads `wake_reason`:
   * "timer" is a scheduled check-in, "button" a press, anything else is shown as sent.
   */
  function wakeReason(trigger) {
    var r = String((trigger && trigger.reason) || 'timer');
    if (trigger && trigger.button) return 'button';
    if (/^(timer|timer-fallback|scheduled-boot|poll|still-up|update-wait|sleep-failed)$/.test(r)) return 'timer';
    return r.replace(/[^a-z0-9_-]+/gi, '_').slice(0, 32) || 'timer';
  }

  function Cycle(opts) {
    this.client = opts.client;
    this.store = opts.store;
    this.platform = opts.platform;
    this.cache = opts.cache || null;
    this.cfg = merge(DEFAULTS, opts.config || {});
    this.now = opts.now || function () { return Date.now(); };
    this.log = opts.log || function () {};
    this.setT = opts.setTimeout || function (fn, ms) { return setTimeout(fn, ms); };
    this.clearT = opts.clearTimeout || function (t) { clearTimeout(t); };
  }

  Cycle.DEFAULTS = DEFAULTS;
  Cycle.defaultDeviceId = defaultDeviceId;
  Cycle.wakeReason = wakeReason;
  Cycle.stamp = stamp;

  Cycle.prototype.state = function () { return this.store.get() || {}; };
  Cycle.prototype.save = function (patch) { this.store.set(merge(this.state(), patch)); };

  Cycle.prototype.identity = function (dev, kind) {
    var st = this.state();
    return {
      device_id: st.deviceId || defaultDeviceId(this.cfg.deviceId, dev.mac),
      kind: kind,
      panel_w: this.cfg.panelW,
      panel_h: this.cfg.panelH,
      rotation: this.cfg.rotation,
      gamut: this.cfg.gamut,
      name: this.cfg.name,
      fw_version: this.cfg.fwVersion,
      mac: dev.mac,
      format: 'png'
    };
  };

  Cycle.prototype.session = function () {
    var st = this.state();
    return { base: st.serverUrl, deviceId: st.deviceId, token: st.token };
  };

  /**
   * Run one wake. Never rejects: every failure becomes a sleep plan.
   * @param {object} [trigger] {reason, button, dropETag, fresh}; fresh: the app has just started
   * @returns {Promise<{sleepS:number, reason:string, stayAwake:boolean}>}
   */
  Cycle.prototype.runWake = function (trigger) {
    var self = this;
    trigger = trigger || { reason: 'timer' };
    var st = self.state();
    if (!st.serverUrl) {
      return self.platform.showPage({ kind: 'setup', title: 'Set the Tesserae server address', lines: ['Open the app settings and enter the server URL, e.g. http://192.168.1.4:8765'] })
        .then(function () { return { sleepS: 0, reason: 'unconfigured', stayAwake: true }; });
    }
    var job = st.token ? self.refresh(trigger) : self.pair(trigger);
    return self.within(job).catch(function (err) { return self.failWake(err); });
  };

  /**
   * A wake that has not finished after wakeBudgetS counts as failed. Without
   * this a frame that never decodes, or any promise that never settles, leaves
   * the app idle with no sleep planned and no wake-up armed. The job itself
   * cannot be stopped; whatever it still does later is harmless.
   */
  Cycle.prototype.within = function (job) {
    var self = this, limitS = self.cfg.wakeBudgetS;
    if (!(limitS > 0)) return job;
    return new Promise(function (resolve, reject) {
      var t = self.setT(function () { reject(new Error('the wake did not finish within ' + limitS + ' s')); }, limitS * 1000);
      job.then(function (v) { self.clearT(t); resolve(v); }, function (e) { self.clearT(t); reject(e); });
    });
  };

  /** `promise`, or `fallback` if it fails or takes longer than `ms`. Never rejects. */
  Cycle.prototype.atMost = function (promise, ms, fallback) {
    var self = this;
    return new Promise(function (resolve) {
      var t = self.setT(function () { resolve(fallback); }, ms);
      Promise.resolve(promise).then(function (v) { self.clearT(t); resolve(v); }, function () { self.clearT(t); resolve(fallback); });
    });
  };

  // ---- pairing ---------------------------------------------------------

  Cycle.prototype.pair = function (trigger) {
    var self = this, cfg = self.cfg, st = self.state(), dev, kind, fallback = false;
    // Started by hand (power button, app opened) rather than by the alarm: someone is at the
    // panel, so poll awake for a full window again and start the waits over.
    if (trigger && trigger.fresh && trigger.reason !== 'scheduled-boot' && typeof st.pairingSince === 'number') {
      self.save({ pairingSince: self.now(), pairStage: 0 });
      st = self.state();
    }
    return self.platform.identity().then(function (d) {
      dev = d;
      return self.client.probeKind(st.serverUrl, self.identity(dev, cfg.kind));
    }).then(function (probe) {
      fallback = probe === 'missing';
      kind = fallback ? cfg.fallbackKind : cfg.kind;
      if (fallback) self.log('info', 'server has no "' + cfg.kind + '" kind installed; announcing as ' + kind);
      return self.client.discover(st.serverUrl, self.identity(dev, kind));
    }).then(function (res) {
      if (res.registered) return self.completePairing(res, kind, fallback);
      var since = self.state().pairingSince;
      var startedAt = (typeof since === 'number') ? since : self.now();
      self.save({ pairingSince: startedAt });
      var id = self.identity(dev, kind);
      var page = {
        kind: 'pairing',
        title: 'Register me in Tesserae',
        lines: [
          'Settings → Devices → Discovered → Register',
          'Device id: ' + id.device_id,
          'MAC: ' + dev.mac,
          'Server: ' + st.serverUrl,
          'On battery the panel asks less and less often. Press its power button to ask now.'
        ]
      };
      var drawn = self.state().screen === 'pairing' ? Promise.resolve() : self.platform.showPage(page);
      return drawn.then(function () {
        self.save({ screen: 'pairing' });
        return self.platform.onExternalPower();
      }).then(function (mains) {
        var awakeFor = (self.now() - startedAt) / 1000;
        if (mains || awakeFor < cfg.pairAwakeBudgetS) {
          return { sleepS: res.retry_after_s || cfg.pairPollS, reason: 'pairing', stayAwake: true };
        }
        // Every try from here on is a cold boot: space them out, up to the last step.
        var steps = [].concat(cfg.pairSleepS);
        var stage = Math.min(self.state().pairStage || 0, steps.length - 1);
        self.save({ pairStage: stage + 1 });
        return { sleepS: steps[stage], reason: 'pairing (sleeping between tries)', stayAwake: false };
      });
    });
  };

  Cycle.prototype.completePairing = function (res, kind, fallback) {
    var self = this;
    self.save({
      token: res.device_token,
      deviceId: res.device_id,
      pairedKind: kind,
      kindFallback: !!fallback,
      pairingSince: null,
      pairStage: 0,
      authRejects: 0,
      etag: '',
      cachedEtag: '',
      backoffStage: 0
    });
    self.log('info', 'paired as ' + res.device_id + ' (kind ' + kind + ')');
    // Go straight into a refresh so a bound dashboard appears without another wake.
    return self.refresh({ reason: 'paired', dropETag: true });
  };

  /** Pair with a code typed on the device (fallback when Register can't be clicked). */
  Cycle.prototype.pairWithCode = function (code) {
    var self = this, st = self.state();
    return self.platform.identity().then(function (dev) {
      return self.client.register(st.serverUrl, self.identity(dev, self.cfg.kind), code);
    }).then(function (res) { return self.completePairing(res, self.cfg.kind, false); });
  };

  Cycle.prototype.unpair = function (why) {
    this.log('warn', 'unpairing: ' + why);
    this.save({ token: '', etag: '', cachedEtag: '', screen: '', kindFallback: false, pairingSince: null, pairStage: 0, authRejects: 0 });
    if (this.cache) this.cache.clear();   // the kept frame belongs to the pairing that is gone
  };

  // ---- steady state ----------------------------------------------------

  Cycle.prototype.healKind = function (dev) {
    // While paired under the fallback kind keep announcing the real one; the
    // server moves the instance as soon as the catalog entry is installed.
    var self = this, st = self.state(), id = self.identity(dev, self.cfg.kind);
    return self.client.probeKind(st.serverUrl, id).then(function (probe) {
      if (probe !== 'exists') return false;
      return self.client.discover(st.serverUrl, id).then(function (res) {
        if (!res.registered) return false;
        self.save({ kindFallback: false, pairedKind: self.cfg.kind, token: res.device_token || st.token, deviceId: res.device_id || st.deviceId });
        self.log('info', 'server now knows ' + self.cfg.kind + '; device moved to it');
        return true;
      });
    }).catch(function () { return false; });
  };

  /** Ask for the frame and, when there is a new one, download it: {frame, download}. */
  Cycle.prototype.fetchFrame = function (etag, query) {
    var self = this;
    return self.client.frame(self.session(), etag, query).then(function (fr) {
      if (fr.status !== 200) return { frame: fr, download: null };
      return self.client.download(fr.envelope.url, self.cfg.maxFrameBytes).then(function (d) { return { frame: fr, download: d }; });
    });
  };

  /** The heartbeat: what only the panel knows, under the field names Tesserae reads. */
  Cycle.prototype.statusBody = function (dev, tele, trigger) {
    var cfg = this.cfg;
    var body = {
      mac: dev.mac, model: dev.model || cfg.name, fw_version: cfg.fwVersion,
      panel_w: cfg.panelW, panel_h: cfg.panelH,
      wake_reason: wakeReason(trigger)          // labels the wake on Tesserae's battery chart
    };
    if (dev.firmware) body.panel_firmware = String(dev.firmware);   // Samsung's own firmware: shown on the device card
    ['battery_pct', 'battery_mv', 'rssi', 'ip'].forEach(function (k) {
      if (tele[k] !== undefined && tele[k] !== null) body[k] = tele[k];
    });
    if (tele.charging === true || tele.charging === false) {
      body.power_plugged = tele.charging;       // the name Tesserae's battery tile reads
      body.charging = tele.charging;            // kept for tools/batterylog.py
    }
    return body;
  };

  /** Keep the frame that was just painted, for the next start and for an outage. */
  Cycle.prototype.keep = function (frameRes, download) {
    var self = this;
    if (!self.cache || !frameRes.etag) return Promise.resolve();
    var meta = { etag: frameRes.etag, env: frameRes.envelope, at: self.now() };
    return self.atMost(self.cache.put(meta, download.bytes), 15000, false).then(function (ok) {
      self.save({ cachedEtag: ok ? frameRes.etag : '' });
    });
  };

  /**
   * Paint the frame kept on the panel. `stale` (a line of text) marks it as an
   * old picture shown during an outage; without it the copy must be the frame
   * the saved ETag names. Resolves whether it is on the glass now.
   */
  Cycle.prototype.paintKept = function (stale) {
    var self = this, st = self.state();
    if (!self.cache) return Promise.resolve(false);
    return self.cache.get().then(function (kept) {
      if (!kept || !kept.bytes || !kept.meta) return false;
      if (!stale && kept.meta.etag !== st.etag) return false;
      return self.platform.showFrame(kept.bytes, kept.meta.env || {}, stale ? { stale: stale } : undefined).then(function () {
        self.save({ screen: stale ? 'stale' : 'frame', lastPaintAt: self.now() });
        return true;
      });
    }).catch(function () { return false; });
  };

  /** Put the answer to /frame on the glass. */
  Cycle.prototype.paint = function (frameRes, download) {
    var self = this;
    if (frameRes.status === 200) {
      return self.platform.showFrame(download.bytes, frameRes.envelope).then(function () {
        self.save({ etag: frameRes.etag, screen: 'frame', lastPaintAt: self.now() });
        return self.keep(frameRes, download);
      });
    }
    if (frameRes.status === 204) {
      return self.state().screen === 'noframe' ? Promise.resolve() : self.platform.showPage({
        kind: 'noframe', title: 'Paired. Waiting for a dashboard',
        lines: ['In Tesserae, bind a dashboard to ' + self.state().deviceId + ' and press Send.']
      }).then(function () { self.save({ screen: 'noframe' }); });
    }
    // 304: nothing new. Either it is on the glass already, or this start found a blank glass
    // and the copy kept on the panel is the current frame.
    if (self.state().screen === 'frame') return Promise.resolve();
    return self.paintKept(null).then(function (ok) {
      if (ok) return;
      // The copy is gone or does not draw: forget it and ask again for the frame itself.
      self.save({ cachedEtag: '' });
      return self.fetchFrame('', null).then(function (got) {
        if (got.frame.status === 304) throw new Error('Tesserae sent no frame and none is kept on the panel');
        return self.paint(got.frame, got.download);
      });
    });
  };

  Cycle.prototype.refresh = function (trigger) {
    var self = this, cfg = self.cfg, dev, tele, frameRes, download, healed = false;
    var status = null, statusErr = null, heardAt = 0;
    var st = self.state();
    return self.platform.identity().then(function (d) {
      dev = d;
      return st.kindFallback ? self.healKind(dev) : false;
    }).then(function (h) {
      healed = h;
      st = self.state();
      // The ETag is only worth sending when the frame it names can be shown without a
      // download: it is on the glass, or a copy of it is kept on the panel.
      var kept = !!self.cache && !!st.etag && st.cachedEtag === st.etag;
      var etag = (trigger.dropETag || healed || !(st.screen === 'frame' || kept)) ? '' : st.etag;
      var query = null;
      if (trigger.button) {
        var n = (st.buttonEventId || 0) + 1;
        self.save({ buttonEventId: n });
        query = { button: trigger.button, button_event_id: n };
        if (trigger.button === 'refresh') etag = '';
      }
      return self.fetchFrame(etag, query);
    }).then(function (got) {
      frameRes = got.frame;
      download = got.download;
      return self.platform.telemetry();
    }).then(function (t) {
      tele = t || {};
      // A heartbeat that fails must not cost the frame that is already downloaded:
      // note the failure, paint, and only then let the wake count as failed.
      return self.client.status(self.session(), self.statusBody(dev, tele, trigger)).then(function (s) {
        status = s;
        heardAt = self.now();
      }, function (e) { statusErr = e; });
    }).then(function () {
      return self.paint(frameRes, download);
    }).then(function () {
      if (statusErr) throw statusErr;
      var patch = { backoffStage: 0, authRejects: 0, lastOkAt: self.now(), lastConfig: status.config || null };
      if (typeof status.tz_offset_seconds === 'number') patch.tzOffsetS = status.tz_offset_seconds;
      self.save(patch);
      return {
        sleepS: self.plannedSleep(status),
        reason: 'refresh (' + frameRes.status + ')',
        stayAwake: !!(status.config && status.config.always_on && tele.charging),
        serverTime: status.server_time,
        // When Tesserae heard from the panel: it expects the next check-in sleepS after this.
        anchorAt: heardAt
      };
    }).catch(function (err) {
      if (!TC.isAuthError(err)) throw err;
      // A 401/403 that is not Tesserae's own JSON (a proxy's error page) is an ordinary failure.
      if (!TC.isTokenRejection(err)) throw err;
      // One rejection can be a server restoring a backup or restarting: keep the token until
      // it has been refused several wakes in a row, since pairing again needs a person.
      var n = (self.state().authRejects || 0) + 1;
      if (n < cfg.authRejectsToUnpair) {
        self.save({ authRejects: n });
        throw new Error('Tesserae rejected the device token (' + n + ' of ' + cfg.authRejectsToUnpair + ' before pairing again)');
      }
      self.unpair('the server rejected the device token ' + n + ' times in a row');
      return { sleepS: cfg.pairPollS, reason: 're-pair', stayAwake: true };
    });
  };

  /** Turn the server's schedule into a local sleep: the server decides, the client only clamps. */
  Cycle.prototype.plannedSleep = function (status) {
    var cfg = this.cfg, s = 0;
    if (status && status.wake_at > 0) {
      var serverNow = status.server_time > 0 ? status.server_time : this.now() / 1000;
      s = status.wake_at - serverNow; // use the server's clock so device clock drift can't skew it
    }
    if (!(s > 0) && status && status.next_poll_s > 0) s = status.next_poll_s;
    if (!(s > 0) && status && status.config && status.config.sleep_interval_s > 0) s = Number(status.config.sleep_interval_s);
    if (!(s > 0)) s = cfg.sleepDefaultS;
    return Math.round(clamp(s, cfg.sleepMinS, cfg.sleepMaxS));
  };

  Cycle.prototype.failWake = function (err) {
    var self = this, cfg = self.cfg, st = self.state();
    var stage = Math.min((st.backoffStage || 0), cfg.backoffS.length - 1);
    var failures = (st.backoffStage || 0) + 1;   // in a row, this one included
    var msg = (err && err.message) || String(err);
    self.save({ backoffStage: stage + 1, lastError: msg, lastErrorAt: self.now() });
    self.log('error', msg);
    return self.atMost(self.platform.onExternalPower(), 5000, false).then(function (mains) {
      var sleepS = cfg.backoffS[stage];
      if (mains && sleepS > cfg.backoffMainsMaxS) sleepS = cfg.backoffMainsMaxS;
      if (err && err.retryAfterS > sleepS) sleepS = Math.min(err.retryAfterS, 24 * 3600);
      // A start finds a blank glass. Once the failure is not a blip, show the frame kept on
      // the panel, marked as old: the last dashboard is worth more than an empty screen.
      var showKept = (st.token && !st.screen && self.cache && failures >= cfg.staleAfterFailures)
        ? self.atMost(self.paintKept('No contact with Tesserae since ' + (st.lastOkAt ? stamp(st.lastOkAt, st.tzOffsetS) : 'the last start') + '. This is the last dashboard.'), 30000, false)
        : Promise.resolve(false);
      var draw = showKept.then(function (shown) {
        var on = self.state().screen;
        // Only draw an error page once the outage looks persistent, and never over a
        // frame: the last dashboard on the glass is more useful than an error.
        if (shown || failures < 4 || on === 'frame' || on === 'stale' || on === 'error') return;
        return self.platform.showPage({ kind: 'error', title: 'Cannot reach Tesserae', lines: [msg, 'Next try in ' + human(sleepS)] })
          .then(function () { self.save({ screen: 'error' }); }, function () {});
      });
      // Best effort: tell the server what went wrong (it may be reachable even if one call failed).
      var forward = st.token ? self.client.log(self.session(), 'error', msg).catch(function () {}) : Promise.resolve();
      return Promise.all([draw, forward]).then(function () {
        return { sleepS: sleepS, reason: 'retry after error', stayAwake: false };
      });
    });
  };

  return Cycle;
});

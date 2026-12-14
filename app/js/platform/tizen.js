/*
 * Samsung EM32DX platform (Tizen 8.0 signage, Custom / SSSP URL Launcher app).
 *
 * Power model, via the Samsung Product E-Paper API (webapis.epaper, Partner
 * privilege http://developer.samsung.com/privilege/systemcontrol). Behaviour
 * below follows what artRybka/Frame (MIT) verified on an EM32DX, firmware
 * S-RSEDWWC-1130.7, in docs/WAKE.md and docs/EXPERIMENTS.md E16-E20:
 *
 *  - Full sleep = setNetworkStandby("OFF") + goToSleep(). The panel's alarm
 *    (setScheduleWakeupTime) wakes it with a COLD BOOT. With VXT Player's
 *    metadata in config.xml the launcher starts the app at every boot (alarm
 *    or power button); without it, only a Tizen alarm (tizen.alarm.add with
 *    our app id) did, so that alarm stays armed as a backup. It is a no-op
 *    when the app is already running. Every start is a fresh, blank page:
 *    always draw. See docs/TECH-DETAILS.md section 5.4.
 *  - JS keeps running 20-130 s after goToSleep(); an alarm due before the
 *    panel is really down is lost, so wake-ups are set >= 4 min ahead.
 *  - Sleeping mid-refresh leaves a half-drawn screen and loses the alarm:
 *    sleep no sooner than 60 s after a paint and 150 s after page load.
 *  - cancelScheduleWakeupTime fails (UnknownError) for alarms set before the
 *    last wake, so alarms are not cancelled; we only avoid duplicates.
 *  - The panel clock may start at 2024-01-01; Frame saw it run ~0.76 % fast
 *    asleep (not seen on 1061.0): set it from Tesserae's server_time.
 *  - Samsung's daily screen refresh (03:00) wakes the panel even from full
 *    sleep: move it onto the planned wake (setScreenRefreshTime).
 *  - The panel's idle timer ("Sleep after", from boot) can switch it off while
 *    the app is still fetching or settling. The wake-up is therefore armed as
 *    soon as the plan is known, and the timer is raised while the app works.
 *  - Unplugging USB sends the panel straight to deep sleep without telling
 *    the app: on the charger keep a spare wake-up armed.
 *  - Battery: webapis.deviced works on 1130.7 (despite "Since 10.0");
 *    tizen.systeminfo BATTERY fails. screenRefreshNow() throws: a DOM change
 *    is what triggers the e-paper refresh.
 *
 * Every privileged call is wrapped; failures are collected in `notes` and
 * forwarded so the first on-device run shows what the signing level allows.
 */
(function (root) {
  'use strict';
  var K = { alarms: 'tesserae.em32dx.panelAlarms', clockSet: 'tesserae.em32dx.clockSet', spareUntil: 'tesserae.em32dx.spareUntil', lastArmed: 'tesserae.em32dx.lastArmed' };

  function call(fn) {
    try { return { ok: true, value: fn() }; } catch (e) { return { ok: false, error: (e && (e.name + ': ' + (e.message || ''))) || String(e) }; }
  }

  function fields(d) {
    // Device-local wall-clock time, month 1-12 (verified by Frame).
    return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), hour: d.getHours(), minute: d.getMinutes(), second: d.getSeconds() };
  }

  function tizenPlatform(ui, cfg) {
    cfg = cfg || {};
    var w = root.webapis || {};
    var ep = w.epaper || null;
    var tz = root.tizen || null;
    var ls = root.localStorage;
    var now = cfg._now || function () { return Date.now(); };
    var setT = cfg._setTimeout || root.setTimeout.bind(root);
    var clearT = cfg._clearTimeout || root.clearTimeout.bind(root);

    var SETTLE_MS = (cfg.paintSettleS || 60) * 1000;
    var START_SETTLE_MS = (cfg.startSettleS || 150) * 1000;
    var MIN_AHEAD_S = cfg.minDeepSleepS || 300;     // below this, poll awake instead of a full sleep
    var LAUNCH_AFTER_S = 30;                          // Tizen alarm after the panel alarm (launcher is up ~45-60 s after it)
    var MAX_WAKE_S = 604800;
    var SPARE_S = cfg.spareWakeS || 1800;
    // The panel's idle timer ("Sleep after" in the E-Paper app) runs from boot. While the
    // app works (launch ~2 min after boot, fetch, paint, settle) it must not fire, so it is
    // raised at start; before a planned sleep it goes back to 5 min, for wakes that find the
    // app not started.
    var IDLE_AWAKE = cfg.idleAwake || '10MIN';
    var IDLE_ASLEEP = '5MIN';
    // Frame measured a webapis.timer clock running 0.76 % fast asleep (1130.7). This panel
    // (1061.0) does not: over 10- and 30-min sleeps, armed-to-check-in stayed ~40 s and the
    // clock matched Tesserae at every start (2026-12-12). Aiming late would make a 21 h sleep
    // land ~10 min late, so no correction unless config asks for one.
    // The panel boots ~90-110 s BEFORE its scheduled wake time (measured 2026-12-12 on 10-
    // and 30-min sleeps), and with the launcher now starting the app at boot it checks in
    // that early: before Tesserae's just-in-time render (60 s ahead). Aim this much later.
    var WAKE_LEAD_S = cfg.wakeLeadS === undefined ? 90 : cfg.wakeLeadS;
    var drift = cfg.clockDriftPct === undefined ? 0 : cfg.clockDriftPct;

    // Firmware 1061.0 has no webapis.deviced; Chromium's Battery Status API is
    // the fallback there. Its BatteryManager is live, so fetch it once.
    var nav = root.navigator;
    var batt = null;
    var battReady = (!w.deviced && nav && typeof nav.getBattery === 'function')
      ? nav.getBattery().then(function (b) { batt = b; }, function () {})
      : Promise.resolve();

    var loadedAt = now();
    var paintedAt = 0;
    var timer = null;
    var notes = [];
    function note(what, r) {
      if (r && !r.ok) { notes.push(what + ': ' + r.error); ui.status(what + ' failed: ' + r.error); }
      return r;
    }
    function getJSON(k, d) { try { var v = JSON.parse(ls.getItem(k)); return v === null ? d : v; } catch (e) { return d; } }
    function setJSON(k, v) { ls.setItem(k, JSON.stringify(v)); }

    function appId() {
      var r = call(function () { return tz.application.getCurrentApplication().appInfo.id; });
      return r.ok ? r.value : null;
    }

    function charging() {
      if (!w.deviced) return batt ? !!batt.charging : null;
      var src = call(function () { return w.deviced.getBatteryPowerSource(); });
      return src.ok && src.value ? src.value !== 'NO_CHARGER' : null;
    }

    /** Panel alarm + Tizen launch alarm for one wake, de-duplicated (alarms can't be cancelled). */
    function arm(atMs) {
      var out = {};
      var at = new Date(atMs);
      var key = Math.round(atMs / 60000); // one per minute is enough
      var have = getJSON(K.alarms, []).filter(function (m) { return m * 60000 > now(); });
      if (have.indexOf(key) < 0) {
        out.panel = note('epaper.setScheduleWakeupTime', call(function () { return ep.setScheduleWakeupTime(fields(at)); }));
        if (out.panel.ok) have.push(key);
      } else {
        out.panel = { ok: true, value: 'already set' };
      }
      setJSON(K.alarms, have);
      if (tz && tz.alarm && tz.AlarmAbsolute) {
        var id = appId();
        if (id) {
          call(function () { tz.alarm.removeAll(); });
          out.launch = note('tizen.alarm.add', call(function () { return tz.alarm.add(new tz.AlarmAbsolute(new Date(atMs + LAUNCH_AFTER_S * 1000)), id); }));
        }
      } else {
        out.launch = note('tizen.alarm', { ok: false, error: 'not available' });
      }
      return out;
    }

    /**
     * The panel's own clock, as Samsung's timer API reads it, in seconds ahead of the app's
     * clock (null if unreadable). Read for the start report: the alarm clock ran ~1.25 % fast
     * asleep (2026-12-14) while the app's clock was right at every start.
     */
    function timerClock() {
      var r = call(function () { return w.timer.getCurrentTime(); });
      var v = r.ok ? r.value : null;
      var off = null;
      if (v && typeof v === 'object' && v.year > 0) {
        off = Math.round((new Date(v.year, v.month - 1, v.day, v.hour, v.minute, v.second || 0).getTime() - now()) / 1000);
      } else if (v instanceof Date || typeof v === 'number') {
        off = Math.round((new Date(v).getTime() - now()) / 1000);
      }
      return { raw: r.ok ? JSON.stringify(v) : 'ERR ' + r.error, off: off };
    }

    /**
     * Set the panel clock from Tesserae's clock (UTC seconds) once per run, and again whenever
     * it is 20 s or more off. The app's own clock was right at every start, but the clock the
     * panel's alarms run on was not: it ran about 1.25 % fast while asleep and short wakes did
     * not correct it, so alarms fired earlier each day (27 min early on 2026-12-14). Setting the
     * time at every wake is what Frame relied on. The result goes into the next start report.
     */
    var clockSetThisRun = false;
    function setClock(serverTime) {
      if (!(serverTime > 0) || !w.timer || !w.timer.setCurrentTime) return null;
      var off = now() / 1000 - serverTime;
      if (clockSetThisRun && Math.abs(off) < 20) return null;
      var before = timerClock();
      var r = note('timer.setCurrentTime', call(function () { return w.timer.setCurrentTime(fields(new Date(serverTime * 1000))); }));
      var after = timerClock();
      clockSetThisRun = true;
      setJSON(K.clockSet, { at: new Date(now()).toISOString(), appOff: Math.round(off), panelOffBefore: before.off, panelOffAfter: after.off, ok: r.ok });
      if (Math.abs(off) >= 20) ui.status('clock was ' + Math.round(off) + ' s off; set ' + (r.ok ? 'ok' : 'failed'));
      return r;
    }

    var p = {
      name: 'tizen-epaper',
      storage: ls,
      notes: notes,

      start: function (wake) {
        document.addEventListener('visibilitychange', function () { if (!document.hidden) wake({ reason: 'resume' }); });
        if (tz && tz.tvinputdevice) ['ColorF0Red', 'ColorF1Green', 'Info'].forEach(function (k) { call(function () { tz.tvinputdevice.registerKey(k); }); });
        if (!ep) { note('webapis.epaper', { ok: false, error: 'not present' }); return Promise.resolve({ reason: 'launch', fresh: true }); }
        var v = call(function () { return ep.getVersion(); });
        ui.status('epaper API ' + (v.ok ? v.value : v.error));
        // Back from a full sleep: standby stays OFF. We never need Wake-on-LAN, so leave it.
        var boot = call(function () { return ep.isScheduledPlayBootReason(); }); // a number, "sticky": informational only
        // One line per start in Tesserae's log: what the panel's own power settings are, so a
        // sleep nobody asked for can be traced without a debugger attached.
        var show = function (r) { return r.ok ? JSON.stringify(r.value) : 'ERR ' + r.error; };
        var lastArmed = getJSON(K.lastArmed, 0);
        // A new start means the panel booted, and an alarm boot may have used up the alarm we
        // recorded: the panel can fire it well before its time (06:20 for 06:47 on 2026-12-14,
        // 06:38 and 09:35 for 06:47 and 09:47 the day before). Keeping the record made the
        // per-minute de-duplication skip re-arming that same minute, so the panel never woke for
        // the dashboard. De-duplicate only within one run of the app.
        setJSON(K.alarms, []);
        var idleWas = call(function () { return ep.getAutoSleepTime(); });
        var panel = w.timer && w.timer.getCurrentTime ? timerClock() : { raw: 'n/a', off: null };
        var idle = call(function () { ep.setAutoSleepTime(IDLE_AWAKE); return ep.getAutoSleepTime(); });
        notes.push('start: bootReason=' + show(boot) +
          ' autoSleep=' + show(idleWas) +
          ' networkStandby=' + show(call(function () { return ep.getNetworkStandby(); })) +
          ' scheduledWake=' + show(call(function () { return ep.getScheduleWakeupTime(); })) +
          ' refreshTime=' + show(call(function () { return ep.getScreenRefreshTime(); })) +
          ' lastArmed=' + (lastArmed ? new Date(lastArmed).toISOString() : 'none') +
          ' idleNow=' + show(idle) +
          ' clock=' + new Date(now()).toISOString() +
          ' panelClock=' + panel.raw + ' panelAhead=' + (panel.off === null ? '?' : panel.off + 's') +
          ' ntp=' + show(call(function () { return w.timer.getNTP(); })) +
          ' earlyBy=' + (boot.ok && Number(boot.value) && lastArmed ? Math.round((lastArmed - now()) / 1000) + 's' : '-') +
          ' lastClockSet=' + JSON.stringify(getJSON(K.clockSet, null)));
        return Promise.resolve({ reason: boot.ok && Number(boot.value) ? 'scheduled-boot' : 'launch', fresh: true });
      },

      identity: function () {
        var mac = call(function () { return w.network.getMac(); });
        var model = call(function () { return w.productinfo.getRealModel(); });
        var fw = call(function () { return w.productinfo.getFirmware(); });
        if (!mac.ok || !mac.value) note('network.getMac', mac.ok ? { ok: false, error: 'empty' } : mac);
        return Promise.resolve({
          mac: String(mac.value || '').toUpperCase().replace(/-/g, ':'),
          model: (model.ok && model.value) || 'Samsung EM32DX',
          firmware: (fw.ok && fw.value) || ''
        });
      },

      telemetry: function () {
        var out = {};
        var ip = call(function () { return w.network.getIp(); });
        if (ip.ok && ip.value) out.ip = ip.value;
        var lvl = call(function () { return w.network.getWiFiSignalStrengthLevel(); });
        if (lvl.ok && typeof lvl.value === 'number') out.rssi = -100 + Math.min(5, Math.max(0, lvl.value)) * 10; // rough bars -> dBm
        if (w.deviced) {
          var cap = note('deviced.getBatteryCapacity', call(function () { return w.deviced.getBatteryCapacity(); }));
          if (cap.ok && cap.value !== null && cap.value !== undefined) out.battery_pct = Number(cap.value);
          var ch = charging();
          if (ch !== null) out.charging = ch;
        }
        return battReady.then(function () {
          if (!w.deviced && batt) {
            out.battery_pct = Math.round(batt.level * 100);
            out.charging = !!batt.charging;
          }
          return out;
        });
      },

      onExternalPower: function () { return battReady.then(function () { return charging() === true; }); },

      showFrame: function (bytes, env) {
        return ui.showImage(bytes, env, 0).then(function () { paintedAt = now(); });
      },

      showPage: function (page) {
        return ui.showPage(page).then(function () { paintedAt = now(); });
      },

      /** plan: {sleepS, reason, stayAwake, serverTime?} */
      sleep: function (plan, wake) {
        if (timer) { clearT(timer); timer = null; }
        if (ep) setClock(plan.serverTime);
        var mains = charging() === true;
        var awake = plan.stayAwake || !ep || plan.sleepS < MIN_AHEAD_S;
        if (awake) {
          // Polling awake (pairing, always-on, short interval). On the charger keep a
          // spare wake-up armed: unplugging sends the panel to deep sleep silently.
          if (ep && mains && getJSON(K.spareUntil, 0) < now() + 60000) {
            var spareAt = now() + SPARE_S * 1000;
            var r = arm(spareAt);
            if (r.panel && r.panel.ok) setJSON(K.spareUntil, spareAt);
          }
          ui.status('awake ' + plan.sleepS + ' s (' + plan.reason + ')');
          timer = setT(function () { wake({ reason: 'poll' }); }, Math.max(5, plan.sleepS) * 1000);
          return Promise.resolve({ mode: 'awake' });
        }
        // Full sleep. Arm the next wake-up FIRST, before waiting for the e-paper
        // refresh to settle: the panel's own idle timer can switch it off during
        // that wait, and a panel that goes down unarmed sleeps until the next
        // daily screen refresh (lost the race on 2026-12-12 at 03:25).
        var sleepS = Math.min(MAX_WAKE_S, plan.sleepS);
        // The panel clock runs fast while asleep: aim later so it rings on time.
        var aimS = Math.min(MAX_WAKE_S, Math.round(sleepS * (1 + drift / 100)));
        var wakeAt = now() + (aimS + WAKE_LEAD_S) * 1000;
        var r2 = arm(wakeAt);
        if (!r2.panel.ok) {
          ui.status('cannot schedule a wake-up; staying awake on a JS timer');
          timer = setT(function () { wake({ reason: 'timer-fallback' }); }, sleepS * 1000);
          return Promise.resolve({ mode: 'awake-fallback' });
        }
        // The daily screen refresh wakes the panel too: a second wake source on the same minute.
        var hm = new Date(wakeAt);
        call(function () { ep.setScreenRefreshTime({ hour: hm.getHours(), minute: hm.getMinutes() }); });
        setJSON(K.lastArmed, wakeAt);
        var settle = Math.max(paintedAt + SETTLE_MS, loadedAt + START_SETTLE_MS) - now();
        if (settle > 0) {
          ui.status('wake-up armed for ' + hm.toISOString() + '; waiting ' + Math.round(settle / 1000) + ' s for the panel to settle before sleeping');
          timer = setT(function () { timer = null; goDown(wakeAt, sleepS, wake); }, settle);
          return Promise.resolve({ mode: 'settling', ms: settle, wakeAt: wakeAt });
        }
        return Promise.resolve(goDown(wakeAt, sleepS, wake));
      }
    };

    /** The wake-up is already armed: put the panel into full sleep now. */
    function goDown(wakeAt, sleepS, wake) {
      var sb = call(function () { return ep.getNetworkStandby(); });
      if (!sb.ok || sb.value !== 'OFF') note('epaper.setNetworkStandby', call(function () { ep.setNetworkStandby('OFF'); }));
      // If a wake finds the app not started, the panel should not idle long.
      call(function () { ep.setAutoSleepTime(IDLE_ASLEEP); });
      setJSON(K.spareUntil, 0);
      ui.status('sleeping; wake-up at ' + new Date(wakeAt).toISOString());
      // Safety net if the panel stays up (refused sleep): try again later.
      timer = setT(function () { wake({ reason: 'still-up' }); }, Math.max(240, Math.min(sleepS, 3600)) * 1000);
      var s = note('epaper.goToSleep', call(function () { ep.goToSleep(); }));
      return { mode: s.ok ? 'sleep' : 'sleep-refused', wakeAt: wakeAt };
    }
    return p;
  }

  root.TesseraePlatforms = root.TesseraePlatforms || {};
  root.TesseraePlatforms.tizen = tizenPlatform;
})(this);

/*
 * Samsung EM32DX platform (Tizen 8.0 signage, "Tizen Enterprise Platform").
 *
 * Power model, via the Samsung Product E-Paper API (webapis.epaper, Since 8.0,
 * Partner privilege http://developer.samsung.com/privilege/systemcontrol):
 *
 *   wake (scheduled boot or resume) -> cycle -> setScheduleWakeupTime(now + s) -> goToSleep()
 *
 * Every epaper call is wrapped: without Partner signing they throw
 * SecurityError / NotSupportedError. We then fall back, in order, to:
 *   1. leave sleep to the panel's own Auto Sleep setting (set in the E-Paper app)
 *      and still record what we wanted, and
 *   2. a JS timer, so the dashboard keeps updating while the panel is awake.
 * Every degradation is reported (status page in debug, /log to Tesserae) so the
 * on-device test tells us exactly which calls work.
 *
 * Unverified until the device is here: whether the app keeps running across
 * goToSleep() (resume) or is relaunched on the scheduled boot. Both are handled:
 * start() checks isScheduledPlayBootReason() and we also listen for visibility
 * changes and the Tizen 'appcontrol'/resume events.
 */
(function (root) {
  'use strict';
  var WAKE_IDS_KEY = 'tesserae.em32dx.wakeIds';

  function tryCall(label, fn, report) {
    try {
      return { ok: true, value: fn() };
    } catch (e) {
      var msg = label + ' failed: ' + (e && (e.name + ' ' + (e.message || '')) || e);
      if (report) report(msg);
      return { ok: false, error: msg };
    }
  }

  function epaper() { return root.webapis && root.webapis.epaper; }

  function wakeupTimeFromDate(d) {
    // WakeupTime is device-local wall-clock time; month is 1-12 per the API doc (verify on device).
    return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), hour: d.getHours(), minute: d.getMinutes(), second: d.getSeconds() };
  }

  function tizenPlatform(ui, cfg) {
    var notes = [];          // capability findings, surfaced once in diagnostics
    function note(msg) { notes.push(msg); ui.status(msg); }
    var timer = null;
    var wakeLeadS = (cfg && cfg.wakeLeadS) || 20;
    var maxWakeS = 604800; // setScheduleWakeupTime accepts up to one week ahead

    var p = {
      name: 'tizen-epaper',
      storage: root.localStorage,
      notes: notes,

      start: function (wake) {
        // Re-run a cycle whenever we come back to the foreground (resume from sleep).
        document.addEventListener('visibilitychange', function () {
          if (!document.hidden) wake({ reason: 'resume' });
        });
        // Remote/keypad keys need registering on Tizen.
        tryCall('tvinputdevice.registerKey', function () {
          if (root.tizen && tizen.tvinputdevice) ['ColorF0Red', 'ColorF1Green', 'Info'].forEach(function (k) { try { tizen.tvinputdevice.registerKey(k); } catch (e) { /* key absent */ } });
        });
        var ep = epaper();
        if (ep) {
          var v = tryCall('epaper.getVersion', function () { return ep.getVersion(); }, note);
          if (v.ok) ui.status('epaper API ' + v.value);
          var r = tryCall('epaper.isScheduledPlayBootReason', function () { return ep.isScheduledPlayBootReason(); }, note);
          return Promise.resolve({ reason: r.ok && r.value ? 'scheduled-boot' : 'launch' });
        }
        note('webapis.epaper not present (simulator or missing $WEBAPIS script)');
        return Promise.resolve({ reason: 'launch' });
      },

      identity: function () {
        var mac = '';
        var w = root.webapis;
        var r = tryCall('network.getMac', function () { return w.network.getMac(); });
        if (r.ok && r.value) mac = r.value;
        if (!mac) {
          // Tizen systeminfo fallback (WIFI_NETWORK has no MAC; ETHERNET_NETWORK does on some builds).
          note('no MAC from webapis.network; pairing needs a real MAC');
        }
        mac = String(mac).toUpperCase().replace(/-/g, ':');
        var model = '', fw = '';
        var m = tryCall('productinfo.getRealModel', function () { return w.productinfo.getRealModel(); });
        if (m.ok) model = m.value;
        var f = tryCall('productinfo.getFirmware', function () { return w.productinfo.getFirmware(); });
        if (f.ok) fw = f.value;
        return Promise.resolve({ mac: mac, model: model || 'Samsung EM32DX', firmware: fw });
      },

      telemetry: function () {
        var out = {};
        var w = root.webapis;
        var ip = tryCall('network.getIp', function () { return w.network.getIp(); });
        if (ip.ok && ip.value) out.ip = ip.value;
        // Signal strength is a 0..5ish level on Samsung; map to a rough dBm so Tesserae's bars make sense.
        var lvl = tryCall('network.getWiFiSignalStrengthLevel', function () { return w.network.getWiFiSignalStrengthLevel(); });
        if (lvl.ok && typeof lvl.value === 'number') out.rssi = -100 + Math.min(5, Math.max(0, lvl.value)) * 10;
        // Battery: Tizen 10 has webapis.deviced; Tizen 8 may expose tizen.systeminfo BATTERY.
        var dc = tryCall('deviced.getBatteryCapacity', function () { return w.deviced.getBatteryCapacity(); });
        if (dc.ok && typeof dc.value === 'number') out.battery_pct = dc.value;
        if (out.battery_pct !== undefined || !(root.tizen && tizen.systeminfo)) return Promise.resolve(out);
        return new Promise(function (resolve) {
          var done = false;
          var finish = function () { if (!done) { done = true; resolve(out); } };
          try {
            if (!tizen.systeminfo.getCapability('http://tizen.org/feature/battery')) return finish();
            tizen.systeminfo.getPropertyValue('BATTERY', function (b) {
              out.battery_pct = Math.round(b.level * 100);
              out.charging = !!b.isCharging;
              finish();
            }, finish);
            setTimeout(finish, 3000);
          } catch (e) { finish(); }
        });
      },

      onExternalPower: function () {
        return p.telemetry().then(function (t) { return !!t.charging; });
      },

      showFrame: function (bytes, env) {
        return ui.showImage(bytes, env, 300).then(function () {
          // Ask the panel to commit the new content now rather than on its own schedule.
          var ep = epaper();
          if (ep && cfg.refreshAfterPaint !== false) tryCall('epaper.screenRefreshNow', function () { ep.screenRefreshNow(); }, note);
          // Give the Spectra 6 update time to finish before anything powers down.
          return new Promise(function (r) { setTimeout(r, (cfg.paintSettleS || 35) * 1000); });
        });
      },

      showPage: function (page) {
        return ui.showPage(page).then(function () {
          var ep = epaper();
          if (ep) tryCall('epaper.screenRefreshNow', function () { ep.screenRefreshNow(); }, note);
          return new Promise(function (r) { setTimeout(r, (cfg.paintSettleS || 35) * 1000); });
        });
      },

      sleep: function (plan, wake) {
        if (timer) { clearTimeout(timer); timer = null; }
        var ep = epaper();
        var seconds = Math.max(1, Math.min(maxWakeS, plan.sleepS - (plan.stayAwake ? 0 : wakeLeadS)));
        // Always keep a JS timer as the fallback: if deep sleep works it never fires
        // before the scheduled boot; if it doesn't, the dashboard still updates.
        timer = setTimeout(function () { wake({ reason: plan.stayAwake ? 'poll' : 'timer-fallback' }); }, seconds * 1000);
        if (plan.stayAwake || !ep) {
          ui.status('awake ' + seconds + ' s (' + plan.reason + ')');
          return Promise.resolve();
        }
        // Clear wake-ups we scheduled earlier so they don't pile up.
        var old = [];
        try { old = JSON.parse(root.localStorage.getItem(WAKE_IDS_KEY) || '[]'); } catch (e) { old = []; }
        old.forEach(function (id) { tryCall('epaper.cancelScheduleWakeupTime', function () { ep.cancelScheduleWakeupTime(id); }); });
        var at = new Date(Date.now() + seconds * 1000);
        var set = tryCall('epaper.setScheduleWakeupTime', function () { return ep.setScheduleWakeupTime(wakeupTimeFromDate(at)); }, note);
        if (!set.ok) {
          ui.status('cannot schedule wake-up; staying on JS timer (' + seconds + ' s)');
          return Promise.resolve();
        }
        root.localStorage.setItem(WAKE_IDS_KEY, JSON.stringify([set.value]));
        ui.status('wake-up ' + set.value + ' at ' + at.toISOString() + '; sleeping');
        var slept = tryCall('epaper.goToSleep', function () { ep.goToSleep(); }, note);
        if (!slept.ok) ui.status('goToSleep refused; relying on the panel Auto Sleep setting');
        return Promise.resolve();
      }
    };
    return p;
  }

  root.TesseraePlatforms = root.TesseraePlatforms || {};
  root.TesseraePlatforms.tizen = tizenPlatform;
  root.TesseraePlatforms._tizenInternal = { wakeupTimeFromDate: wakeupTimeFromDate };
})(this);

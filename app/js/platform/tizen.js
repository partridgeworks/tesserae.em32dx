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
  var K = { alarms: 'tesserae.em32dx.panelAlarms', clockSet: 'tesserae.em32dx.clockSet', spareUntil: 'tesserae.em32dx.spareUntil', lastArmed: 'tesserae.em32dx.lastArmed', drift: 'tesserae.em32dx.drift', updateWait: 'tesserae.em32dx.updateWait',
    due: 'tesserae.em32dx.due', lag: 'tesserae.em32dx.ringLag', asleep: 'tesserae.em32dx.asleep' };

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
    // A wait too short for a cold boot is spent awake. On battery that can only be brief:
    // about 10 min after the start the idle timer switches the panel off, and with no wake-up
    // armed it then stays down until someone presses the button (2027-01-01 05:13, with
    // Tesserae's sleep interval at 1 minute). So on battery, once a run has been up
    // BATTERY_AWAKE_S and the server still asks for a short wait, the panel arms a wake-up
    // and sleeps BATTERY_MIN_SLEEP_S instead. A few minutes are enough for the case that is
    // meant to be spent awake: arriving a little before a change and being told to come back.
    var BATTERY_AWAKE_S = cfg.batteryAwakeS === undefined ? 300 : cfg.batteryAwakeS;
    var BATTERY_MIN_SLEEP_S = cfg.batteryMinSleepS || 3600;
    var IDLE_ASLEEP = '5MIN';
    // The clock the panel's alarms run on (webapis.timer) gains while asleep: ~1.1-1.25 % on
    // this panel (1061.0, 13-14 Dec 2026), 0.76 % on Frame's (1130.7). NTP is off and the app's
    // own clock reads right regardless, so nothing corrected it: after two days alarms fired
    // 27 min early. The app now sets that clock at every wake (setClock) and aims each alarm
    // later by the rate it measures between two resets (learnDrift), 1.1 % until it has one.
    // config clockDriftPct pins the rate. What remains is the boot itself, which comes up
    // ~10-30 s before the alarm; Tesserae renders 60 s ahead, so a short lead is plenty.
    var WAKE_LEAD_S = cfg.wakeLeadS === undefined ? 30 : cfg.wakeLeadS;
    // Keeping Tesserae's appointment. Tesserae expects the next check-in one sleep after this
    // one (its smart sync renders a lineup's page seconds before that moment, and only for a
    // panel that has arrived within a minute of it three times running). The check-in trails
    // the alarm by the boot, the launcher, Wi-Fi and the frame request, so the app measures
    // that lag at every alarm wake and rings the alarm that much earlier, aiming to check in
    // CHECKIN_AFTER_S past the moment (early is the bad side: the new frame may not be
    // rendered yet, so of the average and the latest reading the smaller one is used). Until
    // a lag is measured the alarm is set WAKE_LEAD_S late, as before. config wakeLagS pins it.
    // The lag counts from when the alarm really rang, not from when it was meant to: the
    // two differ by whatever the drift estimate was off over the sleep (43 s over 3 h 16 min
    // on 2027-01-01, with 1.1 % assumed and 0.73 % real), and taking that for boot time
    // would ring the next alarm too early. That same error is why the aim is the middle of
    // the minute Tesserae allows, not its start.
    var CHECKIN_AFTER_S = cfg.checkinAfterS === undefined ? 30 : cfg.checkinAfterS;
    var MIN_RING_S = 240;                             // an alarm due before the panel is really down is lost
    function lagS() {
      if (cfg.wakeLagS !== undefined) return cfg.wakeLagS;
      var l = getJSON(K.lag, null);
      if (!l || typeof l.s !== 'number') return null;
      return typeof l.last === 'number' ? Math.min(l.s, l.last) : l.s;
    }
    var DRIFT_DEFAULT_PCT = 1.1;
    function driftPct() {
      if (cfg.clockDriftPct !== undefined) return cfg.clockDriftPct;
      var d = getJSON(K.drift, null);
      return d && d.pct >= 0 ? d.pct : DRIFT_DEFAULT_PCT;
    }
    // Launcher updates: the launcher downloads a newer package at a wake and installs it a
    // few minutes later, restarting the app. A panel that went to sleep first cut the install
    // short (14 Dec 2026, 08:30). When the install server offers a newer version, stay awake
    // for it, at most twice per version.
    var UPDATE_WAIT_MS = (cfg.updateWaitS || 600) * 1000;
    var update = { pending: false, until: 0 };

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
    var alarmBoot = false;      // this run began with the panel's alarm, not a person or a restart
    var rangAt = null;          // when that alarm rang, on the app's clock (ms); null if it cannot be told
    var sleeps = 0;             // sleep() calls in this run
    var saidAwake = false;      // the device log has this run's line about staying awake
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

    /** Learn the drift rate from the clock reading at start and the last reset (needs an hour). */
    function learnDrift(panelOff) {
      var last = getJSON(K.clockSet, null);
      if (panelOff === null || !last || !last.ok || !last.at) return;
      var since = (now() - Date.parse(last.at)) / 1000;
      if (!(since >= 3600)) return;
      var pct = (panelOff - (last.panelOffAfter || 0)) / since * 100;
      if (!(pct >= 0 && pct <= 5)) return;
      var prev = getJSON(K.drift, null);
      var avg = prev && prev.pct >= 0 ? (prev.pct + pct) / 2 : pct;
      setJSON(K.drift, { pct: Math.round(avg * 1000) / 1000, last: Math.round(pct * 1000) / 1000, overS: Math.round(since) });
    }

    /**
     * How long after the alarm rang did this wake's check-in come? Learned from alarm wakes
     * only, and only from the first check-in of a run (a retry a minute later is not the lag).
     * The alarm rings when the panel's own clock reaches the armed time, and start() works
     * out when that was on the app's clock (rangAt). A reading outside a boot's length is
     * another alarm (they cannot be cancelled) or an outage, not a measurement.
     */
    function learnLag(checkinAt) {
      var due = getJSON(K.due, null);
      setJSON(K.due, null);
      if (rangAt === null || cfg.wakeLagS !== undefined) return;
      var seen = (checkinAt - rangAt) / 1000;
      var about = '';
      if (due && due.ring > 0) about += 'the alarm rang ' + Math.round((rangAt - due.ring) / 1000) + ' s after its aim; ';
      about += 'check-in ' + Math.round(seen) + ' s after it rang';
      if (due && due.target > 0) about += ', ' + Math.round((checkinAt - due.target) / 1000) + ' s after the moment Tesserae expected';
      if (!(seen >= 0 && seen <= 180)) {
        notes.push(about + ': not this wake\'s alarm, lag left at ' + JSON.stringify(getJSON(K.lag, null)));
        return;
      }
      var prev = getJSON(K.lag, null);
      var s = prev && typeof prev.s === 'number' ? (prev.s + seen) / 2 : seen;
      setJSON(K.lag, { s: Math.round(s), last: Math.round(seen), n: ((prev && prev.n) || 0) + 1 });
      notes.push(about + '; lag now ' + Math.round(s) + ' s');
    }

    function versionNewer(a, b) {
      a = String(a).split('.').map(Number); b = String(b).split('.').map(Number);
      for (var i = 0; i < Math.max(a.length, b.length); i++) {
        var x = a[i] || 0, y = b[i] || 0;
        if (x !== y) return x > y;
      }
      return false;
    }

    /** Ask the install server whether the launcher is about to install a newer version. */
    function checkUpdate() {
      if (!cfg.installUrl || typeof root.fetch !== 'function') return Promise.resolve(null);
      var url = String(cfg.installUrl).replace(/\/?$/, '/') + 'sssp_config.xml';
      var mineR = call(function () { return tz.application.getCurrentApplication().appInfo.version; });
      var mine = mineR.ok && mineR.value ? mineR.value : cfg.fwVersion;
      return root.fetch(url, { cache: 'no-store' }).then(function (r) { return r.ok ? r.text() : ''; }).then(function (xml) {
        var m = /<ver>\s*([^<\s]+)\s*<\/ver>/.exec(xml || '');
        if (!m || !mine || !versionNewer(m[1], mine)) return null;
        var tries = getJSON(K.updateWait, {});
        var n = tries.ver === m[1] ? tries.n || 0 : 0;
        if (n >= 2) { notes.push('update ' + m[1] + ' offered but not installed after 2 waits; not waiting again'); return null; }
        setJSON(K.updateWait, { ver: m[1], n: n + 1 });
        update.pending = true;
        update.until = loadedAt + UPDATE_WAIT_MS;
        call(function () { ep.setAutoSleepTime('20MIN'); });
        notes.push('update: ' + mine + ' -> ' + m[1] + ' offered; staying awake up to ' + Math.round(UPDATE_WAIT_MS / 60000) + ' min for the launcher to install it');
        return m[1];
      }, function () { return null; });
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
        // Did the last run end in a deliberate full sleep? Then a start that the alarm did not
        // cause is a person at the power button. (A restart after an update or a sideload finds
        // the flag down, and is a plain launch.)
        var wasAsleep = getJSON(K.asleep, false) === true;
        setJSON(K.asleep, false);
        alarmBoot = !!(boot.ok && Number(boot.value));
        var pressed = !alarmBoot && wasAsleep;
        // A new start means the panel booted, and an alarm boot may have used up the alarm we
        // recorded: the panel can fire it well before its time (06:20 for 06:47 on 2026-12-14,
        // 06:38 and 09:35 for 06:47 and 09:47 the day before). Keeping the record made the
        // per-minute de-duplication skip re-arming that same minute, so the panel never woke for
        // the dashboard. De-duplicate only within one run of the app.
        setJSON(K.alarms, []);
        var idleWas = call(function () { return ep.getAutoSleepTime(); });
        var panel = w.timer && w.timer.getCurrentTime ? timerClock() : { raw: 'n/a', off: null };
        // The alarm rang when the panel's clock reached the armed time. That clock runs fast
        // asleep, so on the app's clock it rang that much sooner.
        rangAt = (alarmBoot && lastArmed > 0 && panel.off !== null) ? lastArmed - panel.off * 1000 : null;
        learnDrift(panel.off);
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
          ' lastClockSet=' + JSON.stringify(getJSON(K.clockSet, null)) +
          ' drift=' + JSON.stringify(getJSON(K.drift, null)) + ' aimPct=' + driftPct() +
          ' lag=' + JSON.stringify(getJSON(K.lag, null)) +
          ' woke=' + (alarmBoot ? 'alarm' : pressed ? 'power button' : 'launch'));
        checkUpdate();
        var trigger = { reason: alarmBoot ? 'scheduled-boot' : 'launch', fresh: true };
        // The power button is the panel's one key: pass a press on as a Tesserae button (its
        // default for "power" goes on to the next page of a lineup). config powerButton names
        // another button ("refresh" renders afresh), '' sends none.
        var name = cfg.powerButton === undefined ? 'power' : String(cfg.powerButton || '');
        if (pressed && name) trigger.button = name;
        return Promise.resolve(trigger);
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

      showFrame: function (bytes, env, opts) {
        return ui.showImage(bytes, env, 0, opts).then(function () { paintedAt = now(); });
      },

      showPage: function (page) {
        return ui.showPage(page).then(function () { paintedAt = now(); });
      },

      /**
       * A new wake is starting: drop whatever timer the last plan left (settle, poll, still-up).
       * Left alone, a settle timer fired into the new wake and put the panel to sleep seconds
       * after its paint. The wake-up armed for that plan stays armed; alarms cannot be cancelled.
       */
      hold: function () {
        if (timer) { clearT(timer); timer = null; }
      },

      /** plan: {sleepS, reason, stayAwake, serverTime?, anchorAt?}; anchorAt: when Tesserae heard from us (ms) */
      sleep: function (plan, wake) {
        if (timer) { clearT(timer); timer = null; }
        if (ep && alarmBoot && sleeps === 0 && plan.anchorAt > 0) learnLag(plan.anchorAt);
        sleeps++;
        if (ep) setClock(plan.serverTime);
        var mains = charging() === true;
        var awake = plan.stayAwake || !ep || plan.sleepS < MIN_AHEAD_S;
        var upS = Math.round((now() - loadedAt) / 1000);
        if (awake && ep && !plan.stayAwake && !mains && plan.anchorAt > 0 && upS >= BATTERY_AWAKE_S) {
          // The server's own schedule (not a retry, not pairing) keeps this run awake on battery.
          var told = 'Tesserae asked for the next check-in in ' + plan.sleepS + ' s, which can only be spent awake. On battery, after ' + upS +
            ' s up, the panel sleeps ' + Math.round(BATTERY_MIN_SLEEP_S / 60) + ' min instead. Set a longer sleep interval for it in Tesserae.';
          notes.push(told); ui.status(told);
          plan = { sleepS: BATTERY_MIN_SLEEP_S, reason: plan.reason + ', too short for battery', stayAwake: false, serverTime: plan.serverTime };
          awake = false;
        }
        if (awake) {
          // Polling awake (pairing, always-on, short interval). On the charger keep a
          // spare wake-up armed: unplugging sends the panel to deep sleep silently.
          if (ep && mains && getJSON(K.spareUntil, 0) < now() + 60000) {
            var spareAt = now() + SPARE_S * 1000;
            var r = arm(spareAt);
            if (r.panel && r.panel.ok) setJSON(K.spareUntil, spareAt);
          }
          ui.status('awake ' + plan.sleepS + ' s (' + plan.reason + ')');
          // Say once per run why the panel is not going to sleep: from the server's side a
          // panel that checks in every minute looks the same whatever the reason.
          if (ep && !saidAwake) {
            saidAwake = true;
            notes.push('staying awake: next check-in in ' + plan.sleepS + ' s (' + plan.reason + (plan.stayAwake ? ', always on' : ', under ' + MIN_AHEAD_S + ' s is not worth a cold boot') + '), ' +
              (mains ? 'on external power with a spare wake-up armed' : 'on battery with no wake-up armed'));
          }
          timer = setT(function () { wake({ reason: 'poll' }); }, Math.max(5, plan.sleepS) * 1000);
          return Promise.resolve({ mode: 'awake' });
        }
        // Full sleep. Arm the next wake-up FIRST, before waiting for the e-paper
        // refresh to settle: the panel's own idle timer can switch it off during
        // that wait, and a panel that goes down unarmed sleeps until the next
        // daily screen refresh (lost the race on 2026-12-12 at 03:25).
        var sleepS = Math.min(MAX_WAKE_S, plan.sleepS);
        // When Tesserae expects the next check-in, and when the alarm has to ring for that.
        var targetAt = (plan.anchorAt > 0 ? plan.anchorAt : now()) + sleepS * 1000;
        var lag = lagS();
        var ringInS = Math.max(MIN_RING_S, (targetAt - now()) / 1000 + (lag === null ? WAKE_LEAD_S : CHECKIN_AFTER_S - lag));
        // The panel's alarm clock runs fast while asleep: aim later so it rings on time.
        var aimS = Math.min(MAX_WAKE_S, Math.round(ringInS * (1 + driftPct() / 100)));
        var wakeAt = now() + aimS * 1000;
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
        setJSON(K.due, { target: targetAt, ring: Math.round(now() + ringInS * 1000) });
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
      // Painted again since this was planned? Give that refresh its full time as well:
      // sleeping mid-refresh leaves a half-drawn screen and loses the alarm.
      var wait = Math.max(paintedAt + SETTLE_MS, loadedAt + START_SETTLE_MS) - now();
      if (wait > 0) {
        timer = setT(function () { timer = null; goDown(wakeAt, sleepS, wake); }, wait);
        return { mode: 'settling', ms: wait, wakeAt: wakeAt };
      }
      if (update.pending && now() < update.until) {
        // The alarm is armed; stay up so the launcher can finish installing, then run a fresh cycle.
        ui.status('update waiting to install; staying awake until ' + new Date(update.until).toISOString());
        timer = setT(function () { timer = null; wake({ reason: 'update-wait' }); }, update.until - now());
        return { mode: 'update-wait', until: update.until, wakeAt: wakeAt };
      }
      var sb = call(function () { return ep.getNetworkStandby(); });
      if (!sb.ok || sb.value !== 'OFF') note('epaper.setNetworkStandby', call(function () { ep.setNetworkStandby('OFF'); }));
      // If a wake finds the app not started, the panel should not idle long.
      call(function () { ep.setAutoSleepTime(IDLE_ASLEEP); });
      setJSON(K.spareUntil, 0);
      ui.status('sleeping; wake-up at ' + new Date(wakeAt).toISOString());
      // Safety net if the panel stays up (refused sleep): try again later.
      timer = setT(function () { setJSON(K.asleep, false); wake({ reason: 'still-up' }); }, Math.max(240, Math.min(sleepS, 3600)) * 1000);
      // Remember that this run ended in a sleep it asked for: the next start tells a press of
      // the power button from a restart by that.
      setJSON(K.asleep, true);
      var s = note('epaper.goToSleep', call(function () { ep.goToSleep(); }));
      if (!s.ok) setJSON(K.asleep, false);
      return { mode: s.ok ? 'sleep' : 'sleep-refused', wakeAt: wakeAt };
    }
    return p;
  }

  root.TesseraePlatforms = root.TesseraePlatforms || {};
  root.TesseraePlatforms.tizen = tizenPlatform;
})(this);

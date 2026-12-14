'use strict';
// Exercises app/js/platform/tizen.js against fakes of webapis.epaper / deviced / timer and tizen.alarm.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const vm = require('vm');

function load(opts = {}) {
  const store = opts.store ?? {};
  const clock = { t: opts.t0 ?? Date.UTC(2026, 11, 11, 9, 0, 0) };
  const timers = [];
  const calls = [];
  let idle = '5MIN';
  let panelAhead = opts.panelAhead ?? 0;   // seconds the panel's own clock reads ahead
  const deny = (name) => { if ((opts.deny || []).includes(name)) { const e = new Error('no privilege'); e.name = 'SecurityError'; throw e; } };
  const epaper = {
    getVersion: () => '1.0',
    isScheduledPlayBootReason: () => opts.boot ?? 0,
    setScheduleWakeupTime: (t) => { deny('set'); calls.push(['set', t]); return calls.length; },
    getNetworkStandby: () => opts.standby ?? 'ON',
    setNetworkStandby: (v) => calls.push(['standby', v]),
    setScreenRefreshTime: (v) => calls.push(['refreshTime', v]),
    setAutoSleepTime: (v) => { calls.push(['autoSleep', v]); idle = v; },
    getAutoSleepTime: () => idle,
    goToSleep: () => { deny('sleep'); calls.push(['sleep']); }
  };
  const ctx = {
    console, JSON, Math, Promise, Number, String,
    fetch: opts.fetch,
    Date: class extends Date { constructor(...a) { a.length ? super(...a) : super(clock.t); } static now() { return clock.t; } },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: () => {},
    document: { addEventListener() {}, hidden: false },
    navigator: { getBattery: async () => ({ level: 0.42, charging: opts.navCharging ?? false }) },
    localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); } },
    webapis: {
      epaper: opts.noEpaper ? undefined : epaper,
      network: { getMac: () => 'aa-bb-cc-dd-ee-ff', getIp: () => '192.168.3.40', getWiFiSignalStrengthLevel: () => 4 },
      productinfo: { getRealModel: () => 'LH32EMDIBGBXEN', getFirmware: () => 'S-RSEDWWC-1130.7' },
      deviced: opts.noDeviced ? undefined : { getBatteryCapacity: () => 75, getBatteryPowerSource: () => opts.source ?? 'NO_CHARGER' },
      timer: {
        setCurrentTime: (f) => { calls.push(['clock', f]); panelAhead = 0; },
        getCurrentTime: () => { const d = new Date(clock.t + panelAhead * 1000); return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), hour: d.getHours(), minute: d.getMinutes(), second: d.getSeconds() }; },
        getNTP: () => 'ON'
      }
    },
    tizen: {
      application: { getCurrentApplication: () => ({ appInfo: { id: 'TessEM32dx.Tesserae' } }) },
      alarm: { removeAll: () => calls.push(['tzRemoveAll']), add: (a, id) => calls.push(['tzAlarm', a.date.getTime(), id]) },
      AlarmAbsolute: function (d) { this.date = d; }
    }
  };
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(__dirname + '/../app/js/platform/tizen.js', 'utf8'), ctx);
  const statuses = [];
  const ui = { status: (m) => statuses.push(m), showImage: async () => {}, showPage: async () => {} };
  const p = ctx.TesseraePlatforms.tizen(ui, { _now: () => clock.t, _setTimeout: ctx.setTimeout, _clearTimeout: () => {}, clockDriftPct: opts.learn ? undefined : (opts.drift ?? 0), wakeLeadS: opts.lead ?? 0, ...(opts.cfg || {}) });
  return { p, calls, timers, clock, statuses, store };
}
const names = (calls) => calls.map((c) => c[0]);

test('identity and telemetry use webapis.network / deviced', async () => {
  const { p } = load({ source: 'AC' });
  assert.equal((await p.identity()).mac, 'AA:BB:CC:DD:EE:FF');
  const t = await p.telemetry();
  assert.equal(t.battery_pct, 75); assert.equal(t.charging, true); assert.equal(t.ip, '192.168.3.40');
});

test('without webapis.deviced (firmware 1061.0) battery comes from navigator.getBattery', async () => {
  const { p } = load({ noDeviced: true, navCharging: true });
  const t = await p.telemetry();
  assert.equal(t.battery_pct, 42); assert.equal(t.charging, true);
  assert.equal(await p.onExternalPower(), true);
});

test('arms the wake-up at once, then sleeps only 150 s after page load', async () => {
  const { p, calls, timers, clock } = load();
  const t0 = clock.t;
  const r = await p.sleep({ sleepS: 900, reason: 'refresh', stayAwake: false }, () => {});
  assert.equal(r.mode, 'settling'); assert.equal(r.ms, 150000);
  // Armed before the settle wait: the panel's idle timer may switch it off meanwhile.
  assert.deepEqual(names(calls), ['set', 'tzRemoveAll', 'tzAlarm', 'refreshTime']);
  const set = calls[0][1];
  const at = new Date(set.year, set.month - 1, set.day, set.hour, set.minute, set.second).getTime();
  assert.equal(at, t0 + 900 * 1000);
  assert.equal(r.wakeAt, at);
  assert.equal(calls[2][1], at + 30000);   // Tizen launch alarm 30 s later
  assert.equal(JSON.stringify(calls[3]), JSON.stringify(['refreshTime', { hour: new Date(at).getHours(), minute: new Date(at).getMinutes() }]));
  clock.t += 150000;
  await timers[0].fn();
  assert.deepEqual(names(calls).slice(4), ['standby', 'autoSleep', 'sleep']);
  assert.deepEqual(calls[4], ['standby', 'OFF']);
  assert.deepEqual(calls[5], ['autoSleep', '5MIN']);
  assert.equal(names(calls).filter((n) => n === 'set').length, 1); // no second alarm after settling
});

test('start raises the idle timer and reports the wake-up armed before the last sleep', async () => {
  const first = load();
  first.clock.t += 200000;
  const r = await first.p.sleep({ sleepS: 900, reason: 'r', stayAwake: false }, () => {});
  const { p, calls } = load({ store: first.store });   // the next boot: same localStorage
  await p.start(() => {});
  assert.deepEqual(calls[0], ['autoSleep', '10MIN']);
  assert.match(p.notes[0], /autoSleep="5MIN" .*lastArmed=(\S+) idleNow="10MIN"/);
  assert.equal(p.notes[0].match(/lastArmed=(\S+)/)[1], new Date(r.wakeAt).toISOString());
});

test('waits 60 s after a paint', async () => {
  const { p, clock } = load();
  clock.t += 200000;
  await p.showFrame(new Uint8Array(1), { render_id: 'r' });
  const r = await p.sleep({ sleepS: 900, reason: 'refresh', stayAwake: false }, () => {});
  assert.equal(r.mode, 'settling'); assert.equal(r.ms, 60000);
});

test('short intervals and stayAwake poll awake instead of sleeping', async () => {
  const { p, calls } = load();
  assert.equal((await p.sleep({ sleepS: 120, reason: 'refresh', stayAwake: false }, () => {})).mode, 'awake');
  assert.equal((await p.sleep({ sleepS: 30, reason: 'pairing', stayAwake: true }, () => {})).mode, 'awake');
  assert.equal(calls.length, 0);
});

test('on the charger an awake poll keeps one spare wake-up armed', async () => {
  const { p, calls } = load({ source: 'AC' });
  await p.sleep({ sleepS: 30, reason: 'pairing', stayAwake: true }, () => {});
  await p.sleep({ sleepS: 30, reason: 'pairing', stayAwake: true }, () => {});
  assert.equal(names(calls).filter((n) => n === 'set').length, 1);
});

test('does not re-arm the same wake-up minute twice (alarms cannot be cancelled)', async () => {
  const { p, calls, clock } = load();
  clock.t += 200000;
  await p.sleep({ sleepS: 900, reason: 'a', stayAwake: false }, () => {});
  await p.sleep({ sleepS: 900, reason: 'b', stayAwake: false }, () => {});
  assert.equal(names(calls).filter((n) => n === 'set').length, 1);
});

test('re-arms the same minute after a new start: an early alarm boot used it up (2026-12-14)', async () => {
  // 19:19 the app arms 06:47; at 06:20 the panel boots early on that alarm; Tesserae still
  // says 06:46, so the app must set 06:47 again, not skip it as "already set".
  const store = {};
  const first = load({ store });
  first.clock.t += 200000;
  await first.p.sleep({ sleepS: 900, reason: 'evening', stayAwake: false }, () => {});
  assert.equal(names(first.calls).filter((n) => n === 'set').length, 1);
  const second = load({ store });
  second.clock.t = first.clock.t;
  await second.p.start(() => {});
  await second.p.sleep({ sleepS: 900, reason: 'early boot', stayAwake: false }, () => {});
  assert.equal(names(second.calls).filter((n) => n === 'set').length, 1);
});

test('sets the panel clock once every run even when the app clock is right, and reports it next start', async () => {
  const { p, calls, clock, store } = load({ panelAhead: 1620 });
  clock.t += 200000;
  await p.sleep({ sleepS: 900, reason: 'a', stayAwake: true, serverTime: clock.t / 1000 }, () => {});
  await p.sleep({ sleepS: 900, reason: 'b', stayAwake: true, serverTime: clock.t / 1000 }, () => {});
  assert.equal(names(calls).filter((n) => n === 'clock').length, 1);
  const rec = JSON.parse(store['tesserae.em32dx.clockSet']);
  assert.equal(rec.panelOffBefore, 1620); assert.equal(rec.panelOffAfter, 0); assert.equal(rec.ok, true);
  const next = load({ store, boot: 1, panelAhead: 30 });
  next.clock.t = clock.t;
  await next.p.start(() => {});
  assert.match(next.p.notes[0], /panelAhead=30s ntp="ON" .*lastClockSet=\{.*"panelOffBefore":1620/);
});

test('an alarm boot reports how early it came', async () => {
  const first = load();
  first.clock.t += 200000;
  const r = await first.p.sleep({ sleepS: 3600, reason: 'r', stayAwake: false }, () => {});
  const next = load({ store: first.store, boot: 1 });
  next.clock.t = r.wakeAt - 27 * 60000;
  await next.p.start(() => {});
  assert.match(next.p.notes[0], /earlyBy=1620s/);
});

const setAt = (calls) => { const s = calls.find((c) => c[0] === 'set')[1]; return new Date(s.year, s.month - 1, s.day, s.hour, s.minute, s.second).getTime(); };

test('aims 1.1 % late until it has measured the drift', async () => {
  const { p, calls, clock } = load({ learn: true });
  clock.t += 200000;
  await p.sleep({ sleepS: 72000, reason: 'r', stayAwake: false }, () => {});
  assert.equal((setAt(calls) - clock.t) / 1000, Math.round(72000 * 1.011));
});

test('learns the drift rate from how far the panel clock ran ahead since the last reset', async () => {
  const first = load({ learn: true });
  first.clock.t += 200000;
  await first.p.sleep({ sleepS: 900, reason: 'r', stayAwake: true, serverTime: first.clock.t / 1000 }, () => {});
  // 20 h later the panel clock reads 1.25 % ahead
  const next = load({ learn: true, store: first.store, panelAhead: 900 });
  next.clock.t = first.clock.t + 72000 * 1000;
  await next.p.start(() => {});
  assert.match(next.p.notes[0], /drift=\{"pct":1\.25,"last":1\.25,"overS":72000\} aimPct=1\.25/);
  await next.p.sleep({ sleepS: 36000, reason: 'r', stayAwake: false }, () => {});
  assert.equal((setAt(next.calls) - next.clock.t) / 1000, Math.round(36000 * 1.0125));
});

test('stays awake while the launcher installs a newer version, at most twice per version', async () => {
  const fetch = async () => ({ ok: true, text: async () => '<widget><ver>0.1.8</ver><size>1</size></widget>' });
  const store = {};
  for (const round of [1, 2, 3]) {
    const { p, calls, timers, clock } = load({ store, fetch, cfg: { installUrl: 'http://x/install', fwVersion: '0.1.7' } });
    await p.start(() => {});
    await new Promise((r) => setImmediate(r));
    const r = await p.sleep({ sleepS: 900, reason: 'r', stayAwake: false }, () => {});
    clock.t += r.ms;
    timers[timers.length - 1].fn();
    if (round < 3) {
      assert.ok(!names(calls).includes('sleep'), 'round ' + round + ' must not sleep');
      assert.ok(calls.some((c) => c[0] === 'autoSleep' && c[1] === '20MIN'));
      assert.equal(timers[timers.length - 1].ms, 600000 - r.ms);   // until 10 min after load, then a fresh cycle
    } else {
      assert.ok(names(calls).includes('sleep'), 'the third offer of the same version is not waited for');
    }
  }
});

test('does not wait when the install server has nothing newer', async () => {
  const fetch = async () => ({ ok: true, text: async () => '<widget><ver>0.1.7</ver></widget>' });
  const { p, calls, timers, clock } = load({ fetch, cfg: { installUrl: 'http://x/install', fwVersion: '0.1.7' } });
  await p.start(() => {});
  await new Promise((r) => setImmediate(r));
  const r = await p.sleep({ sleepS: 900, reason: 'r', stayAwake: false }, () => {});
  clock.t += r.ms;
  timers[timers.length - 1].fn();
  assert.ok(names(calls).includes('sleep'));
});

test('sets the panel clock from server_time when it is off', async () => {
  const { p, calls, clock } = load();
  clock.t += 200000;
  await p.sleep({ sleepS: 900, reason: 'r', stayAwake: false, serverTime: clock.t / 1000 + 3600 }, () => {});
  assert.equal(calls[0][0], 'clock');
});

test('drift compensation aims the alarm later', async () => {
  const { p, calls, clock } = load({ drift: 0.76 });
  clock.t += 200000;
  await p.sleep({ sleepS: 36000, reason: 'r', stayAwake: false }, () => {});
  const s = calls.find((c) => c[0] === 'set')[1];
  const at = new Date(s.year, s.month - 1, s.day, s.hour, s.minute, s.second).getTime();
  assert.equal((at - clock.t) / 1000, Math.round(36000 * 1.0076));
});

test('without Partner privilege it stays awake on a JS timer and says why', async () => {
  const { p, statuses, clock } = load({ deny: ['set'] });
  clock.t += 200000;
  const r = await p.sleep({ sleepS: 900, reason: 'r', stayAwake: false }, () => {});
  assert.equal(r.mode, 'awake-fallback');
  assert.ok(statuses.some((s) => /setScheduleWakeupTime failed: SecurityError/.test(s)));
});

test('aims the panel alarm later by the boot lead, so the app checks in on time', async () => {
  const { p, calls, clock } = load({ lead: 90 });
  clock.t += 200000;
  const r = await p.sleep({ sleepS: 900, reason: 'r', stayAwake: false }, () => {});
  const s = calls.find((c) => c[0] === 'set')[1];
  const at = new Date(s.year, s.month - 1, s.day, s.hour, s.minute, s.second).getTime();
  assert.equal(at - clock.t, (900 + 90) * 1000);
  assert.equal(r.wakeAt, at);
});

test('caps a wake-up at one week', async () => {
  const { p, calls, clock } = load();
  clock.t += 200000;
  await p.sleep({ sleepS: 30 * 86400, reason: 'r', stayAwake: false }, () => {});
  const s = calls.find((c) => c[0] === 'set')[1];
  const at = new Date(s.year, s.month - 1, s.day, s.hour, s.minute, s.second).getTime();
  assert.ok(at - clock.t <= 604800 * 1000);
});

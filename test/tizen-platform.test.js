'use strict';
// Exercises app/js/platform/tizen.js against fakes of webapis.epaper / deviced / timer and tizen.alarm.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const vm = require('vm');

function load(opts = {}) {
  const store = {};
  const clock = { t: opts.t0 ?? Date.UTC(2026, 11, 11, 9, 0, 0) };
  const timers = [];
  const calls = [];
  const deny = (name) => { if ((opts.deny || []).includes(name)) { const e = new Error('no privilege'); e.name = 'SecurityError'; throw e; } };
  const epaper = {
    getVersion: () => '1.0',
    isScheduledPlayBootReason: () => opts.boot ?? 0,
    setScheduleWakeupTime: (t) => { deny('set'); calls.push(['set', t]); return calls.length; },
    getNetworkStandby: () => opts.standby ?? 'ON',
    setNetworkStandby: (v) => calls.push(['standby', v]),
    setScreenRefreshTime: (v) => calls.push(['refreshTime', v]),
    setAutoSleepTime: (v) => calls.push(['autoSleep', v]),
    goToSleep: () => { deny('sleep'); calls.push(['sleep']); }
  };
  const ctx = {
    console, JSON, Math, Promise, Number, String,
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
      timer: { setCurrentTime: (f) => calls.push(['clock', f]) }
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
  const p = ctx.TesseraePlatforms.tizen(ui, { _now: () => clock.t, _setTimeout: ctx.setTimeout, _clearTimeout: () => {}, clockDriftPct: opts.drift ?? 0 });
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

test('does not sleep until 150 s after page load, then arms both alarms and sleeps', async () => {
  const { p, calls, timers, clock } = load();
  const r = await p.sleep({ sleepS: 900, reason: 'refresh', stayAwake: false }, () => {});
  assert.equal(r.mode, 'settling'); assert.equal(r.ms, 150000);
  assert.equal(calls.length, 0);
  clock.t += 150000;
  await timers[0].fn();
  assert.deepEqual(names(calls), ['set', 'tzRemoveAll', 'tzAlarm', 'refreshTime', 'standby', 'autoSleep', 'sleep']);
  const set = calls[0][1];
  const at = new Date(set.year, set.month - 1, set.day, set.hour, set.minute, set.second).getTime();
  assert.equal(at, clock.t + 750 * 1000); // 900 s minus the 150 s spent settling
  assert.equal(calls[2][1], at + 30000);   // Tizen launch alarm 30 s later
  assert.deepEqual(calls[4], ['standby', 'OFF']);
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

test('caps a wake-up at one week', async () => {
  const { p, calls, clock } = load();
  clock.t += 200000;
  await p.sleep({ sleepS: 30 * 86400, reason: 'r', stayAwake: false }, () => {});
  const s = calls.find((c) => c[0] === 'set')[1];
  const at = new Date(s.year, s.month - 1, s.day, s.hour, s.minute, s.second).getTime();
  assert.ok(at - clock.t <= 604800 * 1000);
});

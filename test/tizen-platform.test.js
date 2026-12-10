'use strict';
// Exercises app/js/platform/tizen.js against a fake webapis.epaper (no emulator exists for E-Paper).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const vm = require('vm');

function load(epaper, extra = {}) {
  const store = {};
  const ctx = {
    console, Date, JSON, Math, Promise, setTimeout: () => 1, clearTimeout: () => {},
    document: { addEventListener() {}, hidden: false },
    localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = String(v); } },
    webapis: Object.assign({ epaper, network: { getMac: () => 'aa-bb-cc-dd-ee-ff', getIp: () => '192.168.3.40', getWiFiSignalStrengthLevel: () => 4 }, productinfo: { getRealModel: () => 'LH32EMDIBGBXEN', getFirmware: () => 'S-RSEDWWC-1130.7' } }, extra)
  };
  ctx.self = ctx;
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(__dirname + '/../app/js/platform/tizen.js', 'utf8'), ctx);
  const statuses = [];
  const ui = { status: (m) => statuses.push(m), showImage: async () => {}, showPage: async () => {} };
  return { p: ctx.TesseraePlatforms.tizen(ui, { wakeLeadS: 20 }), store, statuses, ctx };
}

function fakeEpaper(opts = {}) {
  const calls = [];
  let nextId = 1;
  const deny = (name) => { if (opts.deny) { const e = new Error('privilege'); e.name = 'SecurityError'; throw e; } };
  return {
    calls,
    getVersion: () => '1.0',
    isScheduledPlayBootReason: () => !!opts.scheduled,
    setScheduleWakeupTime: (t) => { deny(); calls.push(['set', t]); return nextId++; },
    cancelScheduleWakeupTime: (id) => calls.push(['cancel', id]),
    goToSleep: () => { deny(); calls.push(['sleep']); },
    screenRefreshNow: () => calls.push(['refresh'])
  };
}

test('identity normalises the MAC and reads the model', async () => {
  const { p } = load(fakeEpaper());
  const id = await p.identity();
  assert.equal(id.mac, 'AA:BB:CC:DD:EE:FF');
  assert.equal(id.model, 'LH32EMDIBGBXEN');
});

test('scheduled boot is reported as the wake reason', async () => {
  const { p } = load(fakeEpaper({ scheduled: true }));
  assert.equal((await p.start(() => {})).reason, 'scheduled-boot');
});

test('sleep schedules a wake-up minus the lead, cancels the old one, then sleeps', async () => {
  const ep = fakeEpaper();
  const { p } = load(ep);
  const before = Date.now();
  await p.sleep({ sleepS: 900, reason: 'refresh', stayAwake: false }, () => {});
  await p.sleep({ sleepS: 900, reason: 'refresh', stayAwake: false }, () => {});
  const sets = ep.calls.filter((c) => c[0] === 'set');
  assert.equal(sets.length, 2);
  const t = sets[0][1];
  const at = new Date(t.year, t.month - 1, t.day, t.hour, t.minute, t.second).getTime();
  assert.ok(Math.abs(at - (before + 880 * 1000)) < 3000, 'wake 880 s out');
  assert.deepEqual(ep.calls.filter((c) => c[0] !== 'set').map((c) => c.join(':')), ['sleep', 'cancel:1', 'sleep']);
});

test('stayAwake never calls goToSleep', async () => {
  const ep = fakeEpaper();
  const { p } = load(ep);
  await p.sleep({ sleepS: 30, reason: 'pairing', stayAwake: true }, () => {});
  assert.equal(ep.calls.length, 0);
});

test('without Partner privilege it degrades to the JS timer and says so', async () => {
  const ep = fakeEpaper({ deny: true });
  const { p, statuses } = load(ep);
  await p.sleep({ sleepS: 900, reason: 'refresh', stayAwake: false }, () => {});
  assert.ok(statuses.some((s) => /setScheduleWakeupTime failed: SecurityError/.test(s)));
  assert.ok(statuses.some((s) => /staying on JS timer/.test(s)));
});

test('caps the wake at one week', async () => {
  const ep = fakeEpaper();
  const { p } = load(ep);
  const before = Date.now();
  await p.sleep({ sleepS: 30 * 86400, reason: 'refresh', stayAwake: false }, () => {});
  const t = ep.calls[0][1];
  const at = new Date(t.year, t.month - 1, t.day, t.hour, t.minute, t.second).getTime();
  assert.ok(at - before <= 604800 * 1000 + 2000);
});

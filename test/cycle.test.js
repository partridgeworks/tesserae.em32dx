'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const TC = require('../app/js/tesserae-client.js');
const Cycle = require('../app/js/cycle.js');

// Minimal fake Tesserae server behind a fake fetch.
function fakeServer(opts = {}) {
  const s = { registered: false, kindKnown: opts.kindKnown !== false, frame: opts.frame || 200, calls: [], token: 'tok123', nextPoll: 600 };
  s.fetch = async (url, init) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    s.calls.push({ method: init.method, path: u.pathname, headers: init.headers, body, search: u.search });
    const json = (status, obj, headers = {}) => new Response(obj === null ? null : JSON.stringify(obj), { status, headers });
    if (u.pathname === '/api/v1/device/register') {
      if (!s.kindKnown && body.kind === 'samsung_em32dx') return json(400, { error: "unknown device kind 'samsung_em32dx'" });
      if (init.headers['X-Pairing-Code'] === '123456') { s.registered = true; return json(200, { device_token: s.token, device_id: body.device_id }); }
      return json(403, { error: 'invalid or expired pairing code' });
    }
    if (u.pathname === '/api/v1/device/discover') {
      s.lastKind = body.kind;
      return s.registered ? json(200, { registered: true, device_token: s.token, device_id: body.device_id }) : json(200, { registered: false, retry_after_s: 30 });
    }
    if (u.pathname === '/renders/r1.png') return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { 'Content-Length': '4' } });
    if (init.headers.Authorization !== 'Bearer ' + s.token) return json(401, { error: 'bad token' });
    if (u.pathname.endsWith('/frame')) {
      if (s.frame === 200 && init.headers['If-None-Match'] === '"r1"') return new Response(null, { status: 304 });
      if (s.frame === 204) return new Response(null, { status: 204 });
      return json(200, { url: '/renders/r1.png', format: 'png', render_id: 'r1', panel_w: 1440, panel_h: 2560 }, { ETag: '"r1"' });
    }
    if (u.pathname.endsWith('/status')) return json(200, { next_poll_s: s.nextPoll, server_time: 1000, config: { sleep_interval_s: 900 } });
    if (u.pathname.endsWith('/log')) return json(200, { ok: true });
    return json(404, { error: 'nope' });
  };
  return s;
}

function fakePlatform() {
  const p = { painted: [], pages: [], mains: false };
  p.identity = async () => ({ mac: 'AA:BB:CC:11:22:33', model: 'EM32DX' });
  p.telemetry = async () => ({ battery_pct: 80, charging: false });
  p.showFrame = async (bytes, env) => { p.painted.push(env.render_id); };
  p.showPage = async (page) => { p.pages.push(page.kind); };
  p.onExternalPower = async () => p.mains;
  return p;
}

function memStore(init) { let v = init || {}; return { get: () => v, set: (o) => { v = o; } }; }

function make(server, store, extra = {}) {
  const platform = fakePlatform();
  const cycle = new Cycle({ client: new TC.Client({ fetch: server.fetch }), store, platform, ...extra });
  return { cycle, platform };
}

test('default device id is derived from the MAC and valid', () => {
  assert.equal(Cycle.defaultDeviceId('em32dx', 'AA:BB:CC:11:22:33'), 'em32dx_112233');
  assert.match(Cycle.defaultDeviceId('em32dx', ''), TC.DEVICE_ID_RE);
});

test('unconfigured device shows setup and stays awake', async () => {
  const { cycle, platform } = make(fakeServer(), memStore());
  const plan = await cycle.runWake();
  assert.equal(plan.reason, 'unconfigured');
  assert.deepEqual(platform.pages, ['setup']);
});

test('pairing: shows the register page once, polls awake, then sleeps on battery', async () => {
  let now = 0;
  const store = memStore({ serverUrl: 'http://srv:8765' });
  const { cycle, platform } = make(fakeServer(), store, { now: () => now });
  let plan = await cycle.runWake();
  assert.equal(plan.reason, 'pairing'); assert.equal(plan.sleepS, 30); assert.ok(plan.stayAwake);
  await cycle.runWake();
  assert.deepEqual(platform.pages, ['pairing']);
  now = 11 * 60 * 1000;
  plan = await cycle.runWake();
  assert.equal(plan.stayAwake, false); assert.equal(plan.sleepS, 300);
});

test('register click -> token, immediate first frame, then 304 on the next wake', async () => {
  const server = fakeServer();
  const store = memStore({ serverUrl: 'http://srv:8765' });
  const { cycle, platform } = make(server, store);
  await cycle.runWake();
  server.registered = true;
  let plan = await cycle.runWake();
  assert.equal(store.get().token, 'tok123');
  assert.deepEqual(platform.painted, ['r1']);
  assert.equal(plan.sleepS, 600);
  plan = await cycle.runWake();
  assert.equal(plan.reason, 'refresh (304)');
  assert.deepEqual(platform.painted, ['r1']);
  // frame download never carries the token
  const dl = server.calls.find((c) => c.path === '/renders/r1.png');
  assert.equal(dl.headers.Authorization, undefined);
});

test('falls back to the stock kind when the catalog entry is missing, heals later', async () => {
  const server = fakeServer({ kindKnown: false });
  server.registered = true;
  const store = memStore({ serverUrl: 'http://srv:8765' });
  const { cycle } = make(server, store);
  await cycle.runWake();
  assert.equal(store.get().pairedKind, 'circuitpython_generic');
  assert.equal(store.get().kindFallback, true);
  server.kindKnown = true;
  await cycle.runWake();
  assert.equal(store.get().pairedKind, 'samsung_em32dx');
  assert.equal(server.lastKind, 'samsung_em32dx');
});

test('204 draws the waiting page once', async () => {
  const server = fakeServer({ frame: 204 }); server.registered = true;
  const store = memStore({ serverUrl: 'http://srv:8765', token: 'tok123', deviceId: 'em32dx_112233' });
  const { cycle, platform } = make(server, store);
  await cycle.runWake(); await cycle.runWake();
  assert.deepEqual(platform.pages, ['noframe']);
});

test('401 wipes the token and goes back to pairing', async () => {
  const server = fakeServer(); server.token = 'other';
  const store = memStore({ serverUrl: 'http://srv:8765', token: 'stale', deviceId: 'em32dx_112233', etag: 'r1', screen: 'frame' });
  const { cycle } = make(server, store);
  const plan = await cycle.runWake();
  assert.equal(plan.reason, 're-pair'); assert.equal(store.get().token, '');
});

test('network failure backs off and never paints an error over a good frame', async () => {
  const store = memStore({ serverUrl: 'http://srv:8765', token: 't', deviceId: 'x1', screen: 'frame' });
  const platform = fakePlatform();
  const cycle = new Cycle({ client: new TC.Client({ fetch: async () => { throw new TypeError('Failed to fetch'); } }), store, platform });
  const sleeps = [];
  for (let i = 0; i < 6; i++) sleeps.push((await cycle.runWake()).sleepS);
  assert.deepEqual(sleeps, [60, 120, 300, 900, 1800, 1800]);
  assert.deepEqual(platform.pages, []);
});

test('plannedSleep prefers wake_at on the server clock and clamps', () => {
  const c = new Cycle({ client: {}, store: memStore(), platform: {} });
  assert.equal(c.plannedSleep({ wake_at: 4600, server_time: 1000, next_poll_s: 60 }), 3600);
  assert.equal(c.plannedSleep({ next_poll_s: 5 }), 60);
  assert.equal(c.plannedSleep({ next_poll_s: 99999999 }), 7 * 24 * 3600);
  assert.equal(c.plannedSleep({}), 900);
});

test('refresh button sends the event and drops the ETag', async () => {
  const server = fakeServer(); server.registered = true;
  const store = memStore({ serverUrl: 'http://srv:8765', token: 'tok123', deviceId: 'd1', etag: 'r1', screen: 'frame' });
  const { cycle, platform } = make(server, store);
  await cycle.runWake({ reason: 'button', button: 'refresh' });
  const f = server.calls.find((c) => c.path.endsWith('/frame'));
  assert.equal(f.search, '?button=refresh&button_event_id=1');
  assert.equal(f.headers['If-None-Match'], undefined);
  assert.deepEqual(platform.painted, ['r1']);
});

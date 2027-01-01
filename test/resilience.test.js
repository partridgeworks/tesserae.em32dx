'use strict';
// What a wake does when things go wrong, and what it tells Tesserae: the frame kept on the
// panel, time limits, a heartbeat that fails, the fields of the heartbeat, the power button.
const test = require('node:test');
const assert = require('node:assert/strict');
const TC = require('../app/js/tesserae-client.js');
const Cycle = require('../app/js/cycle.js');

const PNG = new Uint8Array([137, 80, 78, 71]);

// A Tesserae that serves render `s.render` and can be told to fail in one place.
function fakeServer() {
  const s = { render: 'r1', down: false, statusCode: 200, frameCode: 0, calls: [], token: 'tok123' };
  s.fetch = async (url, init) => {
    if (s.down) throw new TypeError('Failed to fetch');
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    s.calls.push({ method: init.method, path: u.pathname, headers: init.headers, body, search: u.search });
    const json = (status, obj, headers = {}) => new Response(obj === null ? null : JSON.stringify(obj), { status, headers });
    if (u.pathname.startsWith('/renders/')) return new Response(PNG, { status: 200, headers: { 'Content-Length': '4' } });
    if (init.headers.Authorization !== 'Bearer ' + s.token) return json(401, { status: 401, error: 'invalid bearer token' });
    if (u.pathname.endsWith('/frame')) {
      if (s.frameCode) return json(s.frameCode, { error: 'forced' });
      if (init.headers['If-None-Match'] === '"' + s.render + '"') return new Response(null, { status: 304 });
      return json(200, { url: '/renders/' + s.render + '.png', format: 'png', render_id: s.render }, { ETag: '"' + s.render + '"' });
    }
    if (u.pathname.endsWith('/status')) {
      if (s.statusCode !== 200) return json(s.statusCode, { error: 'internal error' });
      return json(200, { next_poll_s: 3600, server_time: 1000, tz_offset_seconds: -18000, config: {} });
    }
    if (u.pathname.endsWith('/log')) return json(200, { status: 200 });
    return json(404, { error: 'nope' });
  };
  s.paths = () => s.calls.map((c) => c.path.replace(/^\/api\/v1\/device\/[^/]+/, ''));
  return s;
}

function fakePlatform() {
  const p = { painted: [], pages: [], mains: false, firmware: 'S-RSEDWWC-1061.0', tele: { battery_pct: 80, charging: false, rssi: -60, ip: '192.168.3.40' } };
  p.identity = async () => ({ mac: 'AA:BB:CC:11:22:33', model: 'EM32DX', firmware: p.firmware });
  p.telemetry = async () => p.tele;
  p.showFrame = async (bytes, env, opts) => { p.painted.push(env.render_id + (opts && opts.stale ? ' STALE: ' + opts.stale : '')); };
  p.showPage = async (page) => { p.pages.push(page.kind); };
  p.onExternalPower = async () => p.mains;
  return p;
}

function memStore(init) { let v = init || {}; return { get: () => v, set: (o) => { v = o; } }; }

function memCache() {
  let kept = null;
  const c = { puts: 0, ok: true };
  c.put = async (meta, bytes) => { c.puts++; if (!c.ok) return false; kept = { meta, bytes }; return true; };
  c.get = async () => kept;
  c.clear = async () => { kept = null; return true; };
  c.peek = () => kept;
  c.lose = () => { kept = null; };
  return c;
}

const PAIRED = { serverUrl: 'http://srv:8765', token: 'tok123', deviceId: 'em32dx_112233' };
// What main.js does at every start: the launcher has drawn over the glass.
const coldBoot = (store) => store.set({ ...store.get(), screen: '' });

function make(server, store, extra = {}) {
  const platform = extra.platform || fakePlatform();
  const cycle = new Cycle({ client: new TC.Client({ fetch: server.fetch, timeoutMs: extra.timeoutMs }), store, platform, ...extra });
  return { cycle, platform };
}

// ---- the frame kept on the panel ---------------------------------------------------------

test('after a cold boot an unchanged dashboard is repainted from the kept frame, not downloaded again', async () => {
  const server = fakeServer(), store = memStore({ ...PAIRED }), cache = memCache();
  const { cycle, platform } = make(server, store, { cache });
  assert.equal((await cycle.runWake()).reason, 'refresh (200)');
  assert.equal(cache.peek().meta.etag, 'r1'); assert.equal(store.get().cachedEtag, 'r1');
  coldBoot(store);
  server.calls.length = 0;
  assert.equal((await cycle.runWake({ reason: 'scheduled-boot', fresh: true })).reason, 'refresh (304)');
  assert.deepEqual(server.paths(), ['/frame', '/status']);                      // no download
  assert.equal(server.calls[0].headers['If-None-Match'], '"r1"');
  assert.deepEqual(platform.painted, ['r1', 'r1']);                            // and the glass is not left blank
  assert.equal(store.get().screen, 'frame');
  // a later poll in the same run: it is on the glass, nothing is drawn
  await cycle.runWake({ reason: 'poll' });
  assert.equal(platform.painted.length, 2);
});

test('a new dashboard after a cold boot is downloaded, painted and replaces the kept one', async () => {
  const server = fakeServer(), store = memStore({ ...PAIRED }), cache = memCache();
  const { cycle, platform } = make(server, store, { cache });
  await cycle.runWake();
  coldBoot(store); server.render = 'r2';
  assert.equal((await cycle.runWake()).reason, 'refresh (200)');
  assert.deepEqual(platform.painted, ['r1', 'r2']);
  assert.equal(cache.peek().meta.etag, 'r2'); assert.equal(store.get().cachedEtag, 'r2');
});

test('without a kept frame a cold boot asks without the ETag, as before', async () => {
  const server = fakeServer(), store = memStore({ ...PAIRED });
  const { cycle, platform } = make(server, store);   // no cache at all (no IndexedDB)
  await cycle.runWake(); coldBoot(store); server.calls.length = 0;
  assert.equal((await cycle.runWake()).reason, 'refresh (200)');
  assert.equal(server.calls[0].headers['If-None-Match'], undefined);
  assert.deepEqual(platform.painted, ['r1', 'r1']);
});

test('a kept frame that has gone missing costs one more request, never a blank glass', async () => {
  const server = fakeServer(), store = memStore({ ...PAIRED }), cache = memCache();
  const { cycle, platform } = make(server, store, { cache });
  await cycle.runWake(); coldBoot(store);
  cache.lose();                                                               // storage was cleared under us
  server.calls.length = 0;
  const plan = await cycle.runWake();
  assert.equal(plan.reason, 'refresh (304)');
  assert.deepEqual(server.paths(), ['/frame', '/status', '/frame', '/renders/r1.png']);
  assert.equal(server.calls[2].headers['If-None-Match'], undefined);
  assert.deepEqual(platform.painted, ['r1', 'r1']);
  assert.equal(cache.peek().meta.etag, 'r1');                                 // and it is kept again
});

test('a cache that cannot keep the frame just means the next start downloads it', async () => {
  const server = fakeServer(), store = memStore({ ...PAIRED }), cache = memCache();
  cache.ok = false;
  const { cycle } = make(server, store, { cache });
  await cycle.runWake();
  assert.equal(store.get().cachedEtag, '');
  coldBoot(store); server.calls.length = 0;
  await cycle.runWake();
  assert.equal(server.calls[0].headers['If-None-Match'], undefined);
});

test('an outage on a blank glass: the kept dashboard comes back at the second failure, marked as old', async () => {
  const server = fakeServer(), store = memStore({ ...PAIRED }), cache = memCache();
  let now = Date.UTC(2027, 0, 1, 19, 5, 0);
  const { cycle, platform } = make(server, store, { cache, now: () => now });
  await cycle.runWake();                                                       // last good wake: 19:05 UTC = 14:05 at -05:00
  coldBoot(store); server.down = true; now += 3600 * 1000;
  assert.equal((await cycle.runWake()).sleepS, 60);
  assert.deepEqual(platform.painted, ['r1']);                                 // one failure may be Wi-Fi still coming up
  assert.equal((await cycle.runWake()).sleepS, 120);
  assert.deepEqual(platform.painted, ['r1', 'r1 STALE: No contact with Tesserae since 1 Jan 14:05. This is the last dashboard.']);
  assert.equal(store.get().screen, 'stale');
  for (let i = 0; i < 4; i++) await cycle.runWake();
  assert.equal(platform.painted.length, 2);                                   // drawn once per start
  assert.deepEqual(platform.pages, []);                                       // and no error page over it
  // the next cold boot, still down: straight away, the outage is not news any more
  coldBoot(store);
  await cycle.runWake();
  assert.equal(platform.painted.length, 3); assert.match(platform.painted[2], /STALE/);
  // Tesserae is back with the same dashboard: repainted without the mark
  server.down = false;
  assert.equal((await cycle.runWake()).reason, 'refresh (304)');
  assert.equal(platform.painted[3], 'r1'); assert.equal(store.get().screen, 'frame'); assert.equal(store.get().backoffStage, 0);
});

test('an outage with nothing kept still ends in the error page', async () => {
  const server = fakeServer(), store = memStore({ ...PAIRED }), cache = memCache();
  server.down = true;
  const { cycle, platform } = make(server, store, { cache });
  for (let i = 0; i < 5; i++) await cycle.runWake();
  assert.deepEqual(platform.painted, []); assert.deepEqual(platform.pages, ['error']);
});

test('dropping the pairing drops the kept frame', async () => {
  const server = fakeServer(), store = memStore({ ...PAIRED }), cache = memCache();
  const { cycle } = make(server, store, { cache });
  await cycle.runWake();
  cycle.unpair('test');
  assert.equal(cache.peek(), null); assert.equal(store.get().cachedEtag, '');
});

// ---- a heartbeat that fails, and time limits ---------------------------------------------

test('a failed heartbeat does not cost the frame that was already downloaded', async () => {
  const server = fakeServer(), store = memStore({ ...PAIRED }), cache = memCache();
  server.statusCode = 500;
  const { cycle, platform } = make(server, store, { cache });
  const plan = await cycle.runWake();
  assert.deepEqual(platform.painted, ['r1']);                                 // used to stay blank
  assert.equal(plan.reason, 'retry after error'); assert.equal(plan.sleepS, 60);
  assert.equal(store.get().screen, 'frame'); assert.equal(store.get().etag, 'r1'); assert.equal(store.get().backoffStage, 1);
  server.statusCode = 200;
  assert.equal((await cycle.runWake()).reason, 'refresh (304)');
  assert.equal(platform.painted.length, 1); assert.equal(store.get().backoffStage, 0);
});

test('a body that stalls after the headers is cut off by the request\'s time limit', async () => {
  const never = new Promise(() => {});
  const stalled = { status: 200, headers: new Headers({ 'Content-Length': '4' }), text: () => never, arrayBuffer: () => never };
  const client = new TC.Client({ fetch: async () => stalled, timeoutMs: 40 });
  const session = { base: 'http://srv', deviceId: 'd1', token: 't' };
  await assert.rejects(client.status(session, {}), /timed out/);
  await assert.rejects(client.frame(session, ''), /timed out/);
  await assert.rejects(client.discover('http://srv', { device_id: 'd1', mac: 'AA' }), /timed out/);
  await assert.rejects(client._request('GET', 'http://srv/renders/x.png', {}, undefined, 40, (r) => r.arrayBuffer()), /timed out/);
});

test('a wake that never finishes still ends in a sleep plan', async () => {
  const server = fakeServer(), store = memStore({ ...PAIRED });
  const platform = fakePlatform();
  platform.showFrame = () => new Promise(() => {});                           // a frame that never decodes
  const { cycle } = make(server, store, { platform, config: { wakeBudgetS: 0.05 } });
  const plan = await cycle.runWake();
  assert.equal(plan.reason, 'retry after error'); assert.equal(plan.sleepS, 60);
  assert.match(store.get().lastError, /did not finish within/);
});

test('the wake budget timer is cleared when the wake finishes in time', async () => {
  const server = fakeServer(), store = memStore({ ...PAIRED });
  const timers = new Set(); let id = 0;
  const { cycle } = make(server, store, { setTimeout: (fn, ms) => { timers.add(++id); return id; }, clearTimeout: (t) => timers.delete(t) });
  await cycle.runWake();
  assert.equal(timers.size, 0);
});

// ---- what the heartbeat says ------------------------------------------------------------

test('the heartbeat names why the panel woke, its power state and Samsung\'s firmware', async () => {
  const server = fakeServer(), store = memStore({ ...PAIRED });
  const { cycle, platform } = make(server, store);
  await cycle.runWake({ reason: 'scheduled-boot', fresh: true });
  let body = server.calls.find((c) => c.path.endsWith('/status')).body;
  assert.equal(body.wake_reason, 'timer');
  assert.equal(body.power_plugged, false); assert.equal(body.charging, false);
  assert.equal(body.panel_firmware, 'S-RSEDWWC-1061.0');
  assert.equal(body.fw_version, Cycle.DEFAULTS.fwVersion); assert.equal(body.battery_pct, 80); assert.equal(body.rssi, -60);
  platform.tele = { battery_pct: 81, charging: true }; platform.firmware = '';
  server.calls.length = 0;
  await cycle.runWake({ reason: 'launch', fresh: true, button: 'power' });
  body = server.calls.find((c) => c.path.endsWith('/status')).body;
  assert.equal(body.wake_reason, 'button'); assert.equal(body.power_plugged, true);
  assert.equal('panel_firmware' in body, false);
  platform.tele = { battery_pct: 81 };                                        // power state unknown: say nothing
  server.calls.length = 0;
  await cycle.runWake({ reason: 'launch', fresh: true });
  body = server.calls.find((c) => c.path.endsWith('/status')).body;
  assert.equal(body.wake_reason, 'launch'); assert.equal('power_plugged' in body, false);
});

test('wake reasons use the words Tesserae\'s battery chart knows', () => {
  for (const r of ['timer', 'scheduled-boot', 'poll', 'still-up', 'update-wait', 'timer-fallback', undefined]) assert.equal(Cycle.wakeReason(r && { reason: r }), 'timer');
  assert.equal(Cycle.wakeReason({ reason: 'launch', button: 'power' }), 'button');
  assert.equal(Cycle.wakeReason({ reason: 'button', button: 'refresh' }), 'button');
  assert.equal(Cycle.wakeReason({ reason: 'resume' }), 'resume');
  assert.equal(Cycle.wakeReason({ reason: 'odd reason!' }), 'odd_reason_');
});

test('a power-button wake is sent as a Tesserae button, with the ETag kept', async () => {
  const server = fakeServer(), store = memStore({ ...PAIRED }), cache = memCache();
  const { cycle } = make(server, store, { cache });
  await cycle.runWake(); coldBoot(store); server.calls.length = 0;
  await cycle.runWake({ reason: 'launch', fresh: true, button: 'power' });
  const f = server.calls[0];
  assert.equal(f.search, '?button=power&button_event_id=1');
  assert.equal(f.headers['If-None-Match'], '"r1"');
  coldBoot(store); server.calls.length = 0;
  await cycle.runWake({ reason: 'launch', fresh: true, button: 'power' });
  assert.equal(server.calls[0].search, '?button=power&button_event_id=2');   // the counter survives the sleep
});

test('the plan says when Tesserae heard from the panel, for aiming the next wake', async () => {
  const server = fakeServer(), store = memStore({ ...PAIRED });
  let now = 5000000;
  const platform = fakePlatform();
  platform.showFrame = async () => { now += 3000; };                          // painting takes a while
  const { cycle } = make(server, store, { platform, now: () => now });
  const plan = await cycle.runWake();
  assert.equal(plan.anchorAt, 5000000); assert.equal(plan.sleepS, 3600);
  assert.equal(store.get().tzOffsetS, -18000);
});

test('the time on the old-dashboard line is in the server\'s zone', () => {
  assert.equal(Cycle.stamp(Date.UTC(2027, 0, 1, 19, 5), -18000), '1 Jan 14:05');
  assert.equal(Cycle.stamp(Date.UTC(2027, 11, 31, 23, 30), 3600), '1 Jan 00:30');
});

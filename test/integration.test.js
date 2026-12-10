'use strict';
// Runs the real client + cycle over HTTP against tools/dev-server.js in mock mode.
const test = require('node:test');
const assert = require('node:assert/strict');
const TC = require('../app/js/tesserae-client.js');
const Cycle = require('../app/js/cycle.js');
const dev = require('../tools/dev-server.js');

test('pair, paint, 304 against the dev server over HTTP', async (t) => {
  const server = dev.start(0);
  await new Promise((r) => server.once('listening', r));
  t.after(() => server.close());
  const base = 'http://127.0.0.1:' + server.address().port;
  let v = { serverUrl: base };
  const store = { get: () => v, set: (o) => { v = o; } };
  const painted = [];
  const platform = {
    identity: async () => ({ mac: '02:00:00:E3:2D:01' }),
    telemetry: async () => ({ battery_pct: 90 }),
    showFrame: async (bytes, env) => { painted.push([env.render_id, Buffer.from(bytes).subarray(1, 4).toString()]); },
    showPage: async () => {},
    onExternalPower: async () => false
  };
  const cycle = new Cycle({ client: new TC.Client(), store, platform });
  let plan = await cycle.runWake();
  assert.equal(plan.reason, 'pairing');
  await fetch(base + '/mock/register', { method: 'POST' });
  plan = await cycle.runWake();
  assert.equal(plan.reason, 'refresh (200)');
  assert.equal(plan.sleepS, 60);
  assert.equal(painted[0][1], 'PNG');
  plan = await cycle.runWake();
  assert.equal(plan.reason, 'refresh (304)');
  assert.equal(painted.length, 1);
  assert.equal(dev.state.devices[v.deviceId].kind, 'samsung_em32dx');
});

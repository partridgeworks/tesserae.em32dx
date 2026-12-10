#!/usr/bin/env node
/*
 * Local development server for the EM32DX client. No dependencies.
 *
 *   node tools/dev-server.js                      # mock Tesserae + serve app/ on :8790
 *   node tools/dev-server.js --proxy http://192.168.1.4:8765
 *                                                  # serve app/, forward /api and /renders to a real server
 *
 * Then open http://localhost:8790/?server=http://localhost:8790&debug&timescale=60
 * in Chrome with a 1440x2560-ish window (DevTools device mode works well).
 *
 * Mock behaviour:
 *   - /discover answers registered:false until you POST /mock/register (or pass --auto-register)
 *   - frames are generated test patterns; a new render every --change seconds (default 120)
 *   - next_poll_s is --poll (default 60)
 *   - GET /mock/state shows calls; POST /mock/frame?code=204|401|500 forces the next frame response
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { URL } = require('url');

const args = process.argv.slice(2);
function opt(name, dflt) { const i = args.indexOf('--' + name); return i >= 0 ? (args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true) : dflt; }
const PORT = Number(opt('port', 8790));
const PROXY = opt('proxy', '');
const CHANGE_S = Number(opt('change', 120));
const POLL_S = Number(opt('poll', 60));
const W = Number(opt('w', 2560)), H = Number(opt('h', 1440)); // native landscape framebuffer
const APP_DIR = path.join(__dirname, '..', 'app');

const state = { registered: !!opt('auto-register', false), token: 'mock-token-' + Math.random().toString(36).slice(2, 8), devices: {}, calls: [], forceFrame: null, kindKnown: !opt('no-kind', false) };

// ---- PNG test pattern ---------------------------------------------------
const SPECTRA6 = [[0, 0, 0], [255, 255, 255], [255, 255, 0], [255, 0, 0], [0, 0, 255], [0, 255, 0]];
function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** Indexed PNG: six colour bars across the top third, a big black triangle pointing at native top, a band that moves per render. */
function testPattern(seq) {
  const raw = Buffer.alloc((W + 1) * H);
  const triTop = Math.floor(H * 0.40), triBot = Math.floor(H * 0.70);
  const band = Math.floor((seq % 10) * H / 10);
  for (let y = 0; y < H; y++) {
    const row = y * (W + 1); raw[row] = 0;
    for (let x = 0; x < W; x++) {
      let idx = 1;
      if (y < H / 3) idx = Math.min(5, Math.floor(x * 6 / W));
      else if (y >= triTop && y < triBot) {
        const half = ((y - triTop) / (triBot - triTop)) * W * 0.35; // apex at top: points "up" in native orientation
        if (Math.abs(x - W / 2) < half) idx = 0;
      }
      if (y >= band && y < band + 40) idx = 3; // red marker band moves each render, so a repaint is visible
      if (x < 8 || x >= W - 8 || y < 8 || y >= H - 8) idx = 0; // border shows overscan / cropping
      raw[row + 1 + x] = idx;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 3; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const plte = Buffer.from(SPECTRA6.flat());
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('PLTE', plte), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}
const renders = new Map();
function currentRender() {
  const seq = Math.floor(Date.now() / 1000 / CHANGE_S);
  const id = 'mock' + seq;
  if (!renders.has(id)) { renders.clear(); renders.set(id, testPattern(seq)); }
  return id;
}

// ---- HTTP helpers -------------------------------------------------------
function send(res, status, obj, headers = {}) {
  const body = obj === null ? '' : (Buffer.isBuffer(obj) ? obj : JSON.stringify(obj));
  res.writeHead(status, Object.assign({ 'Content-Type': Buffer.isBuffer(obj) ? 'application/octet-stream' : 'application/json', 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Expose-Headers': 'ETag, Retry-After, X-Tesserae-Device-Id, X-Tesserae-Device-Id-Changed' }, headers));
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve) => { const b = []; req.on('data', (d) => b.push(d)); req.on('end', () => resolve(Buffer.concat(b))); });
}
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };
function serveStatic(req, res, u) {
  let p = path.normalize(decodeURIComponent(u.pathname)).replace(/^(\.\.[/\\])+/, '');
  if (p === '/' || p === path.sep) p = '/index.html';
  const file = path.join(APP_DIR, p);
  if (!file.startsWith(APP_DIR)) return send(res, 403, { error: 'forbidden' });
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, { error: 'not found' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
    res.end(data);
  });
}

const DIST_DIR = path.join(__dirname, '..', 'dist');
function serveDist(req, res, name) {
  if (!/^[A-Za-z0-9_.-]+$/.test(name)) return send(res, 404, { error: 'not found' });
  const file = path.join(DIST_DIR, name);
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, { error: 'not found; run tools/package.sh first' });
    console.log(`[install] panel fetched ${name} (${data.length} bytes)`);
    // Explicit Content-Length, no chunked encoding: the panel's downloader requires it.
    res.writeHead(200, { 'Content-Type': name.endsWith('.xml') ? 'application/xml' : 'application/widget', 'Content-Length': data.length });
    res.end(data);
  });
}

function proxy(req, res, body) {
  const target = new URL(req.url, PROXY);
  const headers = Object.assign({}, req.headers, { host: target.host });
  delete headers.origin; delete headers.referer;
  const up = http.request(target, { method: req.method, headers }, (r) => {
    const h = Object.assign({}, r.headers, { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'ETag, Retry-After, X-Tesserae-Device-Id, X-Tesserae-Device-Id-Changed' });
    // Rewrite absolute frame URLs so the browser downloads through us too.
    if ((r.headers['content-type'] || '').includes('json') && req.url.includes('/frame')) {
      const parts = []; r.on('data', (d) => parts.push(d)); r.on('end', () => {
        let txt = Buffer.concat(parts).toString();
        try { const j = JSON.parse(txt); if (j.url) { const fu = new URL(j.url, PROXY); j.url = fu.pathname + fu.search; } txt = JSON.stringify(j); } catch (e) { /* pass through */ }
        delete h['content-length']; res.writeHead(r.statusCode, h); res.end(txt);
      });
      return;
    }
    res.writeHead(r.statusCode, h); r.pipe(res);
  });
  up.on('error', (e) => send(res, 502, { error: 'proxy: ' + e.message }));
  up.end(body);
}

// ---- mock API -----------------------------------------------------------
async function mock(req, res, u, body) {
  const json = body.length ? (() => { try { return JSON.parse(body); } catch (e) { return {}; } })() : {};
  const p = u.pathname;
  state.calls.push({ t: new Date().toISOString(), m: req.method, p: p + u.search, body: Object.keys(json).length ? json : undefined });
  if (state.calls.length > 200) state.calls.shift();
  if (p === '/mock/state') return send(res, 200, state);
  if (p === '/mock/register') { state.registered = true; return send(res, 200, { ok: true }); }
  if (p === '/mock/frame') { state.forceFrame = Number(u.searchParams.get('code')); return send(res, 200, { ok: true, next: state.forceFrame }); }
  if (p === '/api/v1/device/register') {
    if (!req.headers['x-pairing-code']) return send(res, 400, { error: 'missing X-Pairing-Code header' });
    if (!state.kindKnown && json.kind === 'samsung_em32dx') return send(res, 400, { error: `unknown device kind '${json.kind}'` });
    if (req.headers['x-pairing-code'] === '123456') { state.registered = true; return send(res, 200, { device_token: state.token, device_id: json.device_id, config: { sleep_interval_s: POLL_S } }); }
    return send(res, 403, { error: 'invalid or expired pairing code' });
  }
  if (p === '/api/v1/device/discover') {
    state.devices[json.device_id] = json;
    if (!state.registered) return send(res, 200, { registered: false, discovered: true, retry_after_s: 30 });
    return send(res, 200, { registered: true, device_token: state.token, device_id: json.device_id, config: { sleep_interval_s: POLL_S }, server_time: Math.floor(Date.now() / 1000) });
  }
  const m = p.match(/^\/api\/v1\/device\/([^/]+)\/(frame|status|log)$/);
  if (m) {
    if (req.headers.authorization !== 'Bearer ' + state.token) return send(res, 401, { error: 'invalid device token' });
    if (m[2] === 'log') { console.log(`[device log] ${json.level}: ${json.msg}`); return send(res, 200, { ok: true }); }
    if (m[2] === 'status') return send(res, 200, { next_poll_s: POLL_S, server_time: Math.floor(Date.now() / 1000), config: { sleep_interval_s: POLL_S, always_on: false } });
    if (state.forceFrame) { const c = state.forceFrame; state.forceFrame = null; return c === 204 ? send(res, 204, null) : send(res, c, { error: 'forced by /mock/frame' }); }
    const id = currentRender();
    if ((req.headers['if-none-match'] || '').replace(/"/g, '') === id) { res.writeHead(304, { ETag: `"${id}"`, 'Access-Control-Allow-Origin': '*' }); return res.end(); }
    return send(res, 200, { url: `/renders/${id}.png`, format: 'png', render_id: id, renderer_id: 'circuitpython_png', panel_w: W, panel_h: H, native_w: W, native_h: H }, { ETag: `"${id}"` });
  }
  const r = p.match(/^\/renders\/(.+)\.png$/);
  if (r) { const buf = renders.get(r[1]); return buf ? send(res, 200, buf, { 'Content-Type': 'image/png', 'Content-Length': buf.length }) : send(res, 404, { error: 'gone' }); }
  return null;
}

function start(port) {
  return http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  if (req.method === 'OPTIONS') return send(res, 204, null);
  const body = await readBody(req);
  const isApi = u.pathname.startsWith('/api/') || u.pathname.startsWith('/renders/');
  if (isApi && PROXY) return proxy(req, res, body);
  if (isApi || u.pathname.startsWith('/mock/')) { const handled = await mock(req, res, u, body); if (handled !== null) return; return send(res, 404, { error: 'not found' }); }
  // Custom-app install: the panel fetches <url>/sssp_config.xml then the .wgt it names.
  if (u.pathname.startsWith('/install/')) return serveDist(req, res, u.pathname.slice('/install/'.length));
  return serveStatic(req, res, u);
}).listen(port, () => {
  if (require.main !== module) return;
  console.log(`EM32DX dev server on http://localhost:${PORT}  (${PROXY ? 'proxying API to ' + PROXY : 'mock Tesserae, ' + W + 'x' + H + ', new render every ' + CHANGE_S + ' s'})`);
  console.log(`Open: http://localhost:${PORT}/?server=http://localhost:${PORT}&debug&timescale=60`);
  if (!PROXY && !state.registered) console.log(`Simulate the Register click: curl -X POST http://localhost:${PORT}/mock/register`);
});
}

if (require.main === module) start(PORT);
module.exports = { testPattern, start, state };

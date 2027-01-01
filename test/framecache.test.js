'use strict';
// app/js/framecache.js against a small stand-in for IndexedDB. (The real thing is
// exercised in a browser: see the pull request that added this file.)
const test = require('node:test');
const assert = require('node:assert/strict');
const FrameCache = require('../app/js/framecache.js');

function fakeIDB(opts = {}) {
  const data = new Map();
  let made = false;
  const idb = { opens: 0, data };
  const later = (fn) => setTimeout(fn, 0);
  function request(tx, work) {
    const req = {};
    later(() => {
      try { req.result = work(); later(() => tx.oncomplete && tx.oncomplete()); } catch (e) { tx.error = e; later(() => tx.onerror && tx.onerror()); }
    });
    return req;
  }
  const db = {
    objectStoreNames: { contains: () => made },
    createObjectStore: () => { made = true; },
    transaction: (name, mode) => {
      if (!made) throw new Error('no such store');
      const tx = {};
      tx.objectStore = () => ({
        put: (v, k) => request(tx, () => { if (opts.full) { const e = new Error('no room'); e.name = 'QuotaExceededError'; throw e; } assert.equal(mode, 'readwrite'); data.set(k, v); return k; }),
        get: (k) => request(tx, () => data.get(k)),
        delete: (k) => request(tx, () => { assert.equal(mode, 'readwrite'); data.delete(k); })
      });
      return tx;
    }
  };
  idb.open = (name, version) => {
    idb.opens++;
    const req = { result: db };
    if (opts.hang) return req;
    later(() => {
      if (opts.refuse) { req.error = Object.assign(new Error('denied'), { name: 'SecurityError' }); return req.onerror(); }
      if (!made) req.onupgradeneeded();
      req.onsuccess();
    });
    return req;
  };
  return idb;
}

const FRAME = new Uint8Array([137, 80, 78, 71]).buffer;
const META = { etag: 'r1', env: { format: 'png', render_id: 'r1' }, at: 1 };

test('keeps one frame, gives it back, replaces it and drops it', async () => {
  const idb = fakeIDB(), notes = [];
  const cache = new FrameCache(idb, (n) => notes.push(n));
  assert.equal(await cache.get(), null);
  assert.equal(await cache.put(META, FRAME), true);
  const kept = await cache.get();
  assert.deepEqual(kept.meta, META); assert.equal(kept.bytes.byteLength, 4);
  assert.equal(await cache.put({ ...META, etag: 'r2' }, FRAME), true);
  assert.equal((await cache.get()).meta.etag, 'r2'); assert.equal(idb.data.size, 1);
  assert.equal(await cache.clear(), true);
  assert.equal(await cache.get(), null);
  assert.equal(idb.opens, 1);                       // the database is opened once
  assert.deepEqual(notes, []);
});

test('a second cache (the next start) finds what the first one kept', async () => {
  const idb = fakeIDB();
  await new FrameCache(idb).put(META, FRAME);
  assert.equal((await new FrameCache(idb).get()).meta.etag, 'r1');
});

test('no IndexedDB, a refused database, a full disk: every call still answers, and says why once', async () => {
  for (const [idb, why] of [[null, /no IndexedDB/], [fakeIDB({ refuse: true }), /SecurityError: denied/], [fakeIDB({ full: true }), /QuotaExceededError: no room/]]) {
    const notes = [];
    const cache = new FrameCache(idb, (n) => notes.push(n));
    assert.equal(await cache.put(META, FRAME), false);
    assert.equal(await cache.get(), null);
    await cache.put(META, FRAME); await cache.clear();
    assert.equal(notes.length, 1, notes.join(' / '));
    assert.match(notes[0], /^frame cache: keeping the frame failed \(/); assert.match(notes[0], why);
    assert.match(notes[0], /working without the kept frame$/);
  }
});

test('a database that never answers is given up on after the time limit', async () => {
  const notes = [];
  const cache = new FrameCache(fakeIDB({ hang: true }), (n) => notes.push(n), 30);
  const t0 = Date.now();
  assert.equal(await cache.get(), null);
  assert.equal(await cache.put(META, FRAME), false);
  assert.ok(Date.now() - t0 < 1000);
  assert.match(notes[0], /reading the kept frame failed \(Error: no answer in 0 s\)/);
});

test('an entry that is not a frame counts as nothing kept', async () => {
  const idb = fakeIDB();
  const cache = new FrameCache(idb);
  await cache.put(META, FRAME);
  idb.data.set('last', { meta: null, bytes: null });
  assert.equal(await cache.get(), null);
});

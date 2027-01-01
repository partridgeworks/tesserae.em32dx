/*
 * The last frame, kept on the panel (IndexedDB: localStorage is too small for
 * a 2560x1440 PNG and holds only strings).
 *
 * Every wake is a cold boot onto a blank glass, so without a copy the app has
 * nothing to draw until Tesserae answers. With one:
 *   - an unchanged dashboard (304) is repainted from the copy, not downloaded again;
 *   - when Tesserae cannot be reached, the last dashboard is shown, marked as old.
 *
 * The cache is a convenience and must never break a wake: every method
 * resolves (true/false, the entry or null), never rejects, and gives up after
 * a few seconds. What fails is reported once through `note`, which main.js
 * forwards to Tesserae's device log, so a panel whose web engine has no usable
 * IndexedDB says so.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.TesseraeFrameCache = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  var DB = 'tesserae.em32dx', STORE = 'frame', KEY = 'last';

  /**
   * @param {IDBFactory} idb    window.indexedDB (null: no cache, every call answers "nothing")
   * @param {function} [note]   called once with a line when the cache turns out not to work
   * @param {number} [limitMs]  how long one operation may take (default 8000)
   */
  function FrameCache(idb, note, limitMs) {
    this.idb = idb || null;
    this.note = note || function () {};
    this.limitMs = limitMs || 8000;
    this.opened = null;
    this.told = false;
  }

  FrameCache.prototype._open = function () {
    var self = this;
    if (self.opened) return self.opened;
    self.opened = new Promise(function (resolve, reject) {
      if (!self.idb) return reject(new Error('this web engine has no IndexedDB'));
      var req = self.idb.open(DB, 1);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error('the database did not open')); };
      req.onblocked = function () { reject(new Error('the database is blocked')); };
    });
    return self.opened;
  };

  /** One transaction; resolves the result of the request `work(store)` makes. */
  FrameCache.prototype._run = function (mode, work) {
    return this._open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE, mode), req = work(tx.objectStore(STORE));
        tx.oncomplete = function () { resolve(req ? req.result : undefined); };
        tx.onerror = tx.onabort = function () { reject(tx.error || (req && req.error) || new Error('the transaction failed')); };
      });
    });
  };

  /** `job`, or `fallback` when it fails or takes too long. Says why, once. */
  FrameCache.prototype._safe = function (what, job, fallback) {
    var self = this;
    return new Promise(function (resolve) {
      var done = false;
      function finish(value, err) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (err && !self.told) {
          self.told = true;
          self.note('frame cache: ' + what + ' failed (' + ((err && (err.name ? err.name + ': ' : '') + (err.message || '')) || err) + '); working without the kept frame');
        }
        resolve(value);
      }
      var timer = setTimeout(function () { finish(fallback, new Error('no answer in ' + Math.round(self.limitMs / 1000) + ' s')); }, self.limitMs);
      var p;
      try { p = job(); } catch (e) { return finish(fallback, e); }
      p.then(function (v) { finish(v); }, function (e) { finish(fallback, e); });
    });
  };

  /** Keep a frame: meta {etag, env, at} and its bytes (ArrayBuffer). Resolves whether it was kept. */
  FrameCache.prototype.put = function (meta, bytes) {
    var self = this;
    return self._safe('keeping the frame', function () {
      return self._run('readwrite', function (os) { return os.put({ meta: meta, bytes: bytes }, KEY); }).then(function () { return true; });
    }, false);
  };

  /** The kept frame {meta, bytes}, or null. */
  FrameCache.prototype.get = function () {
    var self = this;
    return self._safe('reading the kept frame', function () {
      return self._run('readonly', function (os) { return os.get(KEY); }).then(function (v) { return v && v.bytes && v.meta ? v : null; });
    }, null);
  };

  FrameCache.prototype.clear = function () {
    var self = this;
    return self._safe('dropping the kept frame', function () {
      return self._run('readwrite', function (os) { return os.delete(KEY); }).then(function () { return true; });
    }, false);
  };

  return FrameCache;
});

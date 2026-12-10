/*
 * The only DOM code: paints a frame image or a status page into #panel.
 * Status pages use black on white with large type: they are drawn rarely
 * and must read at a distance on a 32" wall panel.
 *
 * If the OS presents a landscape viewport while the panel is mounted
 * portrait, set config.cssRotate to 90 or 270 and the whole panel is turned.
 */
(function (root) {
  'use strict';
  function UI(doc, opts) {
    this.doc = doc;
    this.panel = doc.getElementById('panel');
    this.statusEl = doc.getElementById('status');
    this.lastUrl = null;
    this.debug = !!(opts && opts.debug);
    var rot = (opts && opts.cssRotate) || 0;
    if (rot) {
      this.panel.style.transformOrigin = 'top left';
      this.panel.style.width = (opts.panelW) + 'px';
      this.panel.style.height = (opts.panelH) + 'px';
      this.panel.style.transform = rot === 90 ? 'translateX(' + opts.panelH + 'px) rotate(90deg)' : 'translateY(' + opts.panelW + 'px) rotate(270deg)';
    }
  }

  UI.prototype.clear = function () {
    while (this.panel.firstChild) this.panel.removeChild(this.panel.firstChild);
  };

  /** Resolve once the image has decoded and been laid out, plus settleMs for the e-paper refresh. */
  UI.prototype.showImage = function (bytes, env, settleMs) {
    var self = this;
    var type = env && env.format === 'png' ? 'image/png' : (env && env.format === 'bmp' ? 'image/bmp' : 'image/png');
    var url = URL.createObjectURL(new Blob([bytes], { type: type }));
    return new Promise(function (resolve, reject) {
      var img = self.doc.createElement('img');
      img.className = 'frame';
      img.onload = function () {
        self.clear();
        self.panel.appendChild(img);
        if (self.lastUrl) URL.revokeObjectURL(self.lastUrl);
        self.lastUrl = url;
        self.status('painted ' + (env.render_id || '') + ' ' + img.naturalWidth + 'x' + img.naturalHeight);
        setTimeout(resolve, settleMs || 0);
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('the frame did not decode as an image (format ' + (env && env.format) + ')')); };
      img.src = url;
    });
  };

  UI.prototype.showPage = function (page) {
    var d = this.doc;
    this.clear();
    var box = d.createElement('div');
    box.className = 'page page-' + page.kind;
    var h = d.createElement('h1');
    h.textContent = page.title;
    box.appendChild(h);
    (page.lines || []).forEach(function (l) {
      var p = d.createElement('p'); p.textContent = l; box.appendChild(p);
    });
    var foot = d.createElement('p');
    foot.className = 'foot';
    foot.textContent = 'Tesserae for Samsung EM32DX';
    box.appendChild(foot);
    this.panel.appendChild(box);
    this.status('page ' + page.kind);
    return new Promise(function (r) { setTimeout(r, 50); });
  };

  UI.prototype.status = function (msg) {
    if (typeof console !== 'undefined') console.log('[tesserae] ' + msg);
    if (this.debug && this.statusEl) this.statusEl.textContent = new Date().toISOString().slice(11, 19) + ' ' + msg;
  };

  root.TesseraeUI = UI;
})(this);

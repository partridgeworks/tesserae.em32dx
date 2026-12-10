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

  /**
   * Resolve once the image has decoded and replaced the old one, plus settleMs.
   * Uses a data: URL: blob: URLs do not load from a packaged Tizen app's
   * file:// origin. The decoded image goes in with one DOM change so the
   * e-paper refreshes once.
   */
  UI.prototype.showImage = function (bytes, env, settleMs) {
    var self = this;
    var fmt = (env && env.format) || 'png';
    var type = fmt === 'bmp' ? 'image/bmp' : (fmt === 'jpg' || fmt === 'jpeg' ? 'image/jpeg' : 'image/png');
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onerror = function () { reject(new Error('could not read the frame bytes')); };
      reader.onload = function () {
        var img = self.doc.createElement('img');
        img.className = 'frame';
        img.onload = function () {
          var exact = img.naturalWidth === self.panel.clientWidth && img.naturalHeight === self.panel.clientHeight;
          if (!exact) img.classList.add('scaled');
          self.clear();
          self.panel.appendChild(img);
          self.status('painted ' + (env.render_id || '') + ' ' + img.naturalWidth + 'x' + img.naturalHeight + ' on ' + self.panel.clientWidth + 'x' + self.panel.clientHeight + (exact ? ' (1:1)' : ' (scaled)'));
          setTimeout(resolve, settleMs || 0);
        };
        img.onerror = function () { reject(new Error('the frame did not decode as an image (format ' + fmt + ')')); };
        img.src = reader.result;
      };
      reader.readAsDataURL(new Blob([bytes], { type: type }));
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

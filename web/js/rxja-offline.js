// RxJa Tools: offline data registry. Added by the RxJa project; not part of UV
// Studio.
//
// The offline build (tools/offline/build.py) ships this page with an extra
// rxja-offline-data.js that calls RxJaOffline.add() with base64 copies of
// everything the tools otherwise fetch: the presets, the firmware manifest
// and one release's firmware, Japanese data and FM app. That copy of the page
// then runs from file://, where Chromium blocks ES modules and fetch() (CORS,
// origin "null") -- the very reason the offline build exists.
//
// The Pages build loads this file too but nothing is added: bytes() returns
// null and every caller (rxja.js's loadResource, flash.js, flash-catalog.js)
// falls through to the network exactly as before.

(function () {
  'use strict';

  // Page-relative path ('firmware/rxja-v1.0.0/ja_res.bin') -> base64 string.
  const data = Object.create(null);

  // Callers pass plain relative paths ('presets/jp-common.csv') or absolute
  // URLs they built against the page (file:///…/firmware/…). Reduce both to
  // the path relative to this page's folder, wherever the folder lives; null
  // for anything outside it, which is never embedded.
  function keyOf(url) {
    let abs;
    try {
      abs = new URL(url, document.baseURI);
    } catch (error) {
      return null;
    }
    const base = new URL('.', document.baseURI);
    if (!abs.href.startsWith(base.href)) return null;
    const tail = abs.href.slice(base.href.length);
    try {
      return decodeURIComponent(tail);
    } catch (error) {
      return tail;
    }
  }

  window.RxJaOffline = Object.freeze({
    add(entries) {
      for (const key of Object.keys(entries || {})) data[key] = entries[key];
    },
    // Decoded bytes for an embedded resource, or null when not embedded.
    bytes(url) {
      const key = keyOf(url);
      const b64 = key === null ? undefined : data[key];
      if (b64 === undefined) return null;
      const bin = atob(b64);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    },
  });
})();

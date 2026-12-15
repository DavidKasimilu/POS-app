/* QuickSell POS - native bridge (injected by scripts/prepare-web.mjs).
   Does nothing in a normal browser. Inside the Android app it gives the
   web code the things Android WebView lacks: share sheet (text, PDF files),
   opening external links, and PDF "download". */
(function () {
  var C = window.Capacitor;
  if (!C || !C.isNativePlatform || !C.isNativePlatform()) return;

  window.QS_NATIVE = true;

  /* The Android side reports how much of the page sits under the status / navigation bar. */
  function applyInsets() {
    try {
      if (!window.QSInsets) return;
      var root = document.documentElement;
      root.style.setProperty('--qs-sat', window.QSInsets.top() + 'px');
      root.style.setProperty('--qs-sab', window.QSInsets.bottom() + 'px');
    } catch (e) {}
  }
  applyInsets();
  document.addEventListener('DOMContentLoaded', applyInsets);
  window.addEventListener('resize', applyInsets);
  window.addEventListener('orientationchange', function () { setTimeout(applyInsets, 200); });
  var insetTicks = 0;
  var insetTimer = setInterval(function () { applyInsets(); if (++insetTicks > 20) clearInterval(insetTimer); }, 250);
  window.QS_RECEIPT_BASE = '__RECEIPT_BASE__';

  function plugin(name) {
    try { if (C.Plugins && C.Plugins[name]) return C.Plugins[name]; } catch (e) {}
    try { return C.registerPlugin(name); } catch (e) { return null; }
  }
  var Share = plugin('Share');
  var Filesystem = plugin('Filesystem');
  var Browser = plugin('Browser');
  // direct receipt printing (Bluetooth / network / RawBT): web/js/printing.js uses this
  window.QS_PRINTER = plugin('QSPrinter');

  function blobToBase64(blob) {
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(String(r.result).split(',')[1] || ''); };
      r.onerror = function () { reject(r.error || new Error('Could not read file')); };
      r.readAsDataURL(blob);
    });
  }

  function safeName(n) { return String(n || 'file').replace(/[^\w.\-]+/g, '_'); }

  async function shareFiles(files, title, text) {
    var uris = [];
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      var path = 'share_' + Date.now() + '_' + safeName(f.name);
      var res = await Filesystem.writeFile({ path: path, data: await blobToBase64(f), directory: 'CACHE' });
      uris.push(res.uri);
    }
    await Share.share({ title: title || undefined, text: text || undefined, files: uris, dialogTitle: title || 'Share' });
  }

  function abortIfCancelled(e) {
    var m = String((e && e.message) || e || '').toLowerCase();
    if (m.indexOf('cancel') !== -1) {
      var err = new Error('Share canceled'); err.name = 'AbortError'; throw err;
    }
    throw e;
  }

  if (Share) {
    var nativeShare = async function (data) {
      data = data || {};
      try {
        if (data.files && data.files.length) {
          if (!Filesystem) throw new Error('File sharing is not available.');
          await shareFiles(Array.prototype.slice.call(data.files), data.title, data.text);
        } else {
          await Share.share({ title: data.title, text: data.text, url: data.url, dialogTitle: data.title || 'Share' });
        }
      } catch (e) { abortIfCancelled(e); }
    };
    var nativeCanShare = function (data) {
      if (!data) return true;
      if (data.files && data.files.length) return !!Filesystem;
      return true;
    };
    try { Object.defineProperty(navigator, 'share', { value: nativeShare, configurable: true, writable: true }); } catch (e) { navigator.share = nativeShare; }
    try { Object.defineProperty(navigator, 'canShare', { value: nativeCanShare, configurable: true, writable: true }); } catch (e) { navigator.canShare = nativeCanShare; }
  }

  /* Hardware back button: the app decides (close menu / go to POS); otherwise leave the app. */
  var AppPlugin = plugin('App');
  if (AppPlugin && AppPlugin.addListener) {
    AppPlugin.addListener('backButton', function () {
      var handled = false;
      try { handled = !!(window.QS_onBack && window.QS_onBack()); } catch (e) {}
      if (!handled) { try { AppPlugin.exitApp(); } catch (e) {} }
    });
  }

  /* External links (e.g. back office) open in an in-app browser tab */
  if (Browser) {
    var origOpen = window.open ? window.open.bind(window) : null;
    window.open = function (url, target, features) {
      try {
        if (typeof url === 'string' && /^https?:\/\//i.test(url)) { Browser.open({ url: url }); return null; }
      } catch (e) {}
      return origOpen ? origOpen(url, target, features) : null;
    };
  }

  /* <a download href="blob:..."> does not work in WebView -> hand the file to the share sheet */
  document.addEventListener('click', function (ev) {
    var a = ev.target && ev.target.closest ? ev.target.closest('a[download]') : null;
    if (!a || !/^blob:/i.test(a.href) || !Share || !Filesystem) return;
    ev.preventDefault();
    ev.stopPropagation();
    fetch(a.href).then(function (r) { return r.blob(); }).then(function (blob) {
      var file = new File([blob], a.getAttribute('download') || 'download', { type: blob.type });
      return shareFiles([file], file.name);
    }).catch(function (e) { console.warn('[native] download failed', e); });
  }, true);
})();

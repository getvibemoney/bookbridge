// CSP-safe synchronous boot script (runs before first paint to eliminate light-theme and toolbar flicker).
(function () {
  var root = document.documentElement;
  try {
    var cached = null;
    try {
      var raw = sessionStorage.getItem('bookbridge.readerBootTheme');
      if (raw) cached = JSON.parse(raw);
    } catch (_) {}
    if (!cached && window.parent && window.parent !== window) {
      try {
        var app = window.parent.__BOOKBRIDGE_APPEARANCE__;
        var tId = app && app.values && app.values.theme;
        if (tId === 'auto') {
          tId = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'night' : 'paper';
        }
        var tok = app && app.tokens && tId && app.tokens[tId];
        if (tok && tok['color-surface']) {
          cached = {
            theme: tId,
            surface: tok['color-surface'],
            desk: tok['color-background'] || tok['color-surface'],
            ink: tok['color-ink'] || '',
            dark: tId === 'night' || tId === 'slate' || tId === 'dusk',
          };
        }
      } catch (_) {}
    }
    if (cached && cached.surface) {
      root.style.setProperty('--color-surface', cached.surface);
      root.style.setProperty('--color-background', cached.surface);
      if (cached.desk) root.style.setProperty('--reader-desk', cached.desk);
      if (cached.ink) root.style.setProperty('--color-ink', cached.ink);
      root.style.colorScheme = cached.dark ? 'dark' : 'light';
      if (cached.theme) root.dataset.readerTheme = cached.theme;
      root.dataset.readerDark = cached.dark ? 'true' : 'false';
      var meta = document.querySelector('meta[name="theme-color"]');
      if (meta) meta.setAttribute('content', cached.surface);
    }

    var embeddedPreview = false;
    try {
      var fr = window.frameElement;
      if (fr && fr.dataset && fr.dataset.readerHost === 'true' && fr.ownerDocument && fr.ownerDocument.body) {
        embeddedPreview = fr.ownerDocument.body.dataset.view !== 'read';
      }
    } catch (_) {}

    if (!embeddedPreview) {
      root.dataset.readerFocus = 'true';
      root.dataset.readerChrome = 'hidden';
      root.dataset.readerBooting = 'true';
      var loadTimer = setTimeout(function () {
        if (root.dataset.readerBooting === 'true') {
          root.dataset.readerLoading = 'true';
        }
      }, 280);
      var finishBoot = function () {
        clearTimeout(loadTimer);
        delete root.dataset.readerBooting;
        delete root.dataset.readerLoading;
      };
      // Hard failsafe ensures content is never stuck hidden even if a corrupt file stalls init.
      setTimeout(finishBoot, 1200);
      window.addEventListener('bookbridge:document-ready', finishBoot, { once: true });
      window.addEventListener('bookbridge:reader-revealed', finishBoot, { once: true });
    }
  } catch (_) {}
})();

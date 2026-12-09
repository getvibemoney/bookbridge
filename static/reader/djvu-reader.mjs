import { openReaderSession } from './session.mjs';
import { configureReaderPaper } from './paper.mjs';
import { createReaderZoom } from './zoom.mjs';
import {
  setupReaderUI,
  createReaderInput,
  persistReaderPreferences,
  renderReaderToc,
  createReaderProgress,
  configureReaderZoom,
  isZoomGesturesEnabled,
} from './ui.mjs';

const $ = (id) => document.getElementById(id);
let L = null;
let tornDown = false;

function createDjVuBackend(buffer) {
  const DjVu = window.DjVu;
  if (!DjVu) throw Error('DjVu.js unavailable');
  if (typeof Worker === 'function' && typeof DjVu.Worker === 'function') {
    try {
      const worker = new DjVu.Worker('/reader/djvujs/djvu.js');
      const copy = buffer.slice(0);
      return {
        isWorker: true,
        async init() {
          await worker.createDocument(copy);
          const total = await worker.doc.getPagesQuantity().run();
          const sizes = (await worker.doc.getPagesSizes().run().catch(() => null)) || [];
          return { total: Math.max(1, Number(total) || 1), sizes };
        },
        renderPage: (n) => worker.doc.getPage(n).getImageData().run(),
        getTextZones: (n) => worker.doc.getPage(n).getNormalizedTextZones().run().catch(() => null),
        getText: (n) => worker.doc.getPage(n).getText().run().catch(() => ''),
        getContents: () => worker.doc.getContents().run().catch(() => null),
        resolveTocPage: (url) => worker.doc.getPageNumberByUrl(url).run().catch(() => null),
        destroy: () => { try { worker.terminate(); } catch {} },
      };
    } catch {
      // Fallback to in-thread Document below when Web Workers are restricted.
    }
  }
  const doc = new DjVu.Document(buffer);
  return {
    isWorker: false,
    async init() {
      const total = doc.getPagesQuantity();
      const sizes = doc.getPagesSizes() || [];
      return { total: Math.max(1, Number(total) || 1), sizes };
    },
    renderPage: async (n) => (await doc.getPage(n)).getImageData(),
    getTextZones: async (n) => {
      try { return (await doc.getPage(n)).getNormalizedTextZones(); } catch { return null; }
    },
    getText: async (n) => {
      try { return (await doc.getPage(n)).getText() || ''; } catch { return ''; }
    },
    getContents: async () => doc.getContents(),
    resolveTocPage: async (url) => doc.getPageNumberByUrl(url),
    destroy: () => {},
  };
}

try {
  const params = new URLSearchParams(location.search);
  const kind = params.get('kind');
  const id = params.get('id');
  if (!['source', 'output'].includes(kind) || !/^[a-f0-9]{32}$/.test(id || '')) {
    throw Error(window.BookBridge.message('error_invalid_document_address'));
  }

  const url = `/api/${kind === 'source' ? 'source' : 'download'}?id=${id}&inline=1`;
  $('download').href = url.replace('&inline=1', '');
  const result = await window.BookBridge.preferences();
  const cfg = result && typeof result === 'object' ? result.reader : null;
  if (!cfg || typeof cfg !== 'object') throw Error(window.BookBridge.message('error_bad_server_response'));
  L = cfg.labels;

  const modes = cfg.modes;
  const spreads = cfg.spreads;
  if (!modes?.length || !spreads?.length) throw Error(window.BookBridge.message('error_bad_server_response'));
  let curMode = result.mode;
  let curSpread = result.spread;
  if (!modes.some((m) => m.id === curMode) || !spreads.some((s) => s.id === curSpread)) {
    throw Error(window.BookBridge.message('error_bad_server_response'));
  }
  let savedM = curMode;
  let savedS = curSpread;

  const showErr = (err) => {
    if (!tornDown) $('message').textContent = L.error + ((err && err.message) || String(err));
  };
  let appearanceWarning = '';
  const sessionPromise = openReaderSession({
    kind,
    id: kind === 'source' ? (params.get('book') || id) : id,
    engine: 'djvu',
    reader: cfg,
    onError: (e) => {
      appearanceWarning = e.message;
      $('message').textContent = e.message;
    },
    onSaved: () => {
      if ($('message').textContent === appearanceWarning) $('message').textContent = '';
      appearanceWarning = '';
    },
  });

  const { mSel, sSel, tocPanel, tocItems, vc } = setupReaderUI({
    labels: L,
    modes,
    spreads,
    mode: curMode,
    spread: curSpread,
    hostActions: cfg.host_actions,
    zoomConfig: cfg.zoom,
    onError: showErr,
  });

  const N = cfg.navigation;
  const G = cfg.gestures;
  const lowMem =
    (typeof navigator !== 'undefined' && navigator.deviceMemory && navigator.deviceMemory <= N.pdf_low_mem_device_gb) ||
    /iPhone|iPad|iPod|Android/i.test(typeof navigator !== 'undefined' ? navigator.userAgent : '') ||
    innerWidth <= cfg.spread_min_width;
  const maxCanvasPixels = lowMem ? N.pdf_max_canvas_pixels_mobile : N.pdf_max_canvas_pixels_desktop;

  const [resp, loadedSession] = await Promise.all([
    fetch(url, { credentials: 'same-origin' }),
    sessionPromise,
  ]);
  if (!resp.ok) throw Error('HTTP ' + resp.status);
  const buffer = await resp.arrayBuffer();
  const session = loadedSession;

  const backend = createDjVuBackend(buffer);
  const { total: numPages, sizes } = await backend.init();

  const viewer = $('viewer');
  viewer.className = 'djvu-stage';
  viewer.innerHTML = '';

  const pageCache = new Map();
  const pendingRender = new Map();
  const textCache = new Map();
  let currentPage = Math.min(numPages, Math.max(1, Number(params.get('page')) || 1));
  let curScaleValue = session.has('scale') ? session.settings.scale : N.pdf_fit_by_mode[curMode];
  let fitted = 1;
  let currentScale = 1;
  let ready = false;
  let applying = false;
  let paper = null;
  let prefetchTimer = 0;
  let renderGen = 0;
  let lastInnerW = innerWidth;
  let lastInnerH = innerHeight;

  const pageSize = (n) => {
    const s = sizes[n - 1];
    if (s && s.width > 0 && s.height > 0) return s;
    return { width: 800, height: 1120, dpi: 150 };
  };

  function computeFitScale(n, spreadCols) {
    const bounds = vc.getBoundingClientRect();
    const availW = Math.max(200, (bounds.width || innerWidth) - 24);
    const availH = Math.max(200, (bounds.height || innerHeight) - 24);
    const s = pageSize(n);
    const targetW = spreadCols === 2 ? (availW - 12) / 2 : availW;
    const fitPage = Math.min(targetW / s.width, availH / s.height);
    const fitWidth = targetW / s.width;
    const modeFit = paper?.active ? 'page-fit' : N.pdf_fit_by_mode[curMode];
    if (curScaleValue === 'page-width') return fitWidth;
    if (curScaleValue === 'page-fit') return fitPage;
    if (typeof curScaleValue === 'number') return (modeFit === 'page-width' ? fitWidth : fitPage) * curScaleValue;
    return fitPage;
  }

  function baseFitFor(n, spreadCols) {
    const bounds = vc.getBoundingClientRect();
    const availW = Math.max(200, (bounds.width || innerWidth) - 24);
    const availH = Math.max(200, (bounds.height || innerHeight) - 24);
    const s = pageSize(n);
    const targetW = spreadCols === 2 ? (availW - 12) / 2 : availW;
    return Math.min(targetW / s.width, availH / s.height);
  }

  function isDoubleSpread() {
    if (curMode === 'vertical') return false;
    if (paper?.active) return paper.columns === 2;
    return innerWidth >= cfg.spread_min_width && curSpread !== 'single';
  }

  function decodePageCached(n) {
    if (pageCache.has(n)) {
      const val = pageCache.get(n);
      pageCache.delete(n);
      pageCache.set(n, val);
      return Promise.resolve(val);
    }
    if (pendingRender.has(n)) return pendingRender.get(n);
    const p = backend
      .renderPage(n)
      .then((imageData) => {
        pendingRender.delete(n);
        pageCache.set(n, imageData);
        while (pageCache.size > 5) {
          const oldest = pageCache.keys().next().value;
          pageCache.delete(oldest);
        }
        return imageData;
      })
      .catch((err) => {
        pendingRender.delete(n);
        throw err;
      });
    pendingRender.set(n, p);
    return p;
  }

  function drawImageToCanvas(canvas, imageData) {
    const srcW = imageData.width;
    const srcH = imageData.height;
    const totalPx = srcW * srcH;
    const ratio = totalPx > maxCanvasPixels ? Math.sqrt(maxCanvasPixels / totalPx) : 1;
    const outW = Math.max(1, Math.floor(srcW * ratio));
    const outH = Math.max(1, Math.floor(srcH * ratio));
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    if (ratio >= 0.999) {
      ctx.putImageData(imageData, 0, 0);
      return;
    }
    const off = document.createElement('canvas');
    off.width = srcW;
    off.height = srcH;
    const offCtx = off.getContext('2d');
    if (offCtx) {
      offCtx.putImageData(imageData, 0, 0);
      ctx.drawImage(off, 0, 0, outW, outH);
    }
    off.width = off.height = 0;
  }

  async function renderTextLayer(layer, n, cssW, cssH) {
    let zones = textCache.get(n);
    if (zones === undefined) {
      zones = await backend.getTextZones(n);
      textCache.set(n, zones || null);
    }
    if (!zones?.length) return;
    const s = pageSize(n);
    const sx = cssW / s.width;
    const sy = cssH / s.height;
    const frag = document.createDocumentFragment();
    for (const z of zones) {
      if (!z?.text || !z.width || !z.height) continue;
      const span = document.createElement('span');
      span.textContent = z.text + ' ';
      const left = z.x * sx;
      const top = (s.height - (z.y + z.height)) * sy;
      const w = Math.max(1, z.width * sx);
      const h = Math.max(8, z.height * sy);
      span.style.left = `${left.toFixed(1)}px`;
      span.style.top = `${top.toFixed(1)}px`;
      span.style.width = `${w.toFixed(1)}px`;
      span.style.height = `${h.toFixed(1)}px`;
      span.style.fontSize = `${Math.max(8, h * 0.85).toFixed(1)}px`;
      frag.append(span);
    }
    layer.replaceChildren(frag);
  }

  async function createPageElement(n, scale, gen) {
    const s = pageSize(n);
    const cssW = Math.max(1, Math.round(s.width * scale));
    const cssH = Math.max(1, Math.round(s.height * scale));
    const wrap = document.createElement('div');
    wrap.className = 'djvu-page-wrap';
    wrap.dataset.pageNumber = String(n);
    wrap.style.width = `${cssW}px`;
    wrap.style.height = `${cssH}px`;
    const canvas = document.createElement('canvas');
    canvas.className = 'djvu-page-canvas';
    const textLayer = document.createElement('div');
    textLayer.className = 'djvu-text-layer';
    wrap.append(canvas, textLayer);

    decodePageCached(n)
      .then((imageData) => {
        if (tornDown || gen !== renderGen) return;
        drawImageToCanvas(canvas, imageData);
        void renderTextLayer(textLayer, n, cssW, cssH);
      })
      .catch(showErr);
    return wrap;
  }

  let syncZoom = () => {};
  const syncZoomedState = () => {
    vc.dataset.zoomed = String(Boolean(fitted && currentScale > fitted * N.pdf_swipe_scale_tolerance));
  };

  async function renderCurrentView() {
    if (tornDown) return;
    const gen = ++renderGen;
    const cols = isDoubleSpread() ? 2 : 1;
    fitted = baseFitFor(currentPage, cols);
    currentScale = computeFitScale(currentPage, cols);
    syncZoomedState();
    syncZoom(typeof curScaleValue === 'string' ? curScaleValue : String(currentScale));

    if (curMode === 'pages') {
      const startPage = cols === 2 && currentPage % 2 === 0 && currentPage > 1 ? currentPage - 1 : currentPage;
      const pagesToShow = cols === 2 && startPage < numPages ? [startPage, startPage + 1] : [startPage];
      if (pagesToShow.length === 2) {
        const spreadEl = document.createElement('div');
        spreadEl.className = 'djvu-spread';
        for (const p of pagesToShow) spreadEl.append(await createPageElement(p, currentScale, gen));
        viewer.replaceChildren(spreadEl);
      } else {
        viewer.replaceChildren(await createPageElement(pagesToShow[0], currentScale, gen));
      }
      if (currentScale <= fitted * N.pdf_swipe_scale_tolerance) {
        vc.scrollTop = 0;
        vc.scrollLeft = 0;
      }
    } else {
      const frag = document.createDocumentFragment();
      for (let p = 1; p <= numPages; p++) {
        frag.append(await createPageElement(p, currentScale, gen));
      }
      viewer.replaceChildren(frag);
      const target = viewer.querySelector(`[data-page-number="${currentPage}"]`);
      if (target) target.scrollIntoView({ block: 'start', inline: 'start' });
    }

    clearTimeout(prefetchTimer);
    prefetchTimer = setTimeout(() => {
      if (tornDown) return;
      if (currentPage < numPages) decodePageCached(currentPage + 1).catch(() => {});
      if (currentPage > 1) decodePageCached(currentPage - 1).catch(() => {});
    }, N.pdf_prefetch_delay_ms);
  }

  const previewPage = async (n, signal, width = N.preview_width) => {
    if (!Number.isInteger(n) || n < 0 || n >= numPages) throw Error(L.preview_error);
    const imageData = await decodePageCached(n + 1);
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const ratio = width / Math.max(imageData.width, imageData.height);
    const cw = Math.max(1, Math.round(imageData.width * ratio));
    const ch = Math.max(1, Math.round(imageData.height * ratio));
    const off = document.createElement('canvas');
    off.width = imageData.width;
    off.height = imageData.height;
    off.getContext('2d')?.putImageData(imageData, 0, 0);
    const thumb = document.createElement('canvas');
    thumb.width = cw;
    thumb.height = ch;
    thumb.getContext('2d')?.drawImage(off, 0, 0, cw, ch);
    const dataUrl = thumb.toDataURL('image/png');
    off.width = off.height = thumb.width = thumb.height = 0;
    return {
      image: dataUrl,
      caption: window.BookBridge.text(L, 'position', { unit: L.page, current: n + 1, total: numPages }),
    };
  };

  const progress = createReaderProgress({
    reader: cfg,
    navigate: (n) => goToPage(n + 1),
    onError: showErr,
    preview: previewPage,
  });

  function syncProgress() {
    progress.update({ page: currentPage, total: numPages });
  }

  function announcePage() {
    $('page').value = currentPage;
    syncProgress();
    if (ready && !applying) {
      window.dispatchEvent(
        new CustomEvent(window.BookBridge.events.location, {
          detail: { location: { type: 'pdf_page', value: currentPage - 1 }, caption: `${L.page} ${currentPage}` },
        }),
      );
      if (kind === 'source') {
        parent.postMessage({ type: window.BookBridge.events.position, kind, id, page: currentPage - 1 }, location.origin);
      }
    }
  }

  function goToPage(n) {
    const clamped = Math.min(numPages, Math.max(1, Math.round(n)));
    if (clamped === currentPage && viewer.childElementCount > 0) return;
    currentPage = clamped;
    announcePage();
    if (curMode === 'pages') {
      void renderCurrentView();
    } else {
      const target = viewer.querySelector(`[data-page-number="${currentPage}"]`);
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start', inline: 'start' });
    }
  }

  function stepPage(dir) {
    const step = curMode === 'pages' && isDoubleSpread() ? 2 : 1;
    goToPage(currentPage + (dir < 0 ? -step : step));
  }

  function applyMode() {
    if (applying) return;
    applying = true;
    try {
      paper?.refresh();
      vc.dataset.readingMode = curMode;
      void renderCurrentView();
    } finally {
      applying = false;
    }
  }

  function rememberScale() {
    const fit = ['page-fit', 'page-width'].includes(curScaleValue);
    const val = fit ? curScaleValue : Math.max(N.pdf_zoom_min, Math.min(N.pdf_zoom_max, currentScale / Math.max(0.05, fitted)));
    session.set('scale', val);
    syncZoom(fit ? String(curScaleValue) : String(currentScale));
  }

  async function savePrefs() {
    mSel.disabled = sSel.disabled = true;
    try {
      const data = await persistReaderPreferences({ mode: curMode, spread: curSpread });
      savedM = data.mode;
      savedS = data.spread;
      if (!appearanceWarning) $('message').textContent = '';
    } catch (err) {
      curMode = savedM;
      curSpread = savedS;
      mSel.value = savedM;
      sSel.value = savedS;
      applyMode();
      showErr(err);
    } finally {
      mSel.disabled = sSel.disabled = false;
    }
  }

  mSel.onchange = () => {
    curMode = mSel.value;
    applyMode();
    void savePrefs();
  };
  sSel.onchange = () => {
    curSpread = sSel.value;
    applyMode();
    void savePrefs();
  };

  paper = configureReaderPaper({
    reader: cfg,
    session,
    getSpread: () => curSpread,
    onChange: () => {
      if (ready) applyMode();
    },
    onError: showErr,
  });

  syncZoom = configureReaderZoom({
    label: L.zoom,
    choices: [
      ['page-fit', L.fit_page],
      ['page-width', L.fit_width],
      ...N.pdf_scales.map((n) => [String(n), `${Math.round(n * 100)}%`]),
    ],
    value: typeof curScaleValue === 'string' ? curScaleValue : String(curScaleValue),
    format: (n) => `${Math.round(Number(n) * 100)}%`,
    change: (v) => {
      curScaleValue = ['page-fit', 'page-width'].includes(v) ? v : Number(v);
      void renderCurrentView();
      rememberScale();
    },
    resetLabel: L.reset_view,
    reset: () => {
      session.set('scale', null);
      curScaleValue = N.pdf_fit_by_mode[curMode];
      paper.reset();
      applyMode();
    },
    onError: showErr,
  });

  $('pages').textContent = `/ ${numPages}`;
  $('page').max = numPages;
  $('page').value = currentPage;
  $('smaller').disabled = $('larger').disabled = false;
  $('smaller').onclick = () => {
    curScaleValue = Math.max(N.pdf_zoom_min, currentScale / 1.15) / Math.max(0.05, fitted);
    void renderCurrentView();
    rememberScale();
  };
  $('larger').onclick = () => {
    curScaleValue = Math.min(N.pdf_zoom_max, currentScale * 1.15) / Math.max(0.05, fitted);
    void renderCurrentView();
    rememberScale();
  };
  $('previous').onclick = () => stepPage(-1);
  $('next').onclick = () => stepPage(1);
  $('page').onchange = () => {
    const n = Number($('page').value);
    if (Number.isInteger(n) && n >= 1 && n <= numPages) goToPage(n);
    else $('page').value = currentPage;
  };

  const searchResults = document.createElement('div');
  searchResults.id = 'searchResults';
  $('readerOptions').querySelector('.dialog-content').append(searchResults);
  let searchGen = 0;
  async function find() {
    const q = $('search').value.trim().toLowerCase();
    if (!q) return;
    const g = ++searchGen;
    searchResults.textContent = L.searching;
    const matches = [];
    for (let p = 1; p <= numPages; p++) {
      if (g !== searchGen || tornDown) return;
      const txt = await backend.getText(p);
      const idx = txt.toLowerCase().indexOf(q);
      if (idx >= 0) {
        const excerpt = txt.slice(Math.max(0, idx - 40), idx + 80).replace(/\s+/g, ' ').trim();
        matches.push({ page: p, excerpt });
        if (matches.length >= 40) break;
      }
    }
    if (g !== searchGen || tornDown) return;
    if (!matches.length) {
      searchResults.textContent = L.search_empty;
      return;
    }
    searchResults.replaceChildren(
      ...matches.map((m) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = `${L.page} ${m.page}: ${m.excerpt}`;
        b.onclick = () => {
          $('readerOptions').close();
          goToPage(m.page);
        };
        return b;
      }),
    );
  }
  $('find').onclick = () => void find();
  $('search').onkeydown = (e) => { if (e.key === 'Enter') void find(); };

  document.addEventListener('selectionchange', () => {
    const sel = String(getSelection() || '').trim();
    window.dispatchEvent(new CustomEvent(window.BookBridge.events.selectionLocal, { detail: { text: sel } }));
  });

  window.addEventListener(window.BookBridge.events.navigate, (e) => {
    const l = e.detail?.location;
    if (l?.type === 'pdf_page' && Number.isInteger(l.value) && l.value >= 0 && l.value < numPages) {
      goToPage(l.value + 1);
    }
  });

  window.addEventListener('resize', () => {
    const wChanged = innerWidth !== lastInnerW;
    const hDelta = Math.abs(innerHeight - lastInnerH);
    lastInnerW = innerWidth;
    lastInnerH = innerHeight;
    if (!wChanged && hDelta > 0 && hDelta < G.resize_jitter_px) return;
    applyMode();
  });

  const zoom = createReaderZoom({
    reader: cfg,
    min: N.pdf_zoom_min,
    max: N.pdf_zoom_max,
    current: () => currentScale,
    canWheel: () => curMode === 'pages',
    isEnabled: isZoomGesturesEnabled,
    apply: (value) => {
      curScaleValue = value / Math.max(0.05, fitted);
      currentScale = value;
      syncZoomedState();
      void renderCurrentView();
    },
    settle: rememberScale,
    reset: () => {
      session.set('scale', null);
      curScaleValue = N.pdf_fit_by_mode[curMode];
      applyMode();
    },
  });
  zoom.bind($('readingSurface'));

  $('readingSurface').addEventListener('dblclick', (e) => {
    if (!isZoomGesturesEnabled() || curMode !== 'pages' || e.target?.closest?.('a,button,input,select,dialog,.selection-menu')) return;
    const isFit = curScaleValue === 'page-fit' || currentScale <= fitted * N.pdf_swipe_scale_tolerance;
    curScaleValue = isFit ? N.pdf_dblclick_zoom_factor : 'page-fit';
    void renderCurrentView();
    rememberScale();
  });

  const bindInput = createReaderInput({
    gestures: G,
    canTurn: () => true,
    canSwipe: () => curMode === 'pages' && !zoom.busy && currentScale <= fitted * N.pdf_swipe_scale_tolerance,
    canWheel: () => curMode === 'horizontal' && currentScale <= fitted * N.pdf_swipe_scale_tolerance,
    hasSelection: () => String(getSelection() || '').length > 0,
    step: stepPage,
    first: () => goToPage(1),
    last: () => goToPage(numPages),
    zoomIn: () => $('larger').click(),
    zoomOut: () => $('smaller').click(),
    zoomReset: () => {
      session.set('scale', null);
      curScaleValue = N.pdf_fit_by_mode[curMode];
      applyMode();
    },
  });
  bindInput(document, ['keydown']);
  bindInput($('readingSurface'), ['pointerdown', 'pointercancel', 'pointerup', 'wheel']);

  vc.dataset.readingMode = curMode;
  await renderCurrentView();
  ready = true;
  $('message').textContent = appearanceWarning;
  syncProgress();
  window.dispatchEvent(
    new CustomEvent(window.BookBridge.events.documentReady, {
      detail: {
        unit: 'page',
        total: numPages,
        current: () => currentPage - 1,
        preview: previewPage,
        navigate: (n) => goToPage(n + 1),
      },
    }),
  );
  window.dispatchEvent(
    new CustomEvent(window.BookBridge.events.location, {
      detail: { location: { type: 'pdf_page', value: currentPage - 1 }, caption: `${L.page} ${currentPage}` },
    }),
  );

  try {
    const contents = await backend.getContents();
    if (!contents?.length) {
      tocItems.textContent = L.empty_toc;
    } else {
      renderReaderToc(contents, tocItems, {
        label: (it) => it.description || '—',
        target: (it) => it.url || null,
        children: (it) => it.children,
        navigate: async (destUrl) => {
          const p = await backend.resolveTocPage(destUrl);
          if (p) goToPage(p);
          tocPanel.close();
        },
        onError: showErr,
      });
    }
  } catch (err) {
    tocItems.textContent = `${L.toc}: ${(err && err.message) || String(err)}`;
  }

  addEventListener('pagehide', (e) => {
    if (e.persisted || tornDown) return;
    tornDown = true;
    clearTimeout(prefetchTimer);
    backend.destroy();
  });
} catch (err) {
  $('message').textContent = (L ? L.error : window.BookBridge.message('error_open_book_prefix')) + ((err && err.message) || String(err));
}

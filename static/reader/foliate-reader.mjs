import { openReaderSession } from './session.mjs';
import { fetchBookCached } from './book-cache.mjs';
import { configureReaderPaper } from './paper.mjs';
import { createReaderZoom } from './zoom.mjs';
import { liftBackdrops } from './backdrops.mjs';
import {
  setupReaderUI,
  createReaderInput,
  persistReaderPreferences,
  renderReaderToc,
  createReaderProgress,
  configureReaderZoom,
  isZoomGesturesEnabled,
} from './ui.mjs';
import './foliate/view.js';
import { Overlayer } from './foliate/overlayer.js';
import { isTapZonesLocked } from './navigation.mjs';

const $ = (id) => document.getElementById(id);

const MIME_BY_FORMAT = {
  epub: 'application/epub+zip',
  fb2: 'application/x-fictionbook+xml',
  mobi: 'application/x-mobipocket-ebook',
  azw3: 'application/vnd.amazon.ebook',
  cbz: 'application/vnd.comicbook+zip',
};

const NATIVE_FORMATS = new Set(Object.keys(MIME_BY_FORMAT));
const BLOCK_SELECTOR = 'p,li,blockquote,dd,dt,td,th,h1,h2,h3,h4,h5,h6,div';
const STRIP_TAGS = 'script,iframe,object,embed,form,base,applet';

function adjacentTextNode(block, current, dir) {
  const isInlineBreak = (el) =>
    el.nodeType === 1 &&
    (el.matches?.('br,hr,.bb-bi-translation') ||
      getComputedStyle(el).display !== 'inline');
  let cur = current;
  while (cur && cur !== block) {
    let sib = dir < 0 ? cur.previousSibling : cur.nextSibling;
    while (sib) {
      if (sib.nodeType === 3) {
        if (sib.data) return sib;
        sib = dir < 0 ? sib.previousSibling : sib.nextSibling;
        continue;
      }
      if (sib.nodeType === 1) {
        if (isInlineBreak(sib)) return null;
        const walker = (sib.ownerDocument || document).createTreeWalker(sib, NodeFilter.SHOW_TEXT);
        let match = null;
        if (dir > 0) {
          match = walker.nextNode();
          while (match && !match.data) match = walker.nextNode();
        } else {
          let n;
          while ((n = walker.nextNode())) {
            if (n.data) match = n;
          }
        }
        if (match) return match;
      }
      sib = dir < 0 ? sib.previousSibling : sib.nextSibling;
    }
    cur = cur.parentNode;
  }
  return null;
}

function wordAtPoint(doc, x, y) {
  let range = null;
  if (typeof doc.caretRangeFromPoint === 'function') {
    range = doc.caretRangeFromPoint(x, y);
  } else if (typeof doc.caretPositionFromPoint === 'function') {
    const pos = doc.caretPositionFromPoint(x, y);
    if (pos?.offsetNode) {
      range = doc.createRange();
      range.setStart(pos.offsetNode, pos.offset);
      range.collapse(true);
    }
  }
  if (!range) return null;
  const node = range.startContainer;
  if (!node || node.nodeType !== 3 || !node.data) return null;
  const text = node.data;
  let idx = Math.min(Math.max(0, range.startOffset), Math.max(0, text.length - 1));
  const wordChar = /[\p{L}\p{N}'’-]/u;
  if (!wordChar.test(text[idx] || '')) {
    if (idx > 0 && wordChar.test(text[idx - 1])) idx -= 1;
    else return null;
  }
  if (!/\p{L}/u.test(text[idx] || '')) return null;
  const block = node.parentElement?.closest(BLOCK_SELECTOR) || doc.body;
  let startNode = node;
  let startOff = idx;
  let endNode = node;
  let endOff = idx + 1;
  while (true) {
    while (startOff > 0 && wordChar.test(startNode.data[startOff - 1])) startOff -= 1;
    if (startOff > 0) break;
    const prev = adjacentTextNode(block, startNode, -1);
    if (!prev || !wordChar.test(prev.data[prev.data.length - 1] || '')) break;
    startNode = prev;
    startOff = prev.data.length;
  }
  while (true) {
    while (endOff < endNode.data.length && wordChar.test(endNode.data[endOff])) endOff += 1;
    if (endOff < endNode.data.length) break;
    const next = adjacentTextNode(block, endNode, 1);
    if (!next || !wordChar.test(next.data[0] || '')) break;
    endNode = next;
    endOff = 0;
  }
  const wordRange = doc.createRange();
  wordRange.setStart(startNode, startOff);
  wordRange.setEnd(endNode, endOff);
  const fullWord = wordRange.toString();
  const trimLead = fullWord.length - fullWord.replace(/^['’-]+/, '').length;
  const trimTrail = fullWord.length - fullWord.replace(/['’-]+$/, '').length;
  if (trimLead && trimLead <= startNode.data.length - startOff) {
    wordRange.setStart(startNode, startOff + trimLead);
  }
  if (trimTrail && trimTrail <= endOff) {
    wordRange.setEnd(endNode, endOff - trimTrail);
  }
  const raw = wordRange.toString().replace(/^['’-]+|['’-]+$/g, '');
  if (!raw || !/\p{L}/u.test(raw)) return null;
  return { word: raw, range: wordRange };
}

function sanitizeChapterDoc(doc) {
  for (const bad of doc.querySelectorAll(STRIP_TAGS)) {
    bad.remove();
  }
  for (const el of doc.querySelectorAll('*')) {
    for (const attr of [...el.attributes]) {
      if (/^on/i.test(attr.name)) el.removeAttribute(attr.name);
    }
  }
}

let L = null;
let tornDown = false;

try {
  const params = new URLSearchParams(location.search);
  const kind = params.get('kind');
  const id = params.get('id');
  const format = (params.get('format') || 'epub').toLowerCase();
  if (!['source', 'output'].includes(kind) || !/^[a-f0-9]{32}$/.test(id || '')) {
    throw Error(window.BookBridge.message('error_invalid_document_address'));
  }

  const bookId = params.get('book') || id;
  if (!/^[a-f0-9]{32}$/.test(bookId)) {
    throw Error(window.BookBridge.message('error_invalid_book_address'));
  }
  $('download').href = kind === 'source' ? `/api/source?id=${id}` : `/api/download?id=${id}`;

  const result = await window.BookBridge.preferences();
  const cfg = result && typeof result === 'object' ? result.reader : null;
  if (!cfg || typeof cfg !== 'object') {
    throw Error(window.BookBridge.message('error_bad_server_response'));
  }
  L = cfg.labels;

  const EP = cfg.epub && typeof cfg.epub === 'object' ? cfg.epub : null;
  if (!EP) throw Error(window.BookBridge.message('error_bad_server_response'));
  const G = cfg.gestures;
  const N = cfg.navigation;

  let curMode = result.mode;
  let curSpread = result.spread;
  let savedM = curMode;
  let savedS = curSpread;

  const showErr = (err) => {
    if (!tornDown) $('message').textContent = L.error + ((err && err.message) || String(err));
  };
  const notice = (text) => {
    if (!tornDown) $('message').textContent = text;
  };
  const noticeOnce = (text) => {
    if (!tornDown && $('message').textContent === L.opening) notice(text);
  };

  const {
    mSel,
    sSel,
    tocPanel,
    tocItems,
    vc,
    footnoteItems,
    footnotesSection,
    footnotesTitle,
  } = setupReaderUI({
    labels: L,
    modes: cfg.modes,
    spreads: cfg.spreads,
    mode: curMode,
    spread: curSpread,
    pageLabel: L.section,
    hostActions: cfg.host_actions,
    zoomConfig: cfg.zoom,
    onError: showErr,
  });

  const searchResults = document.createElement('div');
  searchResults.id = 'searchResults';
  $('readerOptions').querySelector('.dialog-content').append(searchResults);

  let appearanceWarning = '';
  const sessionPromise = openReaderSession({
    kind,
    id: kind === 'source' ? bookId : id,
    engine: 'epub',
    reader: cfg,
    onError: (e) => {
      appearanceWarning = e.message;
      showErr(e);
    },
    onSaved: () => {
      if ($('message').textContent === L.error + appearanceWarning) notice('');
      appearanceWarning = '';
    },
  });

  const useNative = kind === 'source' && NATIVE_FORMATS.has(format);
  const fetchUrl = useNative ? `/api/source?id=${id}&inline=1` : `/api/reader/book?id=${id}&kind=${kind}`;
  const early = window.__bbEarlyBook?.url === fetchUrl ? window.__bbEarlyBook.promise : null;
  if (early) delete window.__bbEarlyBook;
  const cacheOpts = {
    cacheName: cfg.cache?.name,
    maxBytes: cfg.cache?.max_book_bytes,
    maxEntries: cfg.cache?.max_entries,
  };
  let preloadedBook = null;
  try {
    if (window.parent && window.parent !== window && window.parent.__BOOKBRIDGE_ACTIVE_BOOK__?.id === bookId) {
      preloadedBook = window.parent.__BOOKBRIDGE_ACTIVE_BOOK__;
    }
  } catch {
    preloadedBook = null;
  }
  const bookFetchPromise = early
    ? early.then((r) => (r && r.ok ? r : fetchBookCached(fetchUrl, cacheOpts)))
    : fetchBookCached(fetchUrl, cacheOpts);
  const [br, lr, session] = await Promise.all([
    bookFetchPromise,
    kind === 'source' && !preloadedBook
      ? fetch(`/api/library/book?id=${bookId}`, { credentials: 'same-origin' }).catch(() => null)
      : Promise.resolve(null),
    sessionPromise,
  ]);
  if (!br.ok) throw Error('HTTP ' + br.status);
  const blob = await br.blob();
  const fileName = useNative ? `book.${format}` : 'book.epub';
  const fileMime = useNative ? MIME_BY_FORMAT[format] : 'application/epub+zip';
  const bookFile = new File([blob], fileName, { type: fileMime });

  const viewer = $('viewer');
  viewer.innerHTML = '';
  const view = document.createElement('foliate-view');
  view.style.display = 'block';
  view.style.width = '100%';
  view.style.height = '100%';
  viewer.append(view);

  {
    let openTimer;
    try {
      await Promise.race([
        view.open(bookFile),
        new Promise((_, rej) => {
          openTimer = setTimeout(
            () => rej(Error(window.BookBridge.message('error_open_timeout'))),
            EP.open_timeout_ms,
          );
        }),
      ]);
    } finally {
      clearTimeout(openTimer);
    }
  }

  const book = view.book;
  const spineCount = Array.isArray(book?.sections) ? book.sections.length : 1;
  const fixedLayout = Boolean(view.isFixedLayout);

  let savedCfi = null;
  let serverOpenedMs = 0;
  let saveBlocked = false;
  const requestedCfi = params.get('cfi');
  if (typeof requestedCfi === 'string' && /^epubcfi\(.+\)$/.test(requestedCfi)) {
    savedCfi = requestedCfi;
  }
  if (preloadedBook) {
    if (typeof preloadedBook.openedAtMs === 'number' && Number.isFinite(preloadedBook.openedAtMs)) {
      serverOpenedMs = preloadedBook.openedAtMs;
    } else if (typeof preloadedBook.opened === 'number' && Number.isFinite(preloadedBook.opened)) {
      serverOpenedMs = preloadedBook.opened > 1e12 ? preloadedBook.opened : preloadedBook.opened * 1000;
    }
    if (!savedCfi && preloadedBook.location?.type === 'epub_cfi' && typeof preloadedBook.location.value === 'string' && preloadedBook.location.value) {
      savedCfi = preloadedBook.location.value;
    }
  } else if (lr) {
    if (lr.ok) {
      const d = await lr.json();
      if (typeof d?.openedAtMs === 'number' && Number.isFinite(d.openedAtMs)) {
        serverOpenedMs = d.openedAtMs;
      } else if (typeof d?.opened === 'number' && Number.isFinite(d.opened)) {
        serverOpenedMs = d.opened > 1e12 ? d.opened : d.opened * 1000;
      }
      if (!savedCfi && d?.location?.type === 'epub_cfi' && typeof d.location.value === 'string' && d.location.value) {
        savedCfi = d.location.value;
      }
    } else if (lr.status === 404 || lr.status === 400) {
      saveBlocked = true;
      notice(L.error + 'HTTP ' + lr.status);
    } else {
      console.warn('Book metadata load failed with HTTP', lr.status);
    }
  }
  // Prefer local position whenever it is strictly newer than the server/preloaded opened timestamp
  // (including synced writes during rapid close -> reopen before library refresh completes), or when server has no CFI.
  if (!requestedCfi && kind === 'source' && !saveBlocked) {
    try {
      const rawLocal = localStorage.getItem('bb.loc.' + bookId);
      const localLoc = rawLocal ? JSON.parse(rawLocal) : null;
      const isNewerLocal = Boolean(
        localLoc &&
          typeof localLoc.ts === 'number' &&
          localLoc.ts > serverOpenedMs &&
          (!localLoc.synced || Boolean(preloadedBook)),
      );
      if (localLoc && typeof localLoc.value === 'string' && /^epubcfi\(.+\)$/.test(localLoc.value) && (!savedCfi || isNewerLocal)) {
        savedCfi = localLoc.value;
      }
    } catch {}
  }
  let font = session.settings.font_size ?? EP.font_default;
  const clampFont = (v) => Math.min(EP.font_max, Math.max(EP.font_min, v));

  let lastCfi = null;
  let lastRelocate = null;
  let currentSection = 0;
  let restored = false;
  let wide = innerWidth >= cfg.spread_min_width;
  let selText = '';
  let paper = null;
  let searchGen = 0;
  let hasSearchHighlights = false;
  let searchJumping = false;
  function clearSearchHighlights() {
    if (!hasSearchHighlights) return;
    hasSearchHighlights = false;
    searchJumping = false;
    try { view.clearSearch?.(); } catch {}
  }
  const loadedDocs = new Map();

  function clearNativeSelection(notifyHost = false) {
    for (const [doc] of loadedDocs) {
      doc?.defaultView?.getSelection?.()?.removeAllRanges?.();
    }
    selText = '';
    window.dispatchEvent(new CustomEvent(window.BookBridge.events.selectionLocal, { detail: { text: '' } }));
    if (notifyHost && window.parent !== window) {
      window.parent.postMessage({ type: window.BookBridge.events.selection, text: '' }, location.origin);
    }
  }
  const clearSelection = () => clearNativeSelection(true);
  const onAnnotationsEvent = (e) => {
    if (e?.detail?.clearSelection) clearNativeSelection(false);
  };
  window.addEventListener(window.BookBridge.events.annotations, onAnnotationsEvent);

  function themeColors() {
    const cs = getComputedStyle(document.documentElement);
    return {
      surface: cs.getPropertyValue('--color-surface').trim() || 'Canvas',
      ink: cs.getPropertyValue('--color-ink').trim() || 'CanvasText',
      accent: cs.getPropertyValue('--color-primary-text').trim() || cs.getPropertyValue('--color-primary').trim() || 'currentColor',
      highlight: cs.getPropertyValue('--highlight-yellow').trim() || cs.getPropertyValue('--color-primary-soft').trim() || 'gold',
    };
  }

  function applyRendererStyles() {
    if (!view.renderer) return;
    const c = themeColors();
    const px = font * (paper?.scale || 1);
    const compactView = innerWidth < 600;
    const h1Cap = compactView ? Math.min(34, Math.round(px * 1.38)) : Math.min(44, Math.round(px * 1.48));
    const h2Cap = compactView ? Math.min(28, Math.round(px * 1.22)) : Math.min(36, Math.round(px * 1.3));
    const rules = [
      `html, body { background: ${c.surface} !important; color: ${c.ink} !important; overflow-wrap: break-word; -webkit-touch-callout: none; --bb-noteref-ink: ${c.accent}; }`,
      ...(fixedLayout
        ? []
        : [
            `html { font-size: ${px}px !important; text-rendering: optimizeLegibility; font-kerning: normal; font-variant-ligatures: common-ligatures; -webkit-font-smoothing: antialiased; orphans: 2; widows: 2; }`,
            `body { font-size: 1rem !important; height: auto !important; min-height: 0 !important; overflow: visible !important; }`,
            `body, body section, body article, body main, body div { max-height: none !important; }`,
            `body, body * { max-width: 100% !important; box-sizing: border-box !important; }`,
            `h1, h2, h3, h4, h5, h6 { line-height: 1.25; break-after: avoid; page-break-after: avoid; hyphens: auto; -webkit-hyphens: auto; -webkit-hyphenate-limit-before: 3; -webkit-hyphenate-limit-after: 3; margin-top: 1.25em; margin-bottom: 0.55em; }`,
            `h1 { font-size: min(1.4em, ${h1Cap}px) !important; }`,
            `h2 { font-size: min(1.25em, ${h2Cap}px) !important; }`,
            `img, video, canvas { max-width: 100% !important; max-height: calc(var(--bb-col-h, 96vh) - 18px) !important; height: auto !important; object-fit: contain !important; break-inside: avoid !important; page-break-inside: avoid !important; }`,
            `svg { max-width: 100% !important; max-height: calc(var(--bb-col-h, 96vh) - 18px) !important; height: auto !important; break-inside: avoid !important; page-break-inside: avoid !important; }`,
            `figure, picture, .cover, .illustration, .plate, p:has(> img:only-child), p:has(> a:only-child > img:only-child) { break-inside: avoid !important; page-break-inside: avoid !important; margin-inline: 0 !important; text-align: center; }`,
            `figure > img, p:has(> img:only-child) > img, p:has(> a:only-child > img:only-child) > a > img { display: block !important; margin: 0.65em auto !important; }`,
            `figcaption { font-size: 0.86em; line-height: 1.4; opacity: 0.78; margin-top: 0.4em; break-before: avoid; page-break-before: avoid; }`,
            `blockquote, pre, tr { break-inside: avoid; page-break-inside: avoid; }`,
            `hr { border: 0; height: 1px; background: currentColor; opacity: 0.22; width: 35%; margin: 1.5em auto; }`,
            `table { max-width: 100% !important; border-collapse: collapse; margin: 0.85em auto; font-size: 0.92em; word-break: break-word; }`,
            `th, td { padding: 0.3em 0.55em; border-bottom: 1px solid color-mix(in srgb, currentColor 18%, transparent); }`,
            `pre, code { white-space: pre-wrap !important; overflow-wrap: anywhere !important; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.88em; }`,
            `pre { padding: 0.7em 0.95em; border-radius: 6px; background: color-mix(in srgb, currentColor 6%, transparent); line-height: 1.45; }`,
            `sup, sub { line-height: 0 !important; }`,
            `a.bb-noteref { position: relative !important; display: inline !important; font-size: 0.7em !important; font-weight: 600 !important; line-height: 0 !important; vertical-align: 0.4em !important; padding: 0.06em 0.28em !important; margin-inline: 0.08em 0.02em !important; min-width: 0 !important; border-radius: 999px !important; text-decoration: none !important; background: color-mix(in srgb, currentColor 9%, transparent) !important; color: var(--bb-noteref-ink, inherit) !important; font-variant-numeric: tabular-nums !important; white-space: nowrap !important; }`,
            `sup > a.bb-noteref, a.bb-noteref > sup { font-size: 1em !important; vertical-align: baseline !important; }`,
            `sup:has(> a.bb-noteref) { font-size: 0.7em !important; vertical-align: 0.4em !important; line-height: 0 !important; }`,
            `a.bb-noteref::after { content: "" !important; position: absolute !important; left: 50% !important; top: 50% !important; transform: translate(-50%, -50%) !important; min-width: 44px !important; height: 28px !important; }`,
          ]),
    ].join('\n');
    if (typeof view.renderer.setStyles === 'function') {
      view.renderer.setStyles(rules);
    }
    for (const [doc] of loadedDocs) {
      if (doc?.defaultView) {
        window.dispatchEvent(
          new CustomEvent(window.BookBridge.events.contentStyle, {
            detail: { root: doc.body, fixed: fixedLayout },
          }),
        );
      }
    }
  }

  function applyLayoutAttributes() {
    if (!view.renderer) return;
    paper?.refresh();
    vc.dataset.readingMode = curMode;
    // Default 'auto' uses one centered book column (0px asymmetry across all font sizes & short chapters); 'double' enables 2-page spread.
    const twoCols = paper?.active ? paper.columns === 2 : curSpread === 'double' && wide;
    vc.dataset.columns = twoCols && curMode !== 'vertical' ? '2' : '1';

    if (fixedLayout) {
      if ('spread' in view.renderer) {
        view.renderer.spread = curSpread === 'single' ? 'none' : curSpread === 'double' ? 'both' : 'auto';
      }
      applyRendererStyles();
      return;
    }

    const measureEm = Number(document.documentElement.dataset.readerMeasure) || 32;
    const rawInline = Math.round(measureEm * font * (paper?.scale || 1));
    const compact = innerWidth < 600;
    const maxInline = compact ? innerWidth : Math.min(innerWidth, Math.max(520, rawInline));
    const rawGapPct = Number(document.documentElement.dataset.readerMarginGap) || (compact ? 8 : 5);
    const gapPct = compact ? Math.max(8, rawGapPct) : rawGapPct;
    const rawPadPx = Number(document.documentElement.dataset.readerMarginPad) || (compact ? 18 : 24);
    const padPx = compact ? Math.max(18, rawPadPx) : rawPadPx;
    const setAttr = (name, val) => {
      if (view.renderer.getAttribute(name) !== val) view.renderer.setAttribute(name, val);
    };
    view.renderer.removeAttribute('no-touch-drag');
    setAttr('animated', '');
    setAttr('tap-slop', String(G.max_move_px));
    setAttr('prev-label', L.previous);
    setAttr('next-label', L.next);
    setAttr('animation-ms', String(G.page_turn_animation_ms));
    setAttr('snap-ms', String(G.drag_snap_ms ?? 220));
    setAttr('lock-ms', String(G.page_turn_lock_ms));
    setAttr('flow', curMode === 'vertical' ? 'scrolled' : 'paginated');
    setAttr('max-column-count', twoCols && curMode !== 'vertical' ? '2' : '1');
    setAttr('max-inline-size', `${maxInline}px`);
    setAttr('gap', `${gapPct}%`);
    setAttr('margin', `${padPx}px`);
    applyRendererStyles();
    syncTouch();
    if (typeof view.renderer.columns === 'number') {
      vc.dataset.columns = curMode !== 'vertical' && view.renderer.columns === 2 ? '2' : '1';
    }
  }

  const previewSectionCache = new Map();
  const findTocLabelForSection = (secIdx) => {
    const sec = book?.sections?.[secIdx];
    const secId = typeof sec?.id === 'string' ? sec.id.split('#')[0] : '';
    const stack = Array.isArray(book?.toc) ? [...book.toc] : [];
    while (stack.length) {
      const it = stack.shift();
      if (!it) continue;
      const hrefBase = typeof it.href === 'string' ? it.href.split('#')[0] : '';
      if (hrefBase && secId && (secId === hrefBase || secId.endsWith('/' + hrefBase) || hrefBase.endsWith('/' + secId))) {
        return (it.label || it.title || '').trim();
      }
      if (Array.isArray(it.subitems)) stack.unshift(...it.subitems);
    }
    return '';
  };

  const locateSectionByFraction = (frac) => {
    const sections = Array.isArray(book?.sections) ? book.sections : [];
    const secCount = Math.max(1, sections.length || spineCount);
    const weights = sections.length
      ? sections.map((s) => (s?.linear === 'no' ? 0 : Math.max(1, Number(s?.size) || 1)))
      : Array.from({ length: secCount }, () => 1);
    const totalWeight = weights.reduce((a, b) => a + b, 0) || secCount;
    const target = Math.max(0, Math.min(totalWeight, frac * totalWeight));
    let acc = 0;
    for (let i = 0; i < weights.length; i++) {
      const w = weights[i];
      if (w <= 0) continue;
      if (target <= acc + w || i === weights.length - 1) {
        return { secIdx: i, withinFrac: Math.max(0, Math.min(0.99, (target - acc) / w)), secCount };
      }
      acc += w;
    }
    return { secIdx: Math.max(0, secCount - 1), withinFrac: 0.99, secCount };
  };

  const progress = createReaderProgress({
    reader: cfg,
    onError: showErr,
    navigate: async (value) => {
      clearSelection();
      const frac = Math.max(0, Math.min(1, value / Math.max(1, cfg.navigation.progress_steps)));
      await view.goToFraction(frac);
    },
    preview: async (value, signal) => {
      const stepsTotal = Math.max(1, cfg.navigation.progress_steps);
      const frac = Math.max(0, Math.min(1, value / stepsTotal));
      const pct = Math.round(frac * 100);
      const { secIdx, withinFrac, secCount } = locateSectionByFraction(frac);
      let cached = previewSectionCache.get(secIdx);
      if (!cached) {
        const sec = book?.sections?.[secIdx];
        let heading = findTocLabelForSection(secIdx);
        let text = '';
        if (sec && typeof sec.createDocument === 'function') {
          const d = await sec.createDocument();
          if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
          if (!heading) {
            heading = (d?.querySelector?.('h1,h2,h3,title')?.textContent || '').replace(/\s+/g, ' ').trim();
          }
          text = (d?.body?.textContent || '').replace(/\s+/g, ' ').trim();
        }
        cached = { heading: heading || window.BookBridge.text(L, 'position', { unit: L.section, current: secIdx + 1, total: secCount }), text };
        previewSectionCache.set(secIdx, cached);
        while (previewSectionCache.size > 12) {
          previewSectionCache.delete(previewSectionCache.keys().next().value);
        }
      }
      const maxChars = Math.min(220, Math.max(120, cfg.navigation.preview_chars || 180));
      const startOffset = cached.text.length > maxChars ? Math.floor(withinFrac * (cached.text.length - maxChars)) : 0;
      const snapped = startOffset > 0 ? cached.text.indexOf(' ', startOffset) : 0;
      const sliceAt = snapped > 0 && snapped < startOffset + 24 ? snapped + 1 : startOffset;
      const excerpt = (sliceAt > 0 ? '…' : '') + cached.text.slice(sliceAt, sliceAt + maxChars).trim();
      return {
        heading: cached.heading,
        excerpt: excerpt || L.preview_scan,
        caption: `${window.BookBridge.text(L, 'progress_percent', { percent: pct })} · ${secIdx + 1}/${secCount}`,
      };
    },
  });

  function syncProgress() {
    if (!lastRelocate) return;
    const secIdx = lastRelocate.section?.current ?? currentSection ?? 0;
    const secTotal = lastRelocate.section?.total ?? spineCount;
    const frac = Number.isFinite(lastRelocate.fraction) ? lastRelocate.fraction : secIdx / Math.max(1, secTotal);
    const pct = Math.max(0, Math.min(100, Math.round(frac * 100)));
    const locCur = lastRelocate.location?.current;
    const locTot = lastRelocate.location?.total;
    const text = (k, v) => window.BookBridge.text(L, k, v);
    const views = { percent: text('progress_percent', { percent: pct }) };
    if (locTot > 0 && Number.isFinite(locCur)) {
      views.screen = text('progress_screen', { current: Math.min(locTot, locCur + 1), total: locTot });
      views.book = text('progress_book', { current: Math.min(locTot, locCur + 1), total: locTot });
    }
    const paginator = view.renderer;
    const pageTotal = paginator?.pages > 2 ? paginator.pages - 2 : 0;
    const pageCur = paginator?.pages > 2 ? Math.max(1, Math.min(pageTotal, paginator.page)) : 0;
    if (pageTotal) {
      views.chapter = text('progress_chapter', { section: secIdx + 1, current: pageCur, total: pageTotal });
    }
    progress.update({
      page: secIdx + 1,
      total: Math.max(1, secTotal),
      unit: L.section,
      percent: pct,
      views,
      value: Math.round(frac * cfg.navigation.progress_steps),
      max: cfg.navigation.progress_steps,
    });
  }

  const touchAction = () =>
    curMode === 'vertical'
      ? 'pan-y'
      : !fixedLayout || (paper?.zoom || 1) <= N.pdf_swipe_scale_tolerance
        ? 'none'
        : 'pan-x pan-y';
  const syncTouch = () => {
    vc.dataset.zoomed = String(fixedLayout && (paper?.zoom || 1) > 1);
    const ta = touchAction();
    for (const { doc } of view.renderer?.getContents?.() || []) {
      if (doc?.documentElement) doc.documentElement.style.touchAction = ta;
      if (doc?.body) doc.body.style.touchAction = ta;
    }
  };

  // Reflowable text uses silky 60fps GPU scale preview during 2-finger pinch and commits one anchor-locked reflow on release.
  const reflowZoom = !fixedLayout;
  let previewFont = font;
  let pinchRaf = 0;
  let pinchPreviewActive = false;
  const clearPinchPreview = () => {
    if (pinchRaf) {
      cancelAnimationFrame(pinchRaf);
      pinchRaf = 0;
    }
    if (!pinchPreviewActive) return;
    pinchPreviewActive = false;
    viewer.style.transform = '';
    viewer.style.transformOrigin = '';
    viewer.style.willChange = '';
  };
  const zoom = createReaderZoom({
    reader: cfg,
    min: reflowZoom ? EP.font_min : cfg.zoom.min,
    max: reflowZoom ? EP.font_max : cfg.zoom.max,
    current: () => (reflowZoom ? (pinchPreviewActive ? previewFont : font) : paper?.zoom || 1),
    canWheel: () => (reflowZoom ? false : curMode === 'pages'),
    isEnabled: isZoomGesturesEnabled,
    formatHud: reflowZoom ? (v) => `${Math.round(v)} ${L.pixels}` : undefined,
    apply: (value, x, y) => {
      if (reflowZoom) {
        previewFont = value;
        if (zoom.pinching) {
          pinchPreviewActive = true;
          const ratio = Math.max(0.5, Math.min(2.2, value / Math.max(1, font)));
          const box = viewer.getBoundingClientRect();
          const ox = Number.isFinite(x) ? Math.max(0, Math.min(box.width, x - box.left)) : box.width / 2;
          const oy = Number.isFinite(y) ? Math.max(0, Math.min(box.height, y - box.top)) : box.height / 2;
          if (!pinchRaf) {
            pinchRaf = requestAnimationFrame(() => {
              pinchRaf = 0;
              if (!pinchPreviewActive) return;
              viewer.style.willChange = 'transform';
              // Lock horizontal origin to 50% so reflowable text scales centrally without drifting left/right during pinch.
              viewer.style.transformOrigin = `50% ${oy}px`;
              viewer.style.transform = `translate3d(0,0,0) scale(${ratio})`;
            });
          }
          return;
        }
        clearPinchPreview();
        setFont(Math.round(value));
        return;
      }
      if (!paper?.sheet) return;
      paper.zoomTo(value, x, y);
      syncTouch();
    },
    onPinchEnd: (value) => {
      if (!reflowZoom) return;
      const target = Math.round(value);
      clearPinchPreview();
      previewFont = target;
      setFont(target);
    },
    settle: () => {
      if (reflowZoom && pinchPreviewActive) {
        const target = Math.round(previewFont);
        clearPinchPreview();
        setFont(target);
        return;
      }
      if (!reflowZoom && paper) session.set('zoom', Math.round(paper.zoom * 100) / 100);
    },
    reset: () => {
      clearPinchPreview();
      if (reflowZoom) {
        resetView();
        return;
      }
      const box = vc.getBoundingClientRect();
      paper.zoomTo(1, box.left, box.top);
      session.set('zoom', null);
      syncTouch();
    },
  });
  zoom.bind($('readingSurface'));

  const isPerBookOverride = () => document.documentElement.dataset.readerBookOverride === 'true';
  const persistGlobalReaderSetting = (patch) => {
    window.BookBridge.request('/api/reader/appearance', { merge: true, overrides: patch }, L.save_error).catch(() => {});
  };

  const resetView = () => {
    document.documentElement.dataset.readerBookOverride = 'false';
    session.set('font_size', null);
    session.set('zoom', null);
    paper?.reset();
    window.BookBridge.request('/api/reader/appearance', undefined, L.state_error)
      .then((app) => {
        const gSize = Number(app?.values?.font_size);
        const targetSize = Number.isInteger(gSize) && gSize >= EP.font_min && gSize <= EP.font_max ? gSize : EP.font_default;
        font = targetSize;
        applyLayoutAttributes();
        syncFontControls();
        syncTouch();
      })
      .catch(() => {
        font = EP.font_default;
        applyLayoutAttributes();
        syncFontControls();
        syncTouch();
      });
  };

  const syncZoom = configureReaderZoom({
    label: L.font_size,
    choices: Array.from(
      { length: Math.floor((EP.font_max - EP.font_min) / EP.font_step) + 1 },
      (_, i) => {
        const n = EP.font_min + i * EP.font_step;
        return [String(n), `${n} ${L.pixels}`];
      },
    ),
    value: font,
    format: (n) => `${n} ${L.pixels}`,
    change: (val) => setFont(Number(val)),
    resetLabel: L.reset_view,
    reset: resetView,
    onError: showErr,
  });

  function syncFontControls() {
    syncZoom(font);
    $('smaller').disabled = font <= EP.font_min;
    $('larger').disabled = font >= EP.font_max;
  }

  function setFont(value) {
    const next = clampFont(value);
    if (next !== font) {
      font = next;
      if (isPerBookOverride()) {
        session.set('font_size', font);
      } else {
        if (session.has('font_size')) session.set('font_size', null);
        persistGlobalReaderSetting({ font_size: font });
      }
      applyLayoutAttributes();
      if (paper?.active) paper.refresh(true);
    }
    syncFontControls();
  }

  // Sync per-book override indicator on boot and mirror global paper changes when not isolated to this book.
  document.documentElement.dataset.readerBookOverride = String(session.has('font_size') || session.has('paper'));
  $('paperFormat')?.addEventListener('change', () => {
    const val = $('paperFormat')?.value;
    if (!val) return;
    if (!isPerBookOverride()) {
      if (session.has('paper')) session.set('paper', null);
      persistGlobalReaderSetting({ paper: val });
    }
  });

  syncFontControls();

  $('themeStylesheet').addEventListener('load', () => {
    try {
      applyRendererStyles();
    } catch (err) {
      showErr(err);
    }
  });

  window.addEventListener(window.BookBridge.events.appearance, (e) => {
    try {
      if (e.detail?.resetBookOverrides) {
        resetView();
        return;
      }
      if (e.detail?.reflow) applyLayoutAttributes();
      else applyRendererStyles();
    } catch (err) {
      showErr(err);
    }
  });

  function announceLocation() {
    if (!tornDown && lastCfi) {
      window.dispatchEvent(
        new CustomEvent(window.BookBridge.events.location, {
          detail: {
            location: { type: 'epub_cfi', value: lastCfi },
            caption: `${L.section} ${$('page').value}`,
            persist: kind === 'source' && !saveBlocked && restored,
          },
        }),
      );
    }
  }

  window.addEventListener(window.BookBridge.events.navigate, (e) => {
    const loc = e.detail?.location;
    if (loc?.type === 'epub_cfi' && typeof loc.value === 'string' && loc.value.startsWith('epubcfi(')) {
      if (loc.value === lastCfi) return;
      clearSelection();
      view.goTo(loc.value).catch(showErr);
    }
  });

  const step = (dir) => {
    clearSelection();
    const p = dir < 0 ? view.prev() : view.next();
    if (p && typeof p.catch === 'function') p.catch(showErr);
  };

  const bindInput = createReaderInput({
    gestures: G,
    canTurn: () => Boolean(view.renderer),
    canSwipe: () => fixedLayout && curMode !== 'vertical' && Boolean(view.renderer) && !zoom.busy && (paper?.zoom || 1) <= N.pdf_swipe_scale_tolerance,
    canWheel: () => curMode !== 'vertical' && Boolean(view.renderer) && (!fixedLayout || (paper?.zoom || 1) <= N.pdf_swipe_scale_tolerance),
    hasSelection: () => {
      for (const doc of loadedDocs.keys()) {
        if (String(doc?.defaultView?.getSelection?.() || '').trim()) return true;
      }
      return Boolean(selText);
    },
    step,
    zoomIn: () => setFont(clampFont(font + EP.font_step)),
    zoomOut: () => setFont(clampFont(font - EP.font_step)),
    zoomReset: resetView,
  });
  bindInput($('readingSurface'), ['pointerdown', 'pointercancel', 'pointerup', 'wheel']);
  bindInput(document, ['keydown']);

  function selectionDetail(doc, index, frame) {
    const win = doc.defaultView;
    const selection = win?.getSelection?.();
    const range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null;

    return {
      text: String(selection || ''),
      range,
      root: doc.body || doc.documentElement,
      scope: `epub:${index}`,
      frame,
      // Foliate attaches its overlay after load, before the first paint.
      get overlayer() {
        return view.renderer?.getContents?.().find((x) => x.doc === doc)?.overlayer;
      },
    };
  }

  view.addEventListener('external-link', (e) => {
    e.preventDefault();
  });

  view.addEventListener('link', (e) => {
    const fnApi = window.BookBridge?.footnotes;
    const { a, href } = e.detail || {};
    if (!fnApi || !href) return;
    const resolved = view.book?.resolveHref?.(href);
    const targetSection = Number.isInteger(resolved?.index) ? view.book?.sections?.[resolved.index] : null;
    const isNotesSection = Boolean(targetSection && targetSection.linear === 'no');
    const handled = fnApi.handleLink({
      a,
      href,
      doc: a?.ownerDocument || document,
      isNotesSection,
      getCurrentLocation: () => lastCfi || lastRelocate?.cfi || currentSection,
      goTo: (target) => view.goTo(target).catch(showErr),
      resolveTarget: async () => {
        if (!targetSection) return null;
        if (resolved.index === currentSection && a?.ownerDocument && typeof resolved.anchor === 'function') {
          return resolved.anchor(a.ownerDocument);
        }
        if (typeof targetSection.createDocument === 'function') {
          const targetDoc = await targetSection.createDocument();
          if (typeof resolved.anchor === 'function') return resolved.anchor(targetDoc);
          return targetDoc?.body || targetDoc;
        }
        return null;
      },
    });
    if (handled) e.preventDefault();
  });

  view.addEventListener('load', (e) => {
    const { doc, index } = e.detail || {};
    const docRoot = doc?.body || doc?.documentElement;
    if (!docRoot) return;
    sanitizeChapterDoc(doc);
    const fnApi = window.BookBridge?.footnotes;
    for (const a of doc.querySelectorAll('a[href*="#"]')) {
      const href = a.getAttribute('href') || '';
      if (fnApi?.classifyLink) {
        const info = fnApi.classifyLink({ a, href, doc });
        if (info.isFootnote && !info.isBacklink) a.classList.add('bb-noteref');
        continue;
      }
      const txt = (a.textContent || '').trim();
      const epubType = a.getAttributeNS?.('http://www.idpf.org/2007/ops', 'type') || a.getAttribute('epub:type') || '';
      const rt = `${epubType} ${a.getAttribute('role') || ''} ${a.getAttribute('type') || ''}`;
      if (/backlink/i.test(rt)) continue;
      if (/noteref|\bnote\b/i.test(rt) || a.closest('sup') || /^(?:\[\d{1,4}\]|\(\d{1,4}\)|\*{1,4}|†|‡)$/u.test(txt)) {
        a.classList.add('bb-noteref');
      }
    }
    const frame = doc.defaultView?.frameElement || null;
    frame?.removeAttribute?.('title');

    for (const [prevDoc, dispose] of loadedDocs) {
      if (prevDoc !== doc && !prevDoc.defaultView) {
        dispose();
        loadedDocs.delete(prevDoc);
      }
    }

    const detail = selectionDetail(doc, index, frame);
    window.dispatchEvent(
      new CustomEvent(window.BookBridge.events.contentReady, {
        detail: Object.assign(detail, { fixed: fixedLayout }),
      }),
    );

    const win = doc.defaultView;
    const unbindInput = bindInput(doc, undefined, frame);
    const unbindZoom = zoom.bind(doc, frame);
    const ta = touchAction();
    if (doc.documentElement) doc.documentElement.style.touchAction = ta;
    if (doc.body) doc.body.style.touchAction = ta;

    let selEmitTimer = 0;
    let docDragging = false;
    let pendingSelect = false;
    const emitSelectionNow = () => {
      const d = selectionDetail(doc, index, frame);
      selText = d.text;
      window.dispatchEvent(new CustomEvent(window.BookBridge.events.selectionLocal, { detail: d }));
    };
    const onSelect = () => {
      const t = String(win?.getSelection?.() || '');
      selText = t;
      clearTimeout(selEmitTimer);
      const trimmed = t.trim();
      if (!trimmed) {
        pendingSelect = false;
        emitSelectionNow();
        return;
      }
      if (docDragging) {
        pendingSelect = true;
        return;
      }
      selEmitTimer = setTimeout(() => {
        if (!docDragging) emitSelectionNow();
      }, G.selection_debounce_ms);
    };

    const emitWordLookup = (clientX, clientY) => {
      if (!doc.body) return false;
      const hit = wordAtPoint(doc, clientX, clientY);
      if (!hit) return false;
      try {
        const s = win?.getSelection?.();
        if (s) {
          s.removeAllRanges();
          s.addRange(hit.range);
        }
      } catch {}
      selText = hit.word;
      window.dispatchEvent(
        new CustomEvent(window.BookBridge.events.selectionLocal, {
          detail: {
            text: hit.word,
            range: hit.range,
            root: doc.body,
            scope: `epub:${index}`,
            frame,
            lang: doc.documentElement?.lang || view.language?.canonical || '',
            mode: 'tap',
          },
        }),
      );
      return true;
    };

    let tapStart = null;
    let longPressTimer = 0;
    let lastPointerType = 'mouse';
    const clearLongPress = () => {
      clearTimeout(longPressTimer);
      longPressTimer = 0;
    };
    const finishDrag = () => {
      if (!docDragging) return;
      docDragging = false;
      if (pendingSelect) {
        pendingSelect = false;
        clearTimeout(selEmitTimer);
        selEmitTimer = setTimeout(() => {
          if (!docDragging) emitSelectionNow();
        }, 0);
      }
    };

    const onPointerDown = (ev) => {
      clearLongPress();
      lastPointerType = ev.pointerType || 'mouse';
      if (hasSearchHighlights && !ev.target?.closest?.('a,button,input,select,textarea,[contenteditable]')) {
        clearSearchHighlights();
      }
      if (ev.button !== 0 && ev.pointerType === 'mouse') {
        tapStart = null;
        return;
      }
      if (ev.button === 0 && ev.pointerType !== 'touch') {
        docDragging = true;
        pendingSelect = false;
      }
      if (ev.target?.closest?.('a,button,input,select,textarea,[contenteditable]')) {
        tapStart = null;
        return;
      }
      tapStart = {
        x: ev.clientX,
        y: ev.clientY,
        id: ev.pointerId,
        hadSel: Boolean(String(win?.getSelection?.() || '').trim()),
      };
      if (ev.pointerType !== 'mouse' && !tapStart.hadSel) {
        longPressTimer = setTimeout(() => {
          if (!tapStart || tapStart.id !== ev.pointerId) return;
          if (String(win?.getSelection?.() || '').trim()) return;
          if (window.__bbLastTurnAt && Date.now() - window.__bbLastTurnAt < 350) return;
          emitWordLookup(ev.clientX, ev.clientY);
        }, G.long_press_ms);
      }
    };

    const onPointerMove = (ev) => {
      if (!tapStart || tapStart.id !== ev.pointerId) return;
      if (Math.hypot(ev.clientX - tapStart.x, ev.clientY - tapStart.y) > G.max_move_px) {
        clearLongPress();
      }
    };

    const onPointerUp = (ev) => {
      const start = tapStart;
      clearLongPress();
      tapStart = null;
      finishDrag();
      // Mobile proximity tap for compact superscript footnotes (same pointer, zero prior/current selection, not on a link/control).
      if (
        ev &&
        start &&
        ev.pointerType === 'touch' &&
        ev.pointerId === start.id &&
        !start.hadSel &&
        !zoom.busy &&
        !zoom.recentlyPinched() &&
        !String(win?.getSelection?.() || '').trim() &&
        !ev.target?.closest?.('a,button,input,select,textarea,[contenteditable]') &&
        Math.hypot(ev.clientX - start.x, ev.clientY - start.y) <= G.max_move_px
      ) {
        let best = null;
        let bestDist = 22;
        for (const ref of doc.querySelectorAll('a.bb-noteref')) {
          const r = ref.getBoundingClientRect();
          if (!r.width && !r.height) continue;
          const dx = ev.clientX < r.left ? r.left - ev.clientX : ev.clientX > r.right ? ev.clientX - r.right : 0;
          const dy = ev.clientY < r.top ? r.top - ev.clientY : ev.clientY > r.bottom ? ev.clientY - r.bottom : 0;
          const dist = Math.hypot(dx, dy);
          if (dist < bestDist) {
            bestDist = dist;
            best = ref;
          }
        }
        if (best) {
          ev.preventDefault();
          ev.stopPropagation();
          best.click();
        }
      }
    };
    const onPointerCancel = () => {
      clearLongPress();
      finishDrag();
    };

    const onDblClick = (ev) => {
      if (lastPointerType !== 'mouse') return;
      if (ev.target?.closest?.('a,button,input,select,textarea,[contenteditable]')) return;
      if (!isTapZonesLocked()) {
        const box = $('readingSurface')?.getBoundingClientRect();
        if (box && box.width > 0) {
          const gx = ev.clientX + (frame?.getBoundingClientRect().left || 0) - box.left;
          if (gx <= box.width * G.edge_fraction || gx >= box.width * (1 - G.edge_fraction)) return;
        }
      }
      emitWordLookup(ev.clientX, ev.clientY);
    };

    const onRelocateCancel = () => {
      clearLongPress();
      tapStart = null;
    };
    view.addEventListener('relocate', onRelocateCancel);

    doc.addEventListener('selectionchange', onSelect);
    win?.addEventListener('mouseup', onPointerUp);
    win?.addEventListener('touchend', onSelect);
    window.addEventListener('pointerup', finishDrag, true);
    window.addEventListener('pointercancel', onPointerCancel, true);
    doc.addEventListener('pointerdown', onPointerDown, true);
    doc.addEventListener('pointermove', onPointerMove, true);
    doc.addEventListener('pointercancel', onPointerCancel, true);
    doc.addEventListener('pointerup', onPointerUp, true);
    doc.addEventListener('dblclick', onDblClick);

    const disposeDoc = () => {
      clearLongPress();
      clearTimeout(selEmitTimer);
      docDragging = false;
      pendingSelect = false;
      unbindInput();
      unbindZoom();
      view.removeEventListener('relocate', onRelocateCancel);
      doc.removeEventListener('selectionchange', onSelect);
      win?.removeEventListener('mouseup', onPointerUp);
      win?.removeEventListener('touchend', onSelect);
      window.removeEventListener('pointerup', finishDrag, true);
      window.removeEventListener('pointercancel', onPointerCancel, true);
      doc.removeEventListener('pointerdown', onPointerDown, true);
      doc.removeEventListener('pointermove', onPointerMove, true);
      doc.removeEventListener('pointercancel', onPointerCancel, true);
      doc.removeEventListener('pointerup', onPointerUp, true);
      doc.removeEventListener('dblclick', onDblClick);
    };
    loadedDocs.set(doc, disposeDoc);

    if (!fixedLayout) liftBackdrops(doc);
    applyRendererStyles();
  });

  let positionFallback = false;

  view.addEventListener('relocate', (e) => {
    const detail = e.detail;
    if (!detail) return;
    const moved = Boolean(lastCfi && detail.cfi && detail.cfi !== lastCfi);
    lastRelocate = detail;
    if (detail.cfi) lastCfi = detail.cfi;
    if (moved) {
      clearSelection();
      if (hasSearchHighlights && !searchJumping) {
        clearSearchHighlights();
      }
    }
    if (Number.isInteger(detail.section?.current)) {
      currentSection = detail.section.current;
      $('page').value = currentSection + 1;
    }
    noticeOnce('');
    if (!fixedLayout && typeof view.renderer?.columns === 'number') {
      vc.dataset.columns = curMode !== 'vertical' && view.renderer.columns === 2 ? '2' : '1';
      vc.dataset.singlePage = String((view.renderer?.pages ?? 0) <= 3);
    }
    syncProgress();
    if (restored) {
      if (positionFallback && moved) positionFallback = false;
      if (!positionFallback) announceLocation();
    }
  });

  // Initial layout & position restore
  vc.dataset.readingMode = curMode;
  paper = configureReaderPaper({
    reader: cfg,
    session,
    getSpread: () => curSpread,
    reflow: !fixedLayout,
    allowZoom: fixedLayout,
    measure: () => 0,
    onChange: () => {
      if (!tornDown) applyLayoutAttributes();
    },
    onError: showErr,
  });
  vc.dataset.zoomed = String(paper.zoom > 1);
  applyLayoutAttributes();

  if (savedCfi) {
    try {
      await view.init({ lastLocation: savedCfi });
    } catch {
      positionFallback = true;
      notice(L.position_reset);
      await view.init({ showTextStart: false });
    }
  } else {
    await view.init({ showTextStart: false });
  }
  restored = true;
  applyRendererStyles();
  delete document.documentElement.dataset.readerBooting;
  delete document.documentElement.dataset.readerLoading;
  if (!positionFallback) announceLocation();
  noticeOnce('');

  async function savePrefs() {
    mSel.disabled = sSel.disabled = true;
    const payload = { mode: curMode, spread: curSpread };
    try {
      const data = await persistReaderPreferences(payload);
      if (tornDown) return;
      savedM = data.mode;
      savedS = data.spread;
      noticeOnce('');
    } catch (err) {
      if (tornDown) return;
      curMode = savedM;
      curSpread = savedS;
      mSel.value = savedM;
      sSel.value = savedS;
      applyLayoutAttributes();
      showErr(err);
    } finally {
      if (!tornDown) mSel.disabled = sSel.disabled = false;
    }
  }

  mSel.onchange = () => {
    curMode = mSel.value;
    applyLayoutAttributes();
    return savePrefs();
  };
  sSel.onchange = () => {
    curSpread = sSel.value;
    applyLayoutAttributes();
    return savePrefs();
  };

  $('pages').textContent = `/ ${spineCount}`;
  $('page').max = spineCount;
  $('previous').onclick = () => step(-1);
  $('next').onclick = () => step(1);
  $('page').onchange = () => {
    const n = Number($('page').value);
    if (Number.isInteger(n) && n >= 1 && n <= spineCount) {
      clearSelection();
      view.goTo(n - 1).catch(showErr);
    } else {
      $('page').value = currentSection + 1;
    }
  };
  $('smaller').onclick = () => {
    try {
      setFont(font - EP.font_step);
    } catch (err) {
      showErr(err);
    }
  };
  $('larger').onclick = () => {
    try {
      setFont(font + EP.font_step);
    } catch (err) {
      showErr(err);
    }
  };

  async function runSearch(query) {
    const g = ++searchGen;
    clearSearchHighlights();
    searchResults.textContent = L.searching;
    let firstMatch = false;
    let count = 0;
    try {
      for await (const res of view.search({ query, draw: Overlayer.highlight, drawOptions: { color: themeColors().highlight } })) {
        if (g !== searchGen || tornDown) return;
        if (res === 'done') break;
        const items = res?.subitems || (res?.cfi ? [res] : []);
        for (const item of items) {
          if (count >= EP.search_limit) break;
          count++;
          hasSearchHighlights = true;
          if (!firstMatch) {
            searchResults.textContent = '';
            firstMatch = true;
          }
          const b = document.createElement('button');
          b.type = 'button';
          b.textContent = item.excerpt || item.cfi || '';
          b.onclick = () => {
            $('readerOptions').close();
            if (item.cfi) {
              clearSelection();
              searchJumping = true;
              view.goTo(item.cfi).catch(showErr).finally(() => {
                searchJumping = false;
              });
            }
          };
          searchResults.append(b);
        }
        if (count >= EP.search_limit) break;
      }
      if (g === searchGen && !tornDown && !count) searchResults.textContent = L.search_empty;
    } catch (err) {
      if (g === searchGen && !tornDown) showErr(err);
    }
  }

  const find = () => {
    const q = $('search').value.trim();
    if (q) runSearch(q);
    else clearSearchHighlights();
  };
  $('find').onclick = find;
  $('search').onkeydown = (e) => {
    if (e.key === 'Enter') find();
  };
  $('search').addEventListener('input', () => {
    if (!$('search').value.trim()) {
      clearSearchHighlights();
      searchResults.textContent = '';
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') clearSearchHighlights();
  });

  let lastInnerW = innerWidth;
  let lastInnerH = innerHeight;
  addEventListener('resize', () => {
    const wChanged = innerWidth !== lastInnerW;
    const hDelta = Math.abs(innerHeight - lastInnerH);
    lastInnerW = innerWidth;
    lastInnerH = innerHeight;
    if (!wChanged && hDelta > 0 && hDelta < G.resize_jitter_px) return;
    const w = innerWidth >= cfg.spread_min_width;
    if (w !== wide) wide = w;
    applyLayoutAttributes();
  });

  try {
    const items = Array.isArray(book?.toc) ? book.toc : [];
    if (!items.length) {
      tocItems.textContent = L.empty_toc;
    } else {
      renderReaderToc(items, tocItems, {
        label: (it) => (it && typeof it.label === 'string' && it.label.trim()) || (it && typeof it.title === 'string' && it.title) || '—',
        target: (it) => (it?.href ? it.href : null),
        children: (it) => it?.subitems,
        navigate: async (href) => {
          clearSelection();
          await view.goTo(href);
          tocPanel.close();
        },
        onError: showErr,
      });
    }
  } catch (err) {
    tocItems.textContent = `${L.toc}: ${(err && err.message) || String(err)}`;
  }

  if (footnotesSection && footnoteItems && footnotesTitle) {
    footnotesSection.hidden = true;
  }

  const overview = {
    unit: 'section',
    get total() {
      return spineCount;
    },
    canSave: kind === 'source' && !saveBlocked,
    currentLocation: () => (lastCfi ? { type: 'epub_cfi', value: lastCfi } : null),
    current: () => currentSection,
    preview: async (n, signal) => {
      const sec = book?.sections?.[n];
      if (!sec) throw Error(L.preview_error);
      let text = '';
      if (typeof sec.createDocument === 'function') {
        const d = await sec.createDocument();
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        text = (d?.body?.textContent || '').replace(/\s+/g, ' ').trim();
      }
      const limit = cfg.navigation.preview_chars;
      return {
        text: text.slice(0, limit) || L.preview_scan,
        caption: window.BookBridge.text(L, 'position', { unit: L.section, current: n + 1, total: spineCount }),
      };
    },
    navigate: async (n) => {
      if (tornDown) throw Error(L.navigation_unavailable);
      clearSelection();
      await view.goTo(n);
    },
  };
  window.dispatchEvent(new CustomEvent(window.BookBridge.events.documentReady, { detail: overview }));

  addEventListener('pagehide', (event) => {
    if (tornDown || event.persisted) return;
    tornDown = true;
    window.removeEventListener(window.BookBridge.events.annotations, onAnnotationsEvent);
    for (const dispose of loadedDocs.values()) dispose();
    loadedDocs.clear();
    try {
      view.close?.();
    } catch {
      // Ignore close failures.
    }
    try {
      book?.destroy?.();
    } catch {
      // Ignore destroy failures.
    }
  });
} catch (err) {
  $('message').textContent =
    (L ? L.error : window.BookBridge.message('error_open_book_prefix')) + ((err && err.message) || String(err));
}

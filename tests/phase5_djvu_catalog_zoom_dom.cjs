// tests/phase5_djvu_catalog_zoom_dom.cjs — Unit & DOM verification for Phase 5 (DjVu.js engine, SSOT zoom/centering, federated streaming catalog, 10-format conversion).
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { stripTypeScriptTypes } = require('node:module');

const ROOT = path.resolve(__dirname, '..');
const { JSDOM } = require(
  process.env.BOOKBRIDGE_TEST_MODULES ||
    path.resolve(__dirname, '../../../work/ui-test-tooling/node_modules/jsdom'),
);
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

function stripTsToCjs(src) {
  let js = stripTypeScriptTypes(src, { mode: 'transform' }).replace(/\r\n/g, '\n');
  js = js.replace(/^import\s+type\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '');
  js = js.replace(/^import\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"];?\s*$/gm, (_, names, spec) => {
    const cleanNames = names.replace(/\s+as\s+/g, ': ');
    return `const {${cleanNames}} = require(${JSON.stringify(spec)});`;
  });
  js = js.replace(/^import\s+(\w+)\s+from\s+['"]([^'"]+)['"];?\s*$/gm, (_, name, spec) => {
    return `const ${name} = require(${JSON.stringify(spec)});`;
  });
  js = js.replace(/^export\s+(async\s+)?function\s+(\w+)/gm, (_, asyncKw = '', name) => {
    return `const ${name} = exports.${name} = ${asyncKw}function ${name}`;
  });
  js = js.replace(/^export\s+class\s+(\w+)/gm, (_, name) => {
    return `const ${name} = exports.${name} = class ${name}`;
  });
  js = js.replace(/^export\s+(?:const|let|var)\s+(\w+)\s*=/gm, (_, name) => {
    return `const ${name} = exports.${name} =`;
  });
  return js;
}

function loadTsModule(relPath, customMocks = {}) {
  const abs = path.join(ROOT, relPath);
  const src = fs.readFileSync(abs, 'utf8');
  const transpiled = stripTsToCjs(src);
  const mod = { exports: {} };
  const dir = path.dirname(abs);
  const localRequire = (spec) => {
    if (Object.hasOwn(customMocks, spec)) return customMocks[spec];
    if (/(?:^|\/)generated\/(?:ssot|config)$/.test(spec)) return { BOOKBRIDGE_CONFIG: config };
    const resolved = path.resolve(dir, spec) + '.ts';
    if (fs.existsSync(resolved)) {
      return loadTsModule(path.relative(ROOT, resolved), customMocks);
    }
    return require(spec);
  };
  const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', transpiled);
  fn(localRequire, mod, mod.exports, abs, dir);
  return mod.exports;
}

test('Phase 5 SSOT: 10 format families, DjVu engine, default screen layout, disabled plain-wheel zoom & federated catalog', () => {
  for (const ext of ['epub', 'pdf', 'fb2', 'txt', 'docx', 'cbz', 'mobi', 'azw3', 'html', 'htm', 'md', 'djvu', 'djv']) {
    assert.ok(config.formats.input.includes(ext), `formats.input must include ${ext}`);
  }
  const R = config.ui.reader;
  assert.equal(R.paper.default, 'screen');
  assert.equal(R.zoom.wheel_plain, false);
  assert.equal(R.zoom.gestures_enabled, true);
  assert.equal(typeof R.labels.zoom_gestures, 'string');
  assert.ok(R.labels.zoom_gestures.length > 0);

  const djvu = R.engines.find((e) => e.id === 'djvu');
  assert.ok(djvu, 'djvu engine must exist');
  assert.equal(djvu.enabled, true);
  assert.equal(djvu.module, 'djvu-reader.mjs');
  assert.deepEqual(djvu.formats, ['djvu', 'djv']);
  assert.deepEqual(djvu.scripts, ['djvujs/djvu.js']);

  assert.ok(
    Array.isArray(config.catalog.adapters) && config.catalog.adapters.some((a) => a.id === 'internet_archive'),
    'internet_archive catalog adapter must exist',
  );
  assert.ok(
    config.catalog.adapters.some((a) => a.id === 'arxiv'),
    'arxiv catalog adapter must exist',
  );
  const fed = config.catalog.federated;
  for (const k of ['adapter_timeout_ms', 'preview_max_chars', 'preview_page_chars', 'preview_max_pdf_pages']) {
    assert.equal(typeof fed[k], 'number', `catalog.federated.${k} must be number`);
  }
});

test('Phase 5 zoom.mjs: plain wheel ignored, isEnabled toggle respected, and UI controls block zoom gestures', async () => {
  const html = `
    <div id="readerBar" class="reader-bar"><button id="zoomBtn" type="button">+</button><select id="sel"></select></div>
    <button id="zoomHud" type="button" hidden></button>
    <div id="readingSurface"></div>
    <div id="readerProgress"><input id="prog" type="range" /></div>
    <dialog class="reader-dialog"><div id="dlgInner"></div></dialog>
  `;
  const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only' });
  const w = dom.window;
  const d = w.document;
  const prev = { window: global.window, document: global.document };
  Object.assign(global, { window: w, document: d });
  try {
    const { createReaderZoom } = await import(pathToFileURL(path.join(ROOT, 'static/reader/zoom.mjs')).href);
    let enabled = true;
    let scale = 1;
    const calls = [];
    const zoom = createReaderZoom({
      reader: structuredClone(config.ui.reader),
      min: 0.5,
      max: 3,
      current: () => scale,
      isEnabled: () => enabled,
      apply: (v, x, y) => {
        scale = v;
        calls.push([v, x, y]);
      },
      settle: () => {},
      reset: () => {
        scale = 1;
      },
    });
    const surface = d.getElementById('readingSurface');
    // Bind on body so surface and all UI controls share one ancestor listener without double-bubbling.
    zoom.bind(d.body);

    const fireWheel = (target, init) => {
      const ev = new w.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: -120, clientX: 50, clientY: 60, ...init });
      target.dispatchEvent(ev);
      return ev;
    };

    // 1. Plain wheel never zooms
    const plain = fireWheel(surface, {});
    assert.equal(plain.defaultPrevented, false);
    assert.equal(calls.length, 0);

    // 2. Ctrl+wheel zooms when enabled
    const ctrlOn = fireWheel(surface, { ctrlKey: true });
    assert.equal(ctrlOn.defaultPrevented, true);
    assert.equal(calls.length, 1);

    // 3. Ctrl+wheel on UI controls is ignored
    for (const el of [
      d.getElementById('zoomBtn'),
      d.getElementById('sel'),
      d.getElementById('readerBar'),
      d.getElementById('prog'),
      d.getElementById('dlgInner'),
    ]) {
      const ev = fireWheel(el, { ctrlKey: true });
      assert.equal(ev.defaultPrevented, false, `zoom must ignore ${el.id}`);
    }
    assert.equal(calls.length, 1);

    // 4. Disabling gestures stops both ctrl+wheel and two-finger pinch
    enabled = false;
    const ctrlOff = fireWheel(surface, { ctrlKey: true });
    assert.equal(ctrlOff.defaultPrevented, false);
    const p = (type, id, x, y) => {
      const e = new w.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
      Object.defineProperties(e, { pointerType: { value: 'touch' }, pointerId: { value: id } });
      surface.dispatchEvent(e);
      return e;
    };
    p('pointerdown', 1, 10, 10);
    p('pointerdown', 2, 60, 10);
    const move = p('pointermove', 2, 120, 10);
    assert.equal(move.defaultPrevented, false);
    assert.equal(calls.length, 1);
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete global[k];
      else global[k] = v;
    }
    w.close();
  }
});

test('Phase 5 djvu-reader.mjs: renders page with mobile pixel cap, OCR text layer, turns pages 1->2->1 & wires #readerBack', async () => {
  const HTML = fs.readFileSync(path.join(ROOT, 'static/reader/index.html'), 'utf8');
  const ID = 'd'.repeat(32);
  const dom = new JSDOM(HTML, {
    url: `http://127.0.0.1:8787/reader/index.html?kind=source&id=${ID}`,
    runScripts: 'outside-only',
  });
  const win = dom.window;
  const doc = win.document;

  win.BookBridgeUI = config.ui.copy;
  win.eval(fs.readFileSync(path.join(ROOT, 'static/app.js'), 'utf8'));
  win.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  win.HTMLDialogElement.prototype.close = function () { this.open = false; };
  win.ResizeObserver = class { observe() {} disconnect() {} };
  win.Worker = class {};
  Object.defineProperty(win, 'innerWidth', { value: 375, configurable: true });
  Object.defineProperty(win, 'innerHeight', { value: 667, configurable: true });
  Object.defineProperty(win.navigator, 'userAgent', { value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0)', configurable: true });
  doc.getElementById('readingSurface').getBoundingClientRect = () => ({ left: 0, top: 44, width: 375, height: 580 });
  doc.getElementById('viewerContainer').getBoundingClientRect = () => ({ left: 0, top: 44, width: 375, height: 580 });
  doc.getElementById('viewerContainer').scrollIntoView = () => {};

  // Stub HTMLCanvasElement context/toDataURL for jsdom
  const drawn = [];
  win.HTMLCanvasElement.prototype.getContext = function () {
    const canvas = this;
    const ctx = {
      imageSmoothingEnabled: false,
      imageSmoothingQuality: 'low',
      putImageData(img) {
        drawn.push({ w: canvas.width, h: canvas.height, srcW: img.width, srcH: img.height });
      },
      drawImage() {
        drawn.push({
          w: canvas.width,
          h: canvas.height,
          scaled: true,
          quality: ctx.imageSmoothingQuality,
        });
      },
    };
    return ctx;
  };
  win.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/png;base64,AA==';

  // Host frame simulation for #readerBack
  const hostMessages = [];
  Object.defineProperty(win, 'parent', {
    value: {
      postMessage(data, origin) {
        hostMessages.push({ data, origin });
      },
    },
    configurable: true,
  });

  // Mock DjVu Worker with oversized page (3000x4000 = 12M px > mobile cap) + OCR text zones
  win.DjVu = {
    Worker: class MockDjVuWorker {
      constructor() {
        this.terminated = false;
        this.doc = {
          getPagesQuantity: () => ({ run: async () => 3 }),
          getPagesSizes: () => ({
            run: async () => [
              { width: 3000, height: 4000, dpi: 300 },
              { width: 3000, height: 4000, dpi: 300 },
              { width: 3000, height: 4000, dpi: 300 },
            ],
          }),
          getPage: (n) => ({
            getImageData: () => ({
              run: async () => ({ width: 3000, height: 4000, data: new Uint8ClampedArray(16) }),
            }),
            getNormalizedTextZones: () => ({
              run: async () => [{ x: 100, y: 3600, width: 600, height: 120, text: `DjVu Page ${n} OCR` }],
            }),
            getText: () => ({ run: async () => `DjVu Page ${n} OCR` }),
          }),
          getContents: () => ({ run: async () => [{ description: 'Глава 1', url: '#p1', children: [] }] }),
          getPageNumberByUrl: (u) => ({ run: async () => (u === '#p1' ? 1 : 2) }),
        };
      }
      async createDocument() {}
      terminate() {
        this.terminated = true;
      }
    },
  };

  let statePayload = {
    settings: { paper: 'screen', scale: 'page-fit' },
    overrides: [],
    writer: null,
    seq: 0,
    warning: false,
  };
  const savedStates = [];
  win.fetch = async (url, init) => {
    const s = String(url);
    if (s.includes('/api/source')) {
      return { ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode('AT&TFORM').buffer };
    }
    if (s.includes('/api/reader/preferences')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ reader: structuredClone(config.ui.reader), mode: 'pages', spread: 'single' }),
      };
    }
    if (s.includes('/api/reader/state')) {
      if (init?.method === 'POST') {
        const body = JSON.parse(init.body);
        savedStates.push(body);
        statePayload = {
          settings: { paper: 'screen', scale: body.changes.scale ?? 'page-fit' },
          overrides: Object.keys(body.changes),
          writer: body.writer,
          seq: body.seq,
          warning: false,
        };
      }
      return { ok: true, status: 200, json: async () => statePayload };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const sharedUI = fs.readFileSync(path.join(ROOT, 'static/reader/ui.mjs'), 'utf8').replace(/^export /gm, '');
  const sessionSrc = fs.readFileSync(path.join(ROOT, 'static/reader/session.mjs'), 'utf8').replace(/^export /gm, '');
  const paperSrc = fs.readFileSync(path.join(ROOT, 'static/reader/paper.mjs'), 'utf8').replace(/^export /gm, '');
  const zoomSrc = fs.readFileSync(path.join(ROOT, 'static/reader/zoom.mjs'), 'utf8').replace(/^export /gm, '');
  const djvuSrc = fs
    .readFileSync(path.join(ROOT, 'static/reader/djvu-reader.mjs'), 'utf8')
    .replace(/^import[\s\S]*?from\s+['"][^'"]+['"];?\r?\n?/gm, '');

  const docReady = [];
  win.addEventListener(win.BookBridge.events.documentReady, (e) => docReady.push(e.detail));

  try {
    await win.eval(
      `(async()=>{${sharedUI}\n${sessionSrc}\n${paperSrc}\n${zoomSrc}\n${djvuSrc}\n})()`,
    );
    await tick(80);

    assert.equal(doc.getElementById('message').textContent, '', 'djvu-reader must initialize without error');
    assert.equal(docReady.length, 1);
    assert.equal(docReady[0].total, 3);
    assert.equal(docReady[0].current(), 0);
    assert.equal(doc.getElementById('viewerContainer').dataset.paper, 'screen');
    assert.equal(doc.getElementById('viewerContainer').dataset.measure, undefined);

    const canvas = doc.querySelector('.djvu-page-canvas');
    assert.ok(canvas, 'DjVu canvas must be rendered');
    const px = canvas.width * canvas.height;
    assert.ok(px > 0 && px <= config.ui.reader.navigation.pdf_max_canvas_pixels_mobile + 4096, `mobile canvas pixels capped (${px})`);
    assert.ok(drawn.some((d) => d.scaled && d.quality === 'high'), 'downscaled DjVu page must use high imageSmoothingQuality');

    const ocrText = doc.querySelector('.djvu-text-layer')?.textContent || '';
    assert.match(ocrText, /DjVu Page 1 OCR/);

    // Page navigation: 1 -> 2 -> 1
    doc.getElementById('next').click();
    await tick(40);
    assert.equal(docReady[0].current(), 1);
    assert.match(doc.querySelector('.djvu-text-layer')?.textContent || '', /DjVu Page 2 OCR/);
    doc.getElementById('previous').click();
    await tick(40);
    assert.equal(docReady[0].current(), 0);

    // Zoom + scales smoothly in-place (preserves canvas without flicker), updates saved state and zoomed flag
    const wrapBeforeZoom = doc.querySelector('.djvu-page-wrap');
    const canvasBeforeZoom = doc.querySelector('.djvu-page-canvas');
    const widthBeforeZoom = parseFloat(wrapBeforeZoom.style.width);
    doc.getElementById('larger').click();
    await tick(config.ui.reader.save_delay_ms + 80);
    assert.equal(doc.querySelector('.djvu-page-canvas'), canvasBeforeZoom, 'zoom must rescale in-place without tearing down canvas');
    assert.ok(parseFloat(wrapBeforeZoom.style.width) > widthBeforeZoom, 'zoom must enlarge page wrap width');
    assert.equal(doc.getElementById('viewerContainer').dataset.zoomed, 'true');
    assert.ok(savedStates.some((s) => typeof s.changes.scale === 'number'));

    // #readerBack must be visible and post host 'back' action
    const backBtn = doc.getElementById('readerBack');
    assert.equal(backBtn.hidden, false);
    backBtn.click();
    assert.ok(
      hostMessages.some((m) => m.data?.type === win.BookBridge.events.host && m.data?.action === 'back'),
      '#readerBack must emit back action',
    );
  } finally {
    win.close();
  }
});

test('Phase 5 federated-search.ts: progressive streaming emits fast source before slow source & deduplicates ISBN/title variants', async () => {
  const fed = loadTsModule('cloudflare/web-next/src/adapters/catalog/federated-search.ts');

  // Deduplication checks
  const dupes = [
    {
      id: 'gutenberg:1',
      adapterId: 'gutenberg',
      sourceLabel: 'Gutenberg',
      title: 'Moby-Dick (Illustrated)',
      author: 'Herman Melville',
      format: 'txt',
      downloadUrl: 'https://example.org/moby.txt',
      isbn: '978-0-14-243724-7',
    },
    {
      id: 'se:1',
      adapterId: 'standard_ebooks',
      sourceLabel: 'Standard Ebooks',
      title: 'Moby Dick',
      author: 'Melville, Herman',
      format: 'epub',
      downloadUrl: 'https://example.org/moby.epub',
      coverUrl: 'https://example.org/moby.jpg',
      summary: 'Call me Ishmael. Classic novel.',
      isbn: '9780142437247',
    },
    {
      id: 'ia:2',
      adapterId: 'internet_archive',
      sourceLabel: 'Internet Archive',
      title: 'DjVu Spec',
      author: 'Ivanov',
      format: 'djvu',
      downloadUrl: 'https://example.org/spec.djvu',
    },
  ];
  const merged = fed.deduplicateCatalogEntries(dupes);
  assert.equal(merged.length, 2, 'entries with same ISBN merge into 1 card');
  assert.equal(merged[0].format, 'epub', 'higher quality EPUB + cover wins primary slot');
  assert.equal(merged[0].variants.length, 2);
  assert.deepEqual(merged[0].sources.sort(), ['Gutenberg', 'Standard Ebooks']);

  // Streaming order check
  const updates = [];
  const fastAdapter = {
    id: 'fast',
    label: 'Fast',
    search: async () => [{ id: 'f1', adapterId: 'fast', sourceLabel: 'Fast', title: 'Alpha', author: 'A', format: 'epub', downloadUrl: 'https://x/a.epub' }],
    browseFeatured: async () => [],
  };
  const slowAdapter = {
    id: 'slow',
    label: 'Slow',
    search: async () => {
      await tick(90);
      return [{ id: 's1', adapterId: 'slow', sourceLabel: 'Slow', title: 'Beta', author: 'B', format: 'pdf', downloadUrl: 'https://x/b.pdf' }];
    },
    browseFeatured: async () => [],
  };

  await fed.streamFederatedSearch([fastAdapter, slowAdapter], 'test', { timeoutMs: 2000 }, (upd) => {
    updates.push(structuredClone(upd));
  });
  const firstResultIdx = updates.findIndex((u) => u.entries.length === 1);
  assert.ok(firstResultIdx >= 0, 'must emit intermediate update as soon as fast adapter completes');
  assert.equal(updates[firstResultIdx].done, false);
  assert.equal(updates[firstResultIdx].statuses.find((s) => s.id === 'fast').state, 'done');
  assert.equal(updates[firstResultIdx].statuses.find((s) => s.id === 'slow').state, 'pending');
  const last = updates.at(-1);
  assert.equal(last.done, true);
  assert.equal(last.entries.length, 2);
});

test('Phase 5 format-converter.ts: HTML and Markdown convert cleanly to valid EPUB 3 containers', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { runScripts: 'outside-only' });
  const win = dom.window;
  const JSZip = require(path.join(ROOT, 'static/reader/jszip/dist/jszip.min.js'));
  win.JSZip = JSZip;

  const prev = {
    window: global.window,
    DOMParser: global.DOMParser,
    XMLSerializer: global.XMLSerializer,
  };
  global.window = win;
  global.DOMParser = win.DOMParser;
  global.XMLSerializer = win.XMLSerializer;

  try {
    const fc = loadTsModule('cloudflare/web-next/src/lib/format-converter.ts', {
      '../generated/ssot': { BOOKBRIDGE_CONFIG: config },
    });

    const htmlContent = '<!doctype html><html><head><title>Web Treatise</title><meta name="author" content="Ada"></head><body><h1>Intro</h1><script>alert(1)</script><p onclick="evil()">Clean paragraph.</p></body></html>';
    const htmlFile = new Blob([htmlContent], { type: 'text/html' });
    htmlFile.name = 'treatise.html';
    const htmlMeta = await fc.extractMetadata(htmlFile, 'html');
    assert.equal(htmlMeta.title, 'Web Treatise');
    assert.equal(htmlMeta.author, 'Ada');
    const htmlEpub = await fc.convertToPreparedEpub(htmlFile, 'html', htmlMeta);
    assert.ok(htmlEpub, 'HTML must convert to EPUB');
    const htmlZip = await JSZip.loadAsync(await htmlEpub.arrayBuffer());
    assert.equal(await htmlZip.file('mimetype').async('string'), 'application/epub+zip');
    assert.ok(htmlZip.file('META-INF/container.xml'));
    const ch0 = await htmlZip.file('OEBPS/chapter0.xhtml').async('string');
    assert.doesNotMatch(ch0, /<script|onclick/i);
    assert.match(ch0, /Clean paragraph\./);

    const mdContent = '# Markdown Book\n\nOpening intro.\n\n## Second Chapter\n\nBody with **bold** and `code`.';
    const mdFile = new Blob([mdContent], { type: 'text/markdown' });
    mdFile.name = 'guide.md';
    const mdMeta = await fc.extractMetadata(mdFile, 'md');
    assert.equal(mdMeta.title, 'Markdown Book');
    const mdEpub = await fc.convertToPreparedEpub(mdFile, 'md', mdMeta);
    assert.ok(mdEpub, 'Markdown must convert to EPUB');
    const mdZip = await JSZip.loadAsync(await mdEpub.arrayBuffer());
    const opf = await mdZip.file('OEBPS/content.opf').async('string');
    assert.match(opf, /chapter0\.xhtml/);
    assert.match(opf, /chapter1\.xhtml/);
  } finally {
    global.window = prev.window;
    global.DOMParser = prev.DOMParser;
    global.XMLSerializer = prev.XMLSerializer;
    win.close();
  }
});

test('Phase 6 navigation.mjs: synchronous 0ms touch edge turns and tap-zones lock', async () => {
  const dom = new JSDOM(
    '<nav></nav><button id="previous"></button><button id="next"></button><main id="readingSurface"><div id="viewerContainer"><p id="text">Hello touch</p></div></main>',
    { runScripts: 'outside-only', url: 'http://127.0.0.1:8765/reader/index.html' },
  );
  const w = dom.window;
  const d = w.document;
  w.eval(fs.readFileSync(path.join(ROOT, 'static/app.js'), 'utf8'));
  const prevGlobals = { window: global.window, document: global.document, parent: global.parent, location: global.location, localStorage: global.localStorage };
  Object.assign(global, { window: w, document: d, parent: w, location: w.location, localStorage: w.localStorage });
  let prevCount = 0;
  let nextCount = 0;
  d.getElementById('previous').onclick = () => prevCount++;
  d.getElementById('next').onclick = () => nextCount++;
  d.getElementById('readingSurface').getBoundingClientRect = () => ({ left: 0, width: 400 });

  try {
    const readerCfg = structuredClone(config.ui.reader);
    const addon = readerCfg.addons.find((a) => a.id === 'navigation');
    const navMod = await import(pathToFileURL(path.join(ROOT, 'static/reader/navigation.mjs')).href);
    await navMod.install({ addon, reader: readerCfg });

    const target = d.getElementById('text');
    const touchTap = (x) => {
      for (const type of ['pointerdown', 'pointerup']) {
        const e = new w.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: 100, button: 0 });
        Object.defineProperties(e, { pointerType: { value: 'touch' }, pointerId: { value: 1 }, isPrimary: { value: true } });
        target.dispatchEvent(e);
      }
    };

    // Rapid 3 consecutive right-edge taps must turn synchronously (0ms delay -> immediately 3)
    touchTap(370);
    touchTap(370);
    touchTap(370);
    assert.equal(nextCount, 3, 'rapid touch taps must turn synchronously without waiting for dblclick');

    // Left edge tap at 25% (within edge_fraction=0.3) turns back immediately
    touchTap(100);
    assert.equal(prevCount, 1);

    // Center tap at 50% does not turn
    touchTap(200);
    assert.equal(nextCount, 3);
    assert.equal(prevCount, 1);

    // Enabling tap zone lock prevents edge turns
    navMod.setTapZonesLocked(true);
    touchTap(370);
    assert.equal(nextCount, 3, 'locked tap zones must ignore edge taps');
    navMod.setTapZonesLocked(false);
    touchTap(370);
    assert.equal(nextCount, 4);
  } finally {
    for (const [k, v] of Object.entries(prevGlobals)) {
      if (v === undefined) delete global[k];
      else global[k] = v;
    }
    w.close();
  }
});

test('Phase 6 appearance.mjs & paginator.js: 4 vertical swipe sliders + integer #pageSize + build-assets SW byte hash', () => {
  const pagSrc = fs.readFileSync(path.join(ROOT, 'static/reader/foliate/paginator.js'), 'utf8');
  assert.match(pagSrc, /#pageSize\s*=\s*0/, 'paginator must maintain integer #pageSize');
  assert.match(pagSrc, /#animCancel\s*=\s*null/, 'paginator must support interruptible animation');
  assert.match(pagSrc, /column-count['"]?\s*:\s*['"]auto['"]/, 'paginator must reset column-count to auto');
  assert.match(pagSrc, /'padding'\s*:\s*'0'/, 'paginator must reset body padding to 0');

  const appSrc = fs.readFileSync(path.join(ROOT, 'static/reader/appearance.mjs'), 'utf8');
  for (const id of ['vsliderSize', 'vsliderMargin', 'vsliderSpacing', 'vsliderBrightness']) {
    assert.ok(appSrc.includes(id), `appearance.mjs must mount vertical slider ${id}`);
  }
  assert.ok(appSrc.includes('--reader-brightness'), 'brightness slider must update --reader-brightness');
  assert.ok(appSrc.includes('readerMarginGap'), 'margin slider must sync readerMarginGap for foliate-reader');

  const buildSrc = fs.readFileSync(path.join(ROOT, 'cloudflare/scripts/build-assets.mjs'), 'utf8');
  assert.match(buildSrc, /hashObj\.update\(url\)\.update\(fs\.readFileSync\(diskPath\)\)/, 'SW hash must hash all asset file bytes');
});

test('Wave 2 navigation.mjs: rapid desktop mouse clicks advance monotonically without dropping turns', async () => {
  const dom = new JSDOM(
    '<nav></nav><button id="previous"></button><button id="next"></button><main id="readingSurface"><div id="viewerContainer"><p id="text">Rapid reader</p></div></main>',
    { runScripts: 'outside-only', url: 'http://127.0.0.1:8765/reader/index.html' },
  );
  const w = dom.window;
  const d = w.document;
  w.eval(fs.readFileSync(path.join(ROOT, 'static/app.js'), 'utf8'));
  const prevGlobals = { window: global.window, document: global.document, parent: global.parent, location: global.location, localStorage: global.localStorage };
  Object.assign(global, { window: w, document: d, parent: w, location: w.location, localStorage: w.localStorage });
  let nextCount = 0;
  d.getElementById('next').onclick = () => nextCount++;
  d.getElementById('readingSurface').getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 600 });

  try {
    const readerCfg = structuredClone(config.ui.reader);
    const addon = readerCfg.addons.find((a) => a.id === 'navigation');
    const navMod = await import(`${pathToFileURL(path.join(ROOT, 'static/reader/navigation.mjs')).href}?wave2=${Date.now()}`);
    await navMod.install({ addon, reader: readerCfg });

    const target = d.getElementById('text');
    for (let i = 0; i < 6; i++) {
      for (const type of ['pointerdown', 'pointerup']) {
        const e = new w.MouseEvent(type, { bubbles: true, cancelable: true, clientX: 375 + (i % 3), clientY: 120, button: 0 });
        Object.defineProperties(e, { pointerType: { value: 'mouse' }, pointerId: { value: 1 }, isPrimary: { value: true } });
        target.dispatchEvent(e);
      }
      if (i % 2 === 1) {
        target.dispatchEvent(new w.MouseEvent('dblclick', { bubbles: true, cancelable: true, clientX: 375 + (i % 3), clientY: 120 }));
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    await new Promise((r) => setTimeout(r, readerCfg.gestures.double_click_ms + 30));
    assert.equal(nextCount, 6, 'all 6 rapid mouse edge clicks must advance without double-click or timer cancellation');

    const pagSrc = fs.readFileSync(path.join(ROOT, 'static/reader/foliate/paginator.js'), 'utf8');
    assert.match(pagSrc, /#turnGen\s*=\s*0/, 'paginator must track turn generation');
    assert.match(pagSrc, /#queuedTurns\s*=\s*\[\]/, 'paginator must queue rapid turns');
  } finally {
    for (const [k, v] of Object.entries(prevGlobals)) {
      if (v === undefined) delete global[k];
      else global[k] = v;
    }
    w.close();
  }
});

test('Wave 2 footnotes.mjs: drawer ON by default, inline toggle syncs, jump reveals #readerReturnPill & returns', async () => {
  const dom = new JSDOM(
    '<nav></nav><dialog id="readerOptions" class="reader-dialog"><div class="dialog-content"></div></dialog><main id="readingSurface"><div id="viewerContainer"><a id="fnRef" epub:type="noteref" href="#fn1">1</a><aside id="fn1" epub:type="footnote">Примечание автора к первой главе.</aside></div></main>',
    { runScripts: 'outside-only', url: 'http://127.0.0.1:8765/reader/index.html' },
  );
  const w = dom.window;
  const d = w.document;
  w.BookBridgeUI = config.ui.copy;
  w.eval(fs.readFileSync(path.join(ROOT, 'static/app.js'), 'utf8'));
  w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  w.HTMLDialogElement.prototype.close = function () { this.open = false; };
  const prevGlobals = { window: global.window, document: global.document, parent: global.parent, location: global.location, localStorage: global.localStorage };
  Object.assign(global, { window: w, document: d, parent: w, location: w.location, localStorage: w.localStorage });

  try {
    const addon = structuredClone(config.ui.reader.addons.find((a) => a.id === 'footnotes'));
    const fnMod = await import(`${pathToFileURL(path.join(ROOT, 'static/reader/footnotes.mjs')).href}?wave2=${Date.now()}`);
    await fnMod.install({ addon, kind: 'output', id: 'f'.repeat(32) });

    assert.equal(d.querySelectorAll('dialog.reader-dialog').length, 1, 'footnotes drawer must not add extra .reader-dialog');
    const drawer = d.getElementById('readerFootnote');
    const pill = d.getElementById('readerReturnPill');
    assert.ok(drawer, 'footnote drawer element must be created');
    assert.ok(pill && pill.hidden === true, 'return pill starts hidden');
    assert.equal(w.BookBridge.footnotes.isDrawerEnabled(), true, 'drawer_default must default ON');

    const navigated = [];
    const intercepted = w.BookBridge.footnotes.handleLink({
      a: d.getElementById('fnRef'),
      href: '#fn1',
      doc: d,
      getCurrentLocation: () => 'epubcfi(/6/2!/4/2:0)',
      goTo: async (loc) => { navigated.push(loc); },
    });
    assert.equal(intercepted, true, 'footnote link must open in drawer by default');
    assert.equal(drawer.open, true);
    assert.match(drawer.querySelector('.reader-footnote-body').textContent, /Примечание автора/);

    // Clicking "Перейти к сноске в книге" navigates and reveals return pill
    drawer.querySelector('.reader-footnote-jump').click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(drawer.open, false);
    assert.deepEqual(navigated, ['#fn1']);
    assert.equal(pill.hidden, false, 'return pill must appear after jumping to footnote in book');

    // Clicking return pill pops back to original reading location and hides pill
    pill.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(navigated, ['#fn1', 'epubcfi(/6/2!/4/2:0)']);
    assert.equal(pill.hidden, true);

    // Inline drawer toggle persists global preference and syncs #readerOptions checkbox
    const inlineToggle = drawer.querySelector('.reader-footnote-toggle input');
    const optsToggle = d.querySelector('#readerOptions input[type="checkbox"]');
    inlineToggle.checked = false;
    inlineToggle.onchange();
    assert.equal(w.BookBridge.footnotes.isDrawerEnabled(), false);
    assert.equal(optsToggle.checked, false);
    assert.equal(w.localStorage.getItem('bookbridge.footnote-drawer'), 'off');
  } finally {
    for (const [k, v] of Object.entries(prevGlobals)) {
      if (v === undefined) delete global[k];
      else global[k] = v;
    }
    w.close();
  }
});

test('Wave 3 SSOT formats, 32-language multilingual search, and Apple HIG icon polish', () => {
  assert.deepEqual(Object.keys(config.language_iso3).sort(), Object.keys(config.languages).sort(), 'every language in config.languages must have an ISO3 mapping');
  assert.equal(Object.keys(config.formats.registry).length, config.formats.input.length, 'formats.registry must match formats.input');
  assert.equal(config.ui.reader.gestures.page_turn_animation_ms, 0, 'rapid turn animation default must be 0ms');
  assert.equal(config.ui.reader.default_reflow_engine, 'foliate');
  assert.equal(config.ui.reader.addons.find((a) => a.id === 'footnotes')?.drawer_default, true);

  const starterFormats = new Set(config.catalog.starter_books.map((b) => b.format));
  for (const fmt of ['epub', 'pdf', 'txt', 'djvu']) {
    assert.ok(starterFormats.has(fmt), `starter_books must include verified ${fmt} entry`);
  }

  const wikiSrc = fs.readFileSync(path.join(ROOT, 'cloudflare/web-next/src/adapters/catalog/wikisource.ts'), 'utf8');
  assert.ok(!wikiSrc.includes("!h.title.includes('/')") && !wikiSrc.includes('!h.title.includes("/")'), 'wikisource must preserve edition subpages with /');
  assert.ok(wikiSrc.includes('detectQueryScriptLanguages'), 'wikisource must detect script languages for all 32 editions');

  const olSrc = fs.readFileSync(path.join(ROOT, 'cloudflare/web-next/src/adapters/catalog/open-library.ts'), 'utf8');
  assert.ok(!olSrc.includes('LANG_MAP_ISO3'), 'open-library must use SSOT languages.ts instead of local LANG_MAP_ISO3');
  assert.ok(olSrc.includes('searchField === "author"'), 'open-library must support author field search');

  const iaSrc = fs.readFileSync(path.join(ROOT, 'cloudflare/web-next/src/adapters/catalog/internet-archive.ts'), 'utf8');
  assert.ok(!iaSrc.includes('LANG_ISO3'), 'internet-archive must use SSOT languages.ts instead of local LANG_ISO3');
  assert.ok(iaSrc.includes('creator:('), 'internet-archive must query creator for author search');

  const popSrc = fs.readFileSync(path.join(ROOT, 'cloudflare/web-next/src/components/SelectionPopover.tsx'), 'utf8');
  assert.ok(!popSrc.includes('🔊'), 'SelectionPopover must use SVG IconSpeaker instead of raw emoji');
});

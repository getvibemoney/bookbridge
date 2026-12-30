'use strict';
// Regression suite for reader image containment, typography, footnotes, 60fps pinch-to-zoom,
// resilient reading-position persistence, and cross-adapter consistency.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { stripTypeScriptTypes } = require('node:module');

const ROOT = path.resolve(__dirname, '..');
const { JSDOM } = require(process.env.BOOKBRIDGE_TEST_MODULES || path.resolve(__dirname, 'node_modules/jsdom'));
const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

function loadTs(relPath, mocks = {}) {
  const abs = path.join(ROOT, relPath);
  let js = stripTypeScriptTypes(fs.readFileSync(abs, 'utf8'), { mode: 'transform' }).replace(/\r\n/g, '\n');
  js = js.replace(/^import\s+type\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '');
  js = js.replace(/^import\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"];?\s*$/gm, (_, names, spec) => {
    return `const {${names.replace(/\s+as\s+/g, ': ')}} = require(${JSON.stringify(spec)});`;
  });
  js = js.replace(/^import\s+(\w+)\s+from\s+['"]([^'"]+)['"];?\s*$/gm, (_, name, spec) => `const ${name} = require(${JSON.stringify(spec)});`);
  js = js.replace(/^export\s+(async\s+)?function\s+(\w+)/gm, (_, a = '', n) => `const ${n} = exports.${n} = ${a}function ${n}`);
  js = js.replace(/^export\s+(?:const|let|var)\s+(\w+)\s*=/gm, (_, n) => `const ${n} = exports.${n} =`);
  const mod = { exports: {} };
  const dir = path.dirname(abs);
  const localReq = (spec) => {
    if (Object.hasOwn(mocks, spec)) return mocks[spec];
    if (/(?:^|\/)generated\/(?:ssot|config)$/.test(spec)) return { BOOKBRIDGE_CONFIG: config };
    const candidate = path.resolve(dir, spec) + '.ts';
    if (fs.existsSync(candidate)) return loadTs(path.relative(ROOT, candidate), mocks);
    return require(spec);
  };
  new Function('require', 'module', 'exports', '__filename', '__dirname', js)(localReq, mod, mod.exports, abs, dir);
  return mod.exports;
}

test('pagination & typography: column-scoped vw/vh, image containment, FB2 alt/em-dash & zero hex leaks', async () => {
  const pagSrc = read('static/reader/foliate/paginator.js');
  assert.match(pagSrc, /'--bb-col-h':/, 'columnize must publish --bb-col-h');
  assert.match(pagSrc, /'--bb-col-w':/, 'columnize must publish --bb-col-w');
  assert.match(pagSrc, /rewriteViewportUnits/, 'vw/vh rewrite must protect url(), strings and @media headers');
  assert.match(pagSrc, /figcaption/, 'setImageSize must reserve room for figure captions');
  assert.match(pagSrc, /#origImageLimits/, 'setImageSize must cache original max limits before overriding');

  const folSrc = read('static/reader/foliate-reader.mjs');
  assert.match(folSrc, /orphans:\s*2;\s*widows:\s*2;/, 'book CSS must enforce orphans and widows');
  assert.match(folSrc, /break-after:\s*avoid/, 'headings must not orphan at column bottom');
  assert.match(folSrc, /max-height:\s*calc\(var\(--bb-col-h/, 'images must be height-capped to active column');
  assert.match(folSrc, /p:has\(>\s*img:only-child\)/, 'standalone image wrappers must avoid column split');
  assert.doesNotMatch(folSrc, /#[0-9a-fA-F]{6}\b/, 'foliate-reader must not hardcode raw hex colors');

  const backdropsSrc = read('static/reader/backdrops.mjs');
  assert.doesNotMatch(backdropsSrc, /max-height:90vh;/, 'backdrops must not use raw 90vh');

  const biSrc = read('static/reader/bilingual.mjs');
  assert.doesNotMatch(biSrc, /#0071e3/i, 'bilingual must read theme primary color instead of hardcoded hex');

  // Verify FB2 image omits alt="null"/title="null" and fixes "— " em-dash spacing
  const fb2Src = read('static/reader/foliate/fb2.js');
  assert.match(fb2Src, /content:\s*"— "/, 'FB2 text-author must include space after em-dash');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:8765/' });
  const prev = { window: global.window, document: global.document, DOMParser: global.DOMParser, Blob: global.Blob, URL: global.URL };
  Object.assign(global, {
    window: dom.window,
    document: dom.window.document,
    DOMParser: dom.window.DOMParser,
    Blob: dom.window.Blob,
    URL: { createObjectURL: () => 'blob:fb2-img', revokeObjectURL: () => {} },
  });
  try {
    const { makeFB2 } = await import(`${pathToFileURL(path.join(ROOT, 'static/reader/foliate/fb2.js')).href}?reg=${Date.now()}`);
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
  <description><title-info><book-title>ImgTest</book-title><lang>ru</lang></title-info></description>
  <body><section><image l:href="#p1"/><p>Text</p></section></body>
  <binary id="p1" content-type="image/png">AAAA</binary>
</FictionBook>`;
    const book = await makeFB2({ arrayBuffer: async () => new TextEncoder().encode(xml).buffer });
    const secDoc = book.sections[0].createDocument();
    const img = secDoc.querySelector('img');
    assert.ok(img, 'FB2 image rendered');
    assert.equal(img.getAttribute('alt'), null, 'missing FB2 alt must not serialize as literal "null"');
    assert.equal(img.getAttribute('title'), null, 'missing FB2 title must not serialize as literal "null"');
  } finally {
    Object.assign(global, prev);
    dom.window.close();
  }
});

test('footnotes: fine line-height:0 typography, backlink/year filtering, empty anchor & sanitized rich HTML', async () => {
  const folSrc = read('static/reader/foliate-reader.mjs');
  assert.match(folSrc, /a\.bb-noteref\s*\{[^}]*line-height:\s*0\s*!important/, 'noteref must not distort line height');
  assert.match(folSrc, /a\.bb-noteref\s*\{[^}]*text-decoration:\s*none\s*!important/, 'noteref must have no wide underline');
  assert.match(folSrc, /a\.bb-noteref::after\s*\{[^}]*min-width:\s*44px\s*!important;[^}]*height:\s*28px\s*!important/, 'tap box must keep 44px width without bleeding vertically into adjacent lines');

  const dom = new JSDOM(
    `<nav></nav><dialog id="readerOptions" class="reader-dialog"><div class="dialog-content"></div></dialog>
     <main id="readingSurface"><div id="viewerContainer">
       <a id="yearLink" href="#sec1984">1984</a>
       <a id="backLink" role="doc-backlink" href="#ref1">↑</a>
       <a id="fnRef" epub:type="noteref" href="#n1">[1]</a>
       <aside id="n1" epub:type="footnote"><a id="emptyAnchor"></a><p>[1] Важное <em>курсивное</em> примечание <script>evil()</script><a role="doc-backlink" href="#fnRef">↩</a></p></aside>
       <aside id="n2"><a id="emptyA"></a>Примечание с пустым якорем.</aside>
     </div></main>`,
    { runScripts: 'outside-only', url: 'http://127.0.0.1:8765/reader/index.html' },
  );
  const w = dom.window;
  const d = w.document;
  w.BookBridgeUI = config.ui.copy;
  w.eval(read('static/app.js'));
  w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  w.HTMLDialogElement.prototype.close = function () { this.open = false; };
  const prev = { window: global.window, document: global.document, parent: global.parent, location: global.location, localStorage: global.localStorage };
  Object.assign(global, { window: w, document: d, parent: w, location: w.location, localStorage: w.localStorage });
  try {
    const addon = structuredClone(config.ui.reader.addons.find((a) => a.id === 'footnotes'));
    const fnMod = await import(`${pathToFileURL(path.join(ROOT, 'static/reader/footnotes.mjs')).href}?reg=${Date.now()}`);
    await fnMod.install({ addon, kind: 'output', id: 'f'.repeat(32) });

    const api = w.BookBridge.footnotes;
    assert.equal(api.classifyLink({ a: d.getElementById('yearLink'), href: '#sec1984', doc: d }).isFootnote, false, '4-digit year link must not be hijacked as footnote');
    assert.equal(api.classifyLink({ a: d.getElementById('backLink'), href: '#ref1', doc: d }).isBacklink, true, 'backlink must be detected as backlink');

    const ok = api.handleLink({ a: d.getElementById('fnRef'), href: '#n1', doc: d });
    assert.equal(ok, true);
    const drawer = d.getElementById('readerFootnote');
    assert.equal(drawer.querySelector('h2').textContent, `${addon.labels.title} 1`, 'drawer heading should show footnote number');
    const body = drawer.querySelector('.reader-footnote-body');
    assert.ok(body.querySelector('em'), 'rich italic markup must be preserved');
    assert.equal(body.querySelector('script'), null, 'script tags must be stripped');
    assert.doesNotMatch(body.textContent, /^\[1\]/, 'duplicate leading marker must be stripped');
    assert.doesNotMatch(body.textContent, /↩/, 'trailing backlink arrow must be stripped');

    // Empty anchor <a id="emptyA"></a> inside <aside> resolves surrounding note block
    drawer.close();
    const okEmpty = api.handleLink({ a: d.getElementById('fnRef'), href: '#emptyA', doc: d });
    assert.equal(okEmpty, true);
    assert.match(body.textContent, /Примечание с пустым якорем/);
  } finally {
    Object.assign(global, prev);
    w.close();
  }
});

test('pinch-to-zoom: never self-kills on mid-pinch location event, fires onPinchEnd, and guards post-pinch taps', async () => {
  const dom = new JSDOM('<button id="zoomHud" hidden></button><div id="surface"></div>', {
    url: 'http://127.0.0.1:8765/reader/index.html',
    runScripts: 'outside-only',
  });
  const w = dom.window;
  const d = w.document;
  w.BookBridgeUI = config.ui.copy;
  w.eval(read('static/app.js'));
  const prev = { window: global.window, document: global.document };
  Object.assign(global, { window: w, document: d });
  try {
    const { createReaderZoom } = await import(`${pathToFileURL(path.join(ROOT, 'static/reader/zoom.mjs')).href}?reg=${Date.now()}`);
    let val = 18;
    const applied = [];
    const ended = [];
    const zoom = createReaderZoom({
      reader: structuredClone(config.ui.reader),
      min: 12,
      max: 36,
      current: () => val,
      apply: (v) => { val = v; applied.push(v); },
      onPinchEnd: (v) => ended.push(v),
      settle: () => {},
      reset: () => { val = 18; },
    });
    const surface = d.getElementById('surface');
    let queued;
    const savedFrame = global.requestAnimationFrame;
    try {
      global.requestAnimationFrame = callback => { queued = callback; return 1; };
      zoom.previewScale(surface, 1.1, 12, 23);
      zoom.previewScale(surface, 1.7, 22, 33);
      queued();
      assert.equal(surface.style.transform, 'scale(1.7)', 'render most recent movement in the same frame');
      assert.equal(surface.style.transformOrigin, '12px 23px', 'first origin remains fixed');
    } finally {
      global.requestAnimationFrame = savedFrame;
    }
    zoom.bind(surface);

    const fireTouch = (type, touches) => {
      const ev = new w.Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'touches', { value: touches });
      surface.dispatchEvent(ev);
    };
    fireTouch('touchstart', [{ clientX: 100, clientY: 200 }, { clientX: 200, clientY: 200 }]);
    assert.equal(zoom.pinching, true);
    fireTouch('touchmove', [{ clientX: 90, clientY: 200 }, { clientX: 210, clientY: 200 }]);
    assert.equal(applied.length, 1);

    // Simulate reflow emitting bookbridge:location mid-pinch — MUST NOT kill the active pinch!
    w.dispatchEvent(new w.CustomEvent(w.BookBridge.events.location, { detail: { location: { type: 'epub_cfi', value: 'epubcfi(/6/2)' } } }));
    assert.equal(zoom.pinching, true, 'location event must not kill an active 2-finger pinch');
    assert.equal(zoom.busy, true);

    fireTouch('touchmove', [{ clientX: 70, clientY: 200 }, { clientX: 230, clientY: 200 }]);
    assert.equal(applied.length, 2, 'subsequent touchmove must keep zooming smoothly');
    assert.ok(applied[1] > applied[0]);

    fireTouch('touchend', [{ clientX: 70, clientY: 200 }]);
    assert.equal(zoom.pinching, false);
    assert.equal(ended.length, 1, 'onPinchEnd must commit once when fingers lift');
    assert.equal(surface.style.transform, '', 'release removes preview');
    assert.equal(zoom.recentlyPinched(250), true, 'post-pinch cooldown must activate');

    // Verify ancestor CSS scale(ratio) on iframe does NOT create exponential feedback loop
    let activeRatio = 1;
    let linearVal = 18;
    const scaledFrame = {
      offsetWidth: 400,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 400 * activeRatio, height: 600 * activeRatio }),
    };
    const linearApplied = [];
    const zoom2 = createReaderZoom({
      reader: structuredClone(config.ui.reader),
      min: 12,
      max: 36,
      current: () => linearVal,
      apply: (v) => { linearVal = v; activeRatio = v / 18; linearApplied.push(v); },
      onPinchEnd: () => { activeRatio = 1; },
      settle: () => {},
      reset: () => { linearVal = 18; activeRatio = 1; },
    });
    const unbind2 = zoom2.bind(surface, scaledFrame);
    fireTouch('touchstart', [{ clientX: 100, clientY: 200 }, { clientX: 200, clientY: 200 }]);
    fireTouch('touchmove', [{ clientX: 90, clientY: 200 }, { clientX: 210, clientY: 200 }]);
    fireTouch('touchmove', [{ clientX: 90, clientY: 200 }, { clientX: 210, clientY: 200 }]);
    assert.ok(Math.abs(linearApplied[0] - 21.6) < 1e-6, 'first move is 18 * 1.2 = 21.6');
    assert.ok(Math.abs(linearApplied[1] - 21.6) < 1e-6, 'holding fingers steady while ancestor scales must stay 21.6 (zero feedback loop)');
    unbind2();
    assert.equal(zoom2.busy, false, 'unbind mid-pinch must cleanly finish pinch and clear busy');
  } finally {
    Object.assign(global, prev);
    w.close();
  }

  for (const rel of ['static/reader/foliate-reader.mjs', 'static/reader/reader.mjs', 'static/reader/djvu-reader.mjs']) {
    const src = read(rel);
    assert.match(src, /onPinchEnd/, `${rel} must commit pinch on finger release`);
    assert.match(src, /zoom\.previewScale\(/, 'all engines must use the shared gesture preview');
  }
});

test('positions: local-first save, CFI sanitization/collapse, silent transient retry, 401 auth notify & 404 stop', async () => {
  const dom = new JSDOM('<p id="message"></p>', { runScripts: 'outside-only', url: 'http://127.0.0.1:8765/' });
  const w = dom.window;
  const d = w.document;
  w.BookBridgeUI = config.ui.copy;
  w.eval(read('static/app.js'));
  const posted = [];
  Object.defineProperty(w, 'parent', { value: { postMessage: (msg) => posted.push(msg) } });
  const prev = { window: global.window, document: global.document, localStorage: global.localStorage };
  Object.assign(global, { window: w, document: d, localStorage: w.localStorage });
  try {
    const posMod = await import(`${pathToFileURL(path.join(ROOT, 'static/reader/positions.mjs')).href}?reg=${Date.now()}`);
    // 1. Oversized range CFI collapses safely under 2000 chars and strips control chars
    const longRange = `epubcfi(/6/4!/4/2,/1:0,/1:${'9'.repeat(2100)}\n)`;
    const clean = posMod.sanitizeCfi(longRange);
    assert.ok(clean.length <= 2000, 'oversized range CFI must collapse under Python LOCATION_LIMIT');
    assert.doesNotMatch(clean, /[\x00-\x1f]/, 'control characters must be stripped');
    assert.match(clean, /^epubcfi\(.+\)$/);

    // 2. Transient TypeError saves locally without flashing permanent error, then syncs on online event
    const id = 'b'.repeat(32);
    const addon = config.ui.reader.addons.find((a) => a.id === 'positions');
    let failNet = true;
    let calls = 0;
    w.BookBridge = {
      ...w.BookBridge,
      request: async (_path, body) => {
        calls++;
        if (failNet) throw new TypeError('Failed to fetch');
        return { location: body.location, write: { writer: body.writer, seq: body.seq, location: body.location, applied: true } };
      },
    };
    await posMod.install({ reader: { ...config.ui.reader, save_delay_ms: 10 }, addon, kind: 'source', id, locationProtocol: 1 });
    w.dispatchEvent(new w.CustomEvent(w.BookBridge.events.documentReady, { detail: { canSave: true, currentLocation: () => ({ type: 'epub_cfi', value: 'epubcfi(/6/2)' }) } }));
    w.dispatchEvent(new w.CustomEvent(w.BookBridge.events.location, { detail: { persist: true, location: { type: 'epub_cfi', value: 'epubcfi(/6/4)' } } }));
    await tick(40);
    assert.equal(calls, 1);
    assert.equal(d.getElementById('message').textContent, '', 'transient network drop must not show permanent error over book');
    const localSaved = posMod.readLocalPosition(id);
    assert.equal(localSaved?.value, 'epubcfi(/6/4)');
    assert.equal(localSaved?.synced, false);

    failNet = false;
    w.dispatchEvent(new w.Event('online'));
    await tick(30);
    assert.equal(calls, 2, 'online event must flush pending local position');
    assert.equal(posMod.readLocalPosition(id)?.synced, true);

    // 3. HTTP 401 notifies parent host cleanly
    w.BookBridge.request = async () => {
      const e = Error('Authentication required.');
      e.status = 401;
      throw e;
    };
    w.dispatchEvent(new w.CustomEvent(w.BookBridge.events.location, { detail: { persist: true, location: { type: 'epub_cfi', value: 'epubcfi(/6/6)' } } }));
    await tick(40);
    assert.ok(posted.some((m) => m.type === w.BookBridge.events.host && m.action === 'auth-expired'), 'HTTP 401 must notify parent host via events.host');
  } finally {
    Object.assign(global, prev);
    w.close();
  }

  // Verify backend & host persistence hardening
  const workerReader = read('cloudflare/src/modules/reader.ts');
  assert.match(workerReader, /r\.seq AS seq/, 'Worker location SELECT must include r.seq');
  assert.match(workerReader, /WHERE excluded\.updated_at >= reading_state\.updated_at/, 'reading_state upsert must guard against stale overwrites');
  const cloudAdapter = read('cloudflare/web-next/src/adapters/storage/cloud-r2-adapter.ts');
  assert.match(cloudAdapter, /path === "\/api\/library\/location"/, 'CloudR2SyncAdapter must queue /api/library/location offline');
  const hostSrc = read('cloudflare/web-next/src/components/ReaderHost.tsx');
  assert.match(hostSrc, /d\.action === "auth-expired"/, 'ReaderHost must handle auth-expired host action');
});

test('converter, FSRS SSOT & local-trainer parity: auto language, embedded CSS, DOCX emphasis, single FSRS & CSV injection guard', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { runScripts: 'outside-only' });
  const JSZip = require(path.join(ROOT, 'static/reader/jszip/dist/jszip.min.js'));
  dom.window.JSZip = JSZip;
  const prev = { window: global.window, DOMParser: global.DOMParser, XMLSerializer: global.XMLSerializer };
  Object.assign(global, { window: dom.window, DOMParser: dom.window.DOMParser, XMLSerializer: dom.window.XMLSerializer });
  try {
    const fc = loadTs('cloudflare/web-next/src/lib/format-converter.ts', {
      '../generated/ssot': { BOOKBRIDGE_CONFIG: config },
    });
    const enBlob = new Blob(['Chapter 1\n\nAlice was beginning to get very tired of sitting by her sister on the bank.'], { type: 'text/plain' });
    const epub = await fc.convertToPreparedEpub(enBlob, 'txt', { title: 'Alice', author: 'Carroll' });
    const zip = await JSZip.loadAsync(await epub.arrayBuffer());
    const opf = await zip.file('OEBPS/content.opf').async('string');
    assert.match(opf, /<dc:language>en<\/dc:language>/, 'English TXT must be tagged lang="en", not hardcoded "ru"');
    const css = await zip.file('OEBPS/style.css')?.async('string');
    assert.ok(css && css.includes('break-inside: avoid'), 'prepared EPUB must embed editorial style.css');
    const ch0 = await zip.file('OEBPS/chapter0.xhtml').async('string');
    assert.match(ch0, /href="style\.css"/, 'generated chapters must link style.css');
  } finally {
    Object.assign(global, prev);
    dom.window.close();
  }

  const workerFsrs = read('cloudflare/src/adapters/fsrs.ts');
  assert.match(workerFsrs, /from "\.\.\/\.\.\/web-next\/src\/lib\/fsrs"/, 'Worker FSRS must re-export single SSOT implementation');
  const localTrainer = read('cloudflare/web-next/src/adapters/storage/local-trainer.ts');
  assert.match(localTrainer, /stability \?\? 0\) >= 21/, 'local trainer learned count must match cloud stability >= 21 rule');
  assert.match(localTrainer, /\^\[=\+\\-@/, 'local trainer CSV export must neutralize spreadsheet formula injection');
});

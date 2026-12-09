const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require(process.env.BOOKBRIDGE_TEST_MODULES || 'jsdom');

const root = path.resolve(__dirname, '..');
const config = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));

test('loader scopes reflowable addons (positions, footnotes, fonts, anchors, bilingual) to foliate engine', async () => {
  const source = fs
    .readFileSync(path.join(root, 'static/reader/loader.mjs'), 'utf8')
    .replaceAll('import(`./${addon.module}`)', 'window.fakeImport(addon.module)')
    .replaceAll('import(`./${engine.module}`)', 'window.fakeImport(engine.module)');

  const dom = new JSDOM(fs.readFileSync(path.join(root, 'static/reader/index.html'), 'utf8'), {
    runScripts: 'outside-only',
    url: 'http://127.0.0.1:8765/reader/index.html?kind=source&id=' + 'a'.repeat(32) + '&engine=foliate',
  });
  const w = dom.window;
  const cfg = structuredClone(config.ui.reader);
  const calls = [];
  w.BookBridgeUI = config.ui.copy;
  w.eval(fs.readFileSync(path.join(root, 'static/app.js'), 'utf8'));
  cfg.engines.forEach((e) => {
    e.scripts = [];
  });
  w.BookBridge = {
    ...w.BookBridge,
    preferences: async () => ({ reader: cfg, location_protocol: 1, selection_limit: 5000 }),
  };
  w.fakeImport = async (module) => ({ install: (ctx) => calls.push({ module, ctx }) });
  try {
    await w.eval('(async()=>{' + source + '})()');
    const modules = calls.map((c) => c.module);
    for (const expected of ['positions.mjs', 'footnotes.mjs', 'reader-fonts.mjs', 'anchor-letters.mjs', 'bilingual.mjs']) {
      assert.ok(modules.includes(expected), `expected ${expected} to load for foliate`);
    }
    assert.equal(w.document.documentElement.dataset.readerEngine, 'foliate');
  } finally {
    w.close();
  }
});

test('bilingual addon switches modes, injects parallel paragraphs without mutating original text, and handles unavailable translator', async () => {
  const dom = new JSDOM(fs.readFileSync(path.join(root, 'static/reader/index.html'), 'utf8'), {
    runScripts: 'outside-only',
    url: 'http://127.0.0.1:8765/reader/index.html?kind=source&id=' + 'a'.repeat(32) + '&engine=foliate',
  });
  const w = dom.window;
  const d = w.document;
  w.BookBridgeUI = config.ui.copy;
  w.eval(fs.readFileSync(path.join(root, 'static/app.js'), 'utf8'));

  let batchCalls = 0;
  let allowBatch = true;
  w.fetch = async (url, init) => {
    if (String(url).startsWith('/api/ai/config')) {
      return { ok: true, json: async () => ({ sourceLang: 'en', targetLang: 'ru' }) };
    }
    if (String(url).startsWith('/api/probe/batch')) {
      batchCalls++;
      if (!allowBatch) {
        return { ok: true, json: async () => ({ translations: [], unavailable: true, error: 'Укажите BYOK-ключ' }) };
      }
      const body = JSON.parse(init.body);
      return {
        ok: true,
        json: async () => ({
          translations: body.items.map((t) => `ПЕРЕВОД: ${t}`),
          model: 'mock-ai',
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  global.window = w;
  global.document = d;
  global.fetch = w.fetch;
  global.localStorage = w.localStorage;
  try {
    const addon = config.ui.reader.addons.find((a) => a.id === 'bilingual');
    const { install } = await import('../static/reader/bilingual.mjs');
    await install({ addon, reader: config.ui.reader });

    const toggle = d.getElementById('bilingualToggle');
    assert.ok(toggle, 'bilingualToggle created');
    toggle.click();
    const popover = d.getElementById('bilingualPopover');
    assert.equal(popover.hidden, false);

    const chapDom = new JSDOM('<html><head></head><body><p>First paragraph.</p><p>Second paragraph.</p></body></html>');
    const chapDoc = chapDom.window.document;
    w.dispatchEvent(new w.CustomEvent(w.BookBridge.events.contentReady, { detail: { root: chapDoc.body, fixed: false } }));

    // Switch to bilingual
    popover.querySelector('[data-mode="bilingual"]').click();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(batchCalls, 1);
    const translations = [...chapDoc.querySelectorAll('.bb-bi-translation')].map((n) => n.textContent);
    assert.deepEqual(translations, ['ПЕРЕВОД: First paragraph.', 'ПЕРЕВОД: Second paragraph.']);
    assert.equal(chapDoc.body.dataset.bbBiMode, 'bilingual');
    assert.equal(chapDoc.querySelector('p').textContent, 'First paragraph.');

    // Switch to translation-only mode (reuses already inserted DOM nodes without extra API call)
    popover.querySelector('[data-mode="translation"]').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(chapDoc.body.dataset.bbBiMode, 'translation');
    assert.equal(batchCalls, 1);

    // Switch back to original
    popover.querySelector('[data-mode="original"]').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(chapDoc.querySelectorAll('.bb-bi-translation').length, 0);
    assert.equal(chapDoc.body.dataset.bbBiMode, undefined);

    // Unavailable translator shows inline status cleanly
    allowBatch = false;
    popover.querySelector('[data-mode="bilingual"]').click();
    await new Promise((r) => setTimeout(r, 30));
    assert.match(popover.querySelector('.bilingual-status').textContent, /BYOK/);
    chapDom.window.close();
  } finally {
    delete global.window;
    delete global.document;
    delete global.fetch;
    delete global.localStorage;
    w.close();
  }
});

test('anchor-letters live mode marks and unwraps foliate chapter DOM without ePub global', async () => {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
    runScripts: 'outside-only',
    url: 'http://127.0.0.1:8765/reader/index.html?engine=foliate',
  });
  const w = dom.window;
  const d = w.document;
  d.documentElement.dataset.readerEngine = 'foliate';
  d.documentElement.dataset.readerAnchors = 'true';
  w.BookBridgeUI = config.ui.copy;
  w.eval(fs.readFileSync(path.join(root, 'static/app.js'), 'utf8'));

  global.window = w;
  global.document = d;
  try {
    const addon = config.ui.reader.addons.find((a) => a.id === 'anchors');
    const { install } = await import('../static/reader/anchor-letters.mjs?foliate-live');
    await install({ addon });

    const chapDom = new JSDOM('<!doctype html><html xmlns="http://www.w3.org/1999/xhtml"><head></head><body><p>Reading books</p></body></html>');
    const chapDoc = chapDom.window.document;
    w.dispatchEvent(new w.CustomEvent(w.BookBridge.events.contentReady, { detail: { root: chapDoc.body, fixed: false } }));
    await new Promise((r) => setTimeout(r, 25));

    assert.ok(chapDoc.querySelectorAll('.bb-anchor').length > 0, 'anchor spans inserted');
    assert.equal(chapDoc.querySelector('p').textContent, 'Reading books');

    d.documentElement.dataset.readerAnchors = 'false';
    w.dispatchEvent(new w.CustomEvent(w.BookBridge.events.appearance, { detail: { reflow: true } }));
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(chapDoc.querySelectorAll('.bb-anchor').length, 0, 'anchor spans cleanly unwrapped');
    assert.equal(chapDoc.querySelector('p').textContent, 'Reading books');
    chapDom.window.close();
  } finally {
    delete global.window;
    delete global.document;
    w.close();
  }
});

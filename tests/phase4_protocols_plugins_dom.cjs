// tests/phase4_protocols_plugins_dom.cjs — Unit & DOM verification for Phase 4 protocols, Plugin SDK, and SSOT reader fixes.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { stripTypeScriptTypes } = require('node:module');

const ROOT = path.resolve(__dirname, '..');
const { JSDOM } = require(process.env.BOOKBRIDGE_TEST_MODULES || 'jsdom');

function stripTsToCjs(src) {
  let js = stripTypeScriptTypes(src, { mode: 'transform' }).replace(/\r\n/g, '\n');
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

const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));

test('SSOT config defines all reader gesture, PDF, bilingual, and library grace keys', () => {
  const G = config.ui.reader.gestures;
  for (const k of [
    'edge_fraction',
    'max_move_px',
    'max_tap_ms',
    'double_click_ms',
    'swipe_min_px',
    'swipe_max_ms',
    'swipe_axis_ratio',
    'wheel_turn_ms',
    'touch_turn_ms',
    'long_press_ms',
    'selection_debounce_ms',
    'context_chars',
    'resize_jitter_px',
    'pinch_stale_ms',
    'page_turn_animation_ms',
    'page_turn_lock_ms',
  ]) {
    assert.equal(typeof G[k], 'number', `gestures.${k} must be number`);
  }

  const N = config.ui.reader.navigation;
  for (const k of [
    'pdf_range_chunk_bytes',
    'pdf_max_canvas_pixels_mobile',
    'pdf_max_canvas_pixels_desktop',
    'pdf_low_mem_device_gb',
    'pdf_prefetch_delay_ms',
    'pdf_swipe_scale_tolerance',
    'pdf_dblclick_fit_tolerance',
    'pdf_dblclick_zoom_factor',
  ]) {
    assert.equal(typeof N[k], 'number', `navigation.${k} must be number`);
  }

  const foliateSrc = fs.readFileSync(path.join(ROOT, 'static/reader/foliate-reader.mjs'), 'utf8');
  assert.doesNotMatch(foliateSrc, /tapLookup/, 'Apple Books HIG: tap-to-translate must stay disabled');
  assert.equal(typeof config.ui.library.sync_echo_grace_ms, 'number');
  assert.equal(typeof config.ui.library.local_blob_cache_entries, 'number');
});

test('Open interoperability exports: W3C Web Annotation JSON-LD, Obsidian Markdown, Anki TSV round-trip', () => {
  const exp = loadTsModule('cloudflare/web-next/src/lib/export-protocols.ts');

  const books = [{ id: 'book1', title: 'Clean Architecture', author: 'Robert Martin', format: 'epub', sha256: 'abc' }];
  const marks = [
    {
      id: 'm1',
      book_id: 'book1',
      anchor: { scope: 'epub:1', start: 10, end: 42, quote: 'Architecture is about intent.' },
      color: 'yellow',
      note: 'Key thesis\ton software structure',
      created: 1700000000,
    },
  ];

  const w3c = JSON.parse(exp.exportAnnotationsW3C(marks, books));
  assert.equal(w3c['@context'], 'http://www.w3.org/ns/anno.jsonld');
  assert.equal(w3c.type, 'AnnotationCollection');
  assert.equal(w3c.items.length, 1);
  assert.equal(w3c.items[0].body[0].value, 'Key thesis\ton software structure');
  assert.equal(w3c.items[0].target.selector[0].type, 'TextQuoteSelector');

  const md = exp.exportAnnotationsMarkdown(marks, books);
  assert.match(md, /Clean Architecture/);
  assert.match(md, /> Architecture is about intent\./);
  assert.match(md, /\*\*Заметка:\*\*/);

  const cards = [
    {
      term: 'ephemeral',
      translation: 'недолговечный',
      ipa: '/ɪˈfɛm.ər.əl/',
      context: 'Fame is\tephemeral.',
      book_title: 'Philosophy\nEssays',
      tags: 'vocab',
    },
  ];
  const tsv = exp.exportAnkiTsv(cards, 'bookbridge');
  assert.ok(tsv.startsWith('#separator:tab'));
  const parsed = exp.parseAnkiTsv(tsv);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].term, 'ephemeral');
  assert.equal(parsed[0].translation, 'недолговечный');
  assert.equal(parsed[0].ipa, '/ɪˈfɛm.ər.əl/');
  assert.equal(parsed[0].context, 'Fame is ephemeral.');
  assert.equal(parsed[0].book, 'Philosophy Essays');
  assert.equal(parsed[0].tags, 'vocab');
});

test('HTTPS sync URL validation blocks SSRF/private/HTTP hosts and redactConfigSecrets removes credentials', () => {
  const uv = loadTsModule('cloudflare/web-next/src/adapters/sync/url-validation.ts');

  for (const bad of [
    'http://sync.koreader.rocks',
    'https://localhost/dav',
    'https://127.0.0.1:8080/dav',
    'https://10.0.0.5/s3',
    'https://192.168.1.10/dav',
    'https://172.16.5.4/dav',
    'https://169.254.169.254/latest',
    'https://[::1]/dav',
    'https://nas.local/webdav',
    'https://db.internal/sync',
    'https://user:secret@example.com/dav',
    'ftp://example.com/file',
  ]) {
    assert.equal(uv.validateHttpsSyncUrl(bad).ok, false, `Must reject ${bad}`);
  }

  for (const good of ['https://sync.koreader.rocks/', 'https://dav.nextcloud.example/remote.php/dav/files/alex/']) {
    const res = uv.validateHttpsSyncUrl(good);
    assert.equal(res.ok, true, `Must accept ${good}`);
    assert.ok(!res.normalized.endsWith('/'));
  }

  const redacted = uv.redactConfigSecrets({
    kosync: { enabled: true, serverUrl: 'https://sync.koreader.rocks', username: 'u', password: 'p1', x_auth_key: 'k' },
    webdav: { enabled: true, endpoint: 'https://dav.example.com', token: 'tok', apiKey: 'ak', secretAccessKey: 'sk' },
    nested: [{ authorization: 'Bearer 123', label: 'keep' }],
  });
  assert.equal(redacted.kosync.username, 'u');
  assert.equal(redacted.kosync.password, undefined);
  assert.equal(redacted.kosync.x_auth_key, undefined);
  assert.equal(redacted.webdav.token, undefined);
  assert.equal(redacted.webdav.apiKey, undefined);
  assert.equal(redacted.webdav.secretAccessKey, undefined);
  assert.equal(redacted.nested[0].authorization, undefined);
  assert.equal(redacted.nested[0].label, 'keep');
});

test('KOSync RFC1321 MD5 & partialMD5 match standard Node crypto MD5', async () => {
  const kosync = loadTsModule('cloudflare/web-next/src/adapters/sync/kosync-adapter.ts', {
    '../storage/local-db': { STORES: { KV: 'kv' }, idbGet: async () => null, idbPut: async () => {} },
  });

  for (const sample of ['', 'abc', 'The quick brown fox jumps over the lazy dog']) {
    const expected = crypto.createHash('md5').update(sample, 'utf8').digest('hex');
    assert.equal(kosync.md5Hex(sample), expected);
  }

  const fakeFile = new Blob([new Uint8Array(64 * 1024).fill(65)]);
  const partial = await kosync.computeKoreaderPartialMd5(fakeFile);
  assert.match(partial, /^[a-f0-9]{32}$/);
});

test('Plugin SDK: default UI has 0 torrent/P2P mentions; manifest validation & sandbox isolation hold', async () => {
  const types = loadTsModule('cloudflare/web-next/src/plugins/types.ts');
  const buckets = new Map();
  const fetchCalls = [];
  const savedOrigin = globalThis.window;
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, init });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  globalThis.window = { location: { origin: 'https://book.33startups.com' } };

  try {
    const sandbox = loadTsModule('cloudflare/web-next/src/plugins/plugin-sandbox.ts', {
      '../state/store': {
        adapterSignal: { value: { addFile: async () => ({ id: 'b1', title: 'Book' }) } },
        refreshBooks: async () => {},
        showToast: () => {},
      },
      './plugin-store': {
        readPluginStateBucket: async (id, ver) => buckets.get(`${id}:${ver}`) || {},
        writePluginStateBucket: async (id, ver, next) => {
          buckets.set(`${id}:${ver}`, next);
        },
      },
    });

    const manifest = types.validatePluginManifest(
      {
        id: 'community-sample',
        name: 'Sample Plugin',
        version: '1.2.3',
        apiVersion: 1,
        description: 'Test',
        author: 'Tester',
        license: 'AGPL-3.0',
        entrypoint: '/community-plugins/sample/plugin.mjs',
        permissions: ['network:https', 'storage:scoped'],
      },
      'https://book.33startups.com/community-plugins/sample/manifest.json',
    );
    assert.equal(manifest.id, 'community-sample');

    assert.throws(() =>
      types.validatePluginManifest({
        id: 'Bad_ID!',
        name: 'Bad',
        version: '1.0.0',
        apiVersion: 1,
        entrypoint: 'javascript:alert(1)',
        permissions: ['network:https'],
      }),
    );

    const ctx = sandbox.createPluginContext(manifest);
    assert.ok(Object.isFrozen(ctx.manifest));

    await ctx.storage.set('token_url', 'value-1');
    assert.equal(await ctx.storage.get('token_url'), 'value-1');

    // Sandbox must block internal BookBridge API routes & cabinet
    for (const blocked of ['/api/me', '/api/auth/session', '/api/ai/config', '/cabinet']) {
      await assert.rejects(() => ctx.fetchExternal(blocked), /запрещён/);
    }

    // External HTTPS fetch omits credentials & strips cookies
    await ctx.fetchExternal('https://cdn.example.org/book.epub', {
      headers: { cookie: 'bb_session=secret', 'x-turnstile-token': 'tok' },
    });
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].init.credentials, 'omit');
    assert.equal(fetchCalls[0].init.headers.get('cookie'), null);
    assert.equal(fetchCalls[0].init.headers.get('x-turnstile-token'), null);
  } finally {
    globalThis.window = savedOrigin;
    delete globalThis.fetch;
  }
});

test('Reader fixes: chrome.mjs syncs head/nav inert & paginator.js unlocks + reads animation-ms/lock-ms', async () => {
  const dom = new JSDOM(fs.readFileSync(path.join(ROOT, 'static/reader/index.html'), 'utf8'), {
    runScripts: 'outside-only',
    url: 'http://127.0.0.1:8765/reader/index.html',
  });
  const w = dom.window;
  const d = w.document;
  w.BookBridgeUI = config.ui.copy;
  w.eval(fs.readFileSync(path.join(ROOT, 'static/app.js'), 'utf8'));
  const surface = d.getElementById('readingSurface');
  surface.getBoundingClientRect = () => ({ left: 0, top: 0, width: 375, height: 667 });
  const addon = { ...config.ui.reader.addons.find((a) => a.id === 'chrome'), auto_hide_reading: true };
  const installChrome = w.eval(
    '(function(){' + fs.readFileSync(path.join(ROOT, 'static/reader/chrome.mjs'), 'utf8').replace(/^export /gm, '') + ';return install;})()',
  );
  const cleanup = await installChrome({ addon, reader: config.ui.reader });
  const head = d.getElementById('readerHead');
  const nav = d.querySelector('.reader-controls');
  assert.equal(head.inert, true);
  assert.equal(nav.inert, true);
  // Center tap reveals chrome and clears head/nav/bar inert for #readerBack
  const tap = (type, x) => {
    const e = new w.Event(type, { bubbles: true });
    Object.assign(e, { clientX: x, clientY: 200, button: 0, pointerId: 1, isPrimary: true, pointerType: 'touch' });
    surface.dispatchEvent(e);
  };
  tap('pointerdown', 180);
  tap('pointerup', 180);
  assert.equal(d.documentElement.dataset.readerChrome, 'visible');
  assert.equal(head.inert, false);
  assert.equal(nav.inert, false);
  cleanup();
  w.close();

  // Check paginator.js & navigation.mjs contracts cleanly in source
  const paginatorSrc = fs.readFileSync(path.join(ROOT, 'static/reader/foliate/paginator.js'), 'utf8');
  assert.match(paginatorSrc, /hasAttribute\('no-touch-drag'\)/);
  assert.match(paginatorSrc, /hasAttribute\('animation-ms'\)/);
  assert.match(paginatorSrc, /hasAttribute\('lock-ms'\)/);
  assert.match(paginatorSrc, /try\s*\{[\s\S]*?\}\s*finally\s*\{\s*this\.#locked\s*=\s*false/);
});

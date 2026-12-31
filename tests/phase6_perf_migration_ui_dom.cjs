// tests/phase6_perf_migration_ui_dom.cjs — Phase 2 regression tests for instant startup/book-open, cloud migration, SW cache isolation, and UI layout fixes.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');
const { JSDOM } = require(process.env.BOOKBRIDGE_TEST_MODULES || 'jsdom');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const config = JSON.parse(read('config.json'));
const ts = require(path.join(ROOT, 'cloudflare/node_modules/typescript'));

function loadTs(relPath, mocks = {}) {
  const source = read(relPath);
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  const mod = { exports: {} };
  const fn = new Function('require', 'module', 'exports', compiled.outputText);
  fn((spec) => {
    if (Object.hasOwn(mocks, spec)) return mocks[spec];
    throw Error('Unexpected import in test: ' + spec);
  }, mod, mod.exports);
  return mod.exports;
}

test('Service Worker preserves book and cover caches across deploys and clears only user caches on sign-out', async () => {
  const rawSw = read('cloudflare/web/cloud-sw.js')
    .replaceAll('{{CACHE_VERSION}}', 'v2-new')
    .replace('{{PRECACHE_JSON}}', '["/"]');

  const store = new Map([
    ['bookbridge-cloud-v1-old', { deleted: false }],
    ['bookbridge-cloud-v2-new', { deleted: false }],
    ['bookbridge-books-v1', { deleted: false }],
    ['bookbridge-covers-v1', { deleted: false }],
  ]);

  const listeners = {};
  const sandbox = {
    self: {
      location: { origin: 'https://book.33startups.com' },
      skipWaiting: () => Promise.resolve(),
      clients: { claim: () => Promise.resolve() },
      addEventListener: (type, fn) => { listeners[type] = fn; },
    },
    caches: {
      keys: async () => [...store.keys()],
      delete: async (k) => store.delete(k),
      open: async () => ({ addAll: async () => {}, put: async () => {} }),
      match: async () => undefined,
    },
    URL,
    Promise,
  };
  vm.runInNewContext(rawSw, sandbox);

  let waitPromise = Promise.resolve();
  listeners.activate({ waitUntil: (p) => { waitPromise = p; } });
  await waitPromise;

  assert.equal(store.has('bookbridge-cloud-v1-old'), false, 'stale shell cache must be removed on activate');
  assert.equal(store.has('bookbridge-cloud-v2-new'), true, 'active shell cache must stay');
  assert.equal(store.has('bookbridge-books-v1'), true, 'cached user books must survive app deploy');
  assert.equal(store.has('bookbridge-covers-v1'), true, 'cached book covers must survive app deploy');

  listeners.message({ data: { type: 'clear-user-cache' }, waitUntil: (p) => { waitPromise = p; } });
  await waitPromise;

  assert.equal(store.has('bookbridge-books-v1'), false, 'sign-out must clear user book cache');
  assert.equal(store.has('bookbridge-covers-v1'), false, 'sign-out must clear user cover cache');
  assert.equal(store.has('bookbridge-cloud-v2-new'), true, 'sign-out must keep static app shell cache');
});

test('Cloud migration excludes ghost blobs, isolates per-book errors, never resurrects deleted books, and remembers migrated hashes', async () => {
  const lsData = new Map();
  const prev = { fetch: global.fetch, localStorage: global.localStorage, window: global.window };
  global.localStorage = {
    getItem: (k) => (lsData.has(k) ? lsData.get(k) : null),
    setItem: (k, v) => { lsData.set(k, String(v)); },
    removeItem: (k) => { lsData.delete(k); },
  };
  global.window = {};

  const requests = [];
  global.fetch = async (url, init = {}) => {
    requests.push({ url, method: init.method || 'GET', body: init.body });
    if (url === '/api/books' && init.method === 'POST') {
      const payload = JSON.parse(String(init.body));
      if (payload.sha256 === 'hash_deleted') {
        assert.equal(payload.restore, false, 'migration must send restore:false');
        return new Response(JSON.stringify({ id: 'c_del', sha256: payload.sha256, r2Key: 'k', uploaded: false, skippedDeleted: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (payload.sha256 === 'hash_already_uploaded') {
        return new Response(JSON.stringify({ id: 'c_up', sha256: payload.sha256, r2Key: 'k', uploaded: true }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ id: 'c_' + payload.sha256, sha256: payload.sha256, r2Key: 'k', uploaded: false }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/api/books/c_hash_fail/file' && init.method === 'PUT') {
      return new Response(JSON.stringify({ error: 'R2 write failed' }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.startsWith('/api/books/') && init.method === 'PUT') {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url === '/api/cloud/status') {
      return new Response(JSON.stringify({ storage: { usedBytes: 100, quotaBytes: 1000 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === '/api/library/hashes') {
      return new Response(JSON.stringify({ hashes: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  try {
    const { CloudR2SyncAdapter } = loadTs('cloudflare/web-next/src/adapters/storage/cloud-r2-adapter.ts', {
      '../../generated/ssot': { BOOKBRIDGE_CONFIG: config },
      '../../lib/book-copies': {},
      '../../lib/offline-marks': { markPath: () => undefined },
      '../../lib/cloud-sync': { enqueueOfflineOp: async () => {} },
      '../../lib/cover-extractor': { extractCoverBlob: async () => null },
      '../../lib/format-converter': {
        CLOUD_FORMATS: new Set(['epub', 'pdf']),
        convertToPreparedEpub: async () => null,
        extractMetadata: async () => ({}),
        sha256BlobHex: async () => '0'.repeat(64),
      },
      '../../lib/formats': { isNativeReadableFormat: () => true, isPreparedEpubFormat: () => false },
    });

    const adapter = new CloudR2SyncAdapter();
    const localBooks = [
      { id: 'b_ghost', sha256: 'hash_ghost', title: 'Ghost', name: 'ghost.epub', format: 'epub', trashed: false, position: 0, progress: 0 },
      { id: 'b_del', sha256: 'hash_deleted', title: 'Deleted In Cloud', name: 'del.epub', format: 'epub', trashed: false, position: 0, progress: 0 },
      { id: 'b_fail', sha256: 'hash_fail', title: 'Broken Upload', name: 'fail.epub', format: 'epub', trashed: false, position: 0, progress: 0 },
      { id: 'b_ok', sha256: 'hash_ok', title: 'Good Book', name: 'ok.epub', format: 'epub', trashed: false, position: 2, pages: 10, progress: 0.2 },
      { id: 'b_up', sha256: 'hash_already_uploaded', title: 'Already In R2', name: 'up.epub', format: 'epub', trashed: false, position: 0, progress: 0 },
    ];
    const blobs = new Map([
      ['b_del', new Blob(['d'])],
      ['b_fail', new Blob(['f'])],
      ['b_ok', new Blob(['ok'])],
      ['b_up', new Blob(['u'])],
    ]);
    const fakeLocal = {
      listRawBooks: async () => localBooks,
      getOriginalBlob: async (id) => blobs.get(id) ?? null,
      getPreparedEpubBlob: async () => null,
      getCoverBlob: async () => null,
    };

    const countBefore = await adapter.countMigratableLocalBooks(fakeLocal, { userId: 'u1', knownCloudHashes: new Set() });
    assert.equal(countBefore.some((b) => b.id === 'b_ghost'), false, 'ghost book without blob must never be offered');
    assert.equal(countBefore.length, 4);

    const res = await adapter.migrateFromLocal(fakeLocal, undefined, { userId: 'u1', knownCloudHashes: new Set() });
    assert.equal(res.migrated, 2, 'Good Book + Already In R2 must succeed despite Broken Upload failing');
    assert.equal(res.skippedDeleted, 1, 'cloud-deleted book must be skipped without resurrecting');
    assert.equal(res.failed.length, 1);
    assert.equal(res.failed[0].title, 'Broken Upload');
    assert.equal(
      requests.some((r) => r.url === '/api/books/c_up/file' && r.method === 'PUT'),
      false,
      'already-uploaded cloud book must skip redundant PUT /file',
    );

    const countAfter = await adapter.countMigratableLocalBooks(fakeLocal, { userId: 'u1', knownCloudHashes: new Set() });
    assert.deepEqual(
      countAfter.map((b) => b.id),
      ['b_fail'],
      'migrated and cloud-deleted hashes must not reappear; only genuinely failed book remains retryable',
    );

    // Partial side-task failure: if /api/library/location fails with 500, book must NOT be silently marked migrated
    const origFetch = global.fetch;
    global.fetch = async (url, init = {}) => {
      if (url === '/api/library/location' && init.method === 'POST') {
        return new Response(JSON.stringify({ error: 'D1 busy' }), { status: 500, headers: { 'content-type': 'application/json' } });
      }
      return origFetch(url, init);
    };
    const partialBook = {
      id: 'b_locfail',
      sha256: 'hash_locfail',
      title: 'Location Fail',
      name: 'loc.epub',
      format: 'epub',
      trashed: false,
      position: 0,
      progress: 0.3,
      location: { type: 'epub_cfi', value: 'epubcfi(/6/4)' },
    };
    const resPartial = await adapter.migrateFromLocal(
      {
        listRawBooks: async () => [partialBook],
        getOriginalBlob: async () => new Blob(['epub']),
        getPreparedEpubBlob: async () => null,
        getCoverBlob: async () => null,
      },
      undefined,
      { userId: 'u2', knownCloudHashes: new Set() },
    );
    assert.equal(resPartial.migrated, 0, 'failed location side-task must not mark book migrated');
    assert.equal(resPartial.failed.length, 1);
    assert.match(resPartial.failed[0].error, /location:/);
    assert.equal(lsData.has('bookbridge.migratedHashes:u2'), false, 'failed side-task must not silence hash in migratedHashes');
  } finally {
    global.fetch = prev.fetch;
    global.localStorage = prev.localStorage;
    global.window = prev.window;
  }
});

test('local-api-bridge handles 204/205/304 null-body statuses, keeps EPUB file-backed as Blob, and buffers PDF/206 ranges', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    runScripts: 'outside-only',
    url: 'https://book.33startups.com/reader/index.html',
  });
  const w = dom.window;
  const arrayBufCalls = [];
  const blobCalls = [];
  const seenInits = [];

  const mockParent = {
    __BOOKBRIDGE_LOCAL_FETCH__: async (pathWithQuery, init) => {
      seenInits.push({ pathWithQuery, init });
      if (pathWithQuery.includes('s=204')) return { status: 204, statusText: 'No Content', headers: new Headers() };
      if (pathWithQuery.includes('s=205')) return { status: 205, statusText: 'Reset Content', headers: new Headers() };
      if (pathWithQuery.includes('s=304')) return { status: 304, statusText: 'Not Modified', headers: new Headers() };
      if (pathWithQuery.includes('s=206')) {
        return {
          status: 206,
          statusText: 'Partial Content',
          headers: new Headers({ 'content-type': 'application/pdf' }),
          arrayBuffer: async () => { arrayBufCalls.push('206'); return new Uint8Array([1, 2, 3]).buffer; },
          blob: async () => { blobCalls.push('206'); return new Blob([new Uint8Array([1, 2, 3])]); },
        };
      }
      return {
        status: 200,
        statusText: 'OK',
        headers: new Headers({ 'content-type': 'application/epub+zip' }),
        arrayBuffer: async () => { arrayBufCalls.push('epub'); return new Uint8Array([4, 5]).buffer; },
        blob: async () => { blobCalls.push('epub'); return new Blob([new Uint8Array([4, 5])], { type: 'application/epub+zip' }); },
      };
    },
  };
  Object.defineProperty(w, 'parent', { value: mockParent, configurable: true });
  w.Response = global.Response;
  w.Request = global.Request;
  w.Headers = global.Headers;
  w.fetch = async () => { throw Error('should not hit network'); };
  w.eval(read('cloudflare/web-next/public/local-api-bridge.js'));

  for (const status of [204, 205, 304]) {
    const r = await w.fetch(`/api/test?s=${status}`);
    assert.equal(r.status, status, `null-body status ${status} must not throw TypeError`);
  }
  const pdfRange = await w.fetch('/api/source?s=206');
  assert.equal(pdfRange.status, 206);
  assert.deepEqual(arrayBufCalls, ['206'], 'PDF 206 chunk must use arrayBuffer for PDF.js realm safety');

  const epubResp = await w.fetch('/api/source?s=epub');
  assert.equal(epubResp.status, 200);
  assert.deepEqual(blobCalls, ['epub'], 'EPUB payload must stay file-backed via blob() without arrayBuffer copy');
  assert.deepEqual(arrayBufCalls, ['206']);

  const ac = new AbortController();
  const req = new Request('https://book.33startups.com/api/source?s=epub', { method: 'GET', signal: ac.signal, credentials: 'same-origin' });
  await w.fetch(req);
  const lastCall = seenInits.at(-1);
  assert.equal(lastCall.init.credentials, 'same-origin');
  assert.ok(lastCall.init.signal, 'Request signal must be forwarded');
  w.close();
});

test('reader-fonts accepts 32-char cloud/local IDs, infers css format, and honors parent preloaded boot cache', async () => {
  const dom = new JSDOM(read('static/reader/index.html'), { runScripts: 'outside-only', url: 'https://book.33startups.com/reader/index.html' });
  const w = dom.window;
  const d = w.document;
  w.BookBridgeUI = config.ui.copy;
  w.eval(read('static/app.js'));

  const fontsAddon = config.ui.reader.addons.find((a) => a.id === 'fonts');
  const id32 = 'a'.repeat(32);
  let reqCount = 0;
  let fetchCount = 0;
  const prev = { window: global.window, document: global.document, fetch: global.fetch, createObjectURL: URL.createObjectURL };
  w.BookBridge = {
    ...w.BookBridge,
    request: async () => {
      reqCount++;
      return { fonts: [{ id: id32, name: 'Inter', format: 'ttf' }, { id: 'bad"font', name: 'Bad', format: 'woff2' }] };
    },
  };
  URL.createObjectURL = () => 'blob:https://book.33startups.com/font-32';
  global.fetch = async () => {
    fetchCount++;
    return { ok: true, blob: async () => new Blob(['ttf']) };
  };
  global.window = w;
  global.document = d;

  try {
    const mod = await import(`${pathToFileURL(path.join(ROOT, 'static/reader/reader-fonts.mjs')).href}?v=${Date.now()}`);
    await mod.install({ addon: fontsAddon });
    assert.equal(reqCount, 1);
    const rows = w.BookBridge.readerFonts.rows();
    assert.equal(rows.length, 1, '32-char hex ID must be accepted while malformed ID is rejected');
    await rows[0].prepare();
    assert.equal(fetchCount, 1);
    assert.match(rows[0].face, /format\("truetype"\)/, 'ttf format must map to truetype CSS format when css field is omitted');
  } finally {
    global.window = prev.window;
    global.document = prev.document;
    global.fetch = prev.fetch;
    URL.createObjectURL = prev.createObjectURL;
    w.close();
  }

  // Verify static/app.js preferences() uses parent.__BOOKBRIDGE_PREFERENCES__ with zero network calls when embedded
  const dom2 = new JSDOM('<!doctype html><html><body></body></html>', { runScripts: 'outside-only', url: 'https://book.33startups.com/reader/index.html' });
  const w2 = dom2.window;
  let fetchedPrefs = 0;
  w2.fetch = async () => { fetchedPrefs++; return { ok: true, json: async () => ({}) }; };
  Object.defineProperty(w2, 'parent', {
    value: { __BOOKBRIDGE_PREFERENCES__: { reader: config.ui.reader, mode: 'pages', spread: 'auto' } },
    configurable: true,
  });
  w2.BookBridgeUI = config.ui.copy;
  w2.eval(read('static/app.js'));
  const resolved = await w2.BookBridge.preferences();
  assert.equal(fetchedPrefs, 0, 'embedded iframe must reuse parent preloaded preferences without extra HTTP call');
  assert.equal(resolved.mode, 'pages');
  w2.close();
});

test('Instant-speed, D1 migration fallback, and UI anti-overlap contracts hold across backend and frontend', () => {
  const wrangler = read('cloudflare/wrangler.jsonc');
  assert.match(wrangler, /"run_worker_first":\s*\[/, 'static assets must bypass Worker via route-scoped run_worker_first');
  assert.match(wrangler, /"\/cloud\/index\.html"/, '/cloud/index.html must stay Worker-protected with CSP and no-store');

  assert.ok(config.ui.reader.navigation.pdf_range_chunk_bytes >= 1048576, 'PDF range chunks must be >= 1 MiB');
  assert.ok(config.ui.library.cover_client.auto_backfill_max_bytes <= 10485760, 'cover auto backfill must be capped <= 10 MiB');

  const booksTs = read('cloudflare/src/modules/books.ts');
  assert.match(booksTs, /b\.uploaded = 1/, '/api/library must filter out incomplete uploaded=0 ghost rows');
  assert.match(booksTs, /isMissingWorkKeyError/, 'POST /api/books must degrade gracefully if D1 migration 0004 is pending');
  assert.match(booksTs, /skippedDeleted:\s*true/, 'POST /api/books must not resurrect deleted books when restore:false');

  const shelvesTs = read('cloudflare/src/modules/shelves.ts');
  assert.match(shelvesTs, /no such table/, 'listShelvesWithBooks must not 500 if D1 migration 0004 is pending');

  const indexTs = read('cloudflare/src/index.ts');
  assert.match(indexTs, /path === "\/api\/bootstrap"/, 'Worker must expose single-round-trip /api/bootstrap');

  const workspaceTs = read('cloudflare/src/modules/workspace.ts');
  assert.match(workspaceTs, /path === "\/" \|\| path === "\/cloud\/index\.html"/, 'workspace.ts must serve /cloud/index.html with WORKSPACE_CSP');

  const cabinetJs = read('cloudflare/web/cabinet.mjs');
  assert.match(cabinetJs, /localStorage\.removeItem\("bookbridge\.lastMode"\)/, 'cabinet sign-out must clear cached user mode');
  assert.match(cabinetJs, /clear-user-cache/, 'cabinet sign-out must purge SW user caches');

  const storeTs = read('cloudflare/web-next/src/state/store.ts');
  assert.match(storeTs, /bootStatus === "error" && hydratedCloud/, 'transient bootstrap 5xx/timeout must not wipe cloud session into local mode');
  assert.match(storeTs, /bootStatus === "banned"/, '403 banned account must surface explicit toast');
  assert.match(storeTs, /lastUser\.id !== sessionUser\.id/, 'external account switch must clear previous account state');
  assert.match(storeTs, /clearClientUserCaches/, 'sign-out must purge appearanceCache and reader.preferences.v1');

  const foliateJs = read('static/reader/foliate-reader.mjs');
  assert.match(foliateJs, /__BOOKBRIDGE_ACTIVE_BOOK__/, 'foliate-reader must reuse host-preloaded book metadata');
  assert.match(foliateJs, /\(!localLoc\.synced \|\| Boolean\(preloadedBook\)\)/, 'newer synced local CFI must override stale preloadedBook on rapid close->reopen');
  assert.doesNotMatch(foliateJs, /else if \(lr\.status === 404 \|\| lr\.status === 400\)[\s\S]{0,120}else \{\s*throw Error\('HTTP ' \+ lr\.status\)/, 'transient /api/library/book errors must not abort already-downloaded books');

  const readerCss = read('static/reader/reader.css');
  assert.match(readerCss, /--reader-bottom-chrome:/, 'reader.css must centralize bottom chrome offset');
  assert.match(readerCss, /#message \{[^}]*top:/, '#message must stay separated at top instead of colliding with #zoomHud at bottom');
  assert.match(readerCss, /#readerBrightnessDimmer \{[^}]*z-index:\s*20/, 'brightness dimmer must stay below reader chrome (z-index 25)');

  const appShell = read('cloudflare/web-next/src/components/AppShell.tsx');
  assert.match(appShell, /env\(safe-area-inset-bottom,0px\)/, '#toast must clear notched iOS bottom tab bar');
  assert.match(appShell, /readingBook[\s\S]*top-\[calc\(0\.65rem/, '#toast while reading must stay above iframe #message and clear of SelectionPopover');

  const libraryView = read('cloudflare/web-next/src/components/LibraryView.tsx');
  assert.doesNotMatch(libraryView, /absolute right-0 bottom-0/, 'tiles/compact card menu button must not overlap title/cover via absolute positioning');
  assert.match(libraryView, /shelves\.some\(\(s\) => s\.count > 0\)/, 'empty shelves row must not crowd library screen');
  assert.equal((libraryView.match(/id="libraryQuotesQuickBtn"/g) || []).length, 1, 'one quick access to quotes');
  assert.match(libraryView, /dismissMigrationBtn/, 'migration banner must include explicit dismiss control');
  assert.match(libraryView, /Boolean\(activeShelfId\)/, 'activeShelfId must participate in hasActiveFilter');

  const bottomSheet = read('cloudflare/web-next/src/components/BottomSheet.tsx');
  assert.match(bottomSheet, /min-h-0 flex-1/, 'BottomSheet scroll body must include min-h-0 flex-1 for iOS Safari');

  const appearanceJs = read('static/reader/appearance.mjs');
  assert.match(appearanceJs, /reader-more-settings/, 'appearance panel must fold advanced/duplicate controls into collapsible details');
  assert.match(appearanceJs, /Дополнительные настройки/, 'fixed-layout details summary must use non-typography label');
});

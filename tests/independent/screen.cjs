'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const app = createRequire(require.resolve('../../cloudflare/package.json'));
const { h, render } = app('preact');
const { act } = app('preact/test-utils');
const { fixture } = require('./fixture.cjs');

async function mount(t, adapters, format = 'all', source = 'all') {
  const f = fixture();
  const doc = f.context.document;
  const old = global.document;
  global.document = doc;
  t.after(() => {
    render(null, doc.body);
    f.close();
    if (old === undefined) delete global.document;
    else global.document = old;
  });
  const blank = () => null;
  f.stub('preact/hooks', app('preact/hooks'));
  f.stub('preact/jsx-runtime', app('preact/jsx-runtime'));
  f.stub('components/Icons', new Proxy({}, { get: () => blank }));
  f.stub('components/BookCover', { BookCover: blank });
  f.stub('components/BottomSheet', { BottomSheet: blank });
  f.stub('adapters/catalog/ram-preview', {});
  f.stub('adapters/catalog/opds-universal', { listOpdsFeeds: async () => [] });
  f.stub('adapters/catalog/registry', {
    getAllCatalogAdapters: () => adapters,
    getStarterCatalogBooks: () => [],
    getEnabledAdapterIds: async () => new Set(adapters.map(x => x.id)),
    getCatalogAdapter: id => adapters.find(x => x.id === id),
  });
  const values = {
    catalogSourceId: source, catalogLangFilter: 'all', catalogFormatFilter: format,
    catalogSearchField: 'all', catalogActiveQuery: 'Darwin', catalogQueryInput: 'Darwin',
    catalogSelectedFeedId: '', viewMode: 'compact', catalogResultsCache: null,
    importingCatalogId: null,
  };
  const store = { FORMAT_FILTERS: [] };
  for (const [key, value] of Object.entries(values)) {
    store[key + 'Signal'] = { value, peek() { return this.value; } };
  }
  f.stub('state/store', store);
  const { CatalogView } = f.load('components/CatalogView');
  await act(() => render(h(CatalogView, { embedded: true }), doc.body));
  return doc;
}

function provider(id, pause, filtered = false) {
  return {
    id, label: id, enabledByDefault: true,
    async search(_, { page, pageSize }) {
      if (page === 1 && pause) await pause;
      if (page > 2) return [];
      return Array.from({ length: pageSize }, (_, i) => ({
        id: id + '-' + page + '-' + i, title: 'Darwin ' + id + ' ' + page + ' ' + i,
        author: 'Example', adapterId: id, format: filtered && page === 2 ? 'pdf' : 'epub',
      }));
    },
  };
}
const tick = () => act(() => new Promise(resolve => setImmediate(resolve)));
const more = doc => doc.querySelector('#catalogLoadMore:not(:disabled)');
const cards = doc => Array.from(doc.querySelectorAll('[data-catalog-entry]'), el => el.dataset.catalogEntry);
const size = require('../../config.json').catalog.federated.page_size;

for (const early of [false, true]) {
  test('CatalogView | ' + (early ? 'early' : 'normal') + ' next page retains both providers', async t => {
    const gate = Promise.withResolvers();
    t.after(() => gate.resolve());
    const doc = await mount(t, [provider('fast'), provider('slow', gate.promise)]);
    await tick();
    const button = early && more(doc);
    if (button) await act(() => button.click());
    gate.resolve();
    await tick();
    if (!button) {
      assert.ok(more(doc), 'no continuation after both sources finished');
      await act(() => more(doc).click());
    }
    await tick();
    const ids = cards(doc);
    assert.equal(ids.filter(x => x.startsWith('slow-1-')).length, size,
      'first page of the slow provider was dropped; total cards ' + ids.length);
    assert.equal(new Set(ids).size, 4 * size);
  });
}

test('CatalogView | a filtered-out first page still reaches PDF results on page two', async t => {
  const doc = await mount(t, [provider('mixed', null, true)], 'pdf');
  await tick();
  if (more(doc)) await act(() => more(doc).click());
  await tick();
  assert.ok(cards(doc).includes('mixed-2-0'), 'No way to reach the PDF on page two');
});

test('CatalogView | single source with sparse first page still reaches next book', async t => {
  const real = fixture();
  t.after(real.close);
  real.stub('adapters/catalog/proxy-fetch', {
    catalogFetch: async url => {
      const page = Number(new URL(url).searchParams.get('page'));
      const docs = Array.from({ length: page === 1 ? size : 1 }, (_, i) => ({
        identifier: 'single-' + page + '-' + i, creator: 'Example', format: ['EPUB'],
        title: page === 1 && i >= 11 ? '' : 'Darwin ' + page + ' ' + i,
      }));
      return Response.json({ response: { numFound: size + 1, start: (page - 1) * size, docs } });
    },
  });
  const { InternetArchiveAdapter } = real.load('adapters/catalog/internet-archive');
  const source = new InternetArchiveAdapter();
  const doc = await mount(t, [source], 'all', source.id);
  await tick();
  assert.ok(cards(doc).some(id => id.includes('single-1-0')), 'first page did not render');
  if (more(doc)) await act(() => more(doc).click());
  await tick();
  assert.ok(cards(doc).some(id => id.includes('single-2-0')), '11 results caused premature end of search');
});

test('CatalogView | a failing provider resumes on the missing page while another advances', async t => {
  const calls = [];
  const adapters = ['fast', 'slow'].map(id => ({
    id, label: id, enabledByDefault: true,
    async search(_, { page }) {
      calls.push(id + page);
      if (id === 'slow' && calls.filter(call => call === 'slow1').length === 1) throw Error('timeout');
      return page > 2 ? [] : [{ id: id + page, title: 'Darwin ' + id + page, author: 'Author', adapterId: id, format: 'pdf' }];
    },
  }));
  const doc = await mount(t, adapters);
  await tick();
  assert.deepEqual(cards(doc), ['fast1']);
  await act(() => more(doc).click());
  await tick();
  assert.deepEqual(calls, ['fast1', 'slow1', 'fast2', 'slow1']);
  assert.deepEqual(cards(doc).sort(), ['fast1', 'fast2', 'slow1']);
  await act(() => more(doc).click());
  await tick();
  assert.deepEqual(cards(doc).sort(), ['fast1', 'fast2', 'slow1', 'slow2']);
});

test('CatalogView | transient single-source outage can be retried with the same query', async t => {
  let calls = 0;
  const source = provider('retry');
  const search = source.search;
  source.search = (query, opts) => {
    if (!calls++) throw Error('temporary outage');
    return search(query, opts);
  };
  const doc = await mount(t, [source], 'all', source.id);
  await tick();
  assert.ok(more(doc), 'no retry after failure');
  await act(() => more(doc).click());
  await tick();
  assert.ok(cards(doc).includes('retry-1-0'));
});

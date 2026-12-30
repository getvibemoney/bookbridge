'use strict';
// Explicit opt-in. These are public, anonymous GETs only. No local OPDS profiles.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture } = require('./fixture.cjs');

const base = 'https://book.33startups.com';
const query = 'Darwin';
const sources = ['standard-ebooks', 'open-library', 'internet-archive', 'wikisource', 'gutendex', 'arxiv'];
const allowed = new Set(['standardebooks.org', 'openlibrary.org', 'archive.org', 'en.wikisource.org',
  'gutendex.com', 'www.gutenberg.org', 'export.arxiv.org']);

function transport(trace) {
  return async (path, opts = {}) => {
    const proxy = new URL(path, base);
    const publisher = proxy.origin === 'https://standardebooks.org' && proxy.pathname === '/ebooks';
    const source = publisher ? proxy : new URL(proxy.searchParams.get('url'));
    if (publisher) assert.equal(opts.credentials, 'omit');
    else {
      assert.equal(proxy.origin, base);
      assert.equal(proxy.pathname, '/api/catalog/proxy');
    }
    assert.equal(source.protocol, 'https:');
    assert.ok(allowed.has(source.hostname));
    assert.equal(opts.method || 'GET', 'GET');
    const timeout = AbortSignal.timeout(15000);
    const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
    const response = await fetch(proxy, { signal, credentials: 'omit', redirect: 'error' });
    trace.push(source.hostname + ' HTTP ' + response.status);
    return response;
  };
}

for (const name of sources) {
  test('public catalog | ' + name, { timeout: 75000 }, async t => {
    const f = fixture();
    t.after(f.close);
    const trace = [];
    const proxies = transport(trace);
    f.context.fetch = proxies;
    const types = f.load('adapters/catalog/' + name);
    const Adapter = Object.values(types).find(type => type.prototype?.search);
    const adapter = new Adapter();
    const pageSize = f.load('generated/ssot').BOOKBRIDGE_CONFIG.catalog.federated.page_size;
    const page = n => adapter.search(query, { page: n, pageSize, format: 'all', lang: 'all' });
    try {
      const first = await page(1);
      assert.ok(first.length, 'No results for ' + query);
      t.diagnostic('Page 1: ' + first.length);
      // The Standard Ebooks probe checks availability. This query has only a few titles there.
      if (name === 'standard-ebooks') return;
      if (name === 'arxiv') await new Promise(resolve => setTimeout(resolve, 3100));
      const second = await page(2);
      const known = new Set(first.map(x => x.id));
      const gained = new Set(second.map(x => x.id).filter(id => !known.has(id)));
      t.diagnostic('Page 2: ' + second.length + ', new IDs: ' + gained.size);
      assert.ok(gained.size, 'No new IDs on the second page of the broad Darwin query');
    } finally {
      t.diagnostic(trace.join(', ') || 'No HTTP response');
    }
  });
}

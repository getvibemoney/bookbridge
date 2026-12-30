'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture } = require('./fixture.cjs');

const catalog = 'adapters/catalog/';
const federated = catalog + 'federated-search';
const volumes = ['9780306406157', '9780131103627'].map((isbn, i) => ({
  id: 'volume-' + (i + 1),
  title: `Сочинения (том ${i + 1})`,
  author: 'Иван Иванов',
  isbn,
  adapterId: 'internet_archive',
  format: 'epub',
  downloadUrl: `https://books.example/${isbn}.epub`,
}));

// A single card is acceptable if both volumes are still selectable.
function selectable(cards) {
  return Array.from(cards).flatMap(card =>
    card.variants?.length ? Array.from(card.variants, v => v.entry) : [card]);
}

test('catalog | distinct ISBNs and volumes from one provider remain downloadable', () => {
  const { deduplicateCatalogEntries } = fixture().load(federated);
  const rows = selectable(deduplicateCatalogEntries(structuredClone(volumes)));
  assert.deepEqual(rows.map(item => item.downloadUrl).sort(), volumes.map(item => item.downloadUrl).sort());
});

test('catalog | identical records are not counted twice', () => {
  const { deduplicateCatalogEntries } = fixture().load(federated);
  const cards = deduplicateCatalogEntries([{ ...volumes[0] }, { ...volumes[0] }]);
  assert.equal(cards.length, 1);
  assert.equal(selectable(cards).length, 1);
});

function withTransport(handler) {
  const f = fixture();
  f.stub(catalog + 'proxy-fetch', {
    catalogFetch: async url => handler(new URL(url)),
    encodeBasicAuth: () => undefined,
  });
  return f;
}

function archiveDoc(n) {
  return { identifier: `darwin-${n}`, title: `Darwin letters ${n}`, creator: 'Charles Darwin', format: ['EPUB'] };
}

// Use the real IA adapter, including mapping and filtering. No network, no synthetic hasMore flag.
async function searchArchive(docs) {
  const batchSize = 40;
  const f = withTransport(url => {
    assert.equal(url.hostname, 'archive.org');
    const page = Number(url.searchParams.get('page'));
    const size = Number(url.searchParams.get('rows'));
    assert.ok(page >= 1 && size > 0, 'missing page or rows');
    const start = size * (page - 1);
    return Response.json({ response: { numFound: docs.length, start, docs: docs.slice(start, start + size) } });
  });
  const { InternetArchiveAdapter } = f.load(catalog + 'internet-archive');
  const { streamFederatedSearch } = f.load(federated);
  const provider = new InternetArchiveAdapter();
  let entries = [];
  const counts = [];
  for (let page = 1; page <= Math.ceil(docs.length / batchSize) + 1; page++) {
    let final;
    const options = { page, pageSize: batchSize, existingEntries: entries };
    await streamFederatedSearch([provider], 'Darwin', options, update => {
      if (update.done) final = update;
    });
    assert.ok(final, 'search never settled');
    for (const status of final.statuses) assert.equal(status.state, 'done', status.error);
    entries = final.entries;
    counts.push(entries.length);
    if (!final.hasMore) return { entries, counts };
  }
  assert.fail('Pagination did not terminate after an empty page');
}

const pageOne = Array.from({ length: 40 }, (_, i) => archiveDoc(i));
const lastBook = archiveDoc(100);

test('catalog | 11 usable records out of 40 must not hide page 2', async () => {
  const incomplete = pageOne.map((doc, i) => i < 11 ? doc : { ...doc, title: '' });
  const { entries, counts } = await searchArchive([...incomplete, lastBook]);
  assert.ok(entries.some(row => row.title === lastBook.title), `Missed final book. Cumulative counts ${counts}`);
  assert.equal(entries.length, 12);
});

test('catalog | a repeated page must not hide a distinct book on page 3', async () => {
  const { entries, counts } = await searchArchive([...pageOne, ...pageOne, lastBook]);
  assert.ok(entries.some(row => row.title === lastBook.title), `Missed final book. Cumulative counts ${counts}`);
  assert.equal(entries.length, 41);
});

test('catalog | control with a full first page, a short second page and no further data', async () => {
  const { entries } = await searchArchive([...pageOne, lastBook]);
  assert.equal(entries.length, 41);
});

const nextPage = '?cursor=B7';
const atomType = 'application/atom+xml;profile=opds-catalog;kind=acquisition';
const acquisition = 'http://opds-spec.org/acquisition/open-access';

function feedResponse(protocol, page) {
  const id = protocol + '-' + page;
  const title = 'Darwin ' + id;
  const path = './' + id + '.epub';
  if (protocol === 'atom') {
    const updated = '2024-01-01T00:00:00Z';
    return new Response(`<feed xmlns="http://www.w3.org/2005/Atom">
      <id>urn:feed:${id}</id><title>Books</title><updated>${updated}</updated>
      ${page === 1 ? `<link rel="next" type="${atomType}" href="${nextPage}"/>` : ''}
      <entry><id>urn:book:${id}</id><title>${title}</title><updated>${updated}</updated>
        <author><name>Charles Darwin</name></author>
        <link rel="${acquisition}" type="application/epub+zip" href="${path}"/>
      </entry></feed>`, { headers: { 'content-type': atomType } });
  }
  return Response.json({
    metadata: { title: 'Books' },
    links: page === 1 ? [{ rel: 'next', href: nextPage, type: 'application/opds+json' }] : [],
    publications: [{
      metadata: { title, identifier: 'urn:book:' + id, author: { name: 'Charles Darwin' } },
      links: [{ rel: acquisition, type: 'application/epub+zip', href: path }],
    }],
  }, { headers: { 'content-type': 'application/opds+json' } });
}

async function opds() {
  const f = withTransport(url => {
    assert.equal(url.hostname, 'library.example');
    assert.ok(['', nextPage].includes(url.search), 'follow the advertised cursor');
    assert.ok(['/atom', '/json'].includes(url.pathname), 'resolve feed-relative links');
    return feedResponse(url.pathname.slice(1), url.search ? 2 : 1);
  });
  let n = 0;
  f.stub('lib/format-converter', { randomHex32: () => String(++n).padStart(32, '0') });
  const { OpdsUniversalAdapter, saveOpdsFeed } = f.load(catalog + 'opds-universal');
  const feeds = {};
  for (const label of ['atom', 'json']) {
    feeds[label] = await saveOpdsFeed({ label, url: 'https://library.example/' + label });
  }
  return { adapter: new OpdsUniversalAdapter(), feeds };
}

test('catalog | OPDS selected feed does not leak results from another feed', async () => {
  const { adapter, feeds } = await opds();
  for (const feed of Object.values(feeds)) {
    const books = await adapter.search('Darwin', { feedId: feed.id });
    assert.ok(books.length > 0);
    assert.ok(books.every(book => book.opdsFeedId === feed.id));
  }
});

test('catalog | OPDS search without feedId includes both subscribed libraries', async () => {
  const { adapter, feeds } = await opds();
  const books = await adapter.search('Darwin', { page: 1 });
  assert.deepEqual(new Set(books.map(book => book.opdsFeedId)), new Set([feeds.atom.id, feeds.json.id]));
});

for (const protocol of ['atom', 'json']) {
  for (const method of ['search', 'browseFeatured']) {
    test(`catalog | OPDS ${protocol} ${method} follows relative rel=next cursor`, async () => {
      const { adapter, feeds } = await opds();
      const request = page => {
        const opts = { feedId: feeds[protocol].id, page };
        return method === 'search' ? adapter.search('Darwin', opts) : adapter.browseFeatured(opts);
      };
      const first = await request(1);
      assert.ok(first.some(item => item.title === `Darwin ${protocol}-1`));
      const secondTitle = `Darwin ${protocol}-2`;
      const result = first.some(item => item.title === secondTitle) ? first : await request(2);
      assert.ok(result.some(item => item.title === secondTitle), 'Missing book from advertised continuation');
    });
  }
}

test('catalog | Open Library exposes a PDF-only edition before selection when PDF is requested', async () => {
  const f = withTransport(url => {
    if (url.hostname === 'openlibrary.org') {
      return Response.json({
        numFound: 1,
        docs: [{ key: '/works/OL1W', title: 'Darwin', author_name: ['Charles Darwin'], ia: ['darwin'], ebook_access: 'public' }],
      });
    }
    assert.equal(url.hostname, 'archive.org');
    assert.ok(['/metadata/darwin/files', '/metadata/darwin'].includes(url.pathname));
    const files = [{ name: 'darwin.pdf', format: 'Text PDF', size: '2400' }];
    return Response.json({ result: files, files });
  });
  const { OpenLibraryAdapter } = f.load(catalog + 'open-library');
  const adapter = new OpenLibraryAdapter();
  const cards = await adapter.search('Darwin', { format: 'pdf' });
  assert.equal(cards.length, 1);
  const advertised = selectable(cards).map(entry => entry.format);
  const resolved = await adapter.resolveBook(cards[0]);
  assert.equal(resolved.format, 'pdf');
  assert.ok(advertised.includes('pdf'), `Available PDF hidden under ${advertised.join(', ')} before download`);
});

test('catalog | two distinct archive IDs survive before download links resolve', async t => {
  const f = fixture();
  t.after(f.close);
  const { deduplicateCatalogEntries } = f.load(federated);
  const records = [1900, 1912].map(year => ({
    id: 'ia:origins' + year, author: 'Darwin', title: 'Origins', format: 'pdf', adapterId: 'internet_archive', year,
  }));
  const cards = deduplicateCatalogEntries([...records, records[0]]);
  assert.deepEqual(selectable(cards).map(row => row.id), records.map(row => row.id));
});

test('catalog | inaccessible file metadata is retryable, not a false empty page', async t => {
  let offline = true;
  const f = withTransport(url => {
    if (url.hostname === 'openlibrary.org') return Response.json({
      numFound: 1, docs: [{ key: '/works/OL1W', title: 'Darwin', ia: ['darwin'] }],
    });
    if (offline) throw new Error('metadata timeout');
    return Response.json({ result: [{ name: 'darwin.pdf', format: 'Text PDF' }] });
  });
  t.after(f.close);
  const { OpenLibraryAdapter } = f.load(catalog + 'open-library');
  const adapter = new OpenLibraryAdapter();
  await assert.rejects(adapter.search('Darwin', { format: 'pdf' }), /metadata timeout/);
  offline = false;
  assert.equal((await adapter.search('Darwin', { format: 'pdf' })).length, 1);
});

test('catalog | partial metadata keeps known matches and retries only the incomplete page', async t => {
  let offline = true;
  const f = withTransport(url => {
    if (url.hostname === 'openlibrary.org') {
      assert.equal(url.searchParams.get('page'), '1');
      return Response.json({numFound: 2, docs: ['A', 'B'].map(id => ({
        key: '/works/' + id, title: 'Darwin ' + id, ia: [id],
      }))});
    }
    if (offline && url.pathname.includes('/B/')) throw Error('timeout');
    return Response.json({result: [{name: 'sample.pdf', format: 'Text PDF'}]});
  });
  t.after(f.close);
  const { OpenLibraryAdapter } = f.load(catalog + 'open-library');
  const adapter = new OpenLibraryAdapter();
  const { streamFederatedSearch } = f.load(federated);
  let result;
  const run = page => streamFederatedSearch([adapter], 'Darwin', {
    format: 'pdf', page, existingEntries: result?.entries, previousStatuses: result?.statuses,
  }, update => { if (update.done) result = update; });
  await run(1);
  assert.equal(result.entries.length, 1);
  assert.equal(result.statuses[0].state, 'error');
  assert.ok(result.hasMore);
  offline = false;
  await run(2);
  assert.equal(result.entries.length, 2);
  assert.equal(result.hasMore, false);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { fixture } = require('./fixture.cjs');

const owner = 'a'.repeat(32);
const other = 'b'.repeat(32);
const localId = '1'.repeat(32);
const remoteId = '2'.repeat(32);
const positionPath = '/api/library/position';
const position = { id: remoteId, page: 10, pages: 50 };
const dropped = async () => { throw new TypeError('Network unavailable'); };

function cloudFixture(t) {
  const f = fixture();
  t.after(f.close);
  const { CloudR2SyncAdapter } = f.load('adapters/storage/cloud-r2-adapter');
  f.context.localStorage.setItem('bookbridge.lastMode', 'cloud');
  f.context.localStorage.setItem('bookbridge.lastUser', JSON.stringify({ id: owner }));
  const client = (userId = owner) => new CloudR2SyncAdapter({ userId });
  return { ...f, client, sync: f.load('lib/cloud-sync') };
}

async function offlineSave(f) {
  f.context.fetch = dropped;
  return f.client().apiJson(positionPath, position);
}

// Read the persisted queue without retrying a rejected write as a different user.
async function pendingPositions(f) {
  const read = request => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const db = await read(f.context.indexedDB.open('bookbridge-cloud-sync'));
  try {
    const store = db.transaction('offline_queue', 'readonly').objectStore('offline_queue');
    const rows = await read(store.getAll());
    return rows.filter(row => row.path === positionPath).map(row => row.body);
  } finally {
    db.close();
  }
}

for (const status of [200, 401, 409, 429, 500]) {
  test(`queue HTTP ${status}: acknowledge only committed writes; preserve unresolved work`, async t => {
    const f = cloudFixture(t);
    assert.equal((await offlineSave(f)).queued, true);
    const posts = [];
    f.context.fetch = async (path, init) => {
      posts.push([path, init.method, JSON.parse(init.body)]);
      return Response.json(status === 200 ? { ok: true } : { error: 'unresolved' }, { status });
    };
    const acknowledged = await f.sync.flushOfflineQueue(owner);
    assert.deepEqual(posts, [[positionPath, 'POST', position]]);
    const pending = await pendingPositions(f);
    const expected = status === 200 ? { acknowledged: 1, pending: [] } : { acknowledged: 0, pending: [position] };
    assert.deepEqual({ acknowledged, pending }, expected, 'check both the success count and the durable queue');
    // Do not demand automatic replay of a conflict or bypass a rate limit.
    if ([401, 409, 429].includes(status)) return;
    const replay = [];
    f.context.fetch = async (url, init) => {
      replay.push([url, JSON.parse(init.body)]);
      return Response.json({ ok: true });
    };
    await f.sync.flushOfflineQueue(owner);
    await f.sync.flushOfflineQueue(owner);
    assert.deepEqual(replay, status === 200 ? [] : [[positionPath, position]]);
  });
}

test('blocked IndexedDB and offline transport cannot report a successful save', async t => {
  const f = cloudFixture(t);
  let attempts = 0;
  f.context.indexedDB = { open() { attempts++; throw new DOMException('Blocked', 'SecurityError'); } };
  const result = await offlineSave(f).catch(error => ({ error }));
  assert.ok(attempts > 0, 'the offline database was not exercised');
  assert.ok(result.error || result.ok === false, 'no durable store accepted the operation');
  assert.notEqual(result.queued, true);
});

function session(f, userId) {
  let socket;
  Object.assign(f.context, {
    setInterval: () => 1,
    WebSocket: class {
      constructor() { socket = this; }
      close() {}
    },
  });
  f.context.localStorage.setItem('bookbridge.lastUser', JSON.stringify({ id: userId }));
  const handle = f.sync.createCloudSync({ userId });
  return { handle, open: () => socket.onopen() };
}

test('reconnecting as B cannot send A’s queued position; A can still sync it', async t => {
  const f = cloudFixture(t);
  const first = session(f, owner);
  try {
    assert.equal((await offlineSave(f)).queued, true);
  } finally {
    first.handle.destroy();
  }
  const deliveries = [];
  for (const userId of [other, owner]) {
    const login = session(f, userId);
    f.context.fetch = async (path, init) => {
      if (init.method === 'POST') deliveries.push([userId, path, JSON.parse(init.body)]);
      return Response.json({ ok: true, hasMore: false });
    };
    try { await login.open(); } finally { login.handle.destroy(); }
  }
  assert.deepEqual(deliveries, [[owner, positionPath, position]]);
});

const location = { type: 'epub_cfi', value: 'epubcfi(/6/2!/4/2:0)' };
const annotation = {
  id: '3'.repeat(32), book_id: localId, color: 'yellow', note: 'Keep this',
  anchor: { scope: 'epub:0', start: 0, end: 5, quote: 'Alice' }, created: 1700000000,
};
const bookmark = { id: '4'.repeat(32), book_id: localId, label: 'Chapter one', location, created: 1700000000 };

const preparedPath = `/api/books/${remoteId}/prepared-epub`;

async function migration(t, { failOnce, marks = false, offline = false } = {}) {
  const f = cloudFixture(t);
  const { LocalOpfsAdapter } = f.load('adapters/storage/local-opfs-adapter');
  const { opfsFiles } = f.load('adapters/storage/opfs-files');
  const { idbPut, STORES } = f.load('adapters/storage/local-db');
  const content = 'Alice reads an offline sample.';
  const sha256 = createHash('sha256').update(content).digest('hex');
  const book = {
    id: localId, sha256, name: 'sample.txt', title: 'Sample', author: 'Test',
    format: 'txt', location, progress: 0.25, trashed: false,
  };
  await idbPut(STORES.BOOKS, book);
  await opfsFiles.putFile(`orig-${localId}`, new Blob([content], { type: 'text/plain' }));
  if (failOnce === preparedPath) {
    // The transport must preserve the prepared bytes; no converter runs in this test.
    const prepared = new Blob(['prepared payload'], { type: 'application/epub+zip' });
    await opfsFiles.putFile(`prep-${localId}.epub`, prepared);
  }
  if (marks) {
    await idbPut(STORES.ANNOTATIONS, annotation);
    await idbPut(STORES.BOOKMARKS, bookmark);
  }
  const file = `/api/books/${remoteId}/file`;
  const writes = [];
  const stateTimes = [];
  const uploaded = [];
  let injected = false;
  f.context.fetch = async (path, init) => {
    if (path === '/api/library/hashes') return Response.json({ hashes: uploaded.length ? [sha256] : [] });
    if (path === '/api/cloud/status') return Response.json({ storage: { usedBytes: content.length, quotaBytes: 1024 } });
    if (path === '/api/books') return Response.json({ id: remoteId, uploaded: uploaded.length > 0 });
    if (path === file && init.method === 'PUT') {
      uploaded.push(await init.body.text());
      return Response.json({ ok: true });
    }
    if (init.method === 'POST' && path.startsWith('/api/library/')) {
      stateTimes.push([path, Number(init.headers['x-client-timestamp'])]);
    }
    if (path === failOnce && !injected) {
      injected = true;
      if (offline) throw new TypeError('connection lost');
      return Response.json({ error: 'transient' }, { status: 500 });
    }
    if (path === preparedPath && init.method === 'PUT') {
      writes.push({ path, body: await init.body.text() });
      return Response.json({ ok: true });
    }
    if (init.method === 'POST') {
      writes.push({ path, body: JSON.parse(init.body) });
      return Response.json({ ok: true, marks: [] });
    }
    return Response.json({ error: 'unknown route' }, { status: 404 });
  };
  // Recreate both adapters for each attempt, retaining only durable storage and server state.
  const run = () => f.client().migrateFromLocal(new LocalOpfsAdapter(), undefined, { userId: owner });
  return { run, writes, uploaded, content, sync: f.sync, stateTimes, context: f.context };
}

test('successful migration uploads the original once and keeps its position', async t => {
  const m = await migration(t);
  assert.equal((await m.run()).migrated, 1);
  assert.equal((await m.run()).migrated, 0);
  assert.deepEqual(m.uploaded, [m.content]);
  const locations = m.writes.filter(w => w.path === '/api/library/location');
  assert.equal(locations.length, 1);
  assert.equal(locations[0].body.id, remoteId);
  assert.deepEqual(locations[0].body.location, location);
});

for (const field of ['location', 'progress', 'prepared-epub']) {
  test(`migration retries failed ${field} even when the original hash is already remote`, async t => {
    const path = field === 'prepared-epub' ? preparedPath : '/api/library/' + field;
    const m = await migration(t, { failOnce: path });
    const first = await m.run();
    assert.deepEqual(m.uploaded, [m.content]);
    assert.equal(first.migrated, 0);
    assert.equal(first.failed.length, 1);
    assert.match(first.failed[0].error, new RegExp(field));
    const retry = await m.run();
    assert.equal(retry.failed.length, 0);
    const repaired = m.writes.filter(w => w.path === path);
    assert.equal(repaired.length, 1, 'uploaded original incorrectly suppressed retry');
    if (path === preparedPath) {
      assert.equal(repaired[0].body, 'prepared payload');
    } else {
      assert.equal(repaired[0].body.id, remoteId);
      assert.deepEqual(repaired[0].body[field], field === 'location' ? location : 0.25);
    }
    assert.deepEqual(m.uploaded, [m.content]);
  });
}

for (const field of ['location', 'progress']) {
  test('a lost connection during migration leaves exactly one retry path for ' + field, async t => {
    const path = '/api/library/' + field;
    const m = await migration(t, { failOnce: path, offline: true });
    const first = await m.run();
    assert.equal(first.migrated, 0, 'no server acknowledgement');
    assert.equal(first.failed.length, 1);
    assert.equal(await m.sync.flushOfflineQueue(owner), 0, 'the migration journal owns this retry');
    if (field === 'location') assert.equal(m.writes.length, 0, 'progress raced ahead of position');
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal((await m.run()).migrated, 1);
    assert.equal((await m.run()).migrated, 0);
    const timestamps = m.stateTimes.filter(([url]) => url === path).map(([, timestamp]) => timestamp);
    assert.equal(timestamps.length, 2);
    assert.ok(timestamps[0] > 0);
    assert.equal(timestamps[0], timestamps[1], 'retry must not supersede newer remote progress');
    assert.deepEqual(m.uploaded, [m.content]);
    assert.equal(m.writes.filter(w => w.path === path).length, 1);
  });
}

for (const kind of ['annotations', 'bookmarks']) {
  test(`migration preserves ${kind} under the new cloud book ID`, async t => {
    const m = await migration(t, { marks: true });
    assert.equal((await m.run()).migrated, 1);
    await m.run();
    const moved = m.writes.filter(w => w.path === '/api/reader/' + kind).map(w => w.body);
    assert.equal(moved.length, 1, 'expected one copy, including after retry');
    assert.equal(moved[0].id, remoteId);
    if (kind === 'annotations') {
      assert.equal(moved[0].note, annotation.note);
      assert.deepEqual(moved[0].anchor, annotation.anchor);
    } else {
      assert.equal(moved[0].label, bookmark.label);
      assert.deepEqual(moved[0].location, location);
    }
  });
}

test('clean browser restores original and reading position from successful migration', async t => {
  const m = await migration(t);
  assert.equal((await m.run()).migrated, 1);
  const clean = cloudFixture(t);
  const cloud = clean.client();
  const saved = m.writes.find(w => w.path === '/api/library/location');
  assert.equal(saved?.body.id, remoteId);
  assert.equal(m.uploaded.length, 1);
  clean.context.fetch = async path => {
    if (path === '/api/source?id=' + remoteId) return new Response(m.uploaded[0]);
    if (path === '/api/library/book?id=' + remoteId) return Response.json(saved.body);
    throw Error('Unexpected download path ' + path);
  };
  const original = await cloud.getOriginalBlob(remoteId);
  assert.ok(original);
  assert.equal(await original.text(), m.content);
  assert.deepEqual((await cloud.getBook(remoteId)).location, location);
});

test('an unavailable migration journal stops the upload before exposing an incomplete cloud hash', async t => {
  const m = await migration(t);
  m.context.localStorage = {
    getItem: () => null,
    setItem() { throw new DOMException('Quota', 'QuotaExceededError'); },
  };
  assert.equal((await m.run()).failed.length, 1);
  assert.equal(m.uploaded.length, 0);
});

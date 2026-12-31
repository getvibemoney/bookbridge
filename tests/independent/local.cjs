'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { fixture } = require('./fixture.cjs');

// Real bytes, never a user's book. All OPFS operations stay in memory.
const original = readFileSync(join(__dirname, '../../LICENSE'));
const digest = data => createHash('sha256').update(data).digest('hex');
const uuid = () => randomUUID().replaceAll('-', '');
const writer = uuid();
const id = uuid();
const other = uuid();
const book = { id, title: 'First title', author: 'Author', format: 'epub', sha256: digest(original), trashed: false };

function setup() {
  const f = fixture();
  f.stub('lib/format-converter', {
    sha256BlobHex: async file => digest(Buffer.from(await file.arrayBuffer())),
    randomHex32: uuid,
    extractMetadata: async () => ({}),
    convertToPreparedEpub: async () => null,
  });
  f.stub('lib/cover-extractor', { extractCoverBlob: async () => null });
  const db = f.load('adapters/storage/local-db');
  const { LocalOpfsAdapter } = f.load('adapters/storage/local-opfs-adapter');
  const { OpfsFileStore, opfsFiles } = f.load('adapters/storage/opfs-files');
  return { f, db, fresh: () => new LocalOpfsAdapter(), app: new LocalOpfsAdapter(), OpfsFileStore, opfsFiles };
}

function memoryDisk(f, failWrite = false) {
  const files = new Map();
  const dir = {
    async removeEntry(key) { files.delete(key); },
    async getFileHandle(key, opts) {
      if (!files.has(key)) {
        if (!opts?.create) throw new DOMException('Missing file', 'NotFoundError');
        files.set(key, new Blob());
      }
      return {
        getFile: async () => files.get(key),
        async createWritable() {
          let data;
          return {
            async write(blob) {
              if (failWrite) throw new DOMException('OPFS failed', 'QuotaExceededError');
              data = blob;
            },
            async close() { files.set(key, data); },
          };
        },
      };
    },
  };
  f.context.navigator.storage = { getDirectory: async () => ({ getDirectoryHandle: async () => dir }) };
  return files;
}

test('Local storage | refusing to delete existing bytes must not be reported as successful removal', async () => {
  const { f, OpfsFileStore } = setup();
  const files = memoryDisk(f);
  const disk = new OpfsFileStore();
  await disk.putFile('locked.txt', new Blob([original]));
  await assertOriginal(await disk.getFile('locked.txt'));
  const root = await f.context.navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle();
  dir.removeEntry = async () => { throw new DOMException('Denied', 'NotAllowedError'); };
  const outcome = await disk.deleteFile('locked.txt').then(value => value, () => false);
  assert.ok(!files.has('locked.txt') || outcome === false || outcome?.ok === false, 'Removal failed silently');
});

async function assertOriginal(blob) {
  assert.ok(blob, 'Original is missing');
  assert.equal(blob.size, original.length, 'Reopened file has the wrong length');
  assert.equal(digest(Buffer.from(await blob.arrayBuffer())), book.sha256);
}

for (const mode of ['OPFS', 'IndexedDB only', 'OPFS write failure after create']) {
  test('Local storage | byte-for-byte reopen | ' + mode, async () => {
    const { f, OpfsFileStore } = setup();
    if (mode !== 'IndexedDB only') memoryDisk(f, mode !== 'OPFS');
    await new OpfsFileStore().putFile('original.txt', new Blob([original]));
    await assertOriginal(await new OpfsFileStore().getFile('original.txt'));
  });
}

for (const blocked of [true, false]) {
  test('Local storage | preserve the last committed replacement with IndexedDB ' + (blocked ? 'blocked' : 'available'), async () => {
    const { f, OpfsFileStore } = setup();
    const files = memoryDisk(f, true);
    const key = 'replacement.txt';
    files.set(key, new Blob([original]));
    const dir = await (await f.context.navigator.storage.getDirectory()).getDirectoryHandle();
    if (!blocked) dir.removeEntry = async () => { throw new DOMException('Denied', 'NotAllowedError'); };
    const previous = f.context.indexedDB;
    if (blocked) f.context.indexedDB = { open() { throw new DOMException('Full', 'QuotaExceededError'); } };
    const write = new OpfsFileStore().putFile(key, new Blob(['replacement']));
    if (blocked) await assert.rejects(write);
    else await write;
    f.context.indexedDB = previous;
    const reopened = await new OpfsFileStore().getFile(key);
    if (blocked) await assertOriginal(reopened);
    else assert.equal(await reopened.text(), 'replacement');
  });
}

test('Local storage | reimporting identical bytes repairs an empty file without duplicating the book', async () => {
  const { app, fresh, f } = setup();
  const files = memoryDisk(f);
  const file = new File([original], 'license.txt', { type: 'text/plain' });
  const first = await app.addFile(file);
  await assertOriginal(await fresh().getOriginalBlob(first.id));
  const keys = [...files].filter(([, value]) => value.size === original.length);
  assert.equal(keys.length, 1, 'Expected one original on the simulated disk');
  files.set(keys[0][0], new Blob());
  await app.updateDetails(first.id,'Моё название','Автор');
  const restored = await fresh().addFile(file,{title:'Старое название',author:'Другой автор'});
  assert.equal(restored.title,'Моё название');
  assert.equal(restored.author,'Автор');
  assert.equal(restored.id, first.id);
  assert.equal((await fresh().listRawBooks()).length, 1);
  await assertOriginal(await fresh().getOriginalBlob(first.id));
});

test('Local storage | a background cover must preserve concurrent edits, trash and progress', async () => {
  const { db, app, fresh, opfsFiles } = setup();
  await db.idbPut(db.STORES.BOOKS, book);
  const save = opfsFiles.putFile.bind(opfsFiles);
  let interleaved = false;
  opfsFiles.putFile = async (...args) => {
    const editor = fresh();
    await editor.updateDetails(id, 'Renamed', 'New author');
    await editor.saveProgress(id, 0.75);
    await editor.setTrashed(id, true);
    interleaved = true;
    return save(...args);
  };
  assert.equal(await app.saveCover(id, new Blob(['cover'])), true);
  assert.ok(interleaved);
  const { title, author, progress, trashed, hasCover } = await fresh().getBook(id);
  assert.deepEqual({ title, author, progress, trashed, hasCover }, {
    title: 'Renamed', author: 'New author', progress: 0.75, trashed: true, hasCover: true,
  });
});

async function deliver(adapter, path, payload) {
  const response = await adapter.handleApiRequest(path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
  });
  assert.ok(response.ok || response.status === 409, 'Unexpected HTTP status ' + response.status);
  return response;
}

test('Local reader | late location from the same writer cannot overwrite a newer position', async () => {
  const { app, db, fresh } = setup();
  await db.idbPut(db.STORES.BOOKS, book);
  const location = n => ({ type: 'epub_cfi', value: 'epubcfi(/6/' + n + ')' });
  const path = '/api/library/location';
  await app.apiJson(path, { id, writer, seq: 2, location: location(4) });
  assert.equal((await app.getBook(id)).location.value, location(4).value);
  const response = await deliver(fresh(), path, { id, writer, seq: 1, location: location(2) });
  assert.equal((await fresh().getBook(id)).location.value, location(4).value);
  if (response.ok) assert.equal((await response.json()).write?.applied, false);
});

test('Local reader | late settings cannot roll back the saved font size or sequence', async () => {
  const { app, db, fresh } = setup();
  await db.idbPut(db.STORES.BOOKS, book);
  const path = '/api/reader/state';
  const body = (seq, size) => ({ id, kind: 'source', engine: 'epub', writer, seq, changes: { font_size: size } });
  assert.equal((await app.apiJson(path, body(2, 24))).settings.font_size, 24);
  await deliver(fresh(), path, body(1, 16));
  const stored = await fresh().apiJson(path + '?kind=source&engine=epub&id=' + id);
  assert.deepEqual([stored.settings.font_size, stored.seq], [24, 2]);
});

for (const [store, route] of [['ANNOTATIONS', 'annotations'], ['BOOKMARKS', 'bookmarks']]) {
  test('Local storage | permanent deletion must not leave orphan ' + route + ' or erase another book’s marks', async () => {
    const { db, app, fresh } = setup();
    for (const bookId of [id, other]) {
      await db.idbPut(db.STORES.BOOKS, { ...book, id: bookId, sha256: digest(bookId) });
      const mark = { id: uuid(), book_id: bookId, created: 123 };
      const fields = route === 'annotations'
        ? { note: 'Keep context', anchor: { scope: 'epub:1', start: 1, end: 2, quote: 'A' }, color: 'yellow', deleted: false }
        : { label: 'Bookmark', location: { type: 'epub_cfi', value: 'epubcfi(/6/2)' } };
      await db.idbPut(db.STORES[store], { ...mark, ...fields });
    }
    const marks = async bookId => (await fresh().apiJson('/api/reader/' + route + '?id=' + bookId)).marks;
    await app.setTrashed(id, true);
    assert.equal((await marks(id)).length, 1, 'Trash must be reversible');
    await app.deletePermanently(id);
    assert.equal(await fresh().getBook(id), null);
    assert.equal((await marks(other)).length, 1);
    if (route === 'annotations') {
      const all = (await fresh().apiJson('/api/reader/annotations')).marks;
      assert.equal(all.some(mark => mark.book_id === id && !mark.book_title), false, 'Orphan annotation with no book title');
    } else {
      assert.equal((await marks(id)).length, 0, 'Bookmarks of the deleted book are still accessible');
    }
  });
}

test('IDB transaction abort after enqueue rejects file save', { timeout: 1000 }, async () => {
  const { f, OpfsFileStore } = setup();
  const tx = { objectStore: () => ({ put: () => queueMicrotask(() => tx.onabort?.()) }) };
  f.context.indexedDB = {
    open() {
      const req = { result: { transaction: () => tx } };
      queueMicrotask(() => req.onsuccess());
      return req;
    },
  };
  await assert.rejects(new OpfsFileStore().putFile('blocked.txt', new Blob([original])), /abort/i);
});

test('translation | credentials are scoped to one API endpoint', async t => {
  const { f, app } = setup();
  t.after(f.close);
  const settings = { provider: 'openai_compatible', baseUrl: 'https://first.example/v1', model: 'test', sourceLang: 'en', targetLang: 'ru' };
  await app.saveAiConfig({ ...settings, apiKey: 'example' });
  await app.saveAiConfig({ ...settings, model: 'updated' });
  const changed = { ...settings, baseUrl: 'https://second.example/v1' };
  await assert.rejects(app.saveAiConfig(changed), /API-ключ/);
  assert.equal((await app.saveAiConfig({ ...changed, apiKey: 'different' })).baseUrl, changed.baseUrl);
});

test('translation | a cached result cannot cross provider boundaries', async t => {
  const {f} = setup();
  t.after(f.close);
  const {translateCached} = f.load('lib/dictionary-cache');
  let count = 0;
  const translate = provider => translateCached('Library','en','ru',provider,async () => ({
    translation:'result '+(++count), model:provider,
  }));
  assert.equal((await translate('a')).translation,'result 1');
  assert.equal((await translate('a')).cached,true);
  assert.equal((await translate('b')).translation,'result 2');
});

test('translation | incomplete custom configuration never sends the text to Workers AI', async t => {
  const f = fixture();
  t.after(f.close);
  f.stub('worker/core/crypto', {});
  const {translateText} = f.load('worker/adapters/translate');
  const db = { prepare: () => ({bind: () => ({first: async () => ({
    provider:'openai_compatible', baseUrl:'https://provider.example', apiKeyEnc:'',
  })})}) };
  let calls = 0;
  const env = {DB: db, AI: {run: async () => {calls++;}}};
  await assert.rejects(translateText(env,'reader',{text:'Library',source:'en',target:'ru'}), /API-ключ/);
  assert.equal(calls,0);
});

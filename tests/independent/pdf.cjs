'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { readdirSync, readFileSync } = require('node:fs');
const path = require('node:path');
const { fixture } = require('./fixture.cjs');

const user = 'a'.repeat(32);
const id = 'b'.repeat(32);
const endpoint = '/api/library/position';
function server(t) {
  const db = new DatabaseSync(':memory:');
  const f = fixture();
  t.after(() => { db.close(); f.close(); });
  const migrations = path.resolve(__dirname, '../../cloudflare/migrations');
  for (const name of readdirSync(migrations).filter(n => n.endsWith('.sql')).sort()) {
    db.exec(readFileSync(path.join(migrations, name), 'utf8'));
  }
  db.prepare('INSERT INTO user(id,name,email,created_at,updated_at) VALUES (?,?,?,?,?)')
    .run(user, 'Test', 'test@example.invalid', 1, 1);
  db.prepare('INSERT INTO books(id,user_id,sha256,name,format,pages,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, user, 'c'.repeat(64), 'test.pdf', 'pdf', 100, 1, 1);

  // Use the application SQL; only translate the D1 method signatures.
  const DB = {
    prepare(sql) {
      const statement = db.prepare(sql);
      return {
        bind(...values) {
          return { first: () => statement.get(...values) || null, run: () => statement.run(...values) };
        },
      };
    },
    batch(commands) {
      db.exec('BEGIN');
      try {
        const results = commands.map(c => c.run());
        db.exec('COMMIT');
        return results;
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
  };
  f.stub('worker/core/sync-log', { recordSyncEvent: async () => {} });
  f.stub('worker/adapters/storage-r2', {});
  f.stub('worker/modules/books', { toPublicBook: row => row });
  const { handleReaderRoutes } = f.load('worker/modules/reader');
  async function send(route, init) {
    const url = new URL(route, 'https://audit.invalid');
    return handleReaderRoutes(new Request(url, init), { DB }, null, user, url);
  }
  const read = () => db.prepare('SELECT position FROM books WHERE user_id=? AND id=?').get(user, id).position;
  return { send, read };
}

for (const delayed of [false, true]) {
  test('PDF | ' + (delayed ? 'old offline replay cannot roll back another device' : 'intentional backward navigation works'), async t => {
    const { send, read } = server(t);
    const client = () => {
      const f = fixture();
      t.after(f.close);
      const { CloudR2SyncAdapter } = f.load('adapters/storage/cloud-r2-adapter');
      const adapter = new CloudR2SyncAdapter({ userId: user });
      f.context.fetch = send;
      return { f, save: page => adapter.apiJson(endpoint, { id, page, pages: 100 }) };
    };
    const a = client();
    const b = client();
    if (delayed) {
      a.f.context.fetch = async () => { throw new TypeError('Offline'); };
      assert.equal((await a.save(10)).queued, true);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await b.save(50);
    assert.equal(read(), 50);
    if (!delayed) {
      await b.save(10);
      assert.equal(read(), 10);
      return;
    }
    let attempts = 0;
    a.f.context.fetch = async (...args) => { attempts++; return send(...args); };
    await a.f.load('lib/cloud-sync').flushOfflineQueue(user);
    assert.ok(attempts > 0, 'queued operation never reached the worker');
    assert.equal(read(), 50, 'offline page 10 replaced the newer page 50');
  });
}

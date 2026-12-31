'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { fixture } = require('./fixture.cjs');

const book = '1'.repeat(32);
const owner = '2'.repeat(32);
const other = '3'.repeat(32);
const annotations = '/api/reader/annotations';
const bookmarks = '/api/reader/bookmarks';
const annotation = {id: book, anchor: {start: 10, end: 17, scope: 'epub:1', quote: 'history'}, color:'yellow', note:'article'};
const bookmark = {id: book, location:{type:'pdf_page',value:4}, label:'Introduction'};

function setup(t) {
  const f = fixture();
  const db = new DatabaseSync(':memory:');
  t.after(() => { db.close(); f.close(); });
  // Use the production SQL schema with SQLite and the actual Worker route handlers.
  const migrations = path.resolve(__dirname, '../../cloudflare/migrations');
  for (const name of fs.readdirSync(migrations).filter(n=>n.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(migrations,name),'utf8'));
  }
  db.exec('PRAGMA foreign_keys=OFF');
  const DB = {
    batch: statements => statements.map(stmt => stmt.all()),
    prepare(sql) {
      const stmt = db.prepare(sql);
      return { bind(...args) {
        return { first:()=>stmt.get(...args), all:()=>({results:stmt.all(...args)}), run:()=>({meta:stmt.run(...args)}) };
      } };
    },
  };
  const info = db.prepare('PRAGMA table_info(books)').all();
  const columns = info.filter(c=>c.notnull && c.dflt_value===null || ['user_id','id'].includes(c.name)).map(c=>c.name);
  const insert = db.prepare('INSERT INTO books ('+columns.join(',')+') VALUES ('+columns.map(()=>'?').join(',')+')');
  for (const user of [owner, other]) insert.run(...columns.map(k=>k==='user_id'?user:book));
  f.stub('worker/core/sync-log', {recordSyncEvent:async()=>{}});
  f.stub('web-next/src/lib/export-protocols',{});
  f.stub('web-next/src/lib/reader-mark',f.load('lib/reader-mark'));
  const routes = [f.load('worker/modules/annotations').handleAnnotationsRoutes, f.load('worker/modules/bookmarks').handleBookmarksRoutes];
  const send = async (url, init) => {
    const req = new Request(new URL(url, f.context.location.origin),init);
    for (const route of routes) {
      const resp = await route(req,{DB},null,session.user,new URL(req.url));
      if (resp) return resp;
    }
    throw Error('Unexpected request');
  };
  const {CloudR2SyncAdapter} = f.load('adapters/storage/cloud-r2-adapter');
  const session = {user:owner};
  f.context.fetch = send;
  f.context.navigator.onLine = false;
  return { ...f, db, send, session, client:(userId=owner)=>new CloudR2SyncAdapter({userId}), flush:f.load('lib/cloud-sync').flushOfflineQueue };
}

for (const [base, payload] of [[annotations,annotation],[bookmarks,bookmark]]) {
  test(base+' offline roundtrip, duplicate delivery, undo and scoped snapshots', async t=>{
    const f=setup(t);
    const saved=await f.client().apiJson(base,payload);
    const mark=saved.marks[0];
    assert.match(mark.id,/^[a-f0-9]{32}$/);
    assert.equal((await f.client().apiJson(base+'?id='+book)).marks[0].id,mark.id);
    assert.equal((await f.client(other).apiJson(base)).marks.length,0);
    f.context.navigator.onLine=true;
    f.session.user=other;
    assert.equal(await f.flush(owner),0);
    f.session.user=owner;
    f.context.fetch=async (...args)=>{await f.send(...args); throw Error('lost reply');};
    assert.equal(await f.flush(owner),0);
    f.context.fetch=f.send;
    assert.equal(await f.flush(owner),1);
    const remote=await f.client().apiJson(base);
    assert.equal(remote.marks.length,1);
    assert.equal(remote.marks[0].id,mark.id);
    assert.equal(remote.marks[0].book_id,book);
    f.context.navigator.onLine=false;
    const key={id:book,mark_id:mark.id};
    assert.equal((await f.client().apiJson(base+'/remove',key)).marks.length,0);
    if(base===annotations) assert.equal((await f.client().apiJson(base+'/restore',key)).marks[0].note,'article');
    f.context.navigator.onLine=true;
    assert.equal(await f.flush(owner),base===annotations?2:1);
    assert.equal((await f.client().apiJson(base)).marks.length,base===annotations?1:0);
  });
}

test('concurrent annotation edits retain both versions, stale delete cannot erase later edits', async t=>{
  const f=setup(t);
  f.context.navigator.onLine=true;
  const first=(await f.client().apiJson(annotations,annotation)).marks[0];
  f.context.navigator.onLine=false;
  await f.client().apiJson(annotations,{...annotation,note:'offline'});
  await f.client().apiJson(annotations,{...annotation,note:'second offline edit'});
  f.db.prepare("UPDATE annotations SET note='cloud' WHERE id=?").run(first.id);
  f.context.navigator.onLine=true;
  assert.equal(await f.flush(owner),2);
  const marks=(await f.client().apiJson(annotations)).marks;
  assert.deepEqual(Array.from(marks,m=>m.note).sort(),['cloud','second offline edit']);
  f.context.navigator.onLine=false;
  await f.client().apiJson(annotations+'/remove',{id:book,mark_id:first.id});
  f.db.prepare("UPDATE annotations SET note='cloud2' WHERE id=?").run(first.id);
  f.context.navigator.onLine=true;
  assert.equal(await f.flush(owner),1);
  assert.ok((await f.client().apiJson(annotations)).marks.some(m=>m.note==='cloud2'));
});

for (const deleted of [false,true]) test('lost acknowledgement followed by remote '+(deleted?'deletion':'edit'),async t=>{
  const f=setup(t);
  await f.client().apiJson(annotations,annotation);
  await f.client().apiJson(bookmarks,bookmark);
  f.context.navigator.onLine=true;
  f.context.fetch=async (...args)=>{ await f.send(...args); throw TypeError('lost response'); };
  assert.equal(await f.flush(owner),0);
  f.db.exec(deleted ? 'UPDATE annotations SET deleted_at=1' : "UPDATE annotations SET note='new'");
  f.context.fetch=f.send;
  assert.equal(await f.flush(owner),2);
  const {marks}=await f.client().apiJson(annotations);
  assert.deepEqual(Array.from(marks,m=>m.note),deleted?[]:['new']);
  assert.equal(await f.flush(owner),0);
});

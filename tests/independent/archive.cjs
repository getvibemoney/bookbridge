'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {fixture} = require('./fixture.cjs');
const JSZip = require('../../static/reader/jszip/dist/jszip.min.js');

const original = Buffer.from([0,255,42,13,10,128]);
const book = {id:'1'.repeat(32), sha256:createHash('sha256').update(original).digest('hex'), name:'../book.epub'};
function setup(t) {
  const f=fixture();
  t.after(f.close);
  f.stub('lib/format-converter', {
    getJSZip:async()=>JSZip,
    sha256BlobHex:async b=>createHash('sha256').update(new Uint8Array(await b.arrayBuffer())).digest('hex'),
  });
  return f;
}

test('export keeps the exact original and links notes with their quotes', async t=>{
  const {exportBook}=setup(t).load('lib/book-export');
  const adapter={
    getOriginalBlob:async()=>new Blob([original]),
    apiJson:async path=>({book_id:book.id, marks:path.includes('annotations')?[{anchor:{quote:'Текст'},note:'Мысль'}]:[{label:'Глава'}]}),
  };
  for (const full of [false,true]) {
    const blob=await exportBook(adapter,book,full);
    const zip=await JSZip.loadAsync(await blob.arrayBuffer());
    const file=zip.file('original/book.epub');
    if(full) assert.deepEqual(await file.async('nodebuffer'), original);
    else assert.equal(file,null);
    assert.match(await zip.file('notes.txt').async('string'),/Текст\nМысль[\s\S]*Глава/);
    assert.equal(JSON.parse(await zip.file('marks.json').async('string')).annotations[0].anchor.quote,'Текст');
  }
  await assert.rejects(exportBook(adapter,{...book,sha256:'bad'},true));
});

test('cache deletion refuses uncertain cloud copies, pending updates and account switches',async t=>{
  const f=setup(t);
  const {evictVerifiedCopy}=f.load('lib/book-copies');
  const removed=[];
  f.context.caches={open:async()=>({delete:async path=>removed.push(path)})};
  const clear=(active=true)=>evictVerifiedCopy('owner',book,()=>active);
  f.context.fetch=async()=>new Response('damaged');
  assert.equal(await clear(),false);
  f.context.fetch=async()=>new Response(original);
  assert.equal(await clear(false),false);
  assert.equal(removed.length,0);
  assert.equal(await clear(),true);
  assert.ok(removed.length && removed.every(path=>path.includes(book.id)));
  removed.length=0;
  await f.load('lib/offline-db').enqueueOfflineOp('/api/reader/state',{id:book.id},'owner');
  assert.equal(await clear(),false);
  assert.equal(removed.length,0);
});

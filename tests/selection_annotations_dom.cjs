const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {JSDOM}=require(process.env.BOOKBRIDGE_TEST_MODULES||'jsdom');
const reader=JSON.parse(fs.readFileSync(path.join(__dirname,'../config.json'))).ui.reader,addon=reader.addons.find(a=>a.id==='selection');
const tick=()=>new Promise(r=>setTimeout(r,35));
test('selection opens anchored menu; color persists and translation requires explicit click',async()=>{
 const dom=new JSDOM('<nav></nav><dialog id="readerOptions"><div class="dialog-content"></div></dialog><p id="message"></p><div id="viewerContainer"><div id="viewer"><div class="page" data-page-number="1"><div class="textLayer"><span>Hello reader</span></div></div></div></div>',{pretendToBeVisual:true,runScripts:'outside-only',url:'http://localhost/reader/'}),w=dom.window,d=w.document;
 const calls=[],posted=[],marks=[];let removed;
 w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};w.HTMLDialogElement.prototype.close=function(){this.open=false;};
 const fake=async(p,o)=>{calls.push([p,o]);if(o?.body){const body=JSON.parse(o.body);if(p.endsWith('/remove'))removed=marks.splice(0)[0];else if(p.endsWith('/restore'))marks.push(removed);else{marks.splice(0,marks.length,{...body,id:'b'.repeat(32),book_id:body.id});}}return {ok:true,json:async()=>({book_id:'a'.repeat(32),marks:structuredClone(marks)})};};
 w.BookBridgeUI=JSON.parse(require('node:fs').readFileSync(require('node:path').join(__dirname,'../config.json'))).ui.copy;w.fetch=fake;w.eval(require('node:fs').readFileSync(require('node:path').join(__dirname,'../static/app.js'),'utf8'));
 Object.assign(global,{window:w,document:d,parent:{postMessage:(...a)=>posted.push(a)},location:w.location,innerWidth:390,innerHeight:800,CustomEvent:w.CustomEvent,MutationObserver:w.MutationObserver,ResizeObserver:class{observe(){}disconnect(){}},requestAnimationFrame:w.requestAnimationFrame.bind(w),fetch:fake});
 w.Range.prototype.getClientRects=()=>[{left:25,top:200,width:150,height:20}];
 d.getElementById('viewerContainer').getBoundingClientRect=()=>({left:0,top:80,width:390,height:720});
 const {install}=await import('../static/reader/selection.mjs');await install({reader,addon,kind:'source',id:'a'.repeat(32),documentId:'a'.repeat(32),selectionLimit:5000});await tick();
 function select(){const r=d.createRange();r.selectNodeContents(d.querySelector('.textLayer span'));d.getSelection().removeAllRanges();d.getSelection().addRange(r);d.dispatchEvent(new w.Event('selectionchange'));}
 select();assert.equal(d.querySelector('.selection-menu').hidden,false);assert.equal(posted.length,0);assert.equal(d.querySelectorAll('.selection-color').length,4);
 const palette=d.querySelector('.selection-palette');assert.equal(palette.hidden,false,'colors available immediately');assert.equal(d.querySelector('[data-icon=highlight]'),null,'no intermediate highlight toggle');
 d.querySelector('.selection-color').click();assert.equal(d.querySelector('.selection-menu').hidden,true);assert.equal(String(d.getSelection()),'');await tick();assert.equal(marks.length,1);assert.equal(marks[0].anchor.quote,'Hello reader');assert.equal(marks[0].anchor.scope,'pdf:1');assert.ok(d.querySelector('.annotation-layer span'));
 select();assert.equal(d.querySelector('.selection-color[aria-pressed=true]').dataset.color,'yellow');
 d.querySelectorAll('.selection-color')[1].click();await tick();
 assert.equal(marks[0].mark_id,marks[0].id);
 select();d.getElementById('translateSelection').click();assert.equal(posted.length,1);assert.equal(posted[0][0].text,'Hello reader');assert.equal(calls.filter(c=>c[0].includes('/probe')).length,0);
 d.getSelection().removeAllRanges();d.dispatchEvent(new w.Event('selectionchange'));
 const target=d.querySelector('.textLayer span'),event=(type,x,y)=>target.dispatchEvent(new w.MouseEvent(type,{bubbles:true,clientX:x,clientY:y,button:0}));
 event('pointerdown',40,210);event('pointerup',100,210);assert.equal(d.querySelector('.annotation-dialog').open,false);
 let activations=0;d.addEventListener('bookbridge:annotation-activate',()=>activations++);
 event('pointerdown',40,210);event('pointerup',40,210);assert.equal(activations,1);assert.equal(d.querySelector('.annotation-dialog').open,true);assert.equal(d.querySelectorAll('.annotation-dialog').length,1);
 d.querySelector('dialog .annotation-color[aria-label="Синий"]').click();d.querySelector('textarea').value='Note from highlight';
 const button=label=>[...d.querySelectorAll('dialog button')].find(b=>b.textContent===label||b.getAttribute('aria-label')===label);
 button(w.BookBridgeUI.save).click();await tick();assert.equal(marks[0].note,'Note from highlight');assert.equal(marks[0].color,'blue');
 d.querySelector('.annotation-dialog').close();event('pointerdown',40,210);event('pointerup',40,210);button(addon.labels.remove).click();await tick();assert.equal(marks.length,0);assert.equal(d.querySelector('.annotation-layer').children.length,0);
 const undo=button(addon.labels.undo);assert.equal(undo.hidden,false);undo.click();await tick();assert.equal(undo.hidden,true);assert.equal(marks[0].note,'Note from highlight');assert.equal(marks[0].color,'blue');assert.equal(d.querySelector('.annotation-layer').children.length,1);
 const exportLink=d.querySelector('a[download]');assert.equal(exportLink.getAttribute('href'),'/api/reader/annotations/export?id='+'a'.repeat(32));assert.equal(exportLink.getAttribute('aria-label'),addon.labels.export);
 marks[0].color='pink';w.dispatchEvent(new w.CustomEvent(w.BookBridge.events.annotations));await tick();const expected=d.createElement('span');expected.style.backgroundColor=addon.annotations.colors.find(c=>c.id==='pink').value;assert.equal(d.querySelector('.annotation-layer span').style.backgroundColor,expected.style.backgroundColor);
 dom.window.close();for(const k of ['window','document','parent','location','innerWidth','innerHeight','CustomEvent','MutationObserver','ResizeObserver','requestAnimationFrame','fetch'])delete global[k];
});

test('single Overlayer + clipped PDF/DjVu layer handle bilingual blocks, drags, margin clamping and location changes',async()=>{
 const dom=new JSDOM('<nav></nav><dialog id="readerOptions"><div class="dialog-content"></div></dialog><p id="message"></p><main id="readingSurface"><div id="viewerContainer"><div id="viewer"><div class="djvu-page-wrap" data-page-number="2"><div class="djvu-text-layer"><p id="p1">  First   <b>word</b>  </p><div class="bb-bi-translation" data-bb-generated="true">Перевод</div><p id="p2">Second line.</p></div></div><iframe id="ch"></iframe></div></div></main>',{pretendToBeVisual:true,runScripts:'outside-only',url:'http://localhost/reader/'});
 const w=dom.window,d=w.document,frame=d.getElementById('ch'),chDoc=frame.contentDocument,chWin=frame.contentWindow;
 const marks=[];
 const fake=async(p,o)=>{if(o?.body){const b=JSON.parse(o.body);marks.splice(0,marks.length,{...b,id:'c'.repeat(32),book_id:b.id});}return {ok:true,json:async()=>({book_id:'a'.repeat(32),marks:structuredClone(marks)})};};
 w.HTMLDialogElement.prototype.showModal=function(){this.open=true;};w.HTMLDialogElement.prototype.close=function(){this.open=false;};
 w.BookBridgeUI=JSON.parse(require('node:fs').readFileSync(require('node:path').join(__dirname,'../config.json'))).ui.copy;w.fetch=fake;w.eval(require('node:fs').readFileSync(require('node:path').join(__dirname,'../static/app.js'),'utf8'));
 const saved={};for(const k of ['window','document','parent','location','innerWidth','innerHeight','CustomEvent','MutationObserver','ResizeObserver','requestAnimationFrame','fetch']){saved[k]=global[k];}
 Object.assign(global,{window:w,document:d,parent:{postMessage:()=>{}},location:w.location,innerWidth:390,innerHeight:800,CustomEvent:w.CustomEvent,MutationObserver:w.MutationObserver,ResizeObserver:class{observe(){}disconnect(){}},requestAnimationFrame:w.requestAnimationFrame.bind(w),fetch:fake});
 try{
  const {anchorRange,restoreRange,rangeSegments,textRects,contextFromRange,uniqueRects}=await import('../static/reader/anchors.mjs?regression');
  const layer=d.querySelector('.djvu-text-layer');
  const cross=d.createRange();cross.setStart(d.getElementById('p1').firstChild,0);cross.setEnd(d.getElementById('p2').firstChild,6);
  const a=anchorRange(layer,cross,'pdf:2');
  assert.equal(a.quote,'First   word  Second');
  assert.equal(a.start,2,'leading whitespace trimmed from anchor start');
  const restored=restoreRange(layer,a);
  assert.ok(restored,'restored even with data-bb-generated bilingual block');
  const segs=rangeSegments(restored);
  assert.ok(segs.length>=2&&segs.every(s=>!s.toString().includes('Перевод'))&&segs.map(s=>s.toString()).join('')===a.quote,'split around bilingual generated block');
  // Giant <p> block box is never selected when per-text rects exist
  let call=0;w.Range.prototype.getClientRects=function(){call++;return this.startContainer.nodeType===3?[{left:10,top:20*call,width:40,height:14}]:[{left:0,top:0,width:380,height:400},{left:10,top:20,width:40,height:14}];};
  const tr=textRects(cross);assert.ok(tr.every(r=>r.width<300),'textRects ignores giant block border-box');
  // Duplicate nested inline rects are collapsed
  assert.equal(uniqueRects([{left:10,top:20,width:40,height:14},{left:10.1,top:20.2,width:40,height:14},{left:55,top:20,width:30,height:14}]).length,2);
  // Context omits bilingual generated text
  assert.ok(!contextFromRange(restored,layer,400).includes('Перевод'));

  d.getElementById('viewerContainer').getBoundingClientRect=()=>({left:0,top:0,width:390,height:800});
  d.getElementById('viewer').getBoundingClientRect=()=>({left:0,top:0,width:390,height:800});
  d.getElementById('readingSurface').getBoundingClientRect=()=>({left:0,top:0,width:390,height:800});

  const {install}=await import('../static/reader/selection.mjs?overlayer-tests');
  await install({reader,addon,kind:'source',id:'a'.repeat(32),documentId:'a'.repeat(32),selectionLimit:5000});
  await tick();

  // No parallel CSS.highlights stylesheet injected
  assert.equal(d.querySelector('style[data-bb-annotations-style="1"]'),null,'single renderer: no duplicate CSS.highlights stylesheet');

  // Drag-deferred menu: mouse pointerdown suppresses menu until pointerup
  d.dispatchEvent(new w.MouseEvent('pointerdown',{bubbles:true,button:0}));
  const r=d.createRange();r.setStart(d.getElementById('p2').firstChild,0);r.setEnd(d.getElementById('p2').firstChild,6);
  d.getSelection().removeAllRanges();d.getSelection().addRange(r);d.dispatchEvent(new w.Event('selectionchange'));
  assert.equal(d.querySelector('.selection-menu').hidden,true,'menu deferred while primary mouse button is dragging');
  w.dispatchEvent(new w.MouseEvent('pointerup',{bubbles:true,button:0}));
  assert.equal(d.querySelector('.selection-menu').hidden,false,'menu opens immediately on pointerup');

  // Save DjVu highlight -> clipped .annotation-layer span inside viewport
  w.Range.prototype.getClientRects=()=>[{left:15,top:50,width:60,height:16}];
  d.querySelector('.selection-color[data-color="yellow"]').click();
  await tick();
  assert.equal(d.querySelector('.annotation-layer').children.length,1,'DjVu scope uses clipped .annotation-layer');

  // Off-screen rect is clipped out of .annotation-layer
  w.Range.prototype.getClientRects=()=>[{left:500,top:50,width:60,height:16}];
  w.dispatchEvent(new w.CustomEvent(w.BookBridge.events.location,{detail:{location:{type:'page',value:2}}}));
  await tick();
  assert.equal(d.querySelector('.annotation-layer').children.length,0,'off-viewport rect is clipped out');

  // Doc-local tap activation works on clipped layer
  w.Range.prototype.getClientRects=()=>[{left:15,top:50,width:60,height:16}];
  w.dispatchEvent(new w.CustomEvent(w.BookBridge.events.location,{detail:{location:{type:'page',value:2}}}));
  await tick();
  d.getElementById('p2').dispatchEvent(new w.MouseEvent('pointerdown',{bubbles:true,button:0,clientX:25,clientY:55}));
  d.getElementById('p2').dispatchEvent(new w.MouseEvent('pointerup',{bubbles:true,button:0,clientX:25,clientY:55}));
  assert.equal(d.querySelector('.annotation-dialog').open,true,'doc-local tap opens editor over clipped layer');
  d.querySelector('.annotation-dialog').close();

  // Chapter iframe uses single Foliate Overlayer (zero .annotation-layer spans) & splits around bilingual blocks
  chDoc.body.innerHTML='<p id="cp1">Chapter </p><div class="bb-bi-translation" data-bb-generated="true">Перевод</div><p id="cp2">sentence.</p>';
  const ovMap=new Map(),overlayer={
   add:(key,range,draw,opts)=>{ovMap.set(key,{range,draw,opts});},
   remove:key=>{ovMap.delete(key);},
   hitTest:({x,y})=>x>=10&&x<=100&&y>=10&&y<=28&&ovMap.size?[[...ovMap.keys()][0],null]:[],
  };
  w.dispatchEvent(new w.CustomEvent(w.BookBridge.events.contentReady,{detail:{root:chDoc.body,scope:'epub:0',frame,overlayer}}));
  w.dispatchEvent(new w.CustomEvent(w.BookBridge.events.location,{detail:{location:{type:'epub_cfi',value:'epubcfi(/6/2!/4/2)'}}}));
  const cr=chDoc.createRange();cr.setStart(chDoc.getElementById('cp1').firstChild,0);cr.setEnd(chDoc.getElementById('cp2').firstChild,9);
  chWin.Range.prototype.getClientRects=()=>[{left:10,top:10,width:90,height:18}];
  chWin.getSelection().removeAllRanges();chWin.getSelection().addRange(cr);
  w.dispatchEvent(new w.CustomEvent(w.BookBridge.events.selectionLocal,{detail:{text:'Chapter sentence.',range:cr,root:chDoc.body,scope:'epub:0',frame}}));
  assert.equal(d.querySelector('.selection-menu').hidden,false);
  d.querySelector('.selection-color[data-color="green"]').click();await tick();
  assert.equal(d.querySelector('.annotation-layer').children.length,0,'Foliate scope never creates duplicate .annotation-layer spans');
  assert.equal(ovMap.size,2,'overlayer splits highlight around bilingual generated node');
  assert.ok([...ovMap.values()].every(v=>!v.range.toString().includes('Перевод')),'bilingual translation never highlighted');

  // Tap on Foliate Overlayer opens editor via hitTest
  chWin.getSelection().removeAllRanges();
  chDoc.getElementById('cp1').dispatchEvent(new chWin.MouseEvent('pointerdown',{bubbles:true,button:0,clientX:20,clientY:15}));
  chDoc.getElementById('cp1').dispatchEvent(new chWin.MouseEvent('pointerup',{bubbles:true,button:0,clientX:20,clientY:15}));
  assert.equal(d.querySelector('.annotation-dialog').open,true,'Overlayer hitTest tap opens editor');
  d.querySelector('.annotation-dialog').close();

  // Page turn (location change) auto-clears selection & hides menu
  chWin.getSelection().removeAllRanges();chWin.getSelection().addRange(cr);
  w.dispatchEvent(new w.CustomEvent(w.BookBridge.events.selectionLocal,{detail:{text:'Chapter sentence.',range:cr,root:chDoc.body,scope:'epub:0',frame}}));
  assert.equal(d.querySelector('.selection-menu').hidden,false);
  w.dispatchEvent(new w.CustomEvent(w.BookBridge.events.location,{detail:{location:{type:'epub_cfi',value:'epubcfi(/6/4!/4/2)'}}}));
  assert.equal(d.querySelector('.selection-menu').hidden,true,'location change clears stale menu');
  assert.equal(String(chWin.getSelection()),'','location change clears chapter selection');

  // Disconnecting chapter iframe removes its Overlayer entries
  frame.remove();w.dispatchEvent(new w.CustomEvent(w.BookBridge.events.location,{detail:{location:{type:'epub_cfi',value:'epubcfi(/6/6!/4/2)'}}}));
  await tick();
  assert.equal(ovMap.size,0,'unloaded chapter clears Overlayer highlights');
 }finally{
  dom.window.close();
  for(const [k,v] of Object.entries(saved)){if(v===undefined)delete global[k];else global[k]=v;}
 }
});

test('legacy quote projection needs one match across the complete spine and keeps source offsets',async()=>{
 const {locateQuotes,restoreRange}=await import('../static/reader/anchors.mjs');
 const docs=['Обложка','Первая\n  строка. Повтор','Повтор'].map(text=>new JSDOM('<p>'+text+'</p>').window.document);
 const sections=docs.map(doc=>({createDocument:async()=>doc}));
 const quotes=['Первая строка','Повтор','Не найдено','Пе рвая'];
 const found=await locateQuotes(sections,quotes,()=>false);
 const at=found.get(quotes[0]);
 assert.equal(at.scope,'epub:1');
 assert.equal(restoreRange(docs[1].body,at).toString(),'Первая\n  строка');
 for(const q of quotes.slice(1))assert.ok(!found.get(q));
 docs[1].body.append(' «Текст» — внутри.А “Дубль” "Дубль"');
 const typographic=await locateQuotes(sections,['"Текст" – внутри. А','«Дубль»'],()=>false);
 assert.equal(restoreRange(docs[1].body,typographic.get('"Текст" – внутри. А')).toString(),'«Текст» — внутри.А');
 assert.ok(!typographic.get('«Дубль»'));
 assert.equal((await locateQuotes([...sections,{createDocument:()=>null}],quotes,()=>false)).size,0);
 for(const doc of docs)doc.defaultView.close();
});

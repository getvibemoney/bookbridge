import {anchorRange,projectedRects,selectionMenuPosition,forEachRangeText,contextFromRange} from './anchors.mjs';
import {sentenceAround} from './trainer-capture.mjs';
import {createAnnotations} from './annotations.mjs';
import {createAnnotationManager} from './annotation-manager.mjs';
let installed=false;
export async function install({reader,addon,kind,id,documentId,selectionLimit}){
  if(installed||!addon?.enabled)return;
  if(!/^[a-f0-9]{32}$/.test(documentId||'')||!Number.isInteger(selectionLimit)||selectionLimit<=0)throw Error('Invalid selection configuration');
  const L=addon.labels||{};for(const k of ['action','error','too_long'])if(!L[k]?.trim())throw Error('Invalid selection labels');
  installed=true;
  const make=(tag,text,cls)=>{const n=document.createElement(tag);if(text)n.textContent=text;if(cls)n.className=cls;return n;};
  const menu=make('div',null,'selection-menu');menu.hidden=true;menu.setAttribute('role','toolbar');menu.setAttribute('aria-label',L.menu||L.action);
  const action=(name,label)=>{const b=make('button',null,'icon-button');b.type='button';return window.BookBridge.icon(b,name,label);};
  const translate=action('translate',L.action);translate.id='translateSelection';translate.hidden=true;
  const copy=action('copy',L.copy),note=action('note',L.note),dismiss=action('close',window.BookBridge.message('close'));
  const actions=make('div',null,'selection-actions'),palette=make('div',null,'selection-palette');palette.hidden=true;palette.setAttribute('role','group');palette.setAttribute('aria-label',L.color);
  actions.append(translate,copy);menu.append(actions);document.body.append(menu);
  const message=document.getElementById('message'),host=window.frameElement?.ownerDocument.defaultView;
  let current=null,ownError='',manager,contentWindow=null,dragging=false,pendingDetail=null,clearFrameOnEnd=false;
  const dragDocs=new Map();
  function endDrag(){
    if(!dragging)return;
    const shouldClearFrame=clearFrameOnEnd;clearFrameOnEnd=false;
    dragging=false;
    const d=pendingDetail;pendingDetail=null;
    if(d)update(d);
    else if(shouldClearFrame&&current?.frame)clear(current);
  }
  function watchDrag(doc){
    if(!doc||dragDocs.has(doc))return;
    const win=doc.defaultView;
    const onDown=e=>{
      if(e.button!==0||(e.pointerType&&e.pointerType==='touch'))return;
      if(doc===document&&menu.contains(e.target))return;
      clearFrameOnEnd=Boolean(doc===document&&current?.frame&&!document.querySelector('dialog[open]'));
      dragging=true;pendingDetail=null;hide();
    };
    doc.addEventListener('pointerdown',onDown,true);
    win?.addEventListener('pointerup',endDrag,true);
    win?.addEventListener('pointercancel',endDrag,true);
    dragDocs.set(doc,()=>{
      doc.removeEventListener('pointerdown',onDown,true);
      win?.removeEventListener('pointerup',endDrag,true);
      win?.removeEventListener('pointercancel',endDrag,true);
      dragDocs.delete(doc);
    });
  }
  watchDrag(document);
  function trackContent(win){if(win===contentWindow)return;contentWindow?.removeEventListener('scroll',onScroll,true);contentWindow=win;contentWindow?.addEventListener('scroll',onScroll,true);}
  function error(text){ownError=text;if(message)message.textContent=text;}
  const enabled=kind==='source'&&addon.annotations?.enabled;
  const annotations=enabled?createAnnotations({id,options:{...addon.annotations,activation:reader.gestures},labels:L,onError:error,onActivate:(mark)=>{hide();manager.open(mark);}}):null;
  if(annotations){
    for(const c of addon.annotations.colors){
      const b=make('button',null,'annotation-color selection-color');b.type='button';b.dataset.color=c.id;b.setAttribute('aria-label',c.label);b.title=c.label;b.style.setProperty('--annotation-color',c.value);
      b.onclick=()=>{const snap=current;if(snap?.anchor){void annotations.save(snap.anchor,c.id,annotations.find(snap.anchor)?.note||'');clear(snap);}};
      palette.append(b);
    }
    actions.append(note);menu.append(palette);
  }
  actions.append(dismiss);
  // Shared extension point: other addons push {id,label,icon,run(detail)} into window.BookBridge.selectionActions; each gets a menu button.
  const extra=new Map();
  function syncActions(){
    for(const a of window.BookBridge.selectionActions||[]){
      if(extra.has(a.id))continue;
      const b=action(a.icon,a.label);b.dataset.action=a.id;extra.set(a.id,b);dismiss.before(b);
      b.onclick=()=>{const snap=current;if(!snap?.text)return;let job;try{job=a.run({...snap});}catch(e){error(e?.message||L.error);}Promise.resolve(job).catch(e=>error(e?.message||L.error));clear(snap);};
    }
  }
  function hide(){menu.hidden=true;translate.hidden=true;trackContent(null);}
  function clear(snap){
    const doc=snap?.range?.startContainer?.ownerDocument||snap?.root?.ownerDocument||document;
    const sel=doc?.defaultView?.getSelection?.()||doc?.getSelection?.();
    sel?.removeAllRanges?.();
    pendingDetail=null;
    hide();current=null;
  }
  function viewportBounds(){
    const vv=window.visualViewport,bounds={left:vv?.offsetLeft||0,top:vv?.offsetTop||0};
    bounds.right=bounds.left+(vv?.width||window.innerWidth);bounds.bottom=bounds.top+(vv?.height||window.innerHeight);
    const view=document.getElementById('viewerContainer')?.getBoundingClientRect();
    if(view?.width>0&&view.height>0){bounds.left=Math.max(bounds.left,view.left);bounds.top=Math.max(bounds.top,view.top);bounds.right=Math.min(bounds.right,view.left+view.width);bounds.bottom=Math.min(bounds.bottom,view.top+view.height);}
    if(host){const frame=window.frameElement.getBoundingClientRect(),hvv=host.visualViewport,x=hvv?.offsetLeft||0,y=hvv?.offsetTop||0;
      bounds.left=Math.max(bounds.left,x-frame.left);bounds.top=Math.max(bounds.top,y-frame.top);bounds.right=Math.min(bounds.right,x+(hvv?.width||host.innerWidth)-frame.left);bounds.bottom=Math.min(bounds.bottom,y+(hvv?.height||host.innerHeight)-frame.top);}
    return bounds;
  }
  function place(){
    if(menu.hidden)return;
    const bounds=viewportBounds();
    if(bounds.right<=bounds.left||bounds.bottom<=bounds.top){hide();return;}
    const gap=Math.max(0,parseFloat(window.getComputedStyle(menu).getPropertyValue('--space-2'))||0);
    menu.style.maxWidth=Math.max(0,bounds.right-bounds.left-2*gap)+'px';menu.style.maxHeight=Math.max(0,bounds.bottom-bounds.top-2*gap)+'px';
    const rects=current?.range?projectedRects(current.range,current.frame):[];
    const point=selectionMenuPosition(rects,menu.getBoundingClientRect(),bounds,gap);
    menu.style.left=point.left+'px';menu.style.top=point.top+'px';
  }
  function onScroll(){
    if(menu.hidden)return;
    if(current?.range){
      const bounds=viewportBounds(),rects=projectedRects(current.range,current.frame);
      if(rects.length&&!rects.some(r=>Math.min(r.left+r.width,bounds.right)>Math.max(r.left,bounds.left)&&Math.min(r.top+r.height,bounds.bottom)>Math.max(r.top,bounds.top))){
        hide();return;
      }
    }
    place();
  }
  function update(detail){
    const text=typeof detail?.text==='string'?detail.text.trim():'';
    if(!text){pendingDetail=null;hide();current=null;if(message?.textContent===ownError)message.textContent='';return;}
    if(window.__bbLastTurnAt&&Date.now()-window.__bbLastTurnAt<(reader?.gestures?.double_click_ms||280)){clear(detail);return;}
    if(dragging){pendingDetail=detail;return;}
    if(text.length>selectionLimit){hide();current=null;error(window.BookBridge.text(L,'too_long',{count:selectionLimit}));return;}
    current={...detail,text};
    let anchor=detail.range&&detail.root&&detail.scope?anchorRange(detail.root,detail.range,detail.scope):null;
    if(anchor&&anchor.quote.length>selectionLimit)anchor=null;
    current.anchor=anchor;
    trackContent(current.frame?current.root?.ownerDocument.defaultView:null);
    if(annotations&&detail.root)annotations.register(detail);
    const color=current.anchor?annotations?.find(current.anchor)?.color:null;
    for(const b of palette.children){b.disabled=!current.anchor;b.setAttribute('aria-pressed',String(b.dataset.color===color));}
    note.disabled=!current.anchor;palette.hidden=!current.anchor;
    syncActions();menu.hidden=false;translate.hidden=false;
    if(message?.textContent===ownError)message.textContent='';place();
  }
  function clampPageLayer(range){
    const layers=new Map();
    forEachRangeText(range,(n,s,e)=>{
      const layer=n.parentElement?.closest?.('.textLayer, .djvu-text-layer');
      if(!layer)return;
      if(!layers.has(layer))layers.set(layer,{first:[n,s],last:[n,e]});
      else layers.get(layer).last=[n,e];
    });
    if(layers.size!==1)return {root:null,scope:null,range};
    const [layer,span]=[...layers.entries()][0];
    const pageNum=layer.closest?.('[data-page-number]')?.dataset?.pageNumber;
    const clamped=range.startContainer.ownerDocument.createRange();
    clamped.setStart(span.first[0],span.first[1]);
    clamped.setEnd(span.last[0],span.last[1]);
    return {root:layer,scope:pageNum?'pdf:'+pageNum:null,range:clamped};
  }
  window.addEventListener(window.BookBridge.events.selectionLocal,e=>update(e.detail));
  window.addEventListener(window.BookBridge.events.contentReady,e=>{
    annotations?.register(e.detail);
    watchDrag(e.detail?.root?.ownerDocument);
  });
  document.addEventListener('selectionchange',()=>{
    const s=document.getSelection(),viewer=document.getElementById('viewer');
    if(!s||!viewer?.contains(s.anchorNode)||!viewer.contains(s.focusNode)){if(!current?.frame)update(null);return;}
    const rawRange=s.rangeCount?s.getRangeAt(0).cloneRange():null;
    const info=rawRange?clampPageLayer(rawRange):{root:null,scope:null,range:null};
    update({text:String(s),range:info.range,root:info.root,scope:info.scope});
  });
  menu.addEventListener('mousedown',e=>e.preventDefault());
  menu.addEventListener('pointerdown',e=>e.preventDefault());
  window.addEventListener('resize',place);window.addEventListener('scroll',onScroll,true);
  for(const event of ['resize','scroll'])window.visualViewport?.addEventListener(event,place);
  function watchHost(enabled){const method=enabled?'addEventListener':'removeEventListener';host?.[method]('scroll',onScroll,true);for(const event of ['resize','scroll'])host?.visualViewport?.[method](event,place);}
  watchHost(true);
  window.addEventListener('pagehide',e=>{if(!e.persisted){watchHost(false);trackContent(null);for(const dispose of [...dragDocs.values()])dispose();}});
  document.addEventListener('keydown',e=>{if(e.key==='Escape')hide();});dismiss.onclick=hide;
  let lastLocation=null,lastLocationKey='';
  window.addEventListener(window.BookBridge.events.location,e=>{
    const loc=e.detail?.location;if(!loc)return;
    const key=JSON.stringify(loc);
    const changed=Boolean(lastLocationKey&&lastLocationKey!==key);
    lastLocation=loc;lastLocationKey=key;
    if(changed&&current)clear(current);
  });
  translate.onclick=()=>{
    if(!current?.text)return;
    const msg={type:window.BookBridge.events.selection,kind,id:documentId,text:current.text};
    if(current.anchor)msg.anchor=current.anchor;
    const around=typeof sentenceAround==='function'?sentenceAround:null;
    const ctx=contextFromRange(current.range,current.root,reader.gestures?.context_chars||400,around);
    if(ctx)msg.context=ctx;
    if(lastLocation)msg.position=lastLocation;
    parent.postMessage(msg,location.origin);hide();
  };
  copy.onclick=async()=>{try{await navigator.clipboard.writeText(current.text);hide();}catch{error(L.panel_copy_error||L.error);}};
  if(annotations){
    const request=(path,body)=>window.BookBridge.request(path,body,L.error);
    manager=createAnnotationManager({document,request,labels:L,options:addon.annotations,bookId:id,onChange:async()=>{await annotations.reload();clear(current);}});
    const refresh=e=>{void annotations.reload().catch(err=>error(err.message));if(e?.detail?.clearSelection&&current)clear(current);};
    window.addEventListener(window.BookBridge.events.annotations,refresh);
    window.addEventListener('pagehide',e=>{if(!e.persisted)window.removeEventListener(window.BookBridge.events.annotations,refresh);});
    const open=action('notes',L.notes);open.classList.remove('icon-button');open.classList.add('reader-tool');open.append(document.createTextNode(L.notes));open.onclick=()=>{document.getElementById('readerOptions').close();manager.open();};document.querySelector('#readerOptions .dialog-content').append(open);
    note.onclick=()=>{if(!current?.anchor)return;const mark=annotations.find(current.anchor)||{anchor:current.anchor,color:addon.annotations.colors[0].id,note:''};hide();manager.open(mark);};
  }
}

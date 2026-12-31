import {bindWordInput} from './word-selection.mjs';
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
  const delegatedHost=window.frameElement?.dataset?.selectionHost==='popover';
  const make=(tag,text,cls)=>{const n=document.createElement(tag);if(text)n.textContent=text;if(cls)n.className=cls;return n;};
  const menu=make('div',null,'selection-menu');menu.hidden=true;menu.setAttribute('role','toolbar');menu.setAttribute('aria-label',L.menu||L.action);
  const action=(name,label)=>{const b=make('button',null,'icon-button');b.type='button';return window.BookBridge.icon(b,name,label);};
  const translate=action('translate',L.action);translate.id='translateSelection';translate.hidden=true;
  const copy=action('copy',L.copy),note=action('note',L.note),dismiss=action('close',window.BookBridge.message('close'));
  const actions=make('div',null,'selection-actions'),palette=make('div',null,'selection-palette');palette.hidden=true;palette.setAttribute('role','group');palette.setAttribute('aria-label',L.color);
  actions.append(translate,copy);menu.append(actions);document.body.append(menu);
  const message=document.getElementById('message'),host=window.frameElement?.ownerDocument.defaultView;
  let current=null,frozenSnap=null,menuPressing=false,pressTimer=0,ownError='',manager,contentWindow=null,lastLocation=null,lastLocationKey='',lastEmittedKey='',lastEmittedAt=0,postedToHost=false,dragging=false,pendingDetail=null,clearFrameOnEnd=false;
  const releasePress=()=>{clearTimeout(pressTimer);menuPressing=false;frozenSnap=null;};
  const dragDocs=new Map();
  let touchInput=window.matchMedia?.('(pointer: coarse)').matches ?? false;
  function endDrag(){
    if(!dragging)return;
    const shouldClearFrame=clearFrameOnEnd;clearFrameOnEnd=false;
    dragging=false;
    const d=pendingDetail;pendingDetail=null;
    if(d)update(d);
    else if(shouldClearFrame&&current?.frame&&!menuPressing)clear(current);
  }
  function watchDrag(doc,detail){
    for(const [old,dispose] of dragDocs)if(!old.defaultView)dispose();
    if(!doc||dragDocs.has(doc))return;
    const win=doc.defaultView;
    const onEscape=e=>{if(e.key==='Escape'){releasePress();clear(current||frozenSnap);}};
    doc.addEventListener('keydown',onEscape);
    const unbindWords=reader.gestures && addon.quick_translate && bindWordInput(
      doc,detail?.frame,reader.gestures,addon.quick_translate,hit=>{
        const info=detail?.frame ? detail : clampPageLayer(hit.range);
        if(info?.root && hit.text.length<=selectionLimit)sendTranslation(snapshot({...info,...hit}));
      }
    );
    const onDown=e=>{
      if(doc===document&&menu.contains(e.target))return;
      if(e.pointerType)touchInput=e.pointerType!=='mouse';
      if(e.button!==0||touchInput)return;
      clearFrameOnEnd=Boolean(doc===document&&current?.frame&&!document.querySelector('dialog[open]'));
      dragging=true;pendingDetail=null;hide();
    };
    doc.addEventListener('pointerdown',onDown,true);
    win?.addEventListener('pointerup',endDrag,true);
    win?.addEventListener('pointercancel',endDrag,true);
    dragDocs.set(doc,()=>{
      if(unbindWords)unbindWords();
      doc.removeEventListener('keydown',onEscape);
      doc.removeEventListener('pointerdown',onDown,true);
      win?.removeEventListener('pointerup',endDrag,true);
      win?.removeEventListener('pointercancel',endDrag,true);
      dragDocs.delete(doc);
    });
  }
  function trackContent(win){if(win===contentWindow)return;contentWindow?.removeEventListener('scroll',onScroll,true);contentWindow=win;contentWindow?.addEventListener('scroll',onScroll,true);}
  function error(text){ownError=text;if(message)message.textContent=text;}
  const enabled=kind==='source'&&addon.annotations?.enabled;
  const annotations=enabled?createAnnotations({id,options:{...addon.annotations,activation:reader.gestures},labels:L,onError:error,onActivate:(mark)=>{hide();manager.open(mark);}}):null;
  if(annotations){
    for(const c of addon.annotations.colors){
      const b=make('button',null,'annotation-color selection-color');b.type='button';b.dataset.color=c.id;b.setAttribute('aria-label',c.label);b.title=c.label;b.style.setProperty('--annotation-color',c.value);
      b.onclick=()=>{const snap=current||frozenSnap;releasePress();if(snap?.anchor){void annotations.save(snap.anchor,c.id,annotations.find(snap.anchor)?.note||'');clear(snap);}};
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
      b.onclick=()=>{const snap=current||frozenSnap;releasePress();if(!snap?.text)return;let job;try{job=a.run({...snap});}catch(e){error(e?.message||L.error);}Promise.resolve(job).catch(e=>error(e?.message||L.error));clear(snap);};
    }
  }
  function postClear(){postedToHost=false;if(window.parent!==window)parent.postMessage({type:window.BookBridge.events.selection,clear:true},location.origin);}
  function hide(){menu.hidden=true;translate.hidden=true;trackContent(null);}
  function clear(snap,notifyHost=true){
    try{
      const doc=(snap||current)?.range?.startContainer?.ownerDocument||(snap||current)?.root?.ownerDocument||document;
      (doc?.defaultView?.getSelection?.()||doc?.getSelection?.())?.removeAllRanges?.();
    }catch{}
    releasePress();pendingDetail=null;hide();current=null;lastEmittedKey='';if(notifyHost)postClear();
  }
  function viewportBounds(){
    const vv=window.visualViewport,bounds={left:vv?.offsetLeft||0,top:vv?.offsetTop||0};
    bounds.right=bounds.left+(vv?.width||window.innerWidth);bounds.bottom=bounds.top+(vv?.height||window.innerHeight);
    if(touchInput){
      const css=window.getComputedStyle(document.documentElement);
      const inset=side=>parseFloat(css.getPropertyValue('--safe-'+side))||0;
      bounds.left=Math.max(bounds.left,inset('left'));
      bounds.top=Math.max(bounds.top,inset('top'));
      bounds.right=Math.min(bounds.right,window.innerWidth-inset('right'));
      bounds.bottom=Math.min(bounds.bottom,window.innerHeight-inset('bottom'));
    }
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
    const point=selectionMenuPosition(rects,menu.getBoundingClientRect(),bounds,gap,touchInput);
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
  function buildPayload(snap){
    const msg={type:window.BookBridge.events.selection,kind,id:documentId,text:snap.text};
    if(snap.anchor)msg.anchor=snap.anchor;
    const around=typeof sentenceAround==='function'?sentenceAround:null;
    const ctx=contextFromRange(snap.range,snap.root,reader.gestures?.context_chars,around);
    if(ctx)msg.context=ctx;
    if(lastLocation)msg.position=lastLocation;
    // The shell's language describes controls, not a PDF or DjVu text layer.
    const tagged=snap.range?.startContainer?.parentElement?.closest('[lang]');
    const lang=tagged && snap.root?.contains(tagged) ? tagged.lang :
      snap.frame ? snap.lang||snap.root?.ownerDocument?.documentElement?.lang : '';
    if(lang)msg.lang=lang;
    if(snap.mode)msg.mode=snap.mode;
    return msg;
  }
  function snapshot(detail){
    let anchor=detail.range&&detail.root&&detail.scope?anchorRange(detail.root,detail.range,detail.scope):null;
    if(anchor&&anchor.quote.length>selectionLimit)anchor=null;
    return {...detail,anchor};
  }
  function update(detail){
    const text=typeof detail?.text==='string'?detail.text.trim():'';
    if(!text){if(menuPressing)return;pendingDetail=null;hide();current=null;lastEmittedKey='';if(delegatedHost||postedToHost)postClear();if(message?.textContent===ownError)message.textContent='';return;}
    if(window.__bbLastTurnAt&&Date.now()-window.__bbLastTurnAt<reader.gestures?.double_click_ms){clear(detail);return;}
    if(dragging){pendingDetail=detail;return;}
    if(text.length>selectionLimit){hide();current=null;error(window.BookBridge.text(L,'too_long',{count:selectionLimit}));return;}
    current=snapshot({...detail,text});
    trackContent(current.frame?current.root?.ownerDocument.defaultView:null);
    if(annotations&&detail.root)annotations.register(detail);
    if(message?.textContent===ownError)message.textContent='';
    if(delegatedHost){
      hide();
      const emitKey=JSON.stringify([text,current.anchor?.scope||'',current.anchor?.start??-1,current.anchor?.end??-1]),now=Date.now();
      if(emitKey===lastEmittedKey&&now-lastEmittedAt<reader.gestures?.selection_repeat_ms)return;
      lastEmittedKey=emitKey;lastEmittedAt=now;postedToHost=true;
      if(window.parent!==window)parent.postMessage(buildPayload(current),location.origin);
      return;
    }
    const color=current.anchor?annotations?.find(current.anchor)?.color:null;
    for(const b of palette.children){b.disabled=!current.anchor;b.setAttribute('aria-pressed',String(b.dataset.color===color));}
    note.disabled=!current.anchor;palette.hidden=!current.anchor;
    syncActions();menu.hidden=false;translate.hidden=false;place();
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
  watchDrag(document);
  window.addEventListener(window.BookBridge.events.selectionLocal,e=>update(e.detail));
  window.addEventListener(window.BookBridge.events.contentReady,e=>{
    annotations?.register(e.detail);
    watchDrag(e.detail?.root?.ownerDocument,e.detail);
  });
  document.addEventListener('selectionchange',()=>{
    const s=document.getSelection(),viewer=document.getElementById('viewer');
    if(!s||!viewer?.contains(s.anchorNode)||!viewer.contains(s.focusNode)){if(!current?.frame)update(null);return;}
    const rawRange=s.rangeCount?s.getRangeAt(0).cloneRange():null;
    const info=rawRange?clampPageLayer(rawRange):{root:null,scope:null,range:null};
    update({text:String(s),range:info.range,root:info.root,scope:info.scope});
  });
  menu.addEventListener('mousedown',e=>e.preventDefault());
  menu.addEventListener('pointerdown',e=>{if(current)frozenSnap=current;menuPressing=true;clearTimeout(pressTimer);pressTimer=setTimeout(releasePress,reader.gestures?.selection_press_guard_ms);if(e.pointerType==='mouse')e.preventDefault();},true);
  window.addEventListener('resize',place);window.addEventListener('scroll',onScroll,true);
  for(const event of ['resize','scroll'])window.visualViewport?.addEventListener(event,place);
  function watchHost(enabled){const method=enabled?'addEventListener':'removeEventListener';host?.[method]('scroll',onScroll,true);for(const event of ['resize','scroll'])host?.visualViewport?.[method](event,place);}
  watchHost(true);
  window.addEventListener('pagehide',e=>{if(!e.persisted){releasePress();watchHost(false);trackContent(null);for(const dispose of [...dragDocs.values()])dispose();}});
  dismiss.onclick=()=>{const snap=current||frozenSnap;releasePress();clear(snap);};
  window.addEventListener('message',e=>{
    if(e.origin===location.origin&&e.data?.type===window.BookBridge.events.selection&&e.data?.clear)clear(current,false);
  });
  window.addEventListener(window.BookBridge.events.location,e=>{
    const loc=e.detail?.location;if(!loc)return;
    const key=JSON.stringify(loc);
    const moved=Boolean(lastLocationKey&&key!==lastLocationKey);
    lastLocation=loc;lastLocationKey=key;
    if(moved&&current)clear(current);
  });
  function sendTranslation(snap){
    releasePress();
    if(!snap?.text)return;
    // A tap has no native selection. Its trailing empty touchend must not close the panel.
    postedToHost=Boolean(current);
    parent.postMessage(buildPayload({...snap,mode:'translate'}),location.origin);hide();
  };
  translate.onclick=()=>sendTranslation(current||frozenSnap);
  copy.onclick=async()=>{const snap=current||frozenSnap;releasePress();if(!snap?.text)return;try{await navigator.clipboard.writeText(snap.text);hide();}catch{error(L.panel_copy_error||L.error);}};
  if(annotations){
    const request=(path,body)=>window.BookBridge.request(path,body,L.error);
    manager=createAnnotationManager({document,request,labels:L,options:addon.annotations,bookId:id,onChange:async()=>{await annotations.reload();clear(current);}});
    const refresh=e=>{void annotations.reload().catch(err=>error(err.message));if(e?.detail?.clearSelection&&current)clear(current);};
    window.addEventListener(window.BookBridge.events.annotations,refresh);
    window.addEventListener('pagehide',e=>{if(!e.persisted)window.removeEventListener(window.BookBridge.events.annotations,refresh);});
    const open=action('notes',L.notes);open.classList.remove('icon-button');open.classList.add('reader-tool');open.append(document.createTextNode(L.notes));open.onclick=()=>{document.getElementById('readerOptions').close();manager.open();};document.querySelector('#readerOptions .dialog-content').append(open);
    note.onclick=()=>{const snap=current||frozenSnap;releasePress();if(!snap?.anchor)return;const mark=annotations.find(snap.anchor)||{anchor:snap.anchor,color:addon.annotations.colors[0].id,note:''};hide();manager.open(mark);};
  }
}

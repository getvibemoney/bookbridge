import {locateQuotes,restoreRange,projectedRects,uniqueRects,rangeSegments} from './anchors.mjs';
import {Overlayer} from './foliate/overlayer.js';
const drawHighlight=(rects,opts)=>Overlayer.highlight(uniqueRects(rects),opts);
export function createAnnotations({id,options,labels,onError,onActivate}){
  const scopes=new Map(),overlayerKeys=new WeakMap(),overlayerHits=new Map(),layer=document.createElement('div');layer.className='annotation-layer';layer.setAttribute('aria-hidden','true');document.body.append(layer);
  let marks=[],confirmed=[],scheduled=false,busy=false,hits=[],revision=0,destroyed=false,reloadWanted=false;
  const pending=[],documents=new Map();
  let sections, scanning=false;
  const locations=new Map();
  const legacy=a=>a?.scope==='epub:0'&&a.start===0&&a.end===0&&typeof a.quote==='string';
  const displayed=a=>legacy(a)?locations.get(a.quote):a;
  const same=(a,b)=>a?.scope===b.scope&&a.start===b.start&&a.end===b.end&&a.quote===b.quote;
  const find=anchor=>marks.find(m=>same(m.anchor,anchor)||same(displayed(m.anchor),anchor));
  async function recover(){
    if(!sections||scanning||destroyed)return;
    const quotes=new Set(marks.map(m=>m.anchor).filter(legacy).map(a=>a.quote).filter(q=>!locations.has(q)));
    if(!quotes.size)return;
    scanning=true;
    try{
      const matches=await locateQuotes(sections,[...quotes],()=>destroyed);
      for(const q of quotes)locations.set(q,matches.get(q)||null);
      if(!destroyed)schedule();
    }catch(e){if(!destroyed)onError(e.message);}
    finally{scanning=false;}
  }
  function bind(doc,frame){
    if(documents.has(doc))return;
    let down=null;
    const press=e=>{down=e.button===0?{x:e.clientX,y:e.clientY,time:Date.now()}:null;};
    const cancel=()=>{down=null;};
    const release=e=>{
      const start=down;down=null;
      if(busy||!start||e.button!==0||Date.now()-start.time>options.activation.max_tap_ms||Math.hypot(e.clientX-start.x,e.clientY-start.y)>options.activation.max_move_px)return;
      if(doc.getSelection?.()?.toString?.()||document.querySelector('dialog[open]')||e.target?.closest?.('a,button,input,textarea,select,[contenteditable],dialog,.selection-menu'))return;
      const offset=frame?.getBoundingClientRect?.(),k=frame?.offsetWidth&&offset?.width?offset.width/frame.offsetWidth:1,x=e.clientX*k+(offset?.left||0),y=e.clientY*k+(offset?.top||0);
      let hit=hits.find(h=>h.detail.root.ownerDocument===doc&&x>=h.rect.left&&x<=h.rect.left+h.rect.width&&y>=h.rect.top&&y<=h.rect.top+h.rect.height);
      if(!hit){
        for(const s of scopes.values()){
          if(s.root.ownerDocument===doc&&s.overlayer?.hitTest){
            const [key]=s.overlayer.hitTest({x:e.clientX,y:e.clientY});
            if(key&&overlayerHits.has(key)){hit=overlayerHits.get(key);break;}
          }
        }
      }
      if(!hit)return;
      e.stopPropagation();document.dispatchEvent(new CustomEvent(window.BookBridge.events.annotationActivate));onActivate?.(hit.mark,hit.detail);
    };
    doc.addEventListener('pointerdown',press,true);doc.addEventListener('pointerup',release,true);doc.addEventListener('pointercancel',cancel,true);
    const dispose=()=>{doc.removeEventListener('pointerdown',press,true);doc.removeEventListener('pointerup',release,true);doc.removeEventListener('pointercancel',cancel,true);documents.delete(doc);};
    documents.set(doc,dispose);
  }
  bind(document,null);
  const api=(path,body)=>window.BookBridge.request(path,body,labels.error);
  function clearOverlayer(ov){
    const keys=ov&&overlayerKeys.get(ov);if(!keys)return;
    for(const k of keys)ov.remove(k);
    keys.clear();
  }
  function clipBox(){
    const boxes=['#viewerContainer','#viewer','#readingSurface'].map(s=>document.querySelector(s)?.getBoundingClientRect?.()).filter(b=>b&&b.width>0&&b.height>0);
    if(!boxes.length)return {left:0,top:0,width:0,height:0};
    let left=-Infinity,top=-Infinity,right=Infinity,bottom=Infinity;
    for(const b of boxes){left=Math.max(left,b.left);top=Math.max(top,b.top);right=Math.min(right,b.left+b.width);bottom=Math.min(bottom,b.top+b.height);}
    return {left,top,width:Math.max(0,right-left),height:Math.max(0,bottom-top)};
  }
  function paint(){
    scheduled=false;if(destroyed)return;layer.replaceChildren();hits=[];overlayerHits.clear();
    const view=clipBox();
    layer.style.left=view.left+'px';layer.style.top=view.top+'px';layer.style.width=view.width+'px';layer.style.height=view.height+'px';
    for(const [key,scope] of scopes){if(!scope.root.isConnected||(scope.frame&&!scope.frame.isConnected)){clearOverlayer(scope.overlayer);scope.dispose();scopes.delete(key);}}
    for(const scope of scopes.values())clearOverlayer(scope.overlayer);
    for(const [doc,dispose] of documents)if(doc!==document&&![...scopes.values()].some(s=>s.root.ownerDocument===doc))dispose();
    for(const mark of marks){
      const anchor=displayed(mark.anchor);
      const scope=scopes.get(anchor?.scope);if(!scope?.root?.isConnected)continue;
      const color=options.colors.find(c=>c.id===mark.color);if(!color)continue;
      const range=restoreRange(scope.root,anchor);if(!range)continue;
      if(scope.overlayer?.add){
        const baseKey='bb-ann:'+(mark.id||`${mark.anchor.scope}:${mark.anchor.start}:${mark.anchor.end}`);
        let keys=overlayerKeys.get(scope.overlayer);if(!keys){keys=new Set();overlayerKeys.set(scope.overlayer,keys);}
        const segs=rangeSegments(range);
        segs.forEach((seg,idx)=>{
          const key=segs.length>1?`${baseKey}:${idx}`:baseKey;
          scope.overlayer.add(key,seg,drawHighlight,{color:color.value});keys.add(key);
          overlayerHits.set(key,{mark,detail:{...scope,range,text:mark.anchor.quote}});
        });
        continue;
      }
      if('overlayer' in scope)continue;
      if(view.width<=0||view.height<=0)continue;
      for(const rect of projectedRects(range,scope.frame)){
        if(rect.width<=0||rect.height<=0||rect.left+rect.width<view.left||rect.left>view.left+view.width||rect.top+rect.height<view.top||rect.top>view.top+view.height)continue;
        hits.push({mark,rect,detail:{...scope,range,text:mark.anchor.quote}});
        const box=document.createElement('span');box.style.cssText=`left:${rect.left-view.left}px;top:${rect.top-view.top}px;width:${rect.width}px;height:${rect.height}px;`;
        box.style.backgroundColor=color.value;layer.append(box);
      }
    }
  }
  function schedule(){if(!scheduled&&!destroyed){scheduled=true;requestAnimationFrame(paint);}}
  function register(scope){
    if(!scope?.scope||!scope.root)return;
    if(scope.sections&&!sections){sections=scope.sections;void recover();}
    const previous=scopes.get(scope.scope);
    if(previous?.root===scope.root){
      if(scope.overlayer&&previous.overlayer!==scope.overlayer){
        clearOverlayer(previous.overlayer);
        scopes.set(scope.scope,{...previous,overlayer:scope.overlayer});
      }
      if(scope.frame)previous.frame=scope.frame;
      schedule();
      return;
    }
    if(previous?.overlayer)clearOverlayer(previous.overlayer);
    previous?.dispose();scopes.set(scope.scope,scope);
    const win=scope.root.ownerDocument.defaultView,observer=new MutationObserver(schedule);
    bind(scope.root.ownerDocument,scope.frame);
    observer.observe(scope.root,{childList:true,subtree:true,characterData:true});win?.addEventListener('scroll',schedule,true);win?.addEventListener('resize',schedule);
    scope.dispose=()=>{observer.disconnect();win?.removeEventListener('scroll',schedule,true);win?.removeEventListener('resize',schedule);};schedule();
  }
  function replay(){marks=pending.reduce((value,op)=>op.apply(value),confirmed);schedule();void recover();}
  async function drain(){
    if(busy)return;busy=true;
    try{while(pending.length&&!destroyed){
      const op=pending[0];let ok=false;
      try{const result=await api(op.path,op.body);if(!Array.isArray(result?.marks))throw Error(labels.error);confirmed=result.marks;ok=true;}
      catch(e){if(!destroyed)onError(e.message);}
      pending.shift();++revision;if(!destroyed)replay();op.resolve(ok);
    }}finally{busy=false;if(reloadWanted&&!destroyed){reloadWanted=false;reload().catch(e=>onError(e.message));}}
  }
  function mutate(path,body,apply){
    if(destroyed)return Promise.resolve(false);++revision;
    const result=new Promise(resolve=>pending.push({path,body,apply,resolve}));replay();void drain();return result;
  }
  const registerPageLayers=()=>{
    for(const root of document.querySelectorAll('.page[data-page-number] .textLayer, .djvu-page-wrap[data-page-number] .djvu-text-layer')){
      const num=root.closest('[data-page-number]')?.dataset?.pageNumber;
      if(num)register({scope:'pdf:'+num,root});
    }
  };
  const vcEl=document.getElementById('viewerContainer');
  vcEl?.addEventListener('scroll',schedule,{passive:true});
  window.addEventListener('scroll',schedule,true);window.addEventListener('resize',schedule);
  window.addEventListener(window.BookBridge.events.location,schedule);
  window.addEventListener(window.BookBridge.events.appearance,schedule);
  window.addEventListener(window.BookBridge.events.contentStyle,schedule);
  window.addEventListener(window.BookBridge.events.theme,schedule);
  const viewport=new ResizeObserver(schedule);viewport.observe(vcEl);
  const pageObserver=new MutationObserver(()=>{registerPageLayers();schedule();});
  pageObserver.observe(document.getElementById('viewer'),{childList:true,subtree:true});
  registerPageLayers();
  const reload=async()=>{if(destroyed)return;if(pending.length){reloadWanted=true;return;}const seq=++revision,result=await api('/api/reader/annotations?id='+encodeURIComponent(id));if(seq===revision&&!pending.length&&!destroyed){if(!Array.isArray(result?.marks))throw Error(labels.error);confirmed=result.marks;replay();}};
  reload().catch(e=>onError(e.message));
  return {register,reload,all:()=>marks,find,
    save:(selection,color,note='')=>{
      const current=find(selection);
      const anchor=current?.anchor??selection;
      return mutate('/api/reader/annotations',{id,mark_id:current?.id,anchor,color,note},value=>[
        ...value.filter(m=>current?.id?m.id!==current.id:!same(m.anchor,anchor)),{...current,anchor,color,note}
      ]);
    },
    remove:mark_id=>mutate('/api/reader/annotations/remove',{id,mark_id},value=>value.filter(m=>m.id!==mark_id)),
    destroy(){destroyed=true;for(const op of pending)op.resolve(false);pending.length=0;pageObserver.disconnect();viewport.disconnect();for(const s of scopes.values()){clearOverlayer(s.overlayer);s.dispose();}for(const dispose of [...documents.values()])dispose();vcEl?.removeEventListener('scroll',schedule);window.removeEventListener('scroll',schedule,true);window.removeEventListener('resize',schedule);window.removeEventListener(window.BookBridge.events.location,schedule);window.removeEventListener(window.BookBridge.events.appearance,schedule);window.removeEventListener(window.BookBridge.events.contentStyle,schedule);window.removeEventListener(window.BookBridge.events.theme,schedule);layer.remove();}
  };
}

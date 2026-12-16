import {restoreRange,projectedRects,textRects,rangeSegments} from './anchors.mjs';
const ANNOT_STYLE_ATTR='data-bb-annotations-style';
const hasHighlightApi=win=>Boolean(win?.CSS?.highlights&&typeof win.Highlight==='function');
function highlightBg(value,alpha){
  const m=/^#?([0-9a-f]{6})$/i.exec(String(value||'').trim());
  if(!m)return `color-mix(in srgb, ${value} ${Math.round(alpha*100)}%, transparent)`;
  const n=parseInt(m[1],16);
  return `rgba(${(n>>16)&255},${(n>>8)&255},${n&255},${alpha})`;
}
function readHighlightAlpha(){
  const raw=parseFloat(window.getComputedStyle?.(document.documentElement)?.getPropertyValue('--annotation-highlight-alpha')||'');
  return Number.isFinite(raw)&&raw>0&&raw<=1?raw:0.42;
}
export function createAnnotations({id,options,labels,onError,onActivate}){
  const scopes=new Map(),layer=document.createElement('div');layer.className='annotation-layer';layer.setAttribute('aria-hidden','true');document.body.append(layer);
  let marks=[],confirmed=[],scheduled=false,busy=false,revision=0,destroyed=false,reloadWanted=false;
  const pending=[],documents=new Map(),highlightDocs=new Map();
  function syncDocHighlightStyle(doc,force=false){
    const win=doc?.defaultView;
    if(!hasHighlightApi(win))return;
    const alpha=readHighlightAlpha();
    let style=doc.querySelector?.(`style[${ANNOT_STYLE_ATTR}]`);
    if(!force&&style&&Number(style.dataset.alpha)===alpha)return;
    if(!style){
      style=doc.createElement('style');
      style.setAttribute(ANNOT_STYLE_ATTR,'1');
      (doc.head||doc.documentElement).append(style);
    }
    style.dataset.alpha=String(alpha);
    const rules=options.colors.map(c=>`::highlight(bb-mark-${c.id}){background-color:${highlightBg(c.value,alpha)};${doc===document?'color:transparent;':''}}`);
    style.textContent=rules.join('\n');
  }
  function clearDocHighlights(doc){
    const win=doc?.defaultView;
    const keys=highlightDocs.get(doc);
    if(keys&&win?.CSS?.highlights){for(const k of keys)win.CSS.highlights.delete(k);}
    highlightDocs.delete(doc);
    doc?.querySelector?.(`style[${ANNOT_STYLE_ATTR}]`)?.remove();
  }
  function bind(doc){
    if(documents.has(doc))return;
    let down=null;
    const press=e=>{down=e.button===0?{x:e.clientX,y:e.clientY,time:Date.now()}:null;};
    const cancel=()=>{down=null;};
    const release=e=>{
      const start=down;down=null;
      if(busy||!start||e.button!==0||Date.now()-start.time>options.activation.max_tap_ms||Math.hypot(e.clientX-start.x,e.clientY-start.y)>options.activation.max_move_px)return;
      if(doc.getSelection?.()?.toString?.()||document.querySelector('dialog[open]')||e.target?.closest?.('a,button,input,textarea,select,[contenteditable],dialog,.selection-menu'))return;
      const validColors=new Set(options.colors.map(c=>c.id));
      for(let i=marks.length-1;i>=0;i--){
        const mark=marks[i];
        if(!validColors.has(mark.color))continue;
        const scope=scopes.get(mark.anchor?.scope);
        if(!scope?.root?.isConnected||scope.root.ownerDocument!==doc)continue;
        const range=restoreRange(scope.root,mark.anchor);
        if(!range)continue;
        const hit=textRects(range).some(r=>e.clientX>=r.left&&e.clientX<=r.left+r.width&&e.clientY>=r.top&&e.clientY<=r.top+r.height);
        if(!hit)continue;
        e.stopPropagation();document.dispatchEvent(new CustomEvent(window.BookBridge.events.annotationActivate));onActivate?.(mark,{...scope,range,text:mark.anchor.quote});
        return;
      }
    };
    doc.addEventListener('pointerdown',press,true);doc.addEventListener('pointerup',release,true);doc.addEventListener('pointercancel',cancel,true);
    const dispose=()=>{doc.removeEventListener('pointerdown',press,true);doc.removeEventListener('pointerup',release,true);doc.removeEventListener('pointercancel',cancel,true);documents.delete(doc);clearDocHighlights(doc);};
    documents.set(doc,dispose);
  }
  bind(document);
  const api=(path,body)=>window.BookBridge.request(path,body,labels.error);
  function clipBox(){
    const boxes=['#viewerContainer','#viewer','#readingSurface'].map(s=>document.querySelector(s)?.getBoundingClientRect?.()).filter(b=>b&&b.width>0&&b.height>0);
    if(!boxes.length)return {left:0,top:0,width:0,height:0};
    let left=-Infinity,top=-Infinity,right=Infinity,bottom=Infinity;
    for(const b of boxes){left=Math.max(left,b.left);top=Math.max(top,b.top);right=Math.min(right,b.left+b.width);bottom=Math.min(bottom,b.top+b.height);}
    return {left,top,width:Math.max(0,right-left),height:Math.max(0,bottom-top)};
  }
  function paint(){
    scheduled=false;if(destroyed)return;
    for(const [key,scope] of scopes){if(!scope.root.isConnected||(scope.frame&&!scope.frame.isConnected)){scope.dispose();scopes.delete(key);}}
    for(const [doc,dispose] of documents)if(doc!==document&&![...scopes.values()].some(s=>s.root.ownerDocument===doc))dispose();
    const activeDocs=new Set([...scopes.values()].map(s=>s.root.ownerDocument));
    for(const doc of [...highlightDocs.keys()])if(!activeDocs.has(doc))clearDocHighlights(doc);

    layer.replaceChildren();
    const view=clipBox();
    layer.style.left=view.left+'px';layer.style.top=view.top+'px';layer.style.width=view.width+'px';layer.style.height=view.height+'px';
    const docBuckets=new Map();
    for(const doc of activeDocs){if(hasHighlightApi(doc.defaultView))docBuckets.set(doc,new Map());}

    for(const mark of marks){
      const scope=scopes.get(mark.anchor?.scope);if(!scope?.root?.isConnected)continue;
      const color=options.colors.find(c=>c.id===mark.color);if(!color)continue;
      const range=restoreRange(scope.root,mark.anchor);if(!range)continue;
      const doc=scope.root.ownerDocument;
      if(docBuckets.has(doc)){
        const buckets=docBuckets.get(doc);
        if(!buckets.has(color.id))buckets.set(color.id,[]);
        buckets.get(color.id).push(...rangeSegments(range));
        continue;
      }
      if(view.width<=0||view.height<=0)continue;
      for(const rect of projectedRects(range,scope.frame)){
        if(rect.width<=0||rect.height<=0||rect.left+rect.width<view.left||rect.left>view.left+view.width||rect.top+rect.height<view.top||rect.top>view.top+view.height)continue;
        const box=document.createElement('span');box.style.cssText=`left:${rect.left-view.left}px;top:${rect.top-view.top}px;width:${rect.width}px;height:${rect.height}px;`;
        box.style.backgroundColor=color.value;layer.append(box);
      }
    }

    for(const [doc,buckets] of docBuckets){
      const win=doc.defaultView;
      syncDocHighlightStyle(doc);
      const keys=new Set();
      for(const c of options.colors){
        const key=`bb-mark-${c.id}`;
        const ranges=buckets.get(c.id);
        if(ranges?.length){win.CSS.highlights.set(key,new win.Highlight(...ranges));keys.add(key);}
        else win.CSS.highlights.delete(key);
      }
      highlightDocs.set(doc,keys);
    }
  }
  function schedule(){if(!scheduled&&!destroyed){scheduled=true;requestAnimationFrame(paint);}}
  function refreshStyles(){for(const doc of highlightDocs.keys())syncDocHighlightStyle(doc,true);schedule();}
  function register(scope){
    if(!scope?.scope||!scope.root)return;
    const previous=scopes.get(scope.scope);if(previous?.root===scope.root){schedule();return;}
    previous?.dispose();scopes.set(scope.scope,scope);
    const win=scope.root.ownerDocument.defaultView,observer=new MutationObserver(schedule);
    bind(scope.root.ownerDocument);
    observer.observe(scope.root,{childList:true,subtree:true,characterData:true});win?.addEventListener('scroll',schedule,true);win?.addEventListener('resize',schedule);
    scope.dispose=()=>{observer.disconnect();win?.removeEventListener('scroll',schedule,true);win?.removeEventListener('resize',schedule);};schedule();
  }
  function replay(){marks=pending.reduce((value,op)=>op.apply(value),confirmed);schedule();}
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
  window.addEventListener('scroll',schedule,true);window.addEventListener('resize',schedule);
  window.addEventListener(window.BookBridge.events.location,schedule);
  window.addEventListener(window.BookBridge.events.appearance,refreshStyles);
  window.addEventListener(window.BookBridge.events.contentStyle,schedule);
  window.addEventListener(window.BookBridge.events.theme,refreshStyles);
  const viewport=new ResizeObserver(schedule);viewport.observe(document.getElementById('viewerContainer'));
  const pageObserver=new MutationObserver(()=>{registerPageLayers();schedule();});
  pageObserver.observe(document.getElementById('viewer'),{childList:true,subtree:true});
  registerPageLayers();
  const reload=async()=>{if(destroyed)return;if(pending.length){reloadWanted=true;return;}const seq=++revision,result=await api('/api/reader/annotations?id='+encodeURIComponent(id));if(seq===revision&&!pending.length&&!destroyed){if(!Array.isArray(result?.marks))throw Error(labels.error);confirmed=result.marks;replay();}};
  reload().catch(e=>onError(e.message));
  return {register,reload,all:()=>marks,find:anchor=>marks.find(m=>JSON.stringify(m.anchor)===JSON.stringify(anchor)||m.anchor.scope===anchor.scope&&m.anchor.start===anchor.start&&m.anchor.end===anchor.end&&m.anchor.quote===anchor.quote),
    save:(anchor,color,note='')=>mutate('/api/reader/annotations',{id,anchor,color,note},value=>[...value.filter(m=>m.anchor.scope!==anchor.scope||m.anchor.start!==anchor.start||m.anchor.end!==anchor.end),{anchor,color,note}]),
    remove:mark_id=>mutate('/api/reader/annotations/remove',{id,mark_id},value=>value.filter(m=>m.id!==mark_id)),
    destroy(){destroyed=true;for(const op of pending)op.resolve(false);pending.length=0;pageObserver.disconnect();viewport.disconnect();for(const s of scopes.values())s.dispose();for(const dispose of [...documents.values()])dispose();for(const doc of [...highlightDocs.keys()])clearDocHighlights(doc);window.removeEventListener('scroll',schedule,true);window.removeEventListener('resize',schedule);window.removeEventListener(window.BookBridge.events.location,schedule);window.removeEventListener(window.BookBridge.events.appearance,refreshStyles);window.removeEventListener(window.BookBridge.events.contentStyle,schedule);window.removeEventListener(window.BookBridge.events.theme,refreshStyles);layer.remove();}
  };
}

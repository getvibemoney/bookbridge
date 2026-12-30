// Optional tap-zone navigation. Engines keep ownership of page layout and position.
const TAP_LOCK_KEY='bookbridge-tap-zones-locked';
let installed=false;
export function isTapZonesLocked(){
  try{return localStorage.getItem(TAP_LOCK_KEY)==='1';}catch{return false;}
}
export function setTapZonesLocked(locked){
  try{localStorage.setItem(TAP_LOCK_KEY,locked?'1':'0');}catch{}
  document.documentElement.dataset.tapZonesLocked=locked?'true':'false';
}
export function tapDirection(clientX,edge){
  const sheet=document.getElementById('viewerContainer');
  const surface=sheet?.dataset.measure?sheet:document.getElementById('readingSurface');
  const r=surface.getBoundingClientRect(),x=clientX-r.left;
  return x<r.width*edge?-1:x>r.width*(1-edge)?1:0;
}
export async function install({addon,reader}){
  if(installed||!addon.enabled)return;installed=true;
  document.documentElement.dataset.tapZonesLocked=isTapZonesLocked()?'true':'false';
  const {edge_fraction:edge,max_move_px:maxMove,max_tap_ms:maxTime,double_click_ms:delay,touch_turn_ms:touchDelay=delay}=reader.gestures;
  const viewport=document.getElementById('readingSurface'),boundDocs=new Map();let timer,down=null,pending=null,lastUp=null;
  const clearPending=()=>{clearTimeout(timer);timer=0;pending=null;};
  const hasAnySelection=()=>{
    for(const [d,frame] of [...boundDocs]){
      if(!d?.defaultView||!d.documentElement?.isConnected||(frame&&!frame.isConnected)){boundDocs.delete(d);continue;}
      try{if((d.defaultView.getSelection?.()||d.getSelection?.())?.toString?.().trim())return true;}
      catch{boundDocs.delete(d);}
    }
    return false;
  };
  document.addEventListener(window.BookBridge.events.annotationActivate,()=>{clearPending();down=null;});
  function bind(doc,frame){
    if(!doc||boundDocs.has(doc))return;
    boundDocs.set(doc,frame||null);
    const project=e=>{
      const r=e.view!==window&&frame?.getBoundingClientRect?frame.getBoundingClientRect():null;
      const k=frame?.offsetWidth&&r?.width?r.width/frame.offsetWidth:1;
      return {x:e.clientX*k+(r?.left||0),y:e.clientY*k+(r?.top||0)};
    };
    const cancel=()=>{clearPending();down=null;};
    const press=e=>{
      if(e.button!==0||e.isPrimary===false){clearPending();down=null;return;}
      if(hasAnySelection()){clearPending();down=null;return;}
      const pt=project(e),now=Date.now();
      const rapidPair=Boolean(lastUp&&now-lastUp.t<=delay&&Math.hypot(pt.x-lastUp.x,pt.y-lastUp.y)<=Math.max(64,maxMove*6));
      if(pending){const run=pending;clearPending();run();}
      down={id:e.pointerId,x:pt.x,y:pt.y,t:now,type:e.pointerType,rapidPair};
    };
    const move=e=>{
      if(!down||down.id!==e.pointerId)return;
      const pt=project(e);
      if(Math.hypot(pt.x-down.x,pt.y-down.y)>maxMove)down=null;
    };
    const release=e=>{
      const start=down;down=null;
      const pt=project(e),now=Date.now();
      if(e.defaultPrevented||!start||start.id!==e.pointerId||e.button!==0||now-start.t>maxTime||Math.hypot(pt.x-start.x,pt.y-start.y)>maxMove)return;
      if(window.__bbPinchEndAt&&now-window.__bbPinchEndAt<250)return;
      if(isTapZonesLocked())return;
      if(e.target.closest?.('a,button,input,textarea,select,[contenteditable],dialog,.selection-menu,.reader-bar,#readerProgress'))return;
      if(hasAnySelection()||document.querySelector('dialog[open]'))return;
      let hasPopover=false;try{hasPopover=Boolean(window.frameElement?.ownerDocument?.getElementById('selectionPopover'));}catch{}
      if(hasPopover){clearPending();try{window.parent.postMessage({type:window.BookBridge.events.selection,clear:true},location.origin);}catch{}return;}
      if(!frame&&!viewport.contains(e.target))return;
      const direction=tapDirection(pt.x,edge);
      if(!direction)return;
      const fire=()=>{
        if(hasAnySelection()||document.querySelector('dialog[open]')||isTapZonesLocked())return;
        window.__bbLastTurnAt=Date.now();
        document.getElementById(direction<0?'previous':'next').click();
      };
      lastUp={x:pt.x,y:pt.y,t:now,dir:direction,rapid:start.rapidPair};
      if((e.pointerType==='touch'&&touchDelay===0)||start.rapidPair){clearPending();fire();return;}
      clearPending();
      pending=fire;
      timer=setTimeout(()=>{clearPending();fire();},e.pointerType==='touch'?touchDelay:delay);
    };
    doc.addEventListener('pointermove',move);
    doc.addEventListener('pointerdown',press,true);doc.addEventListener('pointerup',release);doc.addEventListener('pointercancel',()=>{down=null;});doc.addEventListener('dblclick',e=>{if(e.pointerType!=='touch'&&!(lastUp?.rapid))cancel();});doc.addEventListener('selectionchange',()=>{if(doc.getSelection()?.toString())cancel();});
  }
  bind(document,null);
  window.addEventListener(window.BookBridge.events.contentReady,e=>bind(e.detail.root.ownerDocument,e.detail.frame));
}

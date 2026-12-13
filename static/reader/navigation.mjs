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
export async function install({addon,reader}){
  if(installed||!addon.enabled)return;installed=true;
  document.documentElement.dataset.tapZonesLocked=isTapZonesLocked()?'true':'false';
  const {edge_fraction:edge,max_move_px:maxMove,max_tap_ms:maxTime,double_click_ms:delay,touch_turn_ms:touchDelay=delay}=reader.gestures;
  const viewport=document.getElementById('readingSurface');let timer,down=null;
  document.addEventListener(window.BookBridge.events.annotationActivate,()=>{clearTimeout(timer);down=null;});
  function bind(doc,frame){
    const cancel=()=>{clearTimeout(timer);down=null;};
    const press=e=>{
      clearTimeout(timer);
      if(e.button!==0||e.isPrimary===false){down=null;return;}
      down={id:e.pointerId,x:e.clientX,y:e.clientY,t:Date.now(),type:e.pointerType};
    };
    const release=e=>{
      const start=down;down=null;
      if(!start||start.id!==e.pointerId||e.button!==0||Date.now()-start.t>maxTime||Math.hypot(e.clientX-start.x,e.clientY-start.y)>maxMove)return;
      if(isTapZonesLocked())return;
      if(e.target.closest?.('a,button,input,textarea,select,[contenteditable],dialog,.selection-menu,.reader-bar,#readerProgress'))return;
      if(doc.getSelection()?.toString()||document.querySelector('dialog[open]'))return;
      if(!frame&&!viewport.contains(e.target))return;
      const offset=frame?.getBoundingClientRect().left||0,sheet=document.getElementById('viewerContainer'),r=(sheet?.dataset.measure?sheet:viewport).getBoundingClientRect(),x=e.clientX+offset-r.left;
      const direction=x<r.width*edge?-1:x>r.width*(1-edge)?1:0;
      if(!direction)return;
      clearTimeout(timer);
      const fire=()=>{
        if(doc.getSelection()?.toString()||document.querySelector('dialog[open]')||isTapZonesLocked())return;
        window.__bbLastTurnAt=Date.now();
        document.getElementById(direction<0?'previous':'next').click();
      };
      if(e.pointerType==='touch'&&touchDelay===0){fire();return;}
      timer=setTimeout(fire,e.pointerType==='touch'?touchDelay:delay);
    };
    doc.addEventListener('pointerdown',press);doc.addEventListener('pointerup',release);doc.addEventListener('pointercancel',cancel);doc.addEventListener('dblclick',e=>{if(e.pointerType!=='touch')cancel();});doc.addEventListener('selectionchange',()=>{if(doc.getSelection()?.toString())cancel();});
  }
  bind(document,null);
  window.addEventListener(window.BookBridge.events.contentReady,e=>bind(e.detail.root.ownerDocument,e.detail.frame));
}

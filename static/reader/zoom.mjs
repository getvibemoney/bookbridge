// Wheel and pinch for both engines; each engine decides what a new scale means.
const CONTROL_SELECTOR='.reader-bar, .reader-head, .reader-controls, #readerProgress, dialog, .selection-menu, button, input, select';
export function createReaderZoom({reader,min,max,current,apply,settle,reset,canWheel=()=>true,isEnabled=()=>reader.zoom?.gestures_enabled!==false,formatHud=v=>Math.round(v*100)+'%'}){
  const Z=reader.zoom,staleMs=reader.gestures?.pinch_stale_ms,hud=document.getElementById('zoomHud'),pointers=new Map();let pinch=null,pinched=false,hideTimer,settleTimer,lastTouchAt=0;
  const show=()=>{hud.textContent=formatHud(current());hud.hidden=false;clearTimeout(hideTimer);hideTimer=setTimeout(()=>{hud.hidden=true;},Z.hud_ms);};
  const change=(value,x,y)=>{apply(Math.min(max,Math.max(min,value)),x,y);show();clearTimeout(settleTimer);settleTimer=setTimeout(settle,Z.settle_ms);};
  const clearPointers=()=>{pointers.clear();pinch=null;pinched=false;};
  const dropPointer=e=>{if(e.pointerType==='mouse')return;pointers.delete(e.pointerId);if(pointers.size<2)pinch=null;};
  window.addEventListener('blur',clearPointers);
  window.addEventListener('pointerup',dropPointer,true);
  window.addEventListener('pointercancel',dropPointer,true);
  if(window.BookBridge?.events?.location)window.addEventListener(window.BookBridge.events.location,clearPointers);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)clearPointers();});
  hud.title=reader.labels.zoom_reset;hud.setAttribute('aria-label',reader.labels.zoom_reset);hud.onclick=()=>{reset();show();};
  const place=(e,frame)=>{const r=frame?.getBoundingClientRect(),k=frame?.offsetWidth?r.width/frame.offsetWidth:1;return {x:(r?.left||0)+e.clientX*k,y:(r?.top||0)+e.clientY*k};};
  const gap=()=>{const [a,b]=pointers.values();return Math.hypot(a.x-b.x,a.y-b.y);};
  let touchDriven=false;
  return {
    get busy(){return pinched;},
    bind(target,frame){
      const handlers={
        wheel(e){
          if(!isEnabled()||e.target?.closest?.(CONTROL_SELECTOR))return;
          if(!e.ctrlKey&&!(Z.wheel_plain&&canWheel()))return;
          e.preventDefault();const p=place(e,frame);change(current()*Math.exp(-e.deltaY*(e.deltaMode?Z.wheel_line_px:1)*Z.wheel_speed),p.x,p.y);
        },
        touchstart(e){
          touchDriven=true;
          if(!isEnabled()||e.target?.closest?.(CONTROL_SELECTOR)){pinch=null;return;}
          if(e.touches.length===1){pointers.clear();pinch=null;pinched=false;return;}
          if(e.touches.length===2){
            const a=place(e.touches[0],frame),b=place(e.touches[1],frame);
            pinch={gap:Math.max(1,Math.hypot(a.x-b.x,a.y-b.y)),value:current()};pinched=true;
            return;
          }
          pinch=null;
        },
        touchmove(e){
          if(!isEnabled()){clearPointers();return;}
          if(e.touches.length!==2||!pinch){pinch=null;return;}
          e.preventDefault();
          const a=place(e.touches[0],frame),b=place(e.touches[1],frame),g=Math.hypot(a.x-b.x,a.y-b.y);
          change(pinch.value*g/pinch.gap,(a.x+b.x)/2,(a.y+b.y)/2);
        },
        touchend(e){
          if(e.touches.length<2)pinch=null;
          if(e.touches.length===0)pointers.clear();
        },
        pointerdown(e){
          if(touchDriven&&e.pointerType==='touch')return;
          if(!isEnabled()||e.pointerType==='mouse'||e.target?.closest?.(CONTROL_SELECTOR))return;
          const now=Date.now();
          if(pointers.size&&staleMs&&now-lastTouchAt>staleMs){pointers.clear();pinch=null;}
          lastTouchAt=now;
          if(!pointers.size)pinched=false;
          pointers.set(e.pointerId,place(e,frame));
          if(pointers.size===2){pinch={gap:Math.max(1,gap()),value:current()};pinched=true;}
        },
        pointermove(e){
          if(touchDriven&&e.pointerType==='touch')return;
          if(!isEnabled()){clearPointers();return;}
          if(!pointers.has(e.pointerId))return;
          lastTouchAt=Date.now();
          pointers.set(e.pointerId,place(e,frame));
          if(!pinch||pointers.size!==2)return;
          e.preventDefault();const [a,b]=pointers.values();change(pinch.value*gap()/pinch.gap,(a.x+b.x)/2,(a.y+b.y)/2);
        },
        pointerup(e){if(touchDriven&&e.pointerType==='touch')return;pointers.delete(e.pointerId);if(pointers.size<2)pinch=null;}
      };
      handlers.touchcancel=handlers.touchend;
      handlers.pointercancel=handlers.pointerup;
      for(const [name,run] of Object.entries(handlers))target.addEventListener(name,run,{passive:false});
      return ()=>{pointers.clear();pinch=null;for(const [name,run] of Object.entries(handlers))target.removeEventListener(name,run);};
    }
  };
}

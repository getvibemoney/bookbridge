// Wheel and pinch for both engines; each engine decides what a new scale means.
const CONTROL_SELECTOR='.reader-bar, .reader-head, .reader-controls, #readerProgress, dialog, .selection-menu, button, input, select';
export function createReaderZoom({reader,min,max,current,apply,settle,reset,onPinchEnd,canWheel=()=>true,isEnabled=()=>reader.zoom?.gestures_enabled!==false,formatHud=v=>Math.round(v*100)+'%'}){
  const Z=reader.zoom,staleMs=reader.gestures?.pinch_stale_ms,hud=document.getElementById('zoomHud'),pointers=new Map();
  let pinch=null,pinched=false,hideTimer,settleTimer,lastTouchAt=0,pinchEndedAt=0,lastPinchVal=null,lastPinchPt=null,touchDriven=false;
  const clamp=v=>Math.min(max,Math.max(min,v));
  const show=v=>{hud.textContent=formatHud(v!==undefined?v:current());hud.hidden=false;clearTimeout(hideTimer);hideTimer=setTimeout(()=>{hud.hidden=true;},Z.hud_ms);};
  let preview=null,raf=0;
  const clearPreview=()=>{
    if(raf)cancelAnimationFrame(raf);
    raf=0;
    if(!preview)return;
    const {el,styles}=preview;
    Object.assign(el.style,styles);
    preview=null;
  };
  // The element's rendered bounds change during a scale. Measure once and paint the latest input.
  const previewScale=(el,ratio,x,y)=>{
    if(!preview){
      const box=el.getBoundingClientRect();
      const {transform,transformOrigin,willChange}=el.style;
      preview={el,styles:{transform,transformOrigin,willChange}};
      el.style.transformOrigin=(x-box.left)+'px '+(y-box.top)+'px';
      el.style.willChange='transform';
    }
    preview.ratio=ratio;
    if(!raf)raf=requestAnimationFrame(()=>{
      raf=0;
      if(preview)el.style.transform='scale('+preview.ratio+')';
    });
  };
  const change=(value,x,y)=>{
    const next=clamp(value);
    clearTimeout(settleTimer);
    if(pinch){lastPinchVal=next;lastPinchPt={x,y};}
    else settleTimer=setTimeout(settle,Z.settle_ms);
    apply(next,x,y);
    show(next);
  };
  const finishPinch=()=>{
    if(!pinch)return;
    const val=lastPinchVal!==null?lastPinchVal:pinch.value,pt=lastPinchPt||{x:0,y:0};
    pinch=null;lastPinchVal=null;lastPinchPt=null;pinchEndedAt=Date.now();
    try{window.__bbPinchEndAt=pinchEndedAt;}catch{}
    clearPreview();
    if(onPinchEnd)onPinchEnd(val,pt.x,pt.y);
    else settleTimer=setTimeout(settle,Z.settle_ms);
  };
  const clearPointers=()=>{finishPinch();pointers.clear();pinched=false;touchDriven=false;};
  const dropPointer=e=>{if(touchDriven||e.pointerType==='mouse')return;pointers.delete(e.pointerId);if(pointers.size<2)finishPinch();};
  window.addEventListener('blur',clearPointers);
  window.addEventListener('pointerup',dropPointer,true);
  window.addEventListener('pointercancel',dropPointer,true);
  // Never abort an active 2-finger pinch when a reflow/relocate emits a location event.
  if(window.BookBridge?.events?.location)window.addEventListener(window.BookBridge.events.location,()=>{if(!pinch)clearPointers();});
  document.addEventListener('visibilitychange',()=>{if(document.hidden)clearPointers();});
  hud.title=reader.labels.zoom_reset;hud.setAttribute('aria-label',reader.labels.zoom_reset);
  hud.onclick=()=>{clearTimeout(settleTimer);clearPointers();reset();show();};
  // Use base frame geometry snapshot while pinching so CSS preview transform:scale() on an ancestor cannot create a feedback loop.
  const snapFrame=frame=>{const r=frame?.getBoundingClientRect();const k=frame?.offsetWidth&&r?.width?r.width/frame.offsetWidth:1;return {left:r?.left||0,top:r?.top||0,k};};
  const place=(e,frame,snap)=>{const s=snap||snapFrame(frame);return {x:s.left+e.clientX*s.k,y:s.top+e.clientY*s.k};};
  const gap=()=>{const [a,b]=pointers.values();return Math.hypot(a.x-b.x,a.y-b.y);};
  return {
    previewScale,
    get busy(){return pinched;},
    get pinching(){return Boolean(pinch);},
    recentlyPinched(ms=250){return Boolean(pinchEndedAt&&Date.now()-pinchEndedAt<ms);},
    bind(target,frame){
      const blockGesture=e=>{if(isEnabled()&&!e.target?.closest?.(CONTROL_SELECTOR))e.preventDefault();};
      const handlers={
        wheel(e){
          if(!isEnabled()||e.target?.closest?.(CONTROL_SELECTOR))return;
          if(!e.ctrlKey&&!(Z.wheel_plain&&canWheel()))return;
          e.preventDefault();const p=place(e,frame);change(current()*Math.exp(-e.deltaY*(e.deltaMode?Z.wheel_line_px:1)*Z.wheel_speed),p.x,p.y);
        },
        touchstart(e){
          touchDriven=true;
          const now=Date.now();
          if(staleMs&&lastTouchAt&&now-lastTouchAt>staleMs){pointers.clear();finishPinch();}
          lastTouchAt=now;
          if(!isEnabled()||e.target?.closest?.(CONTROL_SELECTOR)){finishPinch();return;}
          if(e.touches.length===1){pointers.clear();finishPinch();pinched=false;return;}
          if(e.touches.length===2){
            const snap=snapFrame(frame),a=place(e.touches[0],frame,snap),b=place(e.touches[1],frame,snap);
            if(e.cancelable)e.preventDefault();
            clearTimeout(settleTimer);
            const [first,second]=e.touches;
            const screenGap=Math.hypot(first.screenX-second.screenX,first.screenY-second.screenY);
            const distance=Math.hypot(a.x-b.x,a.y-b.y);
            pinch={gap:Math.max(1,screenGap||distance),screen:Boolean(screenGap),value:current(),snap};
            lastPinchVal=pinch.value;lastPinchPt={x:(a.x+b.x)/2,y:(a.y+b.y)/2};pinched=true;
            return;
          }
          finishPinch();
        },
        touchmove(e){
          if(!isEnabled()){clearPointers();return;}
          if(e.touches.length!==2||!pinch){finishPinch();return;}
          lastTouchAt=Date.now();
          e.preventDefault();
          const a=place(e.touches[0],frame,pinch.snap),b=place(e.touches[1],frame,pinch.snap),g=Math.hypot(a.x-b.x,a.y-b.y);
          // In transformed book frames client coordinates shrink as the preview grows.
          const [first,second]=e.touches;
          const distance=pinch.screen?Math.hypot(first.screenX-second.screenX,first.screenY-second.screenY):g;
          change(pinch.value*distance/pinch.gap,lastPinchPt.x,lastPinchPt.y);
        },
        touchend(e){
          if(e.touches.length<2)finishPinch();
          if(e.touches.length===0){pointers.clear();touchDriven=false;}
        },
        pointerdown(e){
          if(touchDriven&&e.pointerType==='touch')return;
          if(!isEnabled()||e.pointerType==='mouse'||e.target?.closest?.(CONTROL_SELECTOR))return;
          const now=Date.now();
          if(pointers.size&&staleMs&&now-lastTouchAt>staleMs){pointers.clear();finishPinch();}
          lastTouchAt=now;
          if(!pointers.size)pinched=false;
          const snap=pinch?.snap||snapFrame(frame);
          pointers.set(e.pointerId,place(e,frame,snap));
          if(pointers.size===2){
            const [a,b]=pointers.values();
            clearTimeout(settleTimer);
            pinch={gap:Math.max(1,gap()),value:current(),snap};
            lastPinchVal=pinch.value;lastPinchPt={x:(a.x+b.x)/2,y:(a.y+b.y)/2};pinched=true;
          }
        },
        pointermove(e){
          if(touchDriven&&e.pointerType==='touch')return;
          if(!isEnabled()){clearPointers();return;}
          if(!pointers.has(e.pointerId))return;
          lastTouchAt=Date.now();
          pointers.set(e.pointerId,place(e,frame,pinch?.snap));
          if(!pinch||pointers.size!==2)return;
          e.preventDefault();const [a,b]=pointers.values();change(pinch.value*gap()/pinch.gap,(a.x+b.x)/2,(a.y+b.y)/2);
        },
        pointerup(e){if(touchDriven&&e.pointerType==='touch')return;pointers.delete(e.pointerId);if(pointers.size<2)finishPinch();},
        gesturestart:blockGesture,
        gesturechange:blockGesture,
      };
      handlers.touchcancel=handlers.touchend;
      handlers.pointercancel=handlers.pointerup;
      for(const [name,run] of Object.entries(handlers))target.addEventListener(name,run,{passive:false});
      return ()=>{clearPointers();for(const [name,run] of Object.entries(handlers))target.removeEventListener(name,run);};
    }
  };
}

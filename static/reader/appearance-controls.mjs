export function addSlider({make,vSliders,sliderSyncs},{id,iconText,iconName,label,disabled=false,getRatio,setRatio,stepBy,describe}){
    const card=make('div',null,'reader-vslider-card');if(disabled)card.dataset.disabled='true';
    const track=make('div',null,'reader-vslider-track');track.id=id;
    track.setAttribute('role','slider');track.setAttribute('aria-label',label);track.tabIndex=disabled?-1:0;
    track.setAttribute('aria-valuemin','0');track.setAttribute('aria-valuemax','100');
    const fill=make('div',null,'reader-vslider-fill');
    const glyph=make('span',iconText||'','reader-vslider-icon');
    if(iconName&&window.BookBridge.icon){try{const b=make('span');window.BookBridge.icon(b,iconName,label);b.classList.remove('icon-button');glyph.replaceChildren(...b.childNodes);}catch{}}
    track.append(fill,glyph);
    const caption=make('span',label,'reader-vslider-label');
    const output=make('span',null,'reader-slider-value');
    track.setAttribute('aria-orientation','vertical');
    track.setAttribute('aria-disabled',String(disabled));
    card.append(track,caption,output);
    const updateVisual=()=>{
      const r=Math.max(0,Math.min(1,getRatio()));
      fill.style.height=`${Math.round(r*100)}%`;
      track.setAttribute('aria-valuenow',String(Math.round(r*100)));
      output.textContent=disabled?'':describe();
      track.setAttribute('aria-valuetext',output.textContent);
    };
    sliderSyncs.push(updateVisual);
    if(!disabled){
      let pending=0;
      const applyFromY=clientY=>{
        const rect=track.getBoundingClientRect();
        if(!rect.height)return;
        const r=Math.max(0,Math.min(1,(rect.bottom-clientY)/rect.height));
        setRatio(r);updateVisual();
      };
      track.addEventListener('pointerdown',e=>{e.preventDefault();try{track.setPointerCapture(e.pointerId);}catch{}applyFromY(e.clientY);});
      track.addEventListener('pointermove',e=>{
        if(!track.hasPointerCapture(e.pointerId))return;
        cancelAnimationFrame(pending);
        pending=requestAnimationFrame(()=>applyFromY(e.clientY));
      });
      track.addEventListener('pointercancel',()=>cancelAnimationFrame(pending));
      track.addEventListener('pointerup',e=>{
        cancelAnimationFrame(pending);
        if(track.hasPointerCapture(e.pointerId))applyFromY(e.clientY);
      });
      track.addEventListener('keydown',e=>{
        if(e.key==='ArrowUp'||e.key==='ArrowRight'){e.preventDefault();stepBy(1);updateVisual();}
        else if(e.key==='ArrowDown'||e.key==='ArrowLeft'){e.preventDefault();stepBy(-1);updateVisual();}
      });
    }
    vSliders.append(card);
    return updateVisual;
  }

// Keep the middle free for reading. Claim only a single vertical drag from a page edge.
export function bindBrightness(config,gestures,read,apply,sync){
  const bound=new WeakSet();
  return doc=>{
    if(bound.has(doc))return;
    bound.add(doc);
    const frame=doc.defaultView.frameElement;
    let start=null,active=false;
    function finish(cancel){
      if(active){
        apply(cancel?start.value:read(),!cancel);
        sync();
      }
      active=false;
      start=null;
    }
    doc.addEventListener('touchstart',e=>{
      finish(true);
      if(e.touches.length!==1||doc.getSelection()?.toString()||e.target.closest?.('a,button,input,select,textarea,dialog,img,[contenteditable]'))return;
      if(doc===document&&!e.target.closest?.('#readingSurface'))return;
      const {clientX:x,clientY:y}=e.touches[0];
      // A paginated chapter can span many viewport widths in one iframe.
      const pageX=x+(frame?.getBoundingClientRect().left??0);
      if(Math.min(pageX,window.innerWidth-pageX)>window.innerWidth*config.edge_fraction)return;
      start={x,y,value:read()};
    },{capture:true,passive:true});
    doc.addEventListener('touchmove',e=>{
      if(!start)return;
      if(e.touches.length!==1||!e.cancelable||doc.getSelection()?.toString())return finish(true);
      const dx=e.touches[0].clientX-start.x,dy=start.y-e.touches[0].clientY;
      if(!active){
        if(Math.hypot(dx,dy)<gestures.max_move_px)return;
        if(Math.abs(dy)<Math.abs(dx)*gestures.swipe_axis_ratio)return finish(true);
        active=true;
      }
      e.preventDefault();
      apply(start.value+dy*(config.max-config.min)/window.innerHeight,false);
    },{capture:true,passive:false});
    doc.addEventListener('touchend',()=>finish(false),true);
    doc.addEventListener('touchcancel',()=>finish(true),true);
  };
}

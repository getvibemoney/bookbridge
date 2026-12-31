// Both reader engines share the same controls; document layout remains engine-specific.
function setupReaderHead({labels:L,actions=[]}){
  const $=id=>document.getElementById(id),frame=window.frameElement,host=window.parent!==window;
  const send=action=>window.parent.postMessage({type:window.BookBridge.events.host,action},location.origin);
  $('readerTitle').textContent=frame?.dataset.readerTitle||document.title;$('readerTitle').title=$('readerTitle').textContent;$('readerMeta').textContent=frame?.dataset.readerMeta||'';
  window.BookBridge.icon($('readerBack'),'previous',L.back);$('readerBack').hidden=!host;$('readerBack').onclick=()=>send('back');
  if(host)$('readerHost').replaceChildren(...actions.map(row=>{const b=document.createElement('button');b.type='button';b.id='readerHost-'+row.id;window.BookBridge.icon(b,row.icon,row.label);b.onclick=()=>send(row.id);return b;}));
}

const ZOOM_GESTURES_KEY='bookbridge-zoom-gestures';
let zoomGesturesDefault=true;
export function isZoomGesturesEnabled(){
  try{const raw=localStorage.getItem(ZOOM_GESTURES_KEY);if(raw==='0')return false;if(raw==='1')return true;}catch{}
  return zoomGesturesDefault;
}
export function setupReaderUI({labels:L,modes,spreads,mode,spread,pageLabel=L.page,hostActions,zoomConfig,onError}){
  const $=id=>document.getElementById(id);
  if(zoomConfig&&typeof zoomConfig.gestures_enabled==='boolean')zoomGesturesDefault=zoomConfig.gestures_enabled;
  setupReaderHead({labels:L,actions:hostActions});
  // Sync optional top-right floating bookmark button with #quickBookmark mounted by bookmarks.mjs.
  const headBm=$('readerHeadBookmark'),navControls=document.querySelector('.reader-controls');
  if(headBm&&navControls){
    const syncHeadBookmark=()=>{
      if (!headBm.isConnected) return;
      const q=headBm.ownerDocument.getElementById('quickBookmark');
      headBm.hidden=!q;
      if(!q)return;
      headBm.disabled=q.disabled;
      headBm.setAttribute('aria-pressed',q.getAttribute('aria-pressed')||'false');
      headBm.setAttribute('aria-label',q.getAttribute('aria-label')||'');
      headBm.title=q.title||'';
      window.BookBridge.icon(headBm,'bookmark',q.getAttribute('aria-label')||'');
    };
    headBm.onclick=()=>$('quickBookmark')?.click();
    const bmObserver=new MutationObserver(syncHeadBookmark);
    bmObserver.observe(navControls,{childList:true,subtree:true,attributes:true,attributeFilter:['disabled','aria-pressed','aria-label','hidden']});
    syncHeadBookmark();
  }
  // Disable accidental pinch/ctrl-wheel zoom on reader control chrome.
  for(const el of [$('readerBar'),$('readerProgress')])el?.addEventListener('wheel',e=>{if(e.ctrlKey)e.preventDefault();},{passive:false});
  const zg=$('zoomGestures'),zgLabel=$('zoomGesturesLabel');
  if(zg){zg.checked=isZoomGesturesEnabled();zg.onchange=()=>{try{localStorage.setItem(ZOOM_GESTURES_KEY,zg.checked?'1':'0');}catch{}};}
  if(zgLabel&&L.zoom_gestures)zgLabel.textContent=L.zoom_gestures;
  // The bar and head swap boxes between desktop and phone layouts, so only a real box reports a height.
  const measure=target=>{const height=target.getBoundingClientRect().height;if(!height)return;
    if(target.id==='readerProgress')document.documentElement.style.setProperty('--reader-progress-height',height+'px');
    else document.documentElement.style.setProperty('--reader-toolbar-height',height+'px');
  };
  const sizes=new ResizeObserver(entries=>{for(const {target} of entries)measure(target);});
  // Measured now as well: the sheet is laid out once, before the observer's first delivery.
  for(const id of ['readerBar','readerHead','readerProgress']){measure($(id));sizes.observe($(id));}
  window.addEventListener('message',e=>{
    if(e.origin===location.origin&&e.source===parent&&e.data?.type===window.BookBridge.events.theme)window.BookBridge.updateStyles(['/theme.css','/components.css','/reader/reader.css'],e.data.version);
  });
  for(const key of ['previous','next','smaller','larger'])$(key).setAttribute('aria-label',L[key]);
  for(const key of ['previous','next'])window.BookBridge.icon($(key),key,L[key]);
  $('page').setAttribute('aria-label',pageLabel);$('search').placeholder=L.search;$('search').setAttribute('aria-label',L.search);
  $('find').textContent=L.find;$('download').textContent=L.download;
  if(document.documentElement.dataset.readerBooting!=='true'){$('message').textContent='';}
  const mSel=$('readingMode'),sSel=$('spreadMode'),tocPanel=$('tocPanel'),tocItems=$('tocItems'),vc=$('viewerContainer');
  for(const [select,rows,value,label] of [[mSel,modes,mode,L.mode],[sSel,spreads,spread,L.spread]]){
    select.setAttribute('aria-label',label);select.replaceChildren();
    for(const row of rows){const option=document.createElement('option');option.value=row.id;option.textContent=row.label;select.append(option);}
    select.value=value;
  }
  const fs=$('fullscreen'),updateFullscreen=()=>{window.BookBridge.icon(fs,document.fullscreenElement?'restore':'fullscreen',document.fullscreenElement?L.exit_fullscreen:L.fullscreen);};
  fs.hidden=!document.fullscreenEnabled||typeof document.documentElement.requestFullscreen!=='function';updateFullscreen();
  fs.onclick=async()=>{try{if(document.fullscreenElement)await document.exitFullscreen();else await document.documentElement.requestFullscreen({navigationUI:'hide'});updateFullscreen();}catch(e){onError(e);}};
  document.addEventListener('fullscreenchange',updateFullscreen);
  for(const [id,label,target] of [['optionsToggle',L.options,'readerOptions'],['tocToggle',L.toc,'tocPanel']]){
    window.BookBridge.icon($(id),id==='optionsToggle'?'grid':'toc',label);
    if(id==='tocToggle')$(id).dataset.tabLabel=L.toc;
    $(id).onclick=()=>{const host=$(id).closest('dialog');if(host?.open)host.close();$(target).showModal();};
  }
  const searchBtn=$('searchToggle'),searchPanel=$('readerSearchPanel');
  if(searchBtn&&searchPanel){
    window.BookBridge.icon(searchBtn,'search',L.find||L.search);
    searchBtn.dataset.tabLabel=L.find||L.search;
    searchBtn.onclick=()=>{
      const host=searchBtn.closest('dialog');if(host?.open)host.close();
      searchPanel.showModal();
      setTimeout(()=>$('quickSearchInput')?.focus(),40);
    };
    $('searchPanelClose').onclick=()=>searchPanel.close();
    const qIn=$('quickSearchInput'),qGo=$('quickSearchGo'),qJump=$('quickPageJump'),qRes=$('quickSearchResults');
    if($('readerSearchTitle'))$('readerSearchTitle').textContent=L.search;
    if(qGo)qGo.textContent=L.find;
    if(qIn){
      qIn.placeholder=L.search;
      qIn.setAttribute('aria-label',L.search);
      const syncJump=()=>{
        const raw=qIn.value.trim(),num=Number(raw),max=Number($('page')?.max)||0;
        if(Number.isInteger(num)&&num>=1&&(!max||num<=max)){
          qJump.textContent=window.BookBridge.text(L,'position',{unit:pageLabel,current:num,total:max||'?'});
          qJump.hidden=false;
          qJump.onclick=()=>{
            $('page').value=String(num);
            $('page').dispatchEvent(new Event('change'));
            searchPanel.close();
          };
        }else{
          qJump.hidden=true;
        }
      };
      const triggerFind=()=>{
        syncJump();
        const raw=qIn.value.trim();
        if(!raw)return;
        if(!qJump.hidden){
          qJump.click();
          return;
        }
        const origSearch=$('search'),origFind=$('find');
        if(origSearch&&origFind){
          origSearch.value=raw;
          origFind.click();
        }
      };
      qIn.addEventListener('input',()=>{
        syncJump();
        if(!qIn.value.trim()){
          const origSearch=$('search');
          if(origSearch){origSearch.value='';origSearch.dispatchEvent(new Event('input'));}
          if(qRes)qRes.textContent='';
        }
      });
      qIn.addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();triggerFind();}});
      if(qGo)qGo.onclick=triggerFind;
    }
    const syncResults=()=>{
      if(!qRes?.isConnected)return;
      const src=qRes.ownerDocument.getElementById('searchResults');
      if(!src)return;
      if(!src.childElementCount){
        qRes.textContent=src.textContent||'';
        return;
      }
      qRes.replaceChildren(...[...src.querySelectorAll('button')].map(orig=>{
        const clone=document.createElement('button');
        clone.type='button';
        for(const child of orig.childNodes)clone.append(child.cloneNode(true));
        clone.onclick=()=>{orig.click();searchPanel.close();};
        return clone;
      }));
    };
    const obs=new MutationObserver(()=>{syncResults();});
    const optsDlg=$('readerOptions');
    if(optsDlg)obs.observe(optsDlg,{childList:true,subtree:true,characterData:true});
  }
  for(const [id,target] of [['optionsClose','readerOptions'],['tocClose','tocPanel']]){
    window.BookBridge.icon($(id),id==='optionsClose'?'previous':'close',window.BookBridge.message('close'));$(id).onclick=()=>$(target).close();
  }
  $('tocTitle').textContent=L.toc;$('readingModeLabel').textContent=L.mode;$('spreadModeLabel').textContent=L.spread;
  // Enhance #tocPanel lazily once with Book Summary + 3 Hub Cards (Оглавление / Сохранено / Закладки).
  if(tocPanel&&!tocPanel.querySelector('.toc-hub-header')){
    const dlgContent=tocPanel.querySelector('.dialog-content');
    const hubHead=document.createElement('div');hubHead.className='toc-hub-header';
    const bookMeta=document.createElement('div');bookMeta.className='toc-hub-book';
    const bTitle=document.createElement('strong');bTitle.textContent=$('readerTitle')?.textContent||'';
    const bSub=document.createElement('small');bSub.textContent=$('readerMeta')?.textContent||'';
    const progRow=document.createElement('div');progRow.className='toc-hub-progress';
    const progBar=document.createElement('div');progBar.className='toc-hub-track';
    const progFill=document.createElement('span');progFill.className='toc-hub-fill';
    const progPct=document.createElement('output');progPct.className='toc-hub-pct';
    progBar.append(progFill);progRow.append(progBar,progPct);
    bookMeta.append(bTitle,bSub,progRow);
    const cards=document.createElement('div');cards.className='toc-hub-cards';
    const mkCard=(id,iconName,text,onClick)=>{
      const btn=document.createElement('button');btn.type='button';btn.className='toc-hub-card';btn.dataset.hub=id;
      const ic=document.createElement('span');window.BookBridge.icon(ic,iconName,text);ic.classList.remove('icon-button');
      const lb=document.createElement('span');lb.textContent=text;
      btn.append(ic,lb);btn.onclick=onClick;return btn;
    };
    const cardToc=mkCard('toc','toc',L.toc,()=>tocItems.scrollIntoView({behavior:'smooth',block:'start'}));
    cardToc.setAttribute('aria-pressed','true');
    const cardNotes=mkCard('notes','notes',L.saved_notes||'Сохранено',()=>{
      const notesBtn=document.querySelector('#readerOptions .reader-tool[data-icon="notes"]');
      if(notesBtn){tocPanel.close();notesBtn.click();}
    });
    const cardBookmarks=mkCard('bookmarks','bookmark',L.bookmarks||'Закладки',()=>{
      const bmBtn=document.querySelector('#readerOptions .reader-tool[data-icon="bookmark"]');
      if(bmBtn){tocPanel.close();bmBtn.click();}
    });
    cards.append(cardToc,cardNotes,cardBookmarks);
    hubHead.append(bookMeta,cards);
    dlgContent?.prepend(hubHead);
    const syncHub=()=>{
      bTitle.textContent=$('readerTitle')?.textContent||'';
      bSub.textContent=$('readerMeta')?.textContent||'';
      const pctStr=$('progress')?.style?.getPropertyValue('--reader-progress-position')||'0%';
      progFill.style.width=pctStr;
      progPct.textContent=$('progressStatus')?.textContent||pctStr;
      cardNotes.hidden=!document.querySelector('#readerOptions .reader-tool[data-icon="notes"]');
      cardBookmarks.hidden=!document.querySelector('#readerOptions .reader-tool[data-icon="bookmark"]');
    };
    $('tocToggle')?.addEventListener('click',syncHub);
  }
  return {mSel,sSel,tocPanel,tocItems,vc,footnoteItems:document.getElementById('footnoteItems'),footnotesSection:document.getElementById('footnotesSection'),footnotesTitle:document.getElementById('footnotesTitle')};
}

// Engine callbacks supply locations/previews; this component owns scrub state, the preview panel and the bounded cache.
const PROGRESS_VIEW='bookbridge-progress-view';
export function createReaderProgress({reader,navigate,preview,onError}){
  const $=id=>document.getElementById(id),range=$('progress'),panel=$('progressPreview'),content=panel.querySelector('div'),caption=panel.querySelector('output'),status=$('progressStatus'),L=reader.labels,N=reader.navigation;
  $('readerProgress').hidden=false;range.hidden=!N.enabled;
  document.documentElement.style.setProperty('--reader-preview-width',N.preview_width+'px');document.documentElement.style.setProperty('--reader-preview-height',N.preview_height+'px');
  const cache=new Map();let timer,controller,generation=0,scrubbing=false,current=0,views={},view='';
  try{view=localStorage.getItem(PROGRESS_VIEW)||'';}catch{}
  range.setAttribute('aria-label',L.progress);
  const share=value=>Math.max(0,Math.min(1,(value-Number(range.min))/Math.max(1,Number(range.max)-Number(range.min))));
  const paint=(value=Number(range.value))=>{range.style.setProperty('--reader-progress-position',share(value)*100+'%');};
  const hide=()=>{clearTimeout(timer);controller?.abort();generation++;delete panel.dataset.open;scrubbing=false;};
  // The panel follows the thumb and stays inside the bar.
  const place=value=>{
    const box=range.getBoundingClientRect(),host=$('readerProgress').getBoundingClientRect(),width=panel.offsetWidth;
    panel.style.left=Math.max(0,Math.min(host.width-width,box.left-host.left+box.width*share(value)-width/2))+'px';
  };
  function show(value){
    clearTimeout(timer);controller?.abort();const sequence=++generation;
    panel.dataset.open='';caption.textContent=Math.round(share(value)*100)+'%';place(value);
    timer=setTimeout(async()=>{
      controller=new AbortController();const signal=controller.signal;
      try{
        let data=cache.get(value);if(!data){data=await preview(value,signal);if(signal.aborted||sequence!==generation)return;if(!data.live){cache.set(value,data);while(cache.size>N.preview_cache)cache.delete(cache.keys().next().value);}}
        if(signal.aborted||sequence!==generation)return;
        if(data.image){const img=document.createElement('img');img.src=data.image;img.alt=data.caption||'';content.style.width=content.style.height='';content.replaceChildren(img);}
        else if(data.heading||data.excerpt){
          content.style.width=content.style.height='';
          const card=document.createElement('div');card.className='reader-preview-page';
          if(data.heading){const h=document.createElement('strong');h.textContent=data.heading;card.append(h);}
          if(data.excerpt){const p=document.createElement('p');p.textContent=data.excerpt;card.append(p);}
          content.replaceChildren(card);
        }
        else if(!data.live){content.style.width=content.style.height='';content.textContent=data.text||'';}
        if(data.caption)caption.textContent=data.caption;place(value);
      }catch(e){if(!signal.aborted&&sequence===generation){content.textContent=L.preview_error;console.warn('Reader preview failed:',e.name);}}
    },N.preview_delay_ms);
  }
  range.oninput=()=>{scrubbing=true;const value=Number(range.value);paint(value);show(value);};
  range.onchange=async()=>{const value=Number(range.value);hide();try{await navigate(value);}catch(e){range.value=current;paint();onError(e);}};
  range.addEventListener('pointerdown',e=>{
    if(range.disabled)return;
    scrubbing=true;
    const box=range.getBoundingClientRect();
    const min=Number(range.min),max=Number(range.max);
    const val=box.width>0&&Number.isFinite(e.clientX)
      ? Math.round(min+Math.max(0,Math.min(1,(e.clientX-box.left)/box.width))*(max-min))
      : Number(range.value);
    show(val);
  });
  range.addEventListener('pointerup',()=>{if(scrubbing)hide();});
  range.addEventListener('pointermove',e=>{
    if(e.pointerType!=='mouse'||e.buttons||range.disabled)return;
    const box=range.getBoundingClientRect(),min=Number(range.min),max=Number(range.max);show(Math.round(min+Math.max(0,Math.min(1,(e.clientX-box.left)/box.width))*(max-min)));
  });
  range.addEventListener('pointerleave',()=>{if(!scrubbing)hide();});
  range.addEventListener('pointercancel',()=>{hide();range.value=current;paint();});range.onblur=hide;window.addEventListener('pagehide',hide);
  const ids=()=>reader.progress_views.filter(row=>views[row.id]);
  function renderStatus(){
    const rows=ids(),row=rows.find(r=>r.id===view)||rows[0];if(!row)return;
    status.textContent=views[row.id];status.title=row.label;status.setAttribute('aria-label',row.label+': '+views[row.id]);status.disabled=rows.length<2;
  }
  status.onclick=()=>{const rows=ids(),next=rows[(Math.max(0,rows.findIndex(r=>r.id===view))+1)%rows.length];view=next.id;try{localStorage.setItem(PROGRESS_VIEW,view);}catch{}renderStatus();};
  return {surface:content,update({page,total,unit=L.page,value=page-1,max=total-1,detail='',enabled=true,percent,views:rows}){
    $('page').value=page;$('page').max=total;$('page').title=unit;$('page').setAttribute('aria-label',unit);$('pages').textContent='/ '+total;
    const label=window.BookBridge.text(L,'position',{unit,current:page,total});$('pages').title=label;
    current=value;range.min=0;range.max=Math.max(1,max);range.disabled=!N.enabled||!enabled||max<1;
    if(!scrubbing)range.value=value;
    paint();
    range.setAttribute('aria-valuetext',label+(detail?' · '+detail:''));
    if(enabled&&max>=1&&window.parent!==window)window.parent.postMessage({type:window.BookBridge.events.progress,value:Math.min(1,Math.max(0,value/max))},location.origin);
    const done=Math.round(Number.isFinite(percent)?percent:share(value)*100);
    views=rows||{percent:window.BookBridge.text(L,'progress_percent',{percent:done}),book:window.BookBridge.text(L,'progress_book',{current:page,total})};
    renderStatus();
  }};
}

export function configureReaderZoom({label,choices,value,change,onError,format=String,reset,resetLabel}){
  const select=document.getElementById('zoom');select.disabled=false;document.getElementById('zoomLabel').textContent=label;select.setAttribute('aria-label',label);select.replaceChildren();
  for(const [id,text] of choices){const option=document.createElement('option');option.value=id;option.textContent=text;select.append(option);}
  const update=value=>{value=String(value);if(![...select.options].some(o=>o.value===value)){select.querySelector('[data-current]')?.remove();const option=document.createElement('option');option.dataset.current='';option.value=value;option.textContent=format(value);select.append(option);}select.value=value;};update(value);
  const resetButton=document.getElementById('resetAppearance');resetButton.hidden=!reset;resetButton.disabled=false;if(reset){resetButton.textContent=resetLabel;resetButton.onclick=()=>{try{reset();}catch(e){onError(e);}};}
  select.onchange=()=>{try{change(select.value);}catch(e){onError(e);}};return update;
}

// One input policy for PDF, the EPUB viewport and sandboxed chapter documents.
export function createReaderInput({gestures,canTurn,canSwipe,canWheel=()=>false,hasSelection,step,first,last,zoomIn,zoomOut,zoomReset}){
  let start=null,wheeled=0;
  const handlers={
    keydown(e){
      const t=e.target;
      if(e.ctrlKey||e.metaKey||e.altKey||t?.matches?.('input,select,textarea')||t?.isContentEditable||t?.ownerDocument?.querySelector('dialog[open]')||t?.closest?.('.selection-menu')||!canTurn())return;
      // Space and Shift+Space turn pages as in Apple Books: a MacBook keyboard has no PageUp/PageDown. A focused button keeps Space for itself.
      if(e.key===' '&&t?.closest?.('button,a,summary,[role="button"]'))return;
      // Layout-independent WASD + arrows: W/↑/+ zooms in, S/↓/− out, 0 resets; A/D turn pages.
      if(zoomIn&&(e.key==='ArrowUp'||e.code==='KeyW'||e.key==='+'||e.key==='=')){e.preventDefault();zoomIn();return;}
      if(zoomOut&&(e.key==='ArrowDown'||e.code==='KeyS'||e.key==='-')){e.preventDefault();zoomOut();return;}
      if(zoomReset&&e.code==='Digit0'){e.preventDefault();zoomReset();return;}
      const direction=['ArrowLeft','PageUp'].includes(e.key)||e.code==='KeyA'||e.key===' '&&e.shiftKey?-1:['ArrowRight','PageDown',' '].includes(e.key)||e.code==='KeyD'?1:0;
      const action=direction?()=>step(direction):e.key==='Home'?first:e.key==='End'?last:null;
      if(action){e.preventDefault();action();}
    },
    pointerdown(e){
      if(e.pointerType!=='touch'||!e.isPrimary||!canSwipe()||start){start=null;return;}
      if(e.target?.closest?.('a,button,input,select,textarea,dialog,.selection-menu,.reader-bar,#readerProgress')){start=null;return;}
      start={id:e.pointerId,x:e.clientX,y:e.clientY,time:Date.now()};
    },
    // One gesture turns one page, however long its inertia lasts: only a pause ends it.
    wheel(e){
      if(e.ctrlKey||!canWheel())return;
      e.preventDefault();const now=Date.now(),rested=now-wheeled>gestures.wheel_turn_ms,delta=Math.abs(e.deltaX)>Math.abs(e.deltaY)?e.deltaX:e.deltaY;wheeled=now;
      if(rested&&delta){if(typeof window!=='undefined')window.__bbLastTurnAt=now;step(delta<0?-1:1);}
    },
    pointercancel(){start=null;},
    pointerup(e){
      const previous=start;start=null;
      if(!previous||e.pointerId!==previous.id||e.pointerType!=='touch'||!canSwipe()||hasSelection())return;
      const dx=e.clientX-previous.x,dy=e.clientY-previous.y;
      if(Math.abs(dx)<gestures.swipe_min_px||Math.abs(dx)<=Math.abs(dy)*gestures.swipe_axis_ratio||Date.now()-previous.time>gestures.swipe_max_ms)return;
      if(typeof window!=='undefined')window.__bbLastTurnAt=Date.now();
      step(dx<0?1:-1);
    }
  };
  const projectPt=(pt,target,frame)=>{
    const ownerView=target?.ownerDocument?.defaultView||target?.defaultView;
    const r=frame&&ownerView!==window&&frame.getBoundingClientRect?frame.getBoundingClientRect():null;
    const k=frame?.offsetWidth&&r?.width?r.width/frame.offsetWidth:1;
    return {x:pt.clientX*k+(r?.left||0),y:pt.clientY*k+(r?.top||0)};
  };
  return (target,events=Object.keys(handlers),frame=null)=>{
    let touchSwipeActive=false,touchStart=null;
    const finishTouchSwipe=e=>{
      const previous=touchStart;touchStart=null;
      if(!previous||e.touches?.length>0||!canSwipe()||hasSelection())return;
      const changed=[...(e.changedTouches||[])].find(t=>t.identifier===previous.id)||e.changedTouches?.[0];
      const pt=changed?projectPt(changed,target,frame):{x:previous.lastX,y:previous.lastY};
      const dx=pt.x-previous.x,dy=pt.y-previous.y;
      if(Math.abs(dx)<gestures.swipe_min_px||Math.abs(dx)<=Math.abs(dy)*gestures.swipe_axis_ratio||Date.now()-previous.time>gestures.swipe_max_ms)return;
      if(typeof window!=='undefined')window.__bbLastTurnAt=Date.now();
      step(dx<0?1:-1);
    };
    const bound={
      ...handlers,
      pointerdown(e){
        if(touchSwipeActive&&e.pointerType==='touch')return;
        if(e.pointerType!=='touch'||!e.isPrimary||!canSwipe()){return;}
        if(e.target?.closest?.('a,button,input,select,textarea,dialog,.selection-menu,.reader-bar,#readerProgress')){start=null;return;}
        const pt=projectPt(e,target,frame);
        start={id:e.pointerId,x:pt.x,y:pt.y,time:Date.now()};
      },
      pointerup(e){
        if(touchSwipeActive&&e.pointerType==='touch')return;
        const previous=start;
        if(!previous||e.pointerId!==previous.id||e.pointerType!=='touch'||!canSwipe()||hasSelection()){if(!previous||e.pointerId===previous.id)start=null;return;}
        start=null;
        const pt=projectPt(e,target,frame);
        const dx=pt.x-previous.x,dy=pt.y-previous.y;
        if(Math.abs(dx)<gestures.swipe_min_px||Math.abs(dx)<=Math.abs(dy)*gestures.swipe_axis_ratio||Date.now()-previous.time>gestures.swipe_max_ms)return;
        if(typeof window!=='undefined')window.__bbLastTurnAt=Date.now();
        step(dx<0?1:-1);
      },
      touchstart(e){
        touchSwipeActive=true;start=null;
        if(e.touches.length!==1||!canSwipe()){touchStart=null;return;}
        if(e.target?.closest?.('a,button,input,select,textarea,dialog,.selection-menu,.reader-bar,#readerProgress')){touchStart=null;return;}
        const t=e.touches[0],pt=projectPt(t,target,frame);
        touchStart={id:t.identifier,x:pt.x,y:pt.y,lastX:pt.x,lastY:pt.y,time:Date.now()};
      },
      touchmove(e){
        if(!touchStart||e.touches.length!==1||!canSwipe()||hasSelection()){if(e.touches.length!==1)touchStart=null;return;}
        const t=[...e.touches].find(x=>x.identifier===touchStart.id)||e.touches[0];
        const pt=projectPt(t,target,frame);
        touchStart.lastX=pt.x;touchStart.lastY=pt.y;
        const dx=Math.abs(pt.x-touchStart.x),dy=Math.abs(pt.y-touchStart.y);
        if(dx>10&&dx>dy*gestures.swipe_axis_ratio)e.preventDefault();
      },
      touchend:finishTouchSwipe,
      touchcancel(){touchStart=null;},
    };
    const allEvents=[...new Set([...events,...(events.includes('pointerdown')||events.includes('pointerup')?['touchstart','touchmove','touchend','touchcancel']:[])])];
    for(const name of allEvents)target.addEventListener(name,bound[name],{passive:false});
    return ()=>{start=null;touchStart=null;for(const name of allEvents)target.removeEventListener(name,bound[name]);};
  };
}

export async function persistReaderPreferences(payload){
  const data=await window.BookBridge.request('/api/reader/preferences',payload);
  if(!data||data.mode!==payload.mode||data.spread!==payload.spread)throw Error(window.BookBridge.message('error_bad_server_response'));
  return data;
}

export function renderReaderToc(items,parent,{label,target,children,navigate,onError}){
  const doc=parent.ownerDocument;
  for(const item of items){
    const button=doc.createElement('button'),destination=target(item);
    button.type='button';button.textContent=label(item);
    if(destination===null||destination===undefined||destination===false)button.disabled=true;
    else button.onclick=async()=>{try{await navigate(destination);}catch(err){onError(err);}};
    parent.append(button);
    const nested=children(item);
    if(Array.isArray(nested)&&nested.length){const list=doc.createElement('ul');renderReaderToc(nested,list,{label,target,children,navigate,onError});parent.append(list);}
  }
}

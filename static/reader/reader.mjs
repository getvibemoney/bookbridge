import {openReaderSession} from './session.mjs';
import {readCachedBook,prefetchBookToCache} from './book-cache.mjs';
import {configureReaderPaper} from './paper.mjs';
import {createReaderZoom} from './zoom.mjs';
import * as pdfjs from './pdfjs/legacy/build/pdf.mjs';
import {EventBus,PDFLinkService,PDFFindController,PDFViewer,ScrollMode,SpreadMode} from './pdfjs/legacy/web/pdf_viewer.mjs';
import {setupReaderUI,createReaderInput,persistReaderPreferences,renderReaderToc,createReaderProgress,configureReaderZoom,isZoomGesturesEnabled} from './ui.mjs';
const $=id=>document.getElementById(id);
let L=null;
try{
 const params=new URLSearchParams(location.search),kind=params.get('kind'),id=params.get('id');
 if(!['source','output'].includes(kind)||!/^[a-f0-9]{32}$/.test(id||''))throw Error(window.BookBridge.message('error_invalid_document_address'));
 const url=`/api/${kind==='source'?'source':'download'}?id=${id}&inline=1`;
 $('download').href=url.replace('&inline=1','');
 const result=await window.BookBridge.preferences();
 const cfg=result&&typeof result==='object'?result.reader:null;
 if(!cfg||typeof cfg!=='object')throw Error(window.BookBridge.message('error_bad_server_response'));
 L=cfg.labels;
 let session,paper=null,appearanceWarning='';const sessionPromise=openReaderSession({kind,id:kind==='source'?(params.get('book')||id):id,engine:'pdf',reader:cfg,onError:e=>{appearanceWarning=e.message;$('message').textContent=e.message;},onSaved:()=>{if($('message').textContent===appearanceWarning)$('message').textContent='';appearanceWarning='';}});
 const pdfModes={vertical:ScrollMode.VERTICAL,horizontal:ScrollMode.HORIZONTAL,pages:ScrollMode.HORIZONTAL},modes=cfg.modes.filter(m=>Object.hasOwn(pdfModes,m.id)),spreads=cfg.spreads;
 if(!modes.length||!spreads.length)throw Error(window.BookBridge.message('error_bad_server_response'));
 let curMode=result.mode,curSpread=result.spread;
 const hasSpread=spreads.some(s=>s.id===curSpread);
 if(!modes.some(m=>m.id===curMode)||!hasSpread)throw Error(window.BookBridge.message('error_bad_server_response'));
 let savedM=curMode,savedS=curSpread;
 const {mSel,sSel,tocPanel,tocItems,vc}=setupReaderUI({labels:L,modes,spreads,mode:curMode,spread:curSpread,hostActions:cfg.host_actions,zoomConfig:cfg.zoom,onError:err=>{$('message').textContent=err.message||String(err);}});
 vc.dataset.readingMode=curMode;
 pdfjs.GlobalWorkerOptions.workerSrc='/reader/pdfjs/legacy/build/pdf.worker.mjs';
 const eventBus=new EventBus(),linkService=new PDFLinkService({eventBus});
 const findController=new PDFFindController({eventBus,linkService});
 const N=cfg.navigation,G=cfg.gestures;
 const lowMem=(typeof navigator!=='undefined'&&navigator.deviceMemory&&navigator.deviceMemory<=N.pdf_low_mem_device_gb)||/iPhone|iPad|iPod|Android/i.test(typeof navigator!=='undefined'?navigator.userAgent:'')||innerWidth<=cfg.spread_min_width;
 const viewer=new PDFViewer({container:$('viewerContainer'),viewer:$('viewer'),eventBus,linkService,findController,removePageBorders:true,maxCanvasPixels:lowMem?N.pdf_max_canvas_pixels_mobile:N.pdf_max_canvas_pixels_desktop});
 linkService.setViewer(viewer);
 const previewPage=async(n,signal,width=cfg.navigation.preview_width)=>{
  if(!Number.isInteger(n)||n<0||n>=doc.numPages)throw Error(L.preview_error);
  const page=await doc.getPage(n+1);if(signal.aborted)throw new DOMException('Aborted','AbortError');
  const size=page.getViewport({scale:1}),viewport=page.getViewport({scale:width/Math.max(size.width,size.height)}),canvas=document.createElement('canvas');canvas.width=Math.ceil(viewport.width);canvas.height=Math.ceil(viewport.height);
  const task=page.render({canvasContext:canvas.getContext('2d'),viewport}),cancel=()=>task.cancel();signal.addEventListener('abort',cancel,{once:true});
  try{await task.promise;return {image:canvas.toDataURL('image/png'),caption:window.BookBridge.text(L,'position',{unit:L.page,current:n+1,total:doc.numPages})};}finally{signal.removeEventListener('abort',cancel);canvas.width=canvas.height=0;}
 };
 const clearSelection=()=>document.getSelection?.()?.removeAllRanges?.();
 const navigatePage=n=>{if(!Number.isInteger(n)||n<0||n>=doc.numPages)throw Error(L.navigation_unavailable);clearSelection();viewer.currentPageNumber=n+1;};
 const progress=createReaderProgress({reader:cfg,navigate:navigatePage,onError:err=>{$('message').textContent=err.message;},preview:previewPage});
 const syncProgress=()=>{if(viewer.pagesCount)progress.update({page:viewer.currentPageNumber,total:viewer.pagesCount});};
 let syncZoom=()=>{};
 let ready=false,applying=false,fitted=1,prefetchTimer=0,lastInnerW=innerWidth,lastInnerH=innerHeight;
 const syncZoomedState=()=>{vc.dataset.zoomed=String(Boolean(fitted&&viewer.currentScale>fitted*N.pdf_swipe_scale_tolerance));};
 eventBus.on('scalechanging',e=>{syncZoom(viewer.currentScaleValue||String(e.scale));syncZoomedState();});
 const fitScale=()=>paper?.active?'page-fit':cfg.navigation.pdf_fit_by_mode[curMode];
 function applyMode(){
  const m=modes.find(x=>x.id===curMode);
  if(!m||applying)return;
  applying=true;
  try{
   const page=viewer.currentPageNumber||1;
   paper?.refresh();
   vc.dataset.readingMode=curMode;
   const nextScroll=pdfModes[curMode];
   if(viewer.scrollMode!==nextScroll)viewer.scrollMode=nextScroll;
   const wide=innerWidth>=cfg.spread_min_width;
   const nextSpread=(paper?.active?paper.columns===2:wide&&curSpread!=='single')?SpreadMode.ODD:SpreadMode.NONE;
   if(viewer.spreadMode!==nextSpread)viewer.spreadMode=nextSpread;
   // A saved number is a multiple of the fitted page, so one value suits a phone and a monitor alike.
   const saved=session?.has('scale')?session.settings.scale:fitScale();
   viewer.currentScaleValue=typeof saved==='number'?fitScale():saved;fitted=viewer.currentScale;
   if(typeof saved==='number')viewer.currentScale=fitted*saved;
   syncZoom(viewer.currentScaleValue);
   syncZoomedState();
   if(ready&&page>=1&&page<=viewer.pagesCount&&viewer.currentPageNumber!==page)viewer.currentPageNumber=page;
  }finally{applying=false;}
 }
 async function savePrefs(){
  mSel.disabled=sSel.disabled=true;
  const payload={mode:curMode,spread:curSpread};
  try{
   const data=await persistReaderPreferences(payload);
   savedM=data.mode;savedS=data.spread;if(!appearanceWarning)$('message').textContent='';
  }catch(err){
   curMode=savedM;curSpread=savedS;
   mSel.value=savedM;sSel.value=savedS;
   applyMode();
   $('message').textContent=(err&&err.message)||String(err);
  }finally{mSel.disabled=sSel.disabled=false;}
 }
 mSel.onchange=()=>{curMode=mSel.value;applyMode();savePrefs();};
 sSel.onchange=()=>{curSpread=sSel.value;applyMode();savePrefs();};
 eventBus.on('pagesinit',()=>{
  applyMode();
  const p=Number(params.get('page'));
  if(Number.isInteger(p)&&p>=1)viewer.currentPageNumber=Math.min(p,viewer.pagesCount);
  ready=true;
  window.dispatchEvent(new CustomEvent(window.BookBridge.events.documentReady,{detail:{unit:'page',total:doc.numPages,current:()=>viewer.currentPageNumber-1,preview:previewPage,navigate:navigatePage}}));
  syncProgress();
  $('message').textContent=appearanceWarning;
  window.dispatchEvent(new CustomEvent(window.BookBridge.events.location,{detail:{location:{type:'pdf_page',value:viewer.currentPageNumber-1},caption:L.page+' '+viewer.currentPageNumber}}));
  if(typeof prefetchBookToCache==='function'){
   const maxPdfPrefetch=Math.min(cfg.cache?.max_book_bytes||64*1024*1024,24*1024*1024);
   const bgTimer=setTimeout(()=>{
    void prefetchBookToCache(url,{cacheName:cfg.cache?.name,maxBytes:maxPdfPrefetch,maxEntries:cfg.cache?.max_entries});
   },5000);
   window.addEventListener('pagehide',()=>clearTimeout(bgTimer),{once:true});
  }
 });
 let hasSearchHighlights=false,searchJumpPending=false;
 const clearSearchHighlights=()=>{if(!hasSearchHighlights)return;hasSearchHighlights=false;searchJumpPending=false;eventBus.dispatch('findbarclose',{source:window});};
 eventBus.on('pagechanging',e=>{
  $('page').value=e.pageNumber;
  try{getSelection()?.removeAllRanges();}catch{}
  if(hasSearchHighlights){if(searchJumpPending)searchJumpPending=false;else clearSearchHighlights();}
  syncProgress();
  if(ready&&!applying)window.dispatchEvent(new CustomEvent(window.BookBridge.events.location,{detail:{location:{type:'pdf_page',value:e.pageNumber-1},caption:L.page+' '+e.pageNumber}}));
  if(kind==='source'&&ready&&!applying)parent.postMessage({type:window.BookBridge.events.position,kind,id,page:e.pageNumber-1,total:doc.numPages},location.origin);
  clearTimeout(prefetchTimer);
  prefetchTimer=setTimeout(()=>{
   if(typeof doc?.getPage!=='function')return;
   if(e.pageNumber<doc.numPages)doc.getPage(e.pageNumber+1).catch(()=>{});
   if(e.pageNumber>1)doc.getPage(e.pageNumber-1).catch(()=>{});
  },N.pdf_prefetch_delay_ms);
 });
 const earlyPdf=window.__bbEarlyBook?.url===url?window.__bbEarlyBook.cachedPromise:null;if(earlyPdf)delete window.__bbEarlyBook;
 const cachedPdf=await(earlyPdf||(typeof readCachedBook==='function'?readCachedBook(url,cfg.cache?.name):Promise.resolve(null))).catch(()=>null);
 const pdfSource=cachedPdf?{data:new Uint8Array(await cachedPdf.arrayBuffer())}:{url};
 const [doc,loadedSession]=await Promise.all([pdfjs.getDocument({...pdfSource,rangeChunkSize:N.pdf_range_chunk_bytes,disableFontFace:false,disableAutoFetch:true,disableStream:true,cMapUrl:'/reader/pdfjs/cmaps/',cMapPacked:true,standardFontDataUrl:'/reader/pdfjs/standard_fonts/',wasmUrl:'/reader/pdfjs/wasm/',isEvalSupported:false,enableXfa:false}).promise,sessionPromise]);session=loadedSession;
 paper=configureReaderPaper({reader:cfg,session,getSpread:()=>curSpread,onChange:()=>{if(ready)applyMode();},onError:err=>{$('message').textContent=err.message;}});
 syncZoom=configureReaderZoom({label:L.zoom,choices:[['page-fit',L.fit_page],['page-width',L.fit_width],...cfg.navigation.pdf_scales.map(n=>[String(n),Math.round(n*100)+'%'])],value:fitScale(),format:n=>Math.round(Number(n)*100)+'%',change:v=>{viewer.currentScaleValue=v;rememberScale();},resetLabel:L.reset_view,reset:()=>{session.set('scale',null);paper.reset();applyMode();},onError:err=>{$('message').textContent=err.message;}});

 viewer.setDocument(doc);linkService.setDocument(doc);$('pages').textContent='/ '+doc.numPages;$('page').max=doc.numPages;
 window.addEventListener(window.BookBridge.events.navigate,e=>{const l=e.detail?.location;if(l?.type==='pdf_page'&&Number.isInteger(l.value)&&l.value>=0&&l.value<doc.numPages&&viewer.currentPageNumber!==l.value+1)viewer.currentPageNumber=l.value+1;});
 $('previous').onclick=()=>{clearSelection();viewer.previousPage();};$('next').onclick=()=>{clearSelection();viewer.nextPage();};
 $('page').onchange=()=>{const n=Number($('page').value);if(Number.isInteger(n)&&n>=1&&n<=doc.numPages){clearSelection();viewer.currentPageNumber=n;}else $('page').value=viewer.currentPageNumber;};
 function rememberScale(){const fit=['page-fit','page-width'].includes(viewer.currentScaleValue),limit=n=>Math.max(cfg.navigation.pdf_zoom_min,Math.min(cfg.navigation.pdf_zoom_max,Number(n)));if(!fit)viewer.currentScaleValue=limit(viewer.currentScaleValue);session.set('scale',fit?viewer.currentScaleValue:limit(viewer.currentScale/fitted));syncZoom(viewer.currentScaleValue);}
 $('smaller').disabled=$('larger').disabled=false;
 $('smaller').onclick=()=>{viewer.decreaseScale();rememberScale();};$('larger').onclick=()=>{viewer.increaseScale();rememberScale();};
 function find(){const q=$('search').value.trim();if(!q){clearSearchHighlights();return;}hasSearchHighlights=true;searchJumpPending=true;eventBus.dispatch('find',{source:window,type:'again',query:q,phraseSearch:true,caseSensitive:false,entireWord:false,highlightAll:true,findPrevious:false});}
 $('find').onclick=find;$('search').onkeydown=e=>{if(e.key==='Enter')find();};
 $('search').addEventListener('input',()=>{if(!$('search').value.trim())clearSearchHighlights();});
 document.addEventListener('keydown',e=>{if(e.key==='Escape')clearSearchHighlights();});
 $('readingSurface').addEventListener('pointerdown',e=>{if(hasSearchHighlights&&!e.target?.closest?.('a,button,input,select,dialog,.selection-menu'))clearSearchHighlights();},true);
 window.addEventListener('resize',()=>{const wChanged=innerWidth!==lastInnerW,hDelta=Math.abs(innerHeight-lastInnerH);lastInnerW=innerWidth;lastInnerH=innerHeight;if(!wChanged&&hDelta>0&&hDelta<G.resize_jitter_px)return;applyMode();});
 const bindInput=createReaderInput({gestures:G,canTurn:()=>true,canSwipe:()=>curMode==='pages'&&!zoom.busy&&viewer.currentScale<=fitted*N.pdf_swipe_scale_tolerance&&vc.scrollWidth<=vc.clientWidth+2,canWheel:()=>curMode==='horizontal'&&viewer.currentScale<=fitted,hasSelection:()=>String(getSelection()||'').length>0,
  step:dir=>{clearSelection();if(dir<0)viewer.previousPage();else viewer.nextPage();},first:()=>{clearSelection();viewer.currentPageNumber=1;},last:()=>{clearSelection();viewer.currentPageNumber=doc.numPages;},zoomIn:()=>{viewer.increaseScale();rememberScale();},zoomOut:()=>{viewer.decreaseScale();rememberScale();},zoomReset:()=>{session.set('scale',null);applyMode();}});
 bindInput(document,['keydown']);bindInput($('readingSurface'),['pointerdown','pointercancel','pointerup','wheel']);
 $('readingSurface').addEventListener('dblclick',e=>{
  if(!isZoomGesturesEnabled()||curMode!=='pages'||e.target?.closest?.('a,button,input,select,dialog,.selection-menu,.textLayer span')||String(getSelection()||'').trim())return;
  const isFit=viewer.currentScaleValue==='page-fit'||viewer.currentScale<=fitted*N.pdf_swipe_scale_tolerance;
  if(isFit){viewer.currentScaleValue='page-width';if(viewer.currentScale<=fitted*N.pdf_dblclick_fit_tolerance)viewer.currentScale=Math.min(N.pdf_zoom_max,fitted*N.pdf_dblclick_zoom_factor);}
  else viewer.currentScaleValue='page-fit';
  rememberScale();
 });
 let pinchBaseScale=0,pinchTargetScale=0,pinchOrigin=null,pinchRaf=0,pinchPreview=false;
 const clearPdfPinch=()=>{if(pinchRaf){cancelAnimationFrame(pinchRaf);pinchRaf=0;}if(!pinchPreview)return;pinchPreview=false;const el=$('viewer');el.style.transform='';el.style.transformOrigin='';el.style.willChange='';};
 const commitPdfPinch=(finalScale,x,y)=>{
  clearPdfPinch();
  if(!Number.isFinite(finalScale)||finalScale<=0)return;
  const box=vc.getBoundingClientRect(),origin=Number.isFinite(x)&&Number.isFinite(y)?[x-box.left,y-box.top]:pinchOrigin||undefined;
  viewer.updateScale({scaleFactor:finalScale/viewer.currentScale,drawingDelay:0,origin});
  syncZoomedState();
  rememberScale();
 };
 const zoom=createReaderZoom({reader:cfg,min:cfg.navigation.pdf_zoom_min,max:cfg.navigation.pdf_zoom_max,current:()=>pinchPreview?pinchTargetScale:viewer.currentScale,canWheel:()=>curMode==='pages',isEnabled:isZoomGesturesEnabled,
  apply:(value,x,y)=>{
   if(zoom.pinching){
    if(!pinchPreview){pinchBaseScale=viewer.currentScale;pinchPreview=true;}
    pinchTargetScale=value;
    const box=vc.getBoundingClientRect(),el=$('viewer');
    pinchOrigin=Number.isFinite(x)&&Number.isFinite(y)?[x-box.left,y-box.top]:[box.width/2,box.height/2];
    const ratio=Math.max(0.35,Math.min(4,value/Math.max(0.05,pinchBaseScale)));
    const ox=(pinchOrigin[0]+vc.scrollLeft),oy=(pinchOrigin[1]+vc.scrollTop);
    if(!pinchRaf){pinchRaf=requestAnimationFrame(()=>{pinchRaf=0;if(!pinchPreview)return;el.style.willChange='transform';el.style.transformOrigin=`${ox}px ${oy}px`;el.style.transform=`translate3d(0,0,0) scale(${ratio})`;});}
    return;
   }
   clearPdfPinch();
   const box=vc.getBoundingClientRect(),origin=Number.isFinite(x)&&Number.isFinite(y)?[x-box.left,y-box.top]:undefined;
   viewer.updateScale({scaleFactor:value/viewer.currentScale,drawingDelay:Math.min(cfg.zoom.settle_ms,150),origin});
   syncZoomedState();
  },
  onPinchEnd:(value,x,y)=>commitPdfPinch(value,x,y),
  settle:()=>{if(pinchPreview)commitPdfPinch(pinchTargetScale);else rememberScale();},
  reset:()=>{clearPdfPinch();session.set('scale',null);applyMode();}});
 zoom.bind($('readingSurface'));
 try{
  const outline=await doc.getOutline();
  if(!outline||!outline.length)tocItems.textContent=L.empty_toc;
  else renderReaderToc(outline,tocItems,{label:it=>it.title,target:it=>it.dest||null,children:it=>it.items,
   navigate:async dest=>{clearSelection();await linkService.goToDestination(dest);tocPanel.close();},onError:err=>{$('message').textContent=err.message||String(err);}});
 }catch(err){tocItems.textContent=L.toc+': '+((err&&err.message)||String(err));}
}catch(err){$('message').textContent=(L?L.error:window.BookBridge.message('error_open_book_prefix'))+((err&&err.message)||String(err));}

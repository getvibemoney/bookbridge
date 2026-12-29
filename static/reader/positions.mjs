// Ordered writes; the server owns the accepted location, this queue only pending work.
// Only the write sent as the page closes is keepalive: a page a new service worker has just claimed can leave keepalive requests hanging.
const LOCAL_LOC_PREFIX='bb.loc.';
const MAX_CFI_CHARS=2000;
export function sanitizeCfi(value){
  if(typeof value!=='string')return value;
  const cleaned=value.replace(/[\x00-\x1f\x7f]+/g,'').trim();
  if(cleaned.length<=MAX_CFI_CHARS)return cleaned;
  // Collapse oversized range CFI epubcfi(/parent,/start,/end) -> epubcfi(/parent/start) so Python's 2048-char limit never rejects it.
  const m=/^epubcfi\(([^,]+),([^,]+),([^)]+)\)$/.exec(cleaned);
  if(m){const collapsed=`epubcfi(${m[1]}${m[2]})`;if(collapsed.length<=MAX_CFI_CHARS)return collapsed;}
  return cleaned;
}
export function readLocalPosition(id){
  if(!/^[a-f0-9]{32}$/.test(id||''))return null;
  try{
    const raw=localStorage.getItem(LOCAL_LOC_PREFIX+id);
    if(!raw)return null;
    const parsed=JSON.parse(raw);
    if(parsed&&typeof parsed.value==='string'&&/^epubcfi\(.+\)$/.test(parsed.value))return parsed;
  }catch{}
  return null;
}
export function writeLocalPosition(id,value,synced){
  if(!/^[a-f0-9]{32}$/.test(id||'')||typeof value!=='string'||!/^epubcfi\(.+\)$/.test(value))return;
  try{localStorage.setItem(LOCAL_LOC_PREFIX+id,JSON.stringify({value,ts:Date.now(),synced:Boolean(synced)}));}catch{}
}
export function createPositionWriter({id,initial,delay,protocol,request,onError,onSaved=()=>{}}){
  const writer=Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join(''),ordered=protocol===1;
  let latest=initial,latestTs=Date.now(),saved=initial,seq=0,applied=0,active=0,timer,closed=false,lastValue,lastPromise;
  const valid=value=>typeof value==='string'&&/^epubcfi\(.+\)$/.test(value)&&!/[\x00-\x1f\x7f]/.test(value);
  if(!/^[a-f0-9]{32}$/.test(id||'')||!valid(initial)||!Number.isInteger(delay)||delay<0)throw Error('Invalid position writer configuration');
  function flush({final=false,replay=false}={}){
    clearTimeout(timer);timer=null;
    if(closed&&!final||latest===saved&&!active&&!final)return Promise.resolve();
    if(active&&lastValue===latest&&!final)return lastPromise;
    if(active&&(!ordered||!final))return Promise.resolve();
    const value=latest,ts=latestTs,sent=++seq,location={type:'epub_cfi',value},body={id,location,...(ordered?{writer,seq:sent}:{})};active++;lastValue=value;
    let operation;try{operation=request(body,final,{ts,replay});}catch(error){operation=Promise.reject(error);}
    lastPromise=Promise.resolve(operation).then(data=>{
      const receipt=ordered?data?.write:null,accepted=ordered?receipt?.location:data?.location;
      if(!accepted||accepted.type!=='epub_cfi'||!valid(accepted.value)||ordered&&(!receipt||typeof receipt.applied!=='boolean'||receipt.writer!==writer||!Number.isSafeInteger(receipt.seq)||receipt.seq<sent||receipt.seq===sent&&accepted.value!==value)||!ordered&&accepted.value!==value)throw Error('Invalid location receipt');
      const revision=ordered?receipt.seq:sent;if(revision>=applied){applied=revision;saved=accepted.value;if(!closed&&saved===latest)onSaved(saved);}
    }).catch(error=>{console.warn('Reader position write failed:',error?.name,error?.status||'');if(!closed&&sent===seq)onError(error);})
    .finally(()=>{active--;if(latest!==value&&latest!==saved&&(!closed||!ordered))flush({final:closed});});
    return lastPromise;
  }
  return {update(value){if(closed)return;if(!valid(value))throw Error('Invalid location');latest=value;latestTs=Date.now();clearTimeout(timer);timer=setTimeout(flush,delay);},flush,close(){closed=true;clearTimeout(timer);},get pending(){return active+Number(latest!==saved);}};
}

const installed=new WeakSet();
export async function install({reader,addon,kind,id,locationProtocol}){
  if(kind!=='source'||!addon?.enabled||installed.has(document))return;
  if(!/^[a-f0-9]{32}$/.test(id||''))throw Error('Invalid book id');installed.add(document);
  const L=addon.labels,message=document.getElementById('message');
  let queue=null,capability=null,ownError='',stopped=false,lastLocal='',retryTimer=0,retryCount=0,noticeTimer=0,authNotified=false;
  const RETRY_DELAYS=[2000,5000,15000];
  const clearNotice=()=>{clearTimeout(noticeTimer);noticeTimer=0;if(!stopped&&ownError&&message.textContent===ownError)message.textContent='';ownError='';};
  const scheduleRetry=()=>{
    clearTimeout(retryTimer);
    if(stopped||!queue||retryCount>=RETRY_DELAYS.length)return;
    const wait=RETRY_DELAYS[retryCount++];
    retryTimer=setTimeout(()=>{retryTimer=0;if(!stopped&&queue&&queue.pending)void queue.flush({replay:true});},wait);
  };
  const error=err=>{
    if(stopped)return;
    const status=err?.status;
    if(status===404){stopped=true;clearTimeout(retryTimer);queue?.close();clearNotice();return;}
    if(status===401){
      if(!authNotified){
        authNotified=true;
        try{if(window.parent!==window)window.parent.postMessage({type:window.BookBridge.events.host,action:'auth-expired'},location.origin);}catch{}
      }
    }
    const transient=(typeof navigator!=='undefined'&&navigator.onLine===false)||err?.name==='TypeError'||status===429||(typeof status==='number'&&status>=500);
    if(transient&&lastLocal){scheduleRetry();return;}
    const suffix=status?' · HTTP '+status:(err?.message?.startsWith('HTTP ')?' · '+err.message:'');
    ownError=L.error+suffix;message.textContent=ownError;
    clearTimeout(noticeTimer);noticeTimer=setTimeout(clearNotice,5000);
  };
  const saved=val=>{
    retryCount=0;clearTimeout(retryTimer);retryTimer=0;
    if(val||lastLocal)writeLocalPosition(id,val||lastLocal,true);
    clearNotice();
  };
  function start(rawValue){
    const value=sanitizeCfi(rawValue);
    lastLocal=value;
    queue=createPositionWriter({id,initial:value,delay:reader.save_delay_ms,protocol:locationProtocol,onError:error,onSaved:saved,request:(body,leaving,meta)=>{
      const headers={};
      if(meta?.ts)headers['x-client-timestamp']=String(meta.ts);
      if(meta?.replay)headers['x-offline-replay']='1';
      return window.BookBridge.request('/api/library/location',body,L.error,{keepalive:leaving,headers});
    }});
    if(locationProtocol!==1){ownError=L.upgrade;message.textContent=ownError;}
  }
  const ready=e=>{
    if(queue)return;capability=null;const cap=e.detail;
    if(cap?.canSave!==true||typeof cap.currentLocation!=='function')return;
    capability=cap;
    try{const current=cap.currentLocation();if(current===null)return;if(current?.type!=='epub_cfi')throw Error('Invalid location');start(current.value);}catch(err){error(err);}
  };
  const location=e=>{
    if(!capability||!e.detail?.persist||e.detail.location?.type!=='epub_cfi')return;
    try{
      const next=sanitizeCfi(e.detail.location.value);
      lastLocal=next;writeLocalPosition(id,next,false);retryCount=0;
      if(queue)queue.update(next);else start(next);
    }catch(err){error(err);}
  };
  const retryNow=()=>{if(!stopped&&queue&&queue.pending){retryCount=0;void queue.flush({replay:true});}};
  const onVis=()=>{if(!document.hidden)retryNow();};
  const hide=e=>{
    clearTimeout(retryTimer);clearTimeout(noticeTimer);
    queue?.flush({final:true});
    if(!e.persisted){
      stopped=true;queue?.close();
      window.removeEventListener(window.BookBridge.events.documentReady,ready);
      window.removeEventListener(window.BookBridge.events.location,location);
      window.removeEventListener('online',retryNow);
      document.removeEventListener('visibilitychange',onVis);
      window.removeEventListener('pagehide',hide);
      installed.delete(document);
    }
  };
  window.addEventListener(window.BookBridge.events.documentReady,ready);
  window.addEventListener(window.BookBridge.events.location,location);
  window.addEventListener('online',retryNow);
  document.addEventListener('visibilitychange',onVis);
  window.addEventListener('pagehide',hide);
}

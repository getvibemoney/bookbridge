import { prepareRussian } from './russian.mjs';
// Optional reading appearance. Themes reach every engine through shared tokens;
// typography reaches only chapters of engines that declare themselves reflowable.
const installed=new WeakSet(),STYLE='bookbridge-appearance',BRIGHTNESS_KEY='bookbridge-reader-brightness',TAP_LOCK_KEY='bookbridge-tap-zones-locked';
const KEEP=':not(code):not(pre):not(kbd):not(samp):not(tt)';

export function chapterCss({theme,font,spacing,align,hyphens,breaks,prose:layout,fixed=false}){
  const rules=[`html,body{background:${theme.surface}!important;color:${theme.ink}!important;}`];
  if(theme.dark)rules.push(`body *:not(img):not(svg):not(image){color:inherit!important;background-color:transparent!important;border-color:${theme.border}!important;}`,`a:not(.bb-noteref),a:not(.bb-noteref) *{color:${theme.ink}!important;}`,`img{filter:brightness(0.86) contrast(1.04);}`);
  if(fixed)return rules.join('\n');
  if(font.face)rules.push(font.face);
  rules.push(font.force?`body,body *${KEEP}{font-family:${font.stack}!important;}`:`body{font-family:${font.stack};}`);
  rules.push(`body,p,li,dd,dt,blockquote{line-height:${spacing.line_height}!important;}`);
  const prose='p:not(:is(header,figure,blockquote,table,pre,.poem,.stanza,.verse,.title,.subtitle,.text-author,.date,.caption,.center,.right,.epigraph) *)';
  const body=prose+':not(.title,.subtitle,.text-author,.date,.caption,.center,.right,.verse,[align],[style*="text-align"]):not(:has(img,svg))';
  if(align.id!=='book')rules.push(`${body}{text-align:${align.id}!important;margin-inline:0!important;width:auto!important;}`);
  if(align.id!=='book'&&layout)rules.push(`p + ${body}:not([style*="text-indent"]){text-indent:${layout.indent_em}em!important;}`);
  const mode=hyphens?'auto':'none';
  rules.push(`p,li,blockquote{-webkit-hyphens:${mode}!important;hyphens:${mode}!important;text-wrap:pretty;}`);
  if(hyphens&&breaks){
    const {min,edge}=breaks;
    rules.push(`p,li,blockquote{-webkit-hyphenate-limit-before:${edge};-webkit-hyphenate-limit-after:${edge};hyphenate-limit-chars:${min} ${edge} ${edge};}`);
  }
  return rules.join('\n');
}

export async function install({addon,reader}){
  if(!addon?.enabled||installed.has(document))return;
  const L=addon.labels,root=document.documentElement,bridge=window.BookBridge;
  if(!L?.open?.trim()||!Array.isArray(addon.themes)||!addon.defaults||!addon.auto_themes)throw Error('Invalid appearance configuration');
  installed.add(document);
  const reflowable=reader.engines.find(e=>e.id===root.dataset.readerEngine)?.reflowable===true;
  const custom=reflowable?bridge.readerFonts:null,anchors=reflowable?reader.addons?.find(a=>a.id==='anchors'&&a.enabled):null;
  const catalog={theme:addon.themes,get font(){return [...addon.fonts,...(custom?.rows()||[])];},spacing:addon.spacings,margin:addon.margins,align:addon.aligns};
  const pick=(key,value)=>catalog[key].find(row=>row.id===value);
  const defaults={...addon.defaults,anchors:anchors?.default_enabled===true};
  const brightCfg=addon.brightness||{min:0.35,max:1,default:1,step:0.05};
  const clampBright=v=>Math.max(brightCfg.min,Math.min(brightCfg.max,Math.round(Number(v)*100)/100));
  let brightness=brightCfg.default;
  try{const sb=localStorage.getItem(BRIGHTNESS_KEY);if(sb!==null&&Number.isFinite(Number(sb)))brightness=clampBright(Number(sb));}catch{}
  const applyBrightness=v=>{brightness=clampBright(v);root.style.setProperty('--reader-brightness',String(brightness));try{localStorage.setItem(BRIGHTNESS_KEY,String(brightness));}catch{}};
  applyBrightness(brightness);
  const scheme=window.matchMedia?.('(prefers-color-scheme: dark)');
  const BOOK_APP_KEYS=new Set(['font','spacing','margin','align','hyphens']);
  const bookId=(()=>{try{const p=new URLSearchParams(location.search);return p.get('book')||p.get('id')||'';}catch{return '';}})();
  const bookAppKey=bookId?'bookbridge.bookAppearance:'+bookId:'';
  const readBookOverrides=()=>{
    if(!bookAppKey)return {};
    try{const raw=localStorage.getItem(bookAppKey);const p=raw?JSON.parse(raw):null;return p&&typeof p==='object'&&!Array.isArray(p)?p:{};}catch{return {};}
  };
  const writeBookOverrides=obj=>{
    if(!bookAppKey)return;
    try{if(Object.keys(obj).length)localStorage.setItem(bookAppKey,JSON.stringify(obj));else localStorage.removeItem(bookAppKey);}catch{}
  };
  let overrides={},bookOverrides=readBookOverrides(),values={...defaults,...bookOverrides},tokens={},failed=false;
  const control=new AbortController(),deadline=setTimeout(()=>control.abort(),reader.navigation.state_timeout_ms);
  try{
    let preloaded=null;
    try{if(window.parent&&window.parent!==window)preloaded=window.parent.__BOOKBRIDGE_APPEARANCE__||null;}catch{preloaded=null;}
    const data=preloaded?.values&&preloaded?.tokens?preloaded:await bridge.request('/api/reader/appearance',undefined,L.error,{signal:control.signal});
    if(!data?.values||!data.overrides||!data.tokens)throw Error(L.error);
    ({overrides,values,tokens}=data);
    // Keep font_size & paper owned by the reader engine so saving theme never reverts font size.
    overrides={...overrides};delete overrides.font_size;delete overrides.paper;
    values={...defaults,...values,...bookOverrides};
    if(Object.keys(bookOverrides).length>0)root.dataset.readerBookOverride='true';
  }catch(error){console.warn('Reader appearance load failed:',error.name);failed=true;}
  finally{clearTimeout(deadline);}
  try{await pick('font',values.font)?.prepare?.();}catch(error){console.warn('Reader font load failed:',error.name);failed=true;}

  const theme=()=>pick('theme',values.theme==='auto'?addon.auto_themes[scheme?.matches?'dark':'light']:values.theme);
  const chapters=new Map();
  function style(doc,fixed){
    let node=doc.getElementById(STYLE);
    if(!node){node=doc.createElement('style');node.id=STYLE;(doc.head||doc.documentElement).append(node);}
    if(!fixed&&addon.breaks)prepareRussian(doc,addon.breaks,values.hyphens && !values.anchors);
    node.textContent=chapterCss({prose:reader.prose,breaks:addon.breaks,theme:theme(),font:pick('font',values.font)||pick('font',defaults.font),
      spacing:pick('spacing',values.spacing),align:pick('align',values.align),hyphens:values.hyphens,fixed});
  }
  function paint(){
    const row=theme();
    for(const [name,value] of Object.entries(tokens[row.id]||{}))root.style.setProperty('--'+name,value);
    root.style.setProperty('--reader-page-filter',row.page_filter);root.style.setProperty('--reader-desk',row.desk);root.style.colorScheme=row.dark?'dark':'light';
    root.dataset.readerTheme=row.id;root.dataset.readerDark=String(row.dark);
    try{
      sessionStorage.setItem('bookbridge.readerBootTheme',JSON.stringify({theme:row.id,surface:row.surface,desk:row.desk,ink:row.ink,dark:Boolean(row.dark)}));
    }catch{}
    const themeMeta=document.querySelector('meta[name="theme-color"]');
    if(themeMeta)themeMeta.setAttribute('content',row.surface);
    if(window.parent&&window.parent!==window){
      try{window.parent.postMessage({type:bridge.events.theme,color:row.surface,dark:Boolean(row.dark),theme:row.id},location.origin);}catch{}
    }
    if(reflowable){
      const mRow=pick('margin',values.margin);
      root.dataset.readerMeasure=String(mRow.measure_em);
      if(mRow.gap_pct)root.dataset.readerMarginGap=String(mRow.gap_pct);
      if(Number.isInteger(mRow.padding_px))root.dataset.readerMarginPad=String(mRow.padding_px);
    }
    if(anchors)root.dataset.readerAnchors=String(values.anchors===true);
    for(const [doc,fixed] of chapters){if(doc.defaultView)style(doc,fixed);else chapters.delete(doc);}
  }
  paint();
  for(const name of [bridge.events.contentReady,bridge.events.contentStyle])window.addEventListener(name,e=>{const doc=e.detail?.root?.ownerDocument;if(doc){chapters.set(doc,e.detail.fixed===true);style(doc,e.detail.fixed===true);}});
  // reflow:false lets an engine repaint colours without losing its place or re-paginating.
  const announce=reflow=>window.dispatchEvent(new CustomEvent(bridge.events.appearance,{detail:{reflow}}));
  scheme?.addEventListener?.('change',()=>{if(values.theme==='auto'){paint();announce(false);sync();}});
  window.addEventListener(bridge.events.appearance,e=>{if(e.detail?.remote&&e.detail.values&&typeof e.detail.values==='object'){Object.assign(values,e.detail.values);paint();sync();for(const [doc,fixed]of chapters)style(doc,fixed);announce(true);}});

  const make=(tag,text,cls)=>{const n=document.createElement(tag);if(text)n.textContent=text;if(cls)n.className=cls;return n;};
  const icon=(name,label)=>{const n=make('button');n.type='button';return bridge.icon(n,name,label);};
  const {dialog,content:body}=bridge.dialog({title:L.open,className:'reader-dialog reader-appearance',id:'readerAppearance'});
  const status=make('p',failed?L.error:'');status.setAttribute('role','status');status.hidden=!failed;
  const groups=[];
  let sending=false,queued=false;
  async function save(){
    queued=true;if(sending)return;sending=true;
    try{while(queued){queued=false;await bridge.request('/api/reader/appearance',{overrides:{...overrides}},L.error);}status.hidden=true;}
    catch(error){console.warn('Reader appearance save failed:',error.name);status.textContent=L.error;status.hidden=false;}
    finally{sending=false;}
  }
  function change(key,value){
    if(values[key]===value)return;
    if(reflowable&&root.dataset.readerBookOverride==='true'&&BOOK_APP_KEYS.has(key)&&bookAppKey){
      bookOverrides={...bookOverrides,[key]:value};
      writeBookOverrides(bookOverrides);
      values={...values,[key]:value};paint();sync();announce(true);
      return;
    }
    if(value===defaults[key])delete overrides[key];else overrides[key]=value;
    if(BOOK_APP_KEYS.has(key)&&Object.prototype.hasOwnProperty.call(bookOverrides,key)){
      delete bookOverrides[key];writeBookOverrides(bookOverrides);
    }
    values={...values,[key]:value};paint();sync();announce(key!=='theme');save();
  }
  const sliderSyncs=[];
  function sync(){
    for(const {key,node}of groups)for(const b of node.children)b.setAttribute('aria-pressed',String(b.dataset.value===values[key]));
    hyphens.checked=values.hyphens;anchorBox.checked=values.anchors===true;
    if(tapLockBox){let locked=false;try{locked=localStorage.getItem(TAP_LOCK_KEY)==='1';}catch{}tapLockBox.checked=locked;}
    if(bookOverrideBox){bookOverrideBox.checked=root.dataset.readerBookOverride==='true';}
    for(const fn of sliderSyncs)fn();
  }
  function section(label,control){const row=make('div',null,'reader-setting');row.setAttribute('role','group');row.setAttribute('aria-label',label);row.append(make('span',label,'reader-setting-label'),control);return row;}
  function choices(key,label,decorate){
    const node=make('div',null,'reader-choices');node.dataset.choice=key;
    const fill=()=>node.replaceChildren(...catalog[key].map(row=>{const b=make('button',row.label);b.type='button';b.dataset.value=row.id;decorate?.(b,row);b.onclick=()=>row.prepare?row.prepare().then(()=>change(key,row.id),()=>{status.textContent=L.error;status.hidden=false;}):change(key,row.id);return b;}));
    fill();groups.push({key,node,fill});return section(label,node);
  }
  const swatch=(b,row)=>{b.classList.add('reader-swatch');if(row.id!=='auto'){b.style.setProperty('--swatch-surface',row.surface);b.style.setProperty('--swatch-ink',row.ink);}};

  // Vertical visual swipe sliders grid (Размер / Поля / Строки / Яркость).
  const vSliders=make('div',null,'reader-vsliders');vSliders.setAttribute('role','group');vSliders.setAttribute('aria-label',L.open);
  function makeVSlider({id,iconText,iconName,label,disabled=false,getRatio,setRatio,stepBy,describe}){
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

  // Size stays owned by the engine: this row presses the same buttons as the book options dialog.
  const size=make('div',null,'reader-zoom'),value=make('output');
  const readSize=()=>{value.textContent=document.getElementById('zoom')?.selectedOptions?.[0]?.textContent||'';for(const [b,id]of steps)b.disabled=!!document.getElementById(id)?.disabled;for(const fn of sliderSyncs)fn();};
  const steps=[['smaller','minus'],['larger','plus']].map(([id,name])=>{const b=icon(name,reader.labels[id]);b.onclick=()=>{document.getElementById(id)?.click();readSize();};return [b,id];});
  size.append(steps[0][0],value,steps[1][0]);

  const zoomRatio=()=>{
    const sel=document.getElementById('zoom');if(!sel||sel.options.length<2)return 0.5;
    const idx=Math.max(0,sel.selectedIndex);return idx/Math.max(1,sel.options.length-1);
  };
  makeVSlider({
    id:'vsliderSize',iconText:'Aa',label:L.size,
    describe:()=>value.textContent,
    getRatio:zoomRatio,
    setRatio:r=>{
      const sel=document.getElementById('zoom');if(!sel||sel.options.length<2)return;
      const idx=Math.max(0,Math.min(sel.options.length-1,Math.round(r*(sel.options.length-1))));
      if(sel.selectedIndex!==idx){sel.selectedIndex=idx;sel.dispatchEvent(new Event('change'));readSize();}
    },
    stepBy:d=>{document.getElementById(d>0?'larger':'smaller')?.click();readSize();},
  });
  const mRows=catalog.margin,sRows=catalog.spacing;
  makeVSlider({
    id:'vsliderMargin',iconName:'notes',label:L.margin,disabled:!reflowable,
    describe:()=>pick('margin',values.margin).label,
    getRatio:()=>Math.max(0,mRows.findIndex(r=>r.id===values.margin))/Math.max(1,mRows.length-1),
    setRatio:r=>{if(reflowable)change('margin',mRows[Math.round(r*(mRows.length-1))].id);},
    stepBy:d=>{if(reflowable){const i=Math.max(0,Math.min(mRows.length-1,mRows.findIndex(r=>r.id===values.margin)+d));change('margin',mRows[i].id);}},
  });
  makeVSlider({
    id:'vsliderSpacing',iconName:'toc',label:L.spacing,disabled:!reflowable,
    describe:()=>pick('spacing',values.spacing).label,
    getRatio:()=>Math.max(0,sRows.findIndex(r=>r.id===values.spacing))/Math.max(1,sRows.length-1),
    setRatio:r=>{if(reflowable)change('spacing',sRows[Math.round(r*(sRows.length-1))].id);},
    stepBy:d=>{if(reflowable){const i=Math.max(0,Math.min(sRows.length-1,sRows.findIndex(r=>r.id===values.spacing)+d));change('spacing',sRows[i].id);}},
  });
  makeVSlider({
    id:'vsliderBrightness',iconName:'brightness',label:L.brightness||'Яркость',
    describe:()=>Math.round(brightness*100)+'%',
    getRatio:()=>(brightness-brightCfg.min)/Math.max(0.05,brightCfg.max-brightCfg.min),
    setRatio:r=>applyBrightness(brightCfg.min+r*(brightCfg.max-brightCfg.min)),
    stepBy:d=>applyBrightness(brightness+d*brightCfg.step),
  });

  const tapLockBox=make('input');tapLockBox.id='tapZonesLock';tapLockBox.type='checkbox';
  tapLockBox.onchange=()=>{
    try{localStorage.setItem(TAP_LOCK_KEY,tapLockBox.checked?'1':'0');}catch{}
    root.dataset.tapZonesLocked=tapLockBox.checked?'true':'false';
  };
  const tapLockRow=make('label',null,'reader-check');tapLockRow.append(tapLockBox,make('span',L.tap_zones_lock||'Отключить поля и кнопки навигации'));
  const bookOverrideBox=make('input');bookOverrideBox.id='bookOverrideToggle';bookOverrideBox.type='checkbox';
  bookOverrideBox.onchange=()=>{root.dataset.readerBookOverride=bookOverrideBox.checked?'true':'false';};
  const bookOverrideRow=make('label',null,'reader-check');bookOverrideRow.append(bookOverrideBox,make('span','Только для этой книги'));
  const resetToGlobalBtn=make('button','Сбросить к общим настройкам','secondary');resetToGlobalBtn.id='resetToGlobalBookBtn';resetToGlobalBtn.type='button';
  resetToGlobalBtn.onclick=()=>{
    bookOverrideBox.checked=false;root.dataset.readerBookOverride='false';
    bookOverrides={};writeBookOverrides(bookOverrides);
    values={...defaults,...overrides};paint();sync();announce(true);
    window.dispatchEvent(new CustomEvent(bridge.events.appearance,{detail:{resetBookOverrides:true}}));
  };
  const hyphens=make('input');hyphens.type='checkbox';hyphens.onchange=()=>change('hyphens',hyphens.checked);
  const hyphenRow=make('label',null,'reader-check');hyphenRow.append(hyphens,make('span',L.hyphens));
  const anchorBox=make('input');anchorBox.type='checkbox';anchorBox.onchange=()=>change('anchors',anchorBox.checked);
  const anchorRow=make('label',null,'reader-check');anchorRow.append(anchorBox,make('span',anchors?.labels.toggle));
  const reset=make('button',L.reset,'quiet');reset.type='button';
  reset.onclick=()=>{overrides={};values={...defaults};applyBrightness(brightCfg.default);try{localStorage.removeItem(TAP_LOCK_KEY);}catch{}root.dataset.tapZonesLocked='false';paint();sync();announce(true);save();};
  // The sheet format stays owned by the shared paper control: this row only presses it.
  const paperSelect=document.getElementById('paperFormat'),sheet=make('div',null,'reader-choices'),syncSheet=()=>{for(const b of sheet.children)b.setAttribute('aria-pressed',String(b.dataset.value===paperSelect?.value));};
  for(const row of reader.paper.formats.filter(p=>reflowable||!p.ratio)){const b=make('button',row.label);b.type='button';b.dataset.value=row.id;b.onclick=()=>{paperSelect.value=row.id;paperSelect.dispatchEvent(new Event('change'));syncSheet();};sheet.append(b);}

  // Quick action tiles (Смена страниц / Вид и поиск)
  const modeTile=make('button',L.page_turn||'Смена страниц');modeTile.type='button';modeTile.className='reader-quick-tile';
  modeTile.onclick=()=>{
    const sel=document.getElementById('readingMode');if(!sel||sel.options.length<2)return;
    sel.selectedIndex=(sel.selectedIndex+1)%sel.options.length;sel.dispatchEvent(new Event('change'));
    modeTile.textContent=`${L.page_turn||'Смена страниц'}: ${sel.selectedOptions[0]?.textContent||''}`;
  };
  const moreTile=make('button',reader.labels.options||'Ещё');moreTile.type='button';moreTile.className='reader-quick-tile';
  moreTile.onclick=()=>{dialog.close();document.getElementById('readerOptions')?.showModal();};
  const quickTiles=make('div',null,'reader-quick-tiles');quickTiles.append(modeTile,moreTile);
  const biAddon=reflowable?reader.addons?.find(a=>a.id==='bilingual'&&a.enabled):null;
  let biTile=null;
  if(biAddon){
    biTile=make('button',biAddon.labels?.title||biAddon.labels?.toggle||'Перевод');
    biTile.type='button';biTile.id='appearanceBilingualTile';biTile.className='reader-quick-tile';
    biTile.onclick=()=>{dialog.close();document.getElementById('bilingualToggle')?.click();};
    quickTiles.append(biTile);
  }

  body.append(status,vSliders,choices('theme',L.theme,swatch));
  if(reflowable)body.append(choices('font',L.font,(b,row)=>{if(!row.face)b.style.fontFamily=row.stack;}));
  body.append(quickTiles,section(L.sheet,sheet));
  const more=make('details',null,'reader-more-settings');
  const moreSummary=make('summary',reflowable?(L.more_settings||'Точная типографика и навигация'):(L.more_settings_fixed||'Дополнительные настройки'),'reader-more-summary');
  const moreBody=make('div',null,'reader-more-body');
  moreBody.append(section(L.size,size),tapLockRow);
  if(reflowable){
    moreBody.append(bookOverrideRow,resetToGlobalBtn);
    if(custom)moreBody.append(custom.panel({select:id=>change('font',id??defaults.font),current:()=>values.font,refresh(){groups.find(g=>g.key==='font').fill();sync();}}));
    moreBody.append(choices('spacing',L.spacing),choices('margin',L.margin),choices('align',L.align),hyphenRow);
    if(anchors)moreBody.append(anchorRow,make('p',anchors.labels.hint,'reader-setting-hint'));
  }else body.append(make('p',L.fixed_hint,'reader-setting-hint'));
  more.append(moreSummary,moreBody);
  body.append(more,reset);document.body.append(dialog);

  const open=icon('type',L.open);open.id='appearanceToggle';open.setAttribute('aria-haspopup','dialog');open.setAttribute('aria-controls','readerAppearance');
  open.dataset.tabLabel=L.open;
  open.onclick=()=>{sync();readSize();syncSheet();const sel=document.getElementById('readingMode');if(sel?.selectedOptions?.[0])modeTile.textContent=`${L.page_turn||'Смена страниц'}: ${sel.selectedOptions[0].textContent}`;dialog.showModal();};
  document.querySelector('.reader-controls-gap')?.after(open);
  sync();
}

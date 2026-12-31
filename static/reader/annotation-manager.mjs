// One annotation editor/list for a book and the whole library, used by both UI hosts.
export function createAnnotationManager({document,request,labels:L,options,bookId=null,onChange=()=>{},openBook,getConfig}){
  const el=(tag,text,cls)=>{const n=document.createElement(tag);if(text)n.textContent=text;if(cls)n.className=cls;return n;};
  const {dialog,heading:title,content:body}=document.defaultView.BookBridge.dialog({title:L.notes,className:'annotation-dialog reader-dialog'});
  const status=el('p',null,'state'),search=el('input'),filter=el('select'),list=el('div');
  status.setAttribute('role','status');search.type='search';search.placeholder=L.search_notes;search.setAttribute('aria-label',L.search_notes);filter.setAttribute('aria-label',L.book_filter);
  const VIEW_KEY='bookbridge.quotes-view';
  let quoteView='cards';
  try{const saved=localStorage.getItem(VIEW_KEY);if(saved==='cards'||saved==='list'||saved==='compact')quoteView=saved;}catch{}
  const viewSwitch=el('div',null,'segmented');viewSwitch.setAttribute('role','group');viewSwitch.setAttribute('aria-label','Вид цитат');
  const viewBtns=[];
  for(const [id,label] of [['cards','Карточки'],['list','Список'],['compact','Компакт']]){
    const vb=el('button',label);vb.type='button';vb.dataset.quoteView=id;vb.setAttribute('aria-pressed',String(quoteView===id));
    vb.onclick=()=>{quoteView=id;try{localStorage.setItem(VIEW_KEY,id);}catch{}for(const x of viewBtns)x.setAttribute('aria-pressed',String(x.dataset.quoteView===id));filtered(false);};
    viewBtns.push(vb);viewSwitch.append(vb);
  }
  body.append(status,viewSwitch,search,filter,list);document.body.append(dialog);
  let marks=[],generation=0,busy=false,removed=null;
  function button(label,action,icon){const b=el('button',icon?null:label);b.type='button';b.disabled=busy;b.onclick=action;if(icon)document.defaultView.BookBridge.icon(b,icon,label);return b;}
  const tools=el('div',null,'annotation-actions'),undo=button(L.undo,()=>mutate('/api/reader/annotations/restore',removed,()=>{removed=null;syncTools();}),'undo'),download=el('a',null,'quiet');
  document.defaultView.BookBridge.icon(download,'download',L.export);download.download='';download.title=L.export_help;download.onclick=e=>{if(busy)e.preventDefault();};tools.append(undo,download);body.insertBefore(tools,viewSwitch);
  function syncTools(){undo.hidden=!removed;undo.disabled=busy;download.setAttribute('aria-disabled',String(busy));download.href='/api/reader/annotations/export'+(bookId||filter.value?'?id='+encodeURIComponent(bookId||filter.value):'');}
  syncTools();
  const PAGE_SIZE=100;
  let visibleLimit=PAGE_SIZE;
  function filtered(resetPage=true){
    if(resetPage)visibleLimit=PAGE_SIZE;
    syncTools();list.replaceChildren();list.dataset.quoteView=quoteView;const term=search.value.toLocaleLowerCase();
    const matched=[];
    for(const m of marks){
      if(filter.value&&m.book_id!==filter.value)continue;
      if(term&&!`${m.anchor.quote} ${m.note} ${m.book_title||''}`.toLocaleLowerCase().includes(term))continue;
      matched.push(m);
    }
    if(marks.length>PAGE_SIZE){
      status.textContent=matched.length===marks.length?`Цитат: ${matched.length}`:`Найдено: ${matched.length} из ${marks.length}`;
    }else if(status.textContent.startsWith('Цитат:')||status.textContent.startsWith('Найдено:')){
      status.textContent='';
    }
    const slice=matched.slice(0,visibleLimit);
    list.style.display=quoteView==='compact'?'grid':'';
    list.style.gridTemplateColumns=quoteView==='compact'?'repeat(auto-fill, minmax(11rem, 1fr))':'';
    list.style.gap=quoteView==='compact'?'8px':quoteView==='list'?'4px':'';
    for(const m of slice){
      const row=el('article',null,'annotation-card'),q=el('blockquote',m.anchor.quote),note=el('p',m.note),name=el('small',m.book_title||'');
      const c=options.colors.find(c=>c.id===m.color);row.style.borderInlineStartColor=c?.value||'';
      if(quoteView==='compact'){row.style.padding='8px 10px';q.style.fontSize='0.82rem';q.style.display='-webkit-box';q.style.webkitLineClamp='3';q.style.webkitBoxOrient='vertical';q.style.overflow='hidden';}
      else if(quoteView==='list'){row.style.padding='8px 12px';row.style.margin='0';}
      row.append(name,q);
      if(quoteView!=='compact'||m.note)row.append(note);
      row.append(button(L.edit,()=>edit(m)));
      if(openBook&&m.book_id&&!String(m.book_id).startsWith('ext:'))row.append(button(L.open_book,async()=>{try{await openBook({id:m.book_id});dialog.close();}catch(e){status.textContent=e.message;}}));
      list.append(row);
    }
    if(matched.length>visibleLimit){
      const rem=matched.length-visibleLimit;
      const more=button(`Показать ещё (${Math.min(PAGE_SIZE,rem)} из ${rem})`,()=>{visibleLimit+=PAGE_SIZE;filtered(false);});
      more.className='quiet';
      list.append(more);
    }
    if(!matched.length)list.append(el('p',L.empty,'state'));
  }
  async function load(){
    const seq=++generation;dialog.dataset.mode='list';status.textContent=document.defaultView.BookBridge.message('loading');
    try{
      const data=await request('/api/reader/annotations'+(bookId?'?id='+encodeURIComponent(bookId):''));
      if(seq!==generation)return;
      marks=data.marks;const previous=filter.value;filter.replaceChildren();
      const all=el('option',document.defaultView.BookBridge.message('all_books'));all.value='';filter.append(all);
      for(const [id,title] of new Map(marks.map(m=>[m.book_id,m.book_title||m.book_id]))){const o=el('option',title);o.value=id;filter.append(o);}
      filter.value=previous;filter.hidden=!!bookId;search.hidden=false;status.textContent='';filtered();
    }catch(e){if(seq===generation)status.textContent=e.message;}
  }
  async function mutate(path,payload,after){
    if(busy)return;const seq=++generation;busy=true;for(const b of list.querySelectorAll('button'))b.disabled=true;status.textContent=L.saving;syncTools();
    try{const data=await request(path,payload);if(after)after();await onChange(data);if(seq===generation)await load();}
    catch(e){if(seq===generation)status.textContent=e.message;}
    finally{busy=false;syncTools();for(const b of list.querySelectorAll('button'))b.disabled=false;if(status.textContent===L.saving)status.textContent='';}
  }
  function edit(mark){
    ++generation;dialog.dataset.mode='edit';search.hidden=filter.hidden=true;status.textContent='';
    const quote=el('blockquote',mark.anchor.quote),note=el('textarea'),palette=el('div',null,'annotation-colors'),actions=el('div',null,'annotation-actions');
    note.value=mark.note||'';note.rows=3;note.maxLength=options.note_max_chars;note.setAttribute('aria-label',L.note);palette.setAttribute('role','group');palette.setAttribute('aria-label',L.color);
    let color=mark.color||options.colors[0].id;
    for(const c of options.colors){const b=button('',()=>{color=c.id;for(const n of palette.children)n.setAttribute('aria-pressed',String(n===b));});b.className='annotation-color';b.style.setProperty('--annotation-color',c.value);b.setAttribute('aria-label',c.label);b.setAttribute('aria-pressed',String(c.id===color));palette.append(b);}
    actions.append(button(L.back,()=>void load(),'toc'));
    if(mark.id){const remove=button(L.remove,()=>mutate('/api/reader/annotations/remove',{id:mark.book_id||bookId,mark_id:mark.id},()=>{removed={id:mark.book_id||bookId,mark_id:mark.id};syncTools();}),'trash');remove.classList.add('destructive');actions.append(remove);}
    const save=button(document.defaultView.BookBridge.message('save'),()=>mutate('/api/reader/annotations',{id:mark.book_id||bookId,mark_id:mark.id,anchor:mark.anchor,color,note:note.value}));save.className='primary';actions.append(save);
    list.replaceChildren(quote,palette,note,actions);
  }
  search.oninput=filter.onchange=filtered;
  return {async open(mark){if(getConfig){const cfg=getConfig();L=cfg.labels;options=cfg.options;undo.setAttribute('aria-label',L.undo);undo.title=L.undo;document.defaultView.BookBridge.icon(download,'download',L.export);download.title=L.export_help;title.textContent=L.notes;search.placeholder=L.search_notes;}if(!dialog.open)dialog.showModal();if(mark)edit(mark);else await load();},close(){dialog.close();},destroy(){++generation;dialog.remove();}};
}

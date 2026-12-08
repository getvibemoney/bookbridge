// Footnote popover for reflowable books: in-text note links open in a
// bottom drawer instead of navigating away from the reading place. The
// whole-book footnote list lives in the contents drawer (server index).
let installed = false;

export async function install({ addon, kind, id }) {
  if (kind !== 'source' || !addon?.enabled) return;
  const L = addon.labels || {};
  for (const k of ['title', 'toggle', 'error']) {
    if (typeof L[k] !== 'string' || !L[k]) throw Error(`Missing label: ${k}`);
  }
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(id || '')) throw Error('Invalid book id');
  if (installed) return;
  installed = true;

  const bridge = window.BookBridge;
  const popKey = `bookbridge.footnote-popover:${id}`;
  let popover = true;
  try { popover = localStorage.getItem(popKey) !== 'off'; } catch { /* private mode: keep default */ }

  const { dialog, content } = bridge.dialog({ title: L.title, className: 'reader-dialog reader-footnote', id: 'readerFootnote' });
  document.body.append(dialog);
  let knownMap = new Map();
  const indexReady = fetch(`/api/reader/footnotes?id=${encodeURIComponent(id)}&kind=${kind}`, { credentials: 'same-origin' })
    .then(r => r.ok ? r.json() : { footnotes: [] })
    .then(d => { knownMap = new Map((d.footnotes || []).map(n => [n.id, n.text])); return knownMap; })
    .catch(() => knownMap);

  window.addEventListener(bridge.events.contentReady, e => {
    const doc = e.detail?.root?.ownerDocument;
    if (!doc) return;
    doc.addEventListener('click', ev => {
      if (!popover) return;
      const a = ev.target.closest?.('a[href^="#"]');
      if (!a) return;
      let frag = '';
      try { frag = decodeURIComponent(a.getAttribute('href').slice(1)); } catch { return; }
      if (!frag) return;
      const target = doc.getElementById(frag);
      const types = (target?.getAttribute('epub:type') || '').split(/\s+/);
      const refTypes = (a.getAttribute('epub:type') || '').split(/\s+/);
      const known = knownMap.get(frag);
      const isFootnote = types.includes('footnote') || types.includes('endnote') || refTypes.includes('noteref') || Boolean(known);
      if (!isFootnote) return;
      ev.preventDefault();
      ev.stopPropagation();
      const text = (target?.textContent || known || '').trim();
      if (text) {
        content.textContent = text;
        if (!dialog.open) dialog.showModal();
      } else {
        indexReady.then(map => {
          const resolved = (doc.getElementById(frag)?.textContent || map.get(frag) || '').trim();
          if (!resolved) return;
          content.textContent = resolved;
          if (!dialog.open) dialog.showModal();
        });
      }
    }, true);
  });

  const box = document.createElement('input');
  box.type = 'checkbox';
  box.checked = popover;
  const row = document.createElement('label');
  row.className = 'reader-check';
  const cap = document.createElement('span');
  cap.textContent = L.toggle;
  row.append(cap, box);
  box.onchange = () => {
    popover = box.checked;
    try { localStorage.setItem(popKey, popover ? 'on' : 'off'); } catch { /* ignore */ }
  };
  document.querySelector('#readerOptions .dialog-content')?.append(row);
}

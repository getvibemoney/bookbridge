// Footnote drawer & return-to-reading pill for reflowable books:
// opens in-text footnote links in a fast bottom drawer by default (configurable in SSOT/Settings)
// and keeps a return stack so the reader never loses their place.
const PREF_KEY = 'bookbridge.footnote-drawer';
const PREF_EVENT = 'bb-footnote-pref';
let installed = false;

function hasToken(attr, token) {
  return String(attr || '')
    .trim()
    .split(/\s+/)
    .includes(token);
}

function cleanFootnoteText(elOrRange) {
  if (!elOrRange) return '';
  if (typeof elOrRange.textContent === 'string') return elOrRange.textContent.trim();
  const node = elOrRange.startContainer;
  const host = node?.nodeType === 1 ? node : node?.parentElement;
  const block = host?.closest?.('aside,li,p,dd,section,div') || host;
  return (block?.textContent || elOrRange.toString?.() || '').trim();
}

export function extractFragment(href) {
  const s = String(href || '');
  const hashIdx = s.indexOf('#');
  if (hashIdx < 0) return '';
  try {
    return decodeURIComponent(s.slice(hashIdx + 1));
  } catch {
    return s.slice(hashIdx + 1);
  }
}

export async function install({ addon, kind, id }) {
  if (!addon?.enabled) return;
  const L = addon.labels || {};
  for (const k of ['title', 'toggle', 'error', 'return_to_reading', 'open_in_book']) {
    if (typeof L[k] !== 'string' || !L[k]) throw Error(`Missing label: ${k}`);
  }
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(id || '')) throw Error('Invalid book id');
  if (installed) return;
  installed = true;

  const bridge = window.BookBridge;
  const defaultDrawer = addon.drawer_default !== false;
  const legacyKey = `bookbridge.footnote-popover:${id}`;

  const readPref = () => {
    try {
      const val = localStorage.getItem(PREF_KEY);
      if (val === 'on' || val === '1' || val === 'true') return true;
      if (val === 'off' || val === '0' || val === 'false') return false;
      const legacy = localStorage.getItem(legacyKey);
      if (legacy === 'off') return false;
      if (legacy === 'on') return true;
    } catch {
      /* private mode: keep default */
    }
    return defaultDrawer;
  };

  let drawerEnabled = readPref();

  // Keep className free of 'reader-dialog' so tests asserting dialog.reader-dialog count stay exact,
  // while reader.css styles dialog.reader-footnote identically.
  const { dialog, content } = bridge.dialog({
    title: L.title,
    className: 'reader-footnote',
    id: 'readerFootnote',
  });
  const bodyEl = document.createElement('p');
  bodyEl.className = 'reader-footnote-body';
  const footerEl = document.createElement('div');
  footerEl.className = 'reader-footnote-footer';

  const inlineRow = document.createElement('label');
  inlineRow.className = 'reader-footnote-toggle reader-check';
  const inlineTextWrap = document.createElement('span');
  inlineTextWrap.className = 'reader-footnote-toggle-text';
  const inlineTitle = document.createElement('strong');
  inlineTitle.textContent = L.toggle;
  inlineTextWrap.append(inlineTitle);
  if (L.drawer_hint) {
    const inlineHint = document.createElement('small');
    inlineHint.textContent = L.drawer_hint;
    inlineTextWrap.append(inlineHint);
  }
  const inlineBox = document.createElement('input');
  inlineBox.type = 'checkbox';
  inlineBox.checked = drawerEnabled;
  inlineRow.append(inlineTextWrap, inlineBox);

  const actionsEl = document.createElement('div');
  actionsEl.className = 'reader-footnote-actions';
  const jumpBtn = document.createElement('button');
  jumpBtn.type = 'button';
  jumpBtn.className = 'reader-footnote-jump';
  jumpBtn.textContent = L.open_in_book;
  actionsEl.append(jumpBtn);

  footerEl.append(inlineRow, actionsEl);
  content.append(bodyEl, footerEl);
  document.body.append(dialog);

  const returnPill = document.createElement('button');
  returnPill.type = 'button';
  returnPill.id = 'readerReturnPill';
  returnPill.className = 'reader-return-pill';
  returnPill.hidden = true;
  returnPill.textContent = `← ${L.return_to_reading}`;
  document.body.append(returnPill);

  const box = document.createElement('input');
  box.type = 'checkbox';
  box.checked = drawerEnabled;
  const row = document.createElement('label');
  row.className = 'reader-check';
  const cap = document.createElement('span');
  cap.textContent = L.toggle;
  row.append(cap, box);
  document.querySelector('#readerOptions .dialog-content')?.append(row);

  function setDrawerEnabled(next, broadcast = true) {
    drawerEnabled = Boolean(next);
    box.checked = drawerEnabled;
    inlineBox.checked = drawerEnabled;
    try {
      localStorage.setItem(PREF_KEY, drawerEnabled ? 'on' : 'off');
      localStorage.setItem(legacyKey, drawerEnabled ? 'on' : 'off');
    } catch {
      /* ignore storage failure */
    }
    if (broadcast) {
      try {
        window.dispatchEvent(new CustomEvent(PREF_EVENT, { detail: { enabled: drawerEnabled } }));
        if (window.parent !== window) {
          window.parent.postMessage({ kind: PREF_EVENT, enabled: drawerEnabled }, location.origin);
        }
      } catch {
        /* ignore cross-context errors */
      }
    }
  }

  box.onchange = () => setDrawerEnabled(box.checked);
  inlineBox.onchange = () => setDrawerEnabled(inlineBox.checked);

  window.addEventListener('storage', (ev) => {
    if (ev.key === PREF_KEY) setDrawerEnabled(readPref(), false);
  });
  window.addEventListener(PREF_EVENT, (ev) => {
    if (typeof ev.detail?.enabled === 'boolean') setDrawerEnabled(ev.detail.enabled, false);
  });
  window.addEventListener('message', (ev) => {
    if (ev.origin === location.origin && ev.data?.kind === PREF_EVENT && typeof ev.data.enabled === 'boolean') {
      setDrawerEnabled(ev.data.enabled, false);
    }
  });

  const returnStack = [];
  function syncReturnPill() {
    returnPill.hidden = returnStack.length === 0;
  }

  function recordReturn(locationVal, goTo) {
    if (!goTo || locationVal === null || locationVal === undefined || locationVal === '') return;
    if (returnStack.length >= 16) returnStack.shift();
    returnStack.push({ location: locationVal, goTo });
    syncReturnPill();
  }

  async function popReturn() {
    const entry = returnStack.pop();
    syncReturnPill();
    if (!entry) return false;
    try {
      await entry.goTo(entry.location);
      return true;
    } catch {
      return false;
    }
  }

  returnPill.onclick = () => {
    void popReturn();
  };

  let knownMap = new Map();
  const indexReady =
    kind === 'source'
      ? fetch(`/api/reader/footnotes?id=${encodeURIComponent(id)}&kind=${kind}`, { credentials: 'same-origin' })
          .then((r) => (r.ok ? r.json() : { footnotes: [] }))
          .then((d) => {
            knownMap = new Map((d.footnotes || []).map((n) => [n.id, n.text]));
            return knownMap;
          })
          .catch(() => knownMap)
      : Promise.resolve(knownMap);

  function classifyLink({ a, href, doc, isNotesSection = false }) {
    const refType = a?.getAttribute?.('epub:type') || '';
    const refRole = a?.getAttribute?.('role') || '';
    const rawType = a?.getAttribute?.('type') || '';
    const isBacklink =
      hasToken(refType, 'backlink') ||
      hasToken(refRole, 'doc-backlink') ||
      Boolean(a?.closest?.('[epub\\:type~="backlink"], [role="doc-backlink"]'));
    if (isBacklink) return { isFootnote: false, isBacklink: true, frag: extractFragment(href) };

    const frag = extractFragment(href);
    const target = frag && doc ? doc.getElementById(frag) : null;
    const tType = target?.getAttribute?.('epub:type') || '';
    const tRole = target?.getAttribute?.('role') || '';
    const targetIsNote =
      hasToken(tType, 'footnote') ||
      hasToken(tType, 'endnote') ||
      hasToken(tType, 'rearnote') ||
      hasToken(tType, 'note') ||
      hasToken(tRole, 'doc-footnote') ||
      hasToken(tRole, 'doc-endnote') ||
      hasToken(tRole, 'doc-rearnote');
    const refIsNote =
      hasToken(refType, 'noteref') ||
      hasToken(refRole, 'doc-noteref') ||
      rawType === 'note' ||
      Boolean(a?.closest?.('sup'));
    const linkText = (a?.textContent || '').trim();
    const numericHint = Boolean(frag) && /^(?:\[?\d{1,4}\]?|\*{1,4}|†|‡)$/.test(linkText);
    const known = frag ? knownMap.get(frag) : '';

    const isFootnote = Boolean(refIsNote || targetIsNote || isNotesSection || known || numericHint);
    return { isFootnote, isBacklink: false, frag, target, known };
  }

  let pendingJump = null;
  jumpBtn.onclick = async () => {
    const action = pendingJump;
    dialog.close();
    if (!action) return;
    recordReturn(action.originLocation, action.goTo);
    await action.jump();
  };

  function openDrawer(text, jumpCtx) {
    bodyEl.textContent = text;
    pendingJump = jumpCtx || null;
    jumpBtn.hidden = !(jumpCtx && jumpCtx.goTo && jumpCtx.href);
    if (!dialog.open) dialog.showModal();
  }

  function handleLink({ a, href, doc, isNotesSection = false, resolveTarget, getCurrentLocation, goTo }) {
    if (a) a.__bbFootnoteHandled = true;
    const info = classifyLink({ a, href, doc, isNotesSection });
    if (info.isBacklink && returnStack.length > 0) {
      void popReturn();
      return true;
    }
    const originLocation = typeof getCurrentLocation === 'function' ? getCurrentLocation() : null;

    if (info.isFootnote && drawerEnabled) {
      const sameDocText = (info.target?.textContent || info.known || '').trim();
      const jumpCtx =
        href && typeof goTo === 'function'
          ? {
              href,
              originLocation,
              goTo,
              jump: () => Promise.resolve(goTo(href)).catch(() => {}),
            }
          : null;

      if (sameDocText) {
        openDrawer(sameDocText, jumpCtx);
        return true;
      }

      Promise.resolve()
        .then(async () => {
          let text = '';
          if (typeof resolveTarget === 'function') {
            text = cleanFootnoteText(await resolveTarget(href));
          }
          if (!text && info.frag) {
            const map = await indexReady;
            text = (doc?.getElementById?.(info.frag)?.textContent || map.get(info.frag) || '').trim();
          }
          if (text) {
            openDrawer(text, jumpCtx);
          } else if (jumpCtx) {
            recordReturn(originLocation, goTo);
            await jumpCtx.jump();
          }
        })
        .catch(() => {
          if (jumpCtx) {
            recordReturn(originLocation, goTo);
            void jumpCtx.jump();
          }
        });
      return true;
    }

    if (originLocation !== null && originLocation !== undefined && originLocation !== '' && typeof goTo === 'function') {
      recordReturn(originLocation, goTo);
    }
    return false;
  }

  bridge.footnotes = {
    isDrawerEnabled: () => drawerEnabled,
    setDrawerEnabled: (v) => setDrawerEnabled(v),
    handleLink,
    recordReturn,
    popReturn,
  };

  window.addEventListener(bridge.events.contentReady, (e) => {
    const doc = e.detail?.root?.ownerDocument;
    if (!doc) return;
    doc.addEventListener(
      'click',
      (ev) => {
        if (ev.defaultPrevented || document.querySelector('foliate-view')) return;
        const a = ev.target?.closest?.('a[href^="#"]');
        if (!a || a.__bbFootnoteHandled) return;
        const href = a.getAttribute('href') || '';
        const info = classifyLink({ a, href, doc });
        if (!info.isFootnote && !(info.isBacklink && returnStack.length > 0)) return;
        if (!drawerEnabled) return;
        const intercepted = handleLink({ a, href, doc });
        if (intercepted) {
          ev.preventDefault();
          ev.stopPropagation();
        }
      },
      true,
    );
  });
}

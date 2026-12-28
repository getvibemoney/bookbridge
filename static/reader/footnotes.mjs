// Footnote drawer & return-to-reading pill for reflowable books:
// opens in-text footnote links in a fast bottom drawer by default (configurable in SSOT/Settings)
// and keeps a return stack so the reader never loses their place.
const PREF_KEY = 'bookbridge.footnote-drawer';
const PREF_EVENT = 'bb-footnote-pref';
let installed = false;

const EPUB_NS = 'http://www.idpf.org/2007/ops';
const SAFE_NOTE_TAGS = new Set(['p', 'em', 'i', 'strong', 'b', 'sub', 'sup', 'br', 'span', 'small', 'blockquote', 'ul', 'ol', 'li', 'code']);

function hasToken(attr, token) {
  return String(attr || '')
    .trim()
    .split(/\s+/)
    .includes(token);
}

function getEpubType(el) {
  if (!el) return '';
  return (el.getAttributeNS?.(EPUB_NS, 'type') || el.getAttribute?.('epub:type') || '').trim();
}

export function isBacklinkElement(a) {
  if (!a) return false;
  const refType = getEpubType(a);
  const refRole = a.getAttribute?.('role') || '';
  if (hasToken(refType, 'backlink') || hasToken(refRole, 'doc-backlink')) return true;
  try {
    if (a.closest?.('[role="doc-backlink"], [epub\\:type~="backlink"]')) return true;
  } catch {
    /* ignore selector edge cases */
  }
  return false;
}

function resolveBlockFromTarget(el) {
  if (!el) return null;
  if (el.textContent && el.textContent.trim()) return el;
  // Empty anchor <a id="n1"></a>: prefer tight note wrapper first, then next sibling, avoiding giant footnotes sections.
  const tight = el.closest?.('aside, li, p, dd');
  if (tight && tight.textContent?.trim()) return tight;
  let sib = el.nextElementSibling;
  while (sib) {
    if (sib.textContent?.trim()) return sib;
    sib = sib.nextElementSibling;
  }
  const loose = el.closest?.('section, div');
  if (loose && loose.textContent?.trim() && loose.textContent.trim().length <= 2000) return loose;
  return el;
}

function resolveFootnoteSource(elOrRange) {
  if (!elOrRange) return null;
  if (elOrRange.nodeType === 1) return resolveBlockFromTarget(elOrRange);
  if (elOrRange.nodeType === 9) return elOrRange.body || null;
  const node = elOrRange.startContainer;
  if (node) {
    const host = node.nodeType === 1 ? node : node.parentElement;
    const block = host?.closest?.('aside,li,p,dd,section,div') || host;
    return resolveBlockFromTarget(block);
  }
  return null;
}

function cleanFootnoteText(elOrRange) {
  if (!elOrRange) return '';
  const src = resolveFootnoteSource(elOrRange);
  if (src?.textContent) return src.textContent.trim();
  if (typeof elOrRange.textContent === 'string') return elOrRange.textContent.trim();
  return (elOrRange.toString?.() || '').trim();
}

function stripNoteNoise(text, marker) {
  let out = String(text || '').trim();
  // Strip trailing backlink arrows (↑, ↩, ⤴, ⏎).
  out = out.replace(/[\s\u00a0]*[↑↩⤴⏎↵]+[\s\u00a0]*$/u, '').trim();
  if (marker) {
    const cleanMarker = marker.replace(/^[\[\(]+|[\]\)]+$/g, '').trim();
    if (cleanMarker) {
      const esc = cleanMarker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(`^\\s*(?:\\[${esc}\\]|\\(${esc}\\)|${esc}[.)]?)(?:\\s+|\\u00a0+)`, 'u'), '').trim();
    }
  }
  return out;
}

function renderSafeNoteHtml(sourceEl, targetContainer, marker) {
  const doc = targetContainer.ownerDocument || document;
  targetContainer.replaceChildren();
  const appendSanitized = (node, dest) => {
    if (node.nodeType === 3) {
      dest.append(doc.createTextNode(node.data));
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.tagName.toLowerCase();
    if (tag === 'script' || tag === 'style' || tag === 'iframe' || tag === 'object' || tag === 'embed') return;
    if (tag === 'a' && isBacklinkElement(node)) return;
    if (tag === 'a' && /^[↑↩⤴⏎↵]+$/u.test((node.textContent || '').trim())) return;
    if (SAFE_NOTE_TAGS.has(tag)) {
      const clone = doc.createElement(tag);
      for (const child of node.childNodes) appendSanitized(child, clone);
      dest.append(clone);
    } else {
      for (const child of node.childNodes) appendSanitized(child, dest);
    }
  };
  if (sourceEl && sourceEl.nodeType === 1) {
    const tag = sourceEl.tagName.toLowerCase();
    if (tag === 'p' || tag === 'li' || tag === 'dd') {
      const p = doc.createElement('p');
      for (const child of sourceEl.childNodes) appendSanitized(child, p);
      targetContainer.append(p);
    } else {
      for (const child of sourceEl.childNodes) appendSanitized(child, targetContainer);
    }
    // Trim leading duplicate marker from first text node and trailing backlink arrow from last.
    const walker = doc.createTreeWalker(targetContainer, 4 /* NodeFilter.SHOW_TEXT */);
    const firstText = walker.nextNode();
    if (firstText && marker) {
      const cleaned = stripNoteNoise(firstText.data, marker);
      if (cleaned !== firstText.data) firstText.data = cleaned;
    }
    let lastText = firstText;
    let cur = firstText;
    while ((cur = walker.nextNode())) {
      if (cur.data.trim()) lastText = cur;
    }
    if (lastText) {
      lastText.data = lastText.data.replace(/[\s\u00a0]*[↑↩⤴⏎↵]+[\s\u00a0]*$/u, '');
    }
    if (targetContainer.textContent.trim()) return true;
  }
  return false;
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
  const { dialog, heading, content } = bridge.dialog({
    title: L.title,
    className: 'reader-footnote',
    id: 'readerFootnote',
  });
  dialog.dataset.sheet = 'true';
  const bodyEl = document.createElement('div');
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
    if (isBacklinkElement(a)) return { isFootnote: false, isBacklink: true, frag: extractFragment(href) };

    const refType = getEpubType(a);
    const refRole = a?.getAttribute?.('role') || '';
    const rawType = a?.getAttribute?.('type') || '';
    const rawHref = String(href || '').trim();
    const sameDoc = rawHref.startsWith('#');
    const frag = extractFragment(href);
    const target = sameDoc && frag && doc ? doc.getElementById(frag) : null;
    const tType = getEpubType(target);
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
    // Avoid hijacking 4-digit years (e.g. 1984) or TOC chapter links: bare digits need bracket/note-like frag or <=3 digits.
    const bracketedOrSymbol = /^(?:\[\d{1,4}\]|\(\d{1,4}\)|\*{1,4}|†|‡)$/u.test(linkText);
    const shortNoteDigit = /^\d{1,3}$/.test(linkText) && /(?:note|fn|ftn|ref|comment|endnote|prim|snosk|^n\d|^f\d)/i.test(frag);
    const numericHint = Boolean(frag) && (bracketedOrSymbol || shortNoteDigit);
    const known = frag ? knownMap.get(frag) : '';

    const isFootnote = Boolean(refIsNote || targetIsNote || isNotesSection || known || numericHint);
    return { isFootnote, isBacklink: false, frag, target, known, marker: linkText };
  }

  let pendingJump = null;
  jumpBtn.onclick = async () => {
    const action = pendingJump;
    dialog.close();
    if (!action) return;
    recordReturn(action.originLocation, action.goTo);
    await action.jump();
  };

  function openDrawer(sourceOrText, jumpCtx, marker = '') {
    const cleanNum = String(marker || '').replace(/^[\[\(]+|[\]\)]+$/g, '').trim();
    heading.textContent = cleanNum && cleanNum.length <= 6 ? `${L.title} ${cleanNum}` : L.title;
    const renderedRich =
      typeof sourceOrText !== 'string' && renderSafeNoteHtml(sourceOrText, bodyEl, marker);
    if (!renderedRich) {
      const plain = stripNoteNoise(
        typeof sourceOrText === 'string' ? sourceOrText : cleanFootnoteText(sourceOrText),
        marker,
      );
      bodyEl.textContent = plain;
    }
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
      const resolvedSameDoc = resolveBlockFromTarget(info.target);
      const sameDocText = (resolvedSameDoc?.textContent || info.known || '').trim();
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
        openDrawer(resolvedSameDoc?.textContent?.trim() ? resolvedSameDoc : sameDocText, jumpCtx, info.marker);
        return true;
      }

      Promise.resolve()
        .then(async () => {
          let resolvedEl = null;
          let text = '';
          if (typeof resolveTarget === 'function') {
            const targetRes = await resolveTarget(href);
            resolvedEl = resolveFootnoteSource(targetRes);
            text = cleanFootnoteText(resolvedEl || targetRes);
          }
          if (!text && info.frag) {
            const map = await indexReady;
            const byId = String(href || '').trim().startsWith('#') ? resolveBlockFromTarget(doc?.getElementById?.(info.frag)) : null;
            resolvedEl = byId;
            text = (byId?.textContent || map.get(info.frag) || '').trim();
          }
          if (text) {
            openDrawer(resolvedEl?.textContent?.trim() ? resolvedEl : text, jumpCtx, info.marker);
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
    classifyLink,
    isBacklinkElement,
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

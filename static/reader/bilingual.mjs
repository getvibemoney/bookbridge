// Live Bilingual Reading Addon: Оригинал / Двуязычно / Перевод with IndexedDB caching.
const installed = new WeakSet();
const STORAGE_KEY = 'bookbridge.bilingualMode';
const CACHE_DB = 'bookbridge-lookup-cache-v1';
const CACHE_STORE = 'translations';
const BLOCK_QUERY = 'p, blockquote, li, h1, h2, h3, h4';

function hashText(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

let dbPromise = null;
function openCacheDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      try {
        const req = indexedDB.open(CACHE_DB, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('dictionary')) db.createObjectStore('dictionary');
          if (!db.objectStoreNames.contains(CACHE_STORE)) db.createObjectStore(CACHE_STORE);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }
  return dbPromise;
}

async function cacheGet(key) {
  const db = await openCacheDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(CACHE_STORE, 'readonly');
      const req = tx.objectStore(CACHE_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function cachePut(key, value) {
  const db = await openCacheDb();
  if (!db) return;
  try {
    const tx = db.transaction(CACHE_STORE, 'readwrite');
    tx.objectStore(CACHE_STORE).put(value, key);
  } catch {
    // Ignore IDB quota/private mode errors.
  }
}

export async function install({ addon }) {
  if (!addon?.enabled || installed.has(document)) return;
  const L = addon.labels || {};
  const modes = Array.isArray(addon.modes) ? addon.modes : [];
  if (!modes.length || !L.toggle) return;
  installed.add(document);

  const bridge = window.BookBridge;
  const batchSize = Math.max(1, Math.min(12, addon.batch_size || 8));
  const maxChars = Math.max(200, addon.max_paragraph_chars || 1500);

  let mode = 'original';
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (modes.some((m) => m.id === saved)) mode = saved;
  } catch {
    // Ignore storage access errors.
  }

  let sourceLang = 'en';
  let targetLang = 'ru';
  const titleSpan = document.createElement('span');
  const updatePairTitle = () => {
    titleSpan.textContent = `${L.title || L.toggle} (${sourceLang.toUpperCase()} → ${targetLang.toUpperCase()})`;
  };
  updatePairTitle();
  fetch('/api/ai/config', { credentials: 'same-origin' })
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => {
      if (d?.sourceLang) sourceLang = d.sourceLang;
      if (d?.targetLang) targetLang = d.targetLang;
      updatePairTitle();
    })
    .catch(() => {});

  const toggle = document.createElement('button');
  toggle.id = 'bilingualToggle';
  toggle.type = 'button';
  toggle.textContent = L.toggle;
  toggle.title = L.title || L.toggle;
  toggle.setAttribute('aria-haspopup', 'true');
  toggle.setAttribute('aria-expanded', 'false');
  toggle.dataset.active = String(mode !== 'original');

  const popover = document.createElement('div');
  popover.id = 'bilingualPopover';
  popover.className = 'bilingual-popover';
  popover.hidden = true;
  popover.setAttribute('role', 'dialog');
  popover.setAttribute('aria-label', L.title || L.toggle);

  const head = document.createElement('div');
  head.className = 'bilingual-popover-head';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'quiet';
  bridge.icon(closeBtn, 'close', bridge.message('close'));

  head.append(titleSpan, closeBtn);

  const seg = document.createElement('div');
  seg.className = 'bilingual-modes';
  const statusEl = document.createElement('p');
  statusEl.className = 'bilingual-status';
  statusEl.setAttribute('role', 'status');
  statusEl.hidden = true;

  const docs = new Set();
  const docGen = new WeakMap();

  function updateButtons() {
    toggle.dataset.active = String(mode !== 'original');
    for (const btn of seg.children) {
      btn.setAttribute('aria-pressed', String(btn.dataset.mode === mode));
    }
  }

  function ensureDocStyle(doc) {
    let style = doc.getElementById('bb-bilingual-style');
    if (!style) {
      style = doc.createElement('style');
      style.id = 'bb-bilingual-style';
      (doc.head || doc.documentElement).append(style);
    }
    const accent = window.getComputedStyle?.(document.documentElement)?.getPropertyValue('--color-primary')?.trim() || 'currentColor';
    style.textContent = [
      `.bb-bi-translation { margin: 0.35em 0 0.9em; padding-inline-start: 0.7em; border-inline-start: 2px solid ${accent}; font-size: 0.92em; line-height: 1.5; opacity: 0.85; }`,
      `[data-bb-bi-mode="translation"] [data-bb-bi-orig="1"] { display: none !important; }`,
      `[data-bb-bi-mode="translation"] .bb-bi-translation { border-inline-start: 0; padding-inline-start: 0; font-size: 1em; opacity: 1; margin: 0 0 0.8em; }`,
    ].join('\n');
  }

  function clearBilingual(doc) {
    if (!doc?.body) return;
    delete doc.body.dataset.bbBiMode;
    for (const el of doc.body.querySelectorAll('[data-bb-bi-orig]')) {
      delete el.dataset.bbBiOrig;
    }
    for (const tr of doc.body.querySelectorAll('.bb-bi-translation')) {
      tr.remove();
    }
  }

  async function applyToDoc(doc) {
    if (!doc?.body || !doc.defaultView) return;
    const gen = (docGen.get(doc) || 0) + 1;
    docGen.set(doc, gen);

    if (mode === 'original') {
      clearBilingual(doc);
      statusEl.hidden = true;
      return;
    }

    ensureDocStyle(doc);
    doc.body.dataset.bbBiMode = mode;

    const pair = `${sourceLang}:${targetLang}`;
    const blocks = [...doc.body.querySelectorAll(BLOCK_QUERY)].filter((el) => {
      if (el.classList.contains('bb-bi-translation')) return false;
      if (el.closest('.bb-bi-translation')) return false;
      if (el.querySelector(BLOCK_QUERY)) return false;
      const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
      return txt.length >= 3;
    });

    const missing = [];
    for (const el of blocks) {
      el.dataset.bbBiOrig = '1';
      const existingNext = el.nextElementSibling;
      if (existingNext?.classList?.contains('bb-bi-translation') && existingNext.dataset.bbPair === pair) {
        continue;
      }
      if (existingNext?.classList?.contains('bb-bi-translation')) {
        existingNext.remove();
      }
      const rawText = (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, maxChars);
      const cacheKey = `${pair}:${hashText(rawText)}`;
      const cached = await cacheGet(cacheKey);
      if (docGen.get(doc) !== gen || mode === 'original') return;
      if (cached?.translation) {
        insertTranslation(doc, el, cached.translation, pair);
      } else {
        missing.push({ el, text: rawText, cacheKey });
      }
    }

    if (!missing.length) {
      statusEl.hidden = true;
      return;
    }

    statusEl.textContent = L.translating || 'Перевожу…';
    statusEl.hidden = false;

    for (let i = 0; i < missing.length; i += batchSize) {
      if (docGen.get(doc) !== gen || mode === 'original') return;
      const chunk = missing.slice(i, i + batchSize);
      try {
        const resp = await fetch('/api/probe/batch', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            items: chunk.map((c) => c.text),
            source: sourceLang,
            target: targetLang,
          }),
        });
        const data = await resp.json().catch(() => ({}));
        if (docGen.get(doc) !== gen || mode === 'original') return;
        if (!resp.ok || data?.unavailable || !Array.isArray(data?.translations)) {
          statusEl.textContent = data?.error || L.unavailable || '';
          statusEl.hidden = !statusEl.textContent;
          break;
        }
        for (const [idx, tr] of data.translations.entries()) {
          const item = chunk[idx];
          if (!item || typeof tr !== 'string' || !tr.trim()) continue;
          await cachePut(item.cacheKey, { translation: tr.trim(), model: data.model || '', ts: Date.now() });
          insertTranslation(doc, item.el, tr.trim(), pair);
        }
      } catch {
        statusEl.textContent = L.unavailable || '';
        statusEl.hidden = !statusEl.textContent;
        break;
      }
    }

    if (docGen.get(doc) === gen && statusEl.textContent === (L.translating || 'Перевожу…')) {
      statusEl.hidden = true;
    }
  }

  function insertTranslation(doc, anchorEl, text, pair) {
    if (!anchorEl.isConnected) return;
    const prev = anchorEl.nextElementSibling;
    if (prev?.classList?.contains('bb-bi-translation')) prev.remove();
    const div = doc.createElement('div');
    div.className = 'bb-bi-translation';
    div.dataset.bbGenerated = 'true';
    div.dataset.bbPair = pair;
    div.textContent = text;
    anchorEl.after(div);
  }

  for (const m of modes) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.mode = m.id;
    btn.textContent = m.label;
    btn.onclick = () => {
      if (mode === m.id) return;
      mode = m.id;
      try {
        localStorage.setItem(STORAGE_KEY, mode);
      } catch {
        // Ignore.
      }
      updateButtons();
      for (const doc of [...docs]) {
        if (!doc.defaultView) {
          docs.delete(doc);
          continue;
        }
        void applyToDoc(doc);
      }
    };
    seg.append(btn);
  }

  const helpEl = document.createElement('p');
  helpEl.className = 'bilingual-status';
  helpEl.textContent = L.help || '';

  popover.append(head, seg, statusEl, helpEl);
  document.body.append(popover);

  const controlsGap = document.querySelector('.reader-controls-gap');
  if (controlsGap) controlsGap.after(toggle);
  else document.querySelector('.reader-controls')?.append(toggle);

  const setOpen = (open) => {
    popover.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
  };
  toggle.onclick = () => setOpen(popover.hidden);
  closeBtn.onclick = () => setOpen(false);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !popover.hidden) setOpen(false);
  });
  document.addEventListener('pointerdown', (e) => {
    if (popover.hidden) return;
    const t = e.target;
    if (popover.contains(t) || toggle.contains(t) || t?.closest?.('#appearanceBilingualTile')) return;
    setOpen(false);
  }, true);
  let lastLocKey = null;
  window.addEventListener(bridge.events.location, (e) => {
    const loc = e.detail?.location;
    if (!loc) return;
    const key = JSON.stringify(loc);
    const moved = lastLocKey !== null && key !== lastLocKey;
    lastLocKey = key;
    if (moved && !popover.hidden) setOpen(false);
  });

  updateButtons();

  window.addEventListener(bridge.events.contentReady, (e) => {
    const doc = e.detail?.root?.ownerDocument;
    if (!doc || e.detail.fixed) return;
    docs.add(doc);
    if (mode !== 'original') void applyToDoc(doc);
  });
}

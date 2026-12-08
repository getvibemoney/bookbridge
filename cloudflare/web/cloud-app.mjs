import { createCloudSync, enqueueOfflineOp } from "./cloud-sync.mjs";
import { convertToPreparedEpub, extractMetadata } from "./format-converter.mjs";

const CLOUD_FORMATS = new Set(["epub", "pdf", "fb2", "txt", "docx"]);
const $ = (id) => document.getElementById(id);

function node(tag, text, cls) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}

const copy = (key, vars) => window.BookBridge?.message?.(key, vars) ?? key;

let toastTimer = 0;
function toast(text) {
  const el = $("toast");
  if (!el) return;
  el.textContent = text;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), state.config?.ui?.toast_ms || 3600);
}

async function api(path, body, opts = {}) {
  const method = opts.method || (body === undefined ? "GET" : "POST");
  const init = {
    method,
    credentials: "same-origin",
    headers: {},
  };
  if (body !== undefined && !(body instanceof Blob) && !(body instanceof ArrayBuffer)) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  } else if (body !== undefined) {
    if (opts.contentType) init.headers["content-type"] = opts.contentType;
    init.body = body;
  }

  let resp;
  try {
    resp = await fetch(path, init);
  } catch (err) {
    if (method === "POST" && (path === "/api/library/position" || path === "/api/library/progress")) {
      await enqueueOfflineOp(path, body);
      return { ok: true, queued: true };
    }
    throw err;
  }

  if (resp.status === 401 && path !== "/api/me") {
    location.assign("/cabinet");
    throw new Error("Требуется авторизация.");
  }

  const ct = resp.headers.get("content-type") || "";
  const data = ct.includes("application/json") ? await resp.json().catch(() => ({})) : await resp.text();
  if (!resp.ok) {
    const msg = typeof data === "object" && data?.error ? data.error : `Ошибка запроса (${resp.status})`;
    throw new Error(msg);
  }
  return data;
}

const state = {
  user: null,
  config: null,
  storage: { usedBytes: 0, quotaBytes: 512 * 1024 * 1024 },
  ai: null,
  prefs: null,
  libraryPrefs: { view: null, sort: null },
  currentBook: null,
  view: "documents",
};

let libraryInstance = null;
let trainerPromise = null;
let trainerHandle = null;
let annotationManagerPromise = null;
let selectionPanel = null;
let selectionPanelPromise = null;
let selectionSeq = 0;
let openSeq = 0;
let positionTimer = 0;
let progressTimer = 0;
let cloudSync = null;

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 МБ";
  const mb = bytes / (1024 * 1024);
  if (mb < 1024) return `${mb.toFixed(1)} МБ`;
  return `${(mb / 1024).toFixed(2)} ГБ`;
}

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function updateQuotaUi() {
  const { usedBytes, quotaBytes } = state.storage;
  const pct = quotaBytes > 0 ? Math.min(100, Math.round((usedBytes / quotaBytes) * 100)) : 0;
  $("quotaBar").style.width = `${pct}%`;
  $("quotaText").textContent = `Использовано ${formatBytes(usedBytes)} из ${formatBytes(quotaBytes)} (${pct}%)`;
}

async function refreshCloudStatus() {
  const status = await api("/api/cloud/status");
  state.config = status.config;
  state.storage = status.storage;
  if (state.config?.ui?.sheets) {
    window.BookBridge?.updateSheets?.(state.config.ui.sheets);
  }
  if (window.BookBridge?.bind && state.config?.ui?.copy) {
    window.BookBridgeUI = state.config.ui.copy;
    window.BookBridge.bind(document, state.config.ui.copy);
  }
  updateQuotaUi();
  return status;
}

function selectionAddon() {
  return state.config?.ui?.reader?.addons?.find((a) => a.id === "selection");
}

function appearanceAddon() {
  return state.config?.ui?.reader?.addons?.find((a) => a.id === "appearance");
}

function pluginContext() {
  return {
    api,
    node,
    toast,
    copy,
    icon: window.BookBridge?.icon || ((el, _, title) => {
      if (title) el.title = title;
      return el;
    }),
    dialog: window.BookBridge?.dialog,
    config: () => state.config,
    openBook: openLibraryBook,
    refreshLibrary: () => libraryInstance?.load(),
    slot: (id) => document.querySelector(`[data-plugin-slot="${id}"]`),
  };
}

async function switchView(view) {
  state.view = view;
  document.body.dataset.view = view;
  document.body.dataset.cloudView = view;
  for (const btn of document.querySelectorAll("[data-cloud-view]")) {
    btn.setAttribute("aria-pressed", String(btn.dataset.cloudView === view));
  }
  for (const panel of document.querySelectorAll("[data-cloud-panel]")) {
    panel.hidden = panel.dataset.cloudPanel !== view;
  }

  if (view === "documents") {
    await libraryInstance?.load().catch((e) => toast(e.message));
  } else if (view === "trainer") {
    if (!trainerPromise) {
      trainerPromise = import("/plugins/trainer.mjs")
        .then((m) => m.mount($("trainerMount"), pluginContext()))
        .then((handle) => {
          trainerHandle = handle;
          return handle;
        })
        .catch((err) => {
          trainerPromise = null;
          throw err;
        });
    }
    try {
      const handle = await trainerPromise;
      await handle?.show?.();
    } catch (err) {
      toast(err.message);
    }
  } else if (view === "read") {
    $("readerBody").querySelector("iframe.pdf-reader")?.focus();
  }
}

async function addToLibrary(chosen) {
  const name = chosen.name || "book";
  const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
  if (!CLOUD_FORMATS.has(ext)) {
    throw new Error(
      `${name}: формат .${ext || "?"} пока требует локального BookBridge. В облаке поддерживаются EPUB, PDF, FB2, TXT и DOCX.`,
    );
  }

  $("libraryStatus").textContent = `Загрузка «${name}»…`;
  const [buf, meta] = await Promise.all([chosen.arrayBuffer(), extractMetadata(chosen, ext)]);
  const sha256 = await sha256Hex(buf);

  let characters = null;
  if (ext === "txt") {
    characters = new TextDecoder("utf-8", { fatal: false }).decode(buf).length;
  }

  const created = await api("/api/books", {
    sha256,
    name,
    title: meta.title || name.replace(/\.[^.]+$/, ""),
    author: meta.author || "",
    format: ext,
    ...(characters ? { characters } : {}),
  });

  await api(`/api/books/${encodeURIComponent(created.id)}/file`, chosen, {
    method: "PUT",
    contentType: chosen.type || "application/octet-stream",
  });

  if (ext === "fb2" || ext === "txt" || ext === "docx") {
    const epubBlob = await convertToPreparedEpub(chosen, ext, meta);
    if (epubBlob) {
      await api(`/api/books/${encodeURIComponent(created.id)}/prepared-epub`, epubBlob, {
        method: "PUT",
        contentType: "application/epub+zip",
      });
    }
  }

  await refreshCloudStatus();
  $("libraryStatus").textContent = "";
  return api(`/api/library/book?id=${encodeURIComponent(created.id)}`);
}

async function ensurePreparedEpub(meta) {
  if (meta.format === "epub" || meta.format === "pdf") return true;
  if (meta.format !== "fb2" && meta.format !== "txt" && meta.format !== "docx") {
    return false;
  }
  const head = await fetch(`/api/reader/book?id=${encodeURIComponent(meta.id)}`, {
    method: "HEAD",
    credentials: "same-origin",
  });
  if (head.ok) return true;

  toast("Подготовка книги к чтению в браузере…");
  const srcResp = await fetch(`/api/source?id=${encodeURIComponent(meta.id)}`, {
    credentials: "same-origin",
  });
  if (!srcResp.ok) throw new Error("Не удалось загрузить исходный файл книги.");
  const srcBlob = await srcResp.blob();
  const fakeFile = new File([srcBlob], meta.name, { type: srcBlob.type });
  const epubBlob = await convertToPreparedEpub(fakeFile, meta.format, meta);
  if (!epubBlob) throw new Error("Не удалось подготовить формат для браузерного чтения.");

  await api(`/api/books/${encodeURIComponent(meta.id)}/prepared-epub`, epubBlob, {
    method: "PUT",
    contentType: "application/epub+zip",
  });
  return true;
}

async function openLibraryBook(book) {
  const seq = ++openSeq;
  try {
    const meta = await api(`/api/library/book?id=${encodeURIComponent(book.id)}`);
    if (seq !== openSeq) return;

    const ok = await ensurePreparedEpub(meta);
    if (!ok) {
      toast(`Формат .${meta.format} доступен для скачивания, но не открывается напрямую в облачной читалке.`);
      return;
    }
    if (seq !== openSeq) return;

    const targetFmt = meta.format === "pdf" ? "pdf" : "epub";
    const engine = (state.config?.ui?.reader?.engines || []).find(
      (e) => e.enabled && e.formats.includes(targetFmt),
    );
    if (!engine) {
      toast("Движок чтения для этого формата недоступен.");
      return;
    }

    state.currentBook = meta;
    $("readerBookTitle").textContent = meta.title || meta.name;
    $("readerBookMeta").textContent = [meta.author, meta.format.toUpperCase()].filter(Boolean).join(" · ");
    const dl = $("readerDownloadBtn");
    dl.href = `/api/source?id=${encodeURIComponent(meta.id)}`;
    dl.download = meta.name || `${meta.title}.${meta.format}`;

    $("readTabBtn").hidden = false;

    const frame = document.createElement("iframe");
    frame.id = "readerFrame";
    frame.className = "pdf-reader";
    frame.title = meta.title || engine.label;
    frame.allowFullscreen = true;
    frame.dataset.readerConfig = JSON.stringify(state.config.ui.reader);
    frame.dataset.readerHost = "true";
    frame.dataset.readerTitle = meta.title || meta.name;
    frame.dataset.readerMeta = $("readerBookMeta").textContent;
    frame.addEventListener("load", () => {
      if (state.view === "read") frame.focus();
    });
    const page = (meta.position || 0) + 1;
    frame.src = `/reader/index.html?kind=source&id=${encodeURIComponent(meta.id)}&page=${page}&engine=${encodeURIComponent(engine.id)}&book=${encodeURIComponent(meta.id)}`;

    $("readerBody").replaceChildren(frame);
    await switchView("read");
  } catch (err) {
    if (seq === openSeq) toast(err.message);
  }
}

function getLibraryConfig() {
  return {
    ...(state.config?.ui?.library || {}),
    ...(state.libraryPrefs.view ? { view: state.libraryPrefs.view } : {}),
    ...(state.libraryPrefs.sort ? { sort: state.libraryPrefs.sort } : {}),
    result_labels: state.config?.ui?.reader?.labels || {},
    configured_model_label: copy("label_configured_model"),
    result_import_label: copy("status_result_import"),
    result_warning_label: copy("label_result_warnings"),
    result_adding_label: copy("status_result_adding"),
  };
}

async function mountLibrary() {
  const { createLibrary } = await import("/library.mjs");
  libraryInstance = createLibrary({
    root: $("documentsView"),
    api,
    node,
    config: getLibraryConfig,
    open: openLibraryBook,
    onError: toast,
    addFile: addToLibrary,
    saveView: async (view) => {
      state.libraryPrefs.view = view;
    },
    saveSort: async (sort) => {
      state.libraryPrefs.sort = sort;
    },
  });
  await libraryInstance.load();
}

async function openAnnotationsModal() {
  const addon = selectionAddon();
  if (!addon?.enabled || !addon.annotations?.enabled) return;
  if (!annotationManagerPromise) {
    annotationManagerPromise = import("/reader/annotation-manager.mjs")
      .then((m) =>
        m.createAnnotationManager({
          document,
          request: api,
          labels: addon.labels,
          options: addon.annotations,
          onChange: (data) => {
            const frame = $("readerBody").querySelector("iframe");
            if (state.currentBook?.id === data.book_id && frame?.contentWindow) {
              frame.contentWindow.dispatchEvent(
                new frame.contentWindow.CustomEvent(window.BookBridge.events.annotations),
              );
            }
          },
          openBook: openLibraryBook,
          getConfig: () => ({
            labels: selectionAddon().labels,
            options: selectionAddon().annotations,
          }),
        }),
      )
      .catch((err) => {
        annotationManagerPromise = null;
        throw err;
      });
  }
  const mgr = await annotationManagerPromise;
  await mgr.open();
}

async function openSelectionPanel(text, frame) {
  const addon = selectionAddon();
  if (!addon?.enabled || !state.currentBook) return;
  const seq = ++selectionSeq;
  try {
    if (!selectionPanelPromise) {
      selectionPanelPromise = import("/reader/selection-panel.mjs")
        .then((m) => {
          selectionPanel = m.createSelectionPanel({
            request: (payload) => api("/api/probe", payload),
            getConfig: () => ({
              enabled: !!selectionAddon()?.enabled,
              labels: selectionAddon()?.labels || {},
              limit: state.config?.ui?.quick_translation?.max_chars || 800,
              documentId: state.currentBook?.id,
              provider: state.ai?.provider || "workers_ai",
              model: state.ai?.model || "@cf/meta/m2m100-1.2b",
              providerLabel: state.ai?.provider === "openai_compatible" ? "BYOK OpenAI" : "Workers AI",
              source: state.ai?.sourceLang || state.config?.translation?.source || "en",
              target: state.ai?.targetLang || state.config?.translation?.target || "ru",
            }),
          });
          return selectionPanel;
        })
        .catch((err) => {
          selectionPanelPromise = null;
          throw err;
        });
    }
    await selectionPanelPromise;
    if (seq !== selectionSeq || $("readerBody").querySelector("iframe") !== frame) return;
    selectionPanel.open(text);
  } catch (err) {
    if (seq === selectionSeq) toast(err.message);
  }
}

async function loadAiAndAppearance() {
  const [ai, appearance] = await Promise.all([api("/api/ai/config"), api("/api/reader/appearance")]);
  state.ai = ai;
  state.prefs = appearance;

  const langEntries = Object.entries(ai.languages || state.config?.languages || {});
  const fillSelect = (sel, val) => {
    sel.replaceChildren();
    for (const [code, label] of langEntries) {
      const opt = node("option", `${label} · ${code}`);
      opt.value = code;
      sel.append(opt);
    }
    if (val) sel.value = val;
  };
  fillSelect($("aiSourceLang"), ai.sourceLang);
  fillSelect($("aiTargetLang"), ai.targetLang);

  $("aiProvider").value = ai.provider || "workers_ai";
  $("byokFields").hidden = $("aiProvider").value !== "openai_compatible";
  $("aiBaseUrl").value = ai.baseUrl || "";
  $("aiModel").value = ai.model || "";
  $("aiApiKey").value = "";
  $("aiApiKey").placeholder = ai.hasApiKey
    ? "Ключ сохранён (оставьте пустым, чтобы не менять)"
    : "Введите API-ключ";

  const themeSelect = $("prefTheme");
  const fontSelect = $("prefFont");
  themeSelect.replaceChildren();
  fontSelect.replaceChildren();

  const addon = appearanceAddon();
  const themes = addon?.themes || [
    { id: "auto", label: "Авто" },
    { id: "paper", label: "Бумага" },
    { id: "sepia", label: "Сепия" },
    { id: "night", label: "Ночь" },
  ];
  for (const t of themes) {
    const opt = node("option", t.label || t.id);
    opt.value = t.id;
    themeSelect.append(opt);
  }
  const fonts = addon?.fonts || [
    { id: "book", label: "Книжный" },
    { id: "humanist", label: "Гуманистический" },
    { id: "serif", label: "Антиква" },
  ];
  for (const f of fonts) {
    const opt = node("option", f.label || f.id);
    opt.value = f.id;
    fontSelect.append(opt);
  }

  const savedTheme = appearance?.values?.theme || addon?.defaults?.theme || "paper";
  const savedFont = appearance?.values?.font || addon?.defaults?.font || "system";
  themeSelect.value = savedTheme;
  fontSelect.value = savedFont;
  if (appearance?.tokens?.[savedTheme]) {
    applyAppearanceTokens(appearance.tokens[savedTheme]);
  }
}

function applyAppearanceTokens(tokens) {
  if (!tokens || typeof tokens !== "object") return;
  const root = document.documentElement.style;
  for (const [k, v] of Object.entries(tokens)) {
    if (typeof v === "string") root.setProperty(`--${k}`, v);
  }
}

function wireSettingsAndActions() {
  $("openAllAnnotations").onclick = () => openAnnotationsModal().catch((e) => toast(e.message));
  $("openSettings").onclick = () => {
    $("settingsAccountMeta").textContent = `${state.user?.name || ""} (${state.user?.email || ""})`;
    updateQuotaUi();
    $("cloudSettings").showModal();
  };
  $("closeSettings").onclick = () => $("cloudSettings").close();

  $("aiProvider").onchange = () => {
    $("byokFields").hidden = $("aiProvider").value !== "openai_compatible";
  };

  $("saveAiConfig").onclick = async () => {
    $("aiConfigStatus").textContent = "Сохранение…";
    try {
      const payload = {
        provider: $("aiProvider").value,
        baseUrl: $("aiBaseUrl").value.trim(),
        model: $("aiModel").value.trim(),
        sourceLang: $("aiSourceLang").value,
        targetLang: $("aiTargetLang").value,
      };
      const key = $("aiApiKey").value.trim();
      if (key) payload.apiKey = key;
      const saved = await api("/api/ai/config", payload, { method: "PUT" });
      state.ai = { ...state.ai, ...saved };
      $("aiApiKey").value = "";
      $("aiConfigStatus").textContent = "Настройки переводчика сохранены.";
      toast("Переводчик обновлён.");
    } catch (err) {
      $("aiConfigStatus").textContent = err.message;
    }
  };

  $("runAiProbe").onclick = async () => {
    const text = $("aiProbeText").value.trim() || "Hello world";
    $("aiProbeResult").textContent = "Перевод…";
    try {
      const res = await api("/api/probe", {
        text,
        source: $("aiSourceLang").value,
        target: $("aiTargetLang").value,
      });
      $("aiProbeResult").textContent = `${res.translation} (${res.model}, ${res.seconds} с)`;
    } catch (err) {
      $("aiProbeResult").textContent = err.message;
    }
  };

  $("saveAppearanceBtn").onclick = async () => {
    try {
      const res = await api("/api/reader/appearance", {
        overrides: {
          ...(state.prefs?.overrides || {}),
          theme: $("prefTheme").value,
          font: $("prefFont").value,
        },
      });
      state.prefs = res;
      const activeTheme = res?.values?.theme || $("prefTheme").value;
      if (res?.tokens?.[activeTheme]) applyAppearanceTokens(res.tokens[activeTheme]);
      toast("Тема интерфейса применена.");
    } catch (err) {
      toast(err.message);
    }
  };

  $("syncNowBtn").onclick = async () => {
    await cloudSync?.pullDelta?.();
    await libraryInstance?.load();
    await refreshCloudStatus();
    toast("Синхронизация выполнена.");
  };

  $("signOutBtn").onclick = async () => {
    try {
      await api("/api/auth/sign-out", {});
    } catch {
      // Ignore already signed-out state.
    }
    if (navigator.serviceWorker?.controller) {
      navigator.serviceWorker.controller.postMessage({ type: "clear-user-cache" });
    }
    location.replace("/");
  };

  $("readerBackBtn").onclick = () => switchView("documents");

  for (const btn of document.querySelectorAll("[data-cloud-view]")) {
    btn.onclick = () => switchView(btn.dataset.cloudView);
  }

  // Dropzone wiring
  const dz = $("cloudDropzone");
  dz.onclick = () => $("libraryFiles")?.click();
  dz.onkeydown = (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      $("libraryFiles")?.click();
    }
  };
  for (const evName of ["dragenter", "dragover"]) {
    dz.addEventListener(evName, (e) => {
      e.preventDefault();
      dz.classList.add("dragover");
    });
  }
  for (const evName of ["dragleave", "drop"]) {
    dz.addEventListener(evName, (e) => {
      e.preventDefault();
      dz.classList.remove("dragover");
    });
  }
  dz.addEventListener("drop", async (e) => {
    const files = [...(e.dataTransfer?.files || [])];
    for (const f of files) {
      try {
        await addToLibrary(f);
      } catch (err) {
        toast(err.message);
      }
    }
    await libraryInstance?.load();
  });

  // Cloud-specific book dialog actions (permanent delete + download original)
  $("documentsView").addEventListener("library-book-dialog", (e) => {
    const book = e.detail?.book;
    const form = e.detail?.form;
    const dialog = form?.closest?.("dialog");
    if (!book?.id || !form || form.querySelector("[data-cloud-perm-delete]")) return;

    const host = node("div", undefined, "settings-row-actions cloud-book-actions");
    const dl = document.createElement("a");
    dl.className = "quiet download";
    dl.href = `/api/source?id=${encodeURIComponent(book.id)}`;
    dl.download = book.name || book.title || "book";
    dl.textContent = "Скачать оригинал";

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "quiet danger";
    delBtn.dataset.cloudPermDelete = "1";
    delBtn.textContent = "Удалить навсегда";
    delBtn.onclick = async () => {
      delBtn.disabled = true;
      try {
        await api(`/api/books/${encodeURIComponent(book.id)}`, undefined, { method: "DELETE" });
        dialog?.close?.();
        await Promise.all([libraryInstance?.load(), refreshCloudStatus()]);
        toast("Книга удалена из облака.");
      } catch (err) {
        toast(err.message);
        delBtn.disabled = false;
      }
    };

    host.append(dl, delBtn);
    form.append(host);
  });

  // Reader iframe <-> workspace host bridge
  window.addEventListener("message", (event) => {
    if (event.origin !== location.origin) return;
    const frame = $("readerBody")?.querySelector("iframe");
    if (!frame || event.source !== frame.contentWindow) return;
    const d = event.data;
    const ev = window.BookBridge?.events;
    if (!d || !ev) return;

    if (d.type === ev.position) {
      if (!state.currentBook || d.id !== state.currentBook.id || !Number.isInteger(d.page) || d.page < 0) return;
      const id = state.currentBook.id;
      const delay = state.config?.ui?.library?.position_delay_ms ?? 350;
      clearTimeout(positionTimer);
      positionTimer = setTimeout(() => {
        api("/api/library/position", { id, page: d.page }).catch((err) => console.warn(err));
      }, delay);
      return;
    }

    if (d.type === ev.progress) {
      if (!state.currentBook || !Number.isFinite(d.value)) return;
      const id = state.currentBook.id;
      const delay = state.config?.ui?.library?.position_delay_ms ?? 350;
      clearTimeout(progressTimer);
      progressTimer = setTimeout(() => {
        api("/api/library/progress", { id, progress: d.value }).catch((err) => console.warn(err));
      }, delay);
      return;
    }

    if (d.type === ev.host) {
      const map = {
        back: () => switchView("documents"),
        library: () => switchView("documents"),
        notes: () => openAnnotationsModal().catch((e) => toast(e.message)),
        settings: () => $("openSettings").click(),
      };
      map[d.action]?.();
      return;
    }

    if (d.type === ev.selection && typeof d.text === "string" && d.text.trim()) {
      openSelectionPanel(d.text.trim(), frame);
    }
  });
}

async function init() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }

  let me = null;
  try {
    const resp = await fetch("/api/me", { credentials: "same-origin" });
    if (resp.ok) {
      const data = await resp.json();
      me = data?.user || null;
    }
  } catch {
    me = null;
  }

  if (!me) {
    $("guestGate").classList.remove("hidden");
    $("cloudShell").classList.add("hidden");
    return;
  }

  state.user = me;
  $("guestGate").classList.add("hidden");
  $("cloudShell").classList.remove("hidden");
  $("cloudNavTabs").hidden = false;
  $("syncPill").classList.remove("hidden");
  $("openAllAnnotations").classList.remove("hidden");
  $("openSettings").classList.remove("hidden");
  $("accountLink").textContent = me.name || me.email || "Кабинет";
  $("accountLink").title = me.email || "";

  if (window.BookBridge?.icon) {
    window.BookBridge.icon($("openAllAnnotations"), "notes", "Все заметки");
    window.BookBridge.icon($("openSettings"), "settings", "Настройки");
  }

  const status = await refreshCloudStatus();
  await loadAiAndAppearance();
  await mountLibrary();
  wireSettingsAndActions();

  cloudSync = createCloudSync({
    userId: me.id,
    initialSeq: status.syncCursor || 0,
    onStatus: (syncState, label) => {
      const pill = $("syncPill");
      pill.dataset.state = syncState;
      pill.textContent = label;
    },
    onDelta: async (changes) => {
      if (changes.books?.length) {
        await libraryInstance?.load().catch(() => {});
      }
      if (changes.trainerCards?.length && trainerHandle?.show && state.view === "trainer") {
        await trainerHandle.show().catch(() => {});
      }
      if (changes.appearanceChanged) {
        const appearance = await api("/api/reader/appearance").catch(() => null);
        const themeId = appearance?.values?.theme;
        if (themeId && appearance?.tokens?.[themeId]) {
          state.prefs = appearance;
          applyAppearanceTokens(appearance.tokens[themeId]);
        }
      }
      const frame = $("readerBody")?.querySelector("iframe");
      if (frame?.contentWindow && (changes.annotations?.length || changes.bookmarks?.length)) {
        frame.contentWindow.dispatchEvent(
          new frame.contentWindow.CustomEvent(window.BookBridge.events.annotations),
        );
      }
    },
  });
}

void init();

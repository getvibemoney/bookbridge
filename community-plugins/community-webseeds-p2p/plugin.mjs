// Reference community plugin: BEP 19 HTTPS WebSeeds client (zero WebRTC IP leak, 0 bytes through BookBridge server).

function parseBencode(bytes, offset = 0) {
  const ch = String.fromCharCode(bytes[offset]);
  if (ch === "i") {
    const end = bytes.indexOf(101, offset + 1); // 'e'
    const num = Number(new TextDecoder().decode(bytes.subarray(offset + 1, end)));
    return [num, end + 1];
  }
  if (ch === "l") {
    const arr = [];
    let pos = offset + 1;
    while (pos < bytes.length && bytes[pos] !== 101) {
      const [val, next] = parseBencode(bytes, pos);
      arr.push(val);
      pos = next;
    }
    return [arr, pos + 1];
  }
  if (ch === "d") {
    const obj = {};
    let pos = offset + 1;
    while (pos < bytes.length && bytes[pos] !== 101) {
      const [kBytes, afterKey] = parseBencode(bytes, pos);
      const key = kBytes instanceof Uint8Array ? new TextDecoder().decode(kBytes) : String(kBytes);
      const [val, next] = parseBencode(bytes, afterKey);
      obj[key] = val;
      pos = next;
    }
    return [obj, pos + 1];
  }
  const colon = bytes.indexOf(58, offset); // ':'
  const len = Number(new TextDecoder().decode(bytes.subarray(offset, colon)));
  const start = colon + 1;
  return [bytes.subarray(start, start + len), start + len];
}

function decodeStr(val) {
  if (val instanceof Uint8Array) return new TextDecoder().decode(val);
  return typeof val === "string" ? val : "";
}

export function extractWebSeedFiles(torrentBytes) {
  const [root] = parseBencode(torrentBytes);
  const urlListRaw = root["url-list"];
  const webSeeds = Array.isArray(urlListRaw)
    ? urlListRaw.map(decodeStr).filter((u) => u.startsWith("https://"))
    : decodeStr(urlListRaw).startsWith("https://")
      ? [decodeStr(urlListRaw)]
      : [];

  const info = root.info || {};
  const baseName = decodeStr(info.name) || "archive";
  const files = [];

  if (Array.isArray(info.files)) {
    for (const f of info.files) {
      const parts = Array.isArray(f.path) ? f.path.map(decodeStr) : [];
      const relPath = [baseName, ...parts].filter(Boolean).join("/");
      const filename = parts[parts.length - 1] || baseName;
      if (/\.(epub|pdf|fb2|txt|docx|mobi|azw3|cbz)$/i.test(filename)) {
        files.push({ filename, relPath, length: Number(f.length || 0) });
      }
    }
  } else if (/\.(epub|pdf|fb2|txt|docx|mobi|azw3|cbz)$/i.test(baseName)) {
    files.push({ filename: baseName, relPath: baseName, length: Number(info.length || 0) });
  }

  return { webSeeds, baseName, files };
}

export async function mount(container, ctx) {
  const savedOnlyWebSeeds = await ctx.storage.get("httpsWebSeedsOnly");
  let httpsWebSeedsOnly = savedOnlyWebSeeds === null ? true : Boolean(savedOnlyWebSeeds);
  const lastUrl = (await ctx.storage.get("lastTorrentUrl")) || "";

  const wrap = document.createElement("div");
  wrap.className = "space-y-3 text-xs";

  const modeLabel = document.createElement("label");
  modeLabel.className = "flex items-center gap-2 cursor-pointer font-semibold";
  const modeCheckbox = document.createElement("input");
  modeCheckbox.type = "checkbox";
  modeCheckbox.checked = httpsWebSeedsOnly;
  modeCheckbox.onchange = async () => {
    httpsWebSeedsOnly = modeCheckbox.checked;
    await ctx.storage.set("httpsWebSeedsOnly", httpsWebSeedsOnly);
  };
  const modeText = document.createElement("span");
  modeText.textContent = "Только HTTPS WebSeeds (анонимно для ISP, без WebRTC-роя)";
  modeLabel.append(modeCheckbox, modeText);

  const row = document.createElement("div");
  row.className = "flex flex-wrap gap-2";
  const urlInput = document.createElement("input");
  urlInput.type = "url";
  urlInput.className = "bb-field-input flex-1 min-w-[14rem]";
  urlInput.placeholder = "HTTPS-ссылка на .torrent (BEP 19 WebSeeds)";
  urlInput.value = String(lastUrl);

  const loadBtn = document.createElement("button");
  loadBtn.type = "button";
  loadBtn.className = "bb-pill-btn bb-pill-btn-primary";
  loadBtn.textContent = "Разобрать WebSeeds";

  const status = document.createElement("p");
  status.className = "m-0 opacity-80";
  const listEl = document.createElement("div");
  listEl.className = "space-y-1.5";

  loadBtn.onclick = async () => {
    const raw = urlInput.value.trim();
    if (!raw.startsWith("https://")) {
      status.textContent = "Разрешены только HTTPS-ссылки на .torrent.";
      return;
    }
    if (!httpsWebSeedsOnly) {
      status.textContent = "Включите режим HTTPS WebSeeds (WebRTC-рой отключён для защиты IP).";
      return;
    }
    status.textContent = "Читаю метаданные .torrent…";
    listEl.replaceChildren();
    try {
      await ctx.storage.set("lastTorrentUrl", raw);
      const resp = await ctx.fetchExternal(raw);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const buf = new Uint8Array(await resp.arrayBuffer());
      const { webSeeds, files } = extractWebSeedFiles(buf);
      if (!webSeeds.length) {
        status.textContent = "В этом .torrent нет HTTPS BEP 19 url-list WebSeeds.";
        return;
      }
      if (!files.length) {
        status.textContent = "В архиве не найдено книг (EPUB/PDF/FB2/TXT/MOBI/CBZ).";
        return;
      }
      status.textContent = `Найдено книг: ${files.length}, WebSeeds: ${webSeeds.length}`;
      for (const f of files.slice(0, 20)) {
        const item = document.createElement("div");
        item.className = "flex items-center justify-between gap-2 p-2 rounded border";
        const nameSpan = document.createElement("span");
        nameSpan.textContent = f.filename;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "bb-pill-btn";
        btn.textContent = "В библиотеку";
        btn.onclick = async () => {
          btn.disabled = true;
          btn.textContent = "Загрузка…";
          try {
            const seedBase = webSeeds[0].replace(/\/+$/, "");
            const fileUrl = webSeeds[0].endsWith(f.filename) ? webSeeds[0] : `${seedBase}/${f.relPath}`;
            const fileResp = await ctx.fetchExternal(fileUrl);
            if (!fileResp.ok) throw new Error(`HTTP ${fileResp.status}`);
            const blob = await fileResp.blob();
            const added = await ctx.importBook(new File([blob], f.filename, { type: blob.type }));
            ctx.notify(`Импортировано в OPFS: ${added.title}`);
            btn.textContent = "Готово";
          } catch (err) {
            btn.disabled = false;
            btn.textContent = "Повторить";
            status.textContent = err instanceof Error ? err.message : String(err);
          }
        };
        item.append(nameSpan, btn);
        listEl.append(item);
      }
    } catch (err) {
      status.textContent = err instanceof Error ? err.message : String(err);
    }
  };

  row.append(urlInput, loadBtn);
  wrap.append(modeLabel, row, status, listEl);
  container.append(wrap);
}

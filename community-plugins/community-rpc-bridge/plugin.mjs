// Reference community plugin: RPC Bridge for user's own qBittorrent / Transmission / Aria2 / Tribler over VPN/Tor.

const CLIENTS = [
  { id: "qbittorrent", label: "qBittorrent WebUI" },
  { id: "transmission", label: "Transmission RPC" },
  { id: "aria2", label: "Aria2 JSON-RPC" },
  { id: "tribler", label: "Tribler REST API" },
];

export async function mount(container, ctx) {
  let clientType = String((await ctx.storage.get("clientType")) || "qbittorrent");
  let rpcUrl = String((await ctx.storage.get("rpcUrl")) || "");
  let allowPrivate = Boolean(await ctx.storage.get("allowPrivate"));

  const wrap = document.createElement("div");
  wrap.className = "space-y-3 text-xs";

  const select = document.createElement("select");
  select.className = "bb-field-select";
  for (const c of CLIENTS) {
    const opt = document.createElement("option");
    opt.value = c.id;
    opt.textContent = c.label;
    select.append(opt);
  }
  select.value = clientType;

  const urlInput = document.createElement("input");
  urlInput.type = "url";
  urlInput.className = "bb-field-input";
  urlInput.placeholder = "https://nas.example.ts.net:8080";
  urlInput.value = rpcUrl;

  const privLabel = document.createElement("label");
  privLabel.className = "flex items-center gap-2 cursor-pointer";
  const privBox = document.createElement("input");
  privBox.type = "checkbox";
  privBox.checked = allowPrivate;
  const privSpan = document.createElement("span");
  privSpan.textContent = "Разрешить локальную/VPN-сеть устройства (allowPrivateHost)";
  privLabel.append(privBox, privSpan);

  const actions = document.createElement("div");
  actions.className = "flex flex-wrap gap-2";
  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "bb-pill-btn bb-pill-btn-primary";
  saveBtn.textContent = "Сохранить и проверить";

  const status = document.createElement("p");
  status.className = "m-0 opacity-80";

  saveBtn.onclick = async () => {
    clientType = select.value;
    rpcUrl = urlInput.value.trim().replace(/\/+$/, "");
    allowPrivate = privBox.checked;
    await ctx.storage.set("clientType", clientType);
    await ctx.storage.set("rpcUrl", rpcUrl);
    await ctx.storage.set("allowPrivate", allowPrivate);

    if (!rpcUrl) {
      status.textContent = "Настройки сохранены. Укажите адрес RPC для проверки.";
      return;
    }
    status.textContent = "Проверяю подключение к вашему RPC…";
    try {
      const probePath =
        clientType === "qbittorrent"
          ? "/api/v2/app/version"
          : clientType === "transmission"
            ? "/transmission/rpc"
            : clientType === "aria2"
              ? "/jsonrpc"
              : "/state";
      const resp = await ctx.fetchExternal(`${rpcUrl}${probePath}`, {
        method: clientType === "aria2" || clientType === "transmission" ? "POST" : "GET",
        allowPrivateHost: allowPrivate,
        ...(clientType === "aria2"
          ? {
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ jsonrpc: "2.0", id: "bb", method: "aria2.getVersion" }),
            }
          : {}),
      });
      status.textContent = `RPC ответил: HTTP ${resp.status}`;
      ctx.notify(`RPC (${clientType}): HTTP ${resp.status}`);
    } catch (err) {
      status.textContent = err instanceof Error ? err.message : String(err);
    }
  };

  actions.append(saveBtn);
  wrap.append(select, urlInput, privLabel, actions, status);
  container.append(wrap);
}

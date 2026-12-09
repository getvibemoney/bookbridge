import { render } from "preact";
import { AppShell } from "./components/AppShell";
import { BOOKBRIDGE_CONFIG } from "./generated/ssot";
import { adapterSignal, bootstrapApp } from "./state/store";
import "./styles/app.css";

// Intercept /api/* anchor downloads (e.g. Trainer CSV/Anki export or Annotation export) in Local mode.
document.addEventListener(
  "click",
  (event) => {
    const adapter = adapterSignal.value;
    if (!adapter.handleApiRequest) return;
    const target = event.target as HTMLElement | null;
    const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
    if (!anchor) return;
    const href = anchor.getAttribute("href") || "";
    if (!href || href.startsWith("#")) return;
    let resolved: URL;
    try {
      resolved = new URL(href, window.location.origin);
    } catch {
      return;
    }
    if (resolved.origin !== window.location.origin || !resolved.pathname.startsWith("/api/")) return;
    event.preventDefault();
    void adapter
      .handleApiRequest(resolved.pathname + resolved.search, { method: "GET" })
      .then(async (resp) => {
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const blob = await resp.blob();
        const disp = resp.headers.get("content-disposition") || "";
        const m = /filename="?([^";]+)"?/i.exec(disp);
        const filename = anchor.getAttribute("download") || (m ? decodeURIComponent(m[1]) : "export");
        const objUrl = URL.createObjectURL(blob);
        const tmp = document.createElement("a");
        tmp.href = objUrl;
        tmp.download = filename;
        tmp.style.display = "none";
        document.body.append(tmp);
        tmp.click();
        window.setTimeout(() => {
          URL.revokeObjectURL(objUrl);
          tmp.remove();
        }, 1500);
      })
      .catch((err) => console.error("Local download failed:", err));
  },
  true,
);

const root = document.getElementById("app");
if (root) {
  render(<AppShell />, root);
}

// Initialize native <dialog> bottom-sheet controls from SSOT without unauthenticated /api/reader/preferences fetches.
const sheetsModPath = "/sheets.mjs";
void import(/* @vite-ignore */ sheetsModPath)
  .then((m: { installSheets?: (opts: { document: Document; config: unknown }) => void }) => {
    (window as unknown as { BookBridge?: { updateSheets?: (c: unknown) => void } }).BookBridge?.updateSheets?.(
      BOOKBRIDGE_CONFIG.ui.sheets,
    );
    m.installSheets?.({ document, config: BOOKBRIDGE_CONFIG.ui.sheets });
  })
  .catch(() => {});

void bootstrapApp();

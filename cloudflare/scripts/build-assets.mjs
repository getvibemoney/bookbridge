#!/usr/bin/env node
/**
 * SSOT Asset & Config Compiler for BookBridge on Cloudflare Workers.
 *
 * Reads ../config.json once and produces:
 *   1. cloudflare/.assets/             Static assets served by Workers Assets
 *   2. cloudflare/src/generated/config.ts  Typed SSOT runtime config & theme tokens
 *
 * Mirrors bookbridge/design.py, bookbridge/ui.py, and bookbridge/reader_state.py
 * without duplicating config values or violating static/ source ownership.
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CF_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(CF_ROOT, "..");
const STATIC_DIR = path.join(REPO_ROOT, "static");
const WEB_DIR = path.join(CF_ROOT, "web");
const WEB_NEXT_DIR = path.join(CF_ROOT, "web-next");
const WEB_NEXT_GENERATED = path.join(WEB_NEXT_DIR, "src", "generated");
const ASSETS_DIR = path.join(CF_ROOT, ".assets");
const GENERATED_DIR = path.join(CF_ROOT, "src", "generated");

const CONFIG = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "config.json"), "utf8"));

const FONTS = {
  system: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  humanist: '"Avenir Next", "Segoe UI", -apple-system, sans-serif',
  serif: 'Georgia, "Times New Roman", serif',
};

function rgb(hex) {
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

function mix(first, second, amount) {
  const a = rgb(first);
  const b = rgb(second);
  return (
    "#" +
    a
      .map((av, idx) => Math.round(av * (1 - amount) + b[idx] * amount).toString(16).padStart(2, "0"))
      .join("")
  );
}

function luminance(hex) {
  const channels = rgb(hex).map((v) => {
    const n = v / 255;
    return n <= 0.04045 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4);
  });
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

function contrast(first, second) {
  const [a, b] = [luminance(first), luminance(second)].sort((x, y) => x - y);
  return (b + 0.05) / (a + 0.05);
}

function readableForeground(bg, candidates) {
  let best = candidates[0];
  let bestScore = contrast(bg, best);
  for (const c of candidates.slice(1)) {
    const s = contrast(bg, c);
    if (s > bestScore) {
      best = c;
      bestScore = s;
    }
  }
  if (bestScore >= 4.5) return best;
  return contrast(bg, "#000000") >= contrast(bg, "#ffffff") ? "#000000" : "#ffffff";
}

function readableAccent(primary, ink, backgrounds) {
  const candidates = [];
  for (let n = 0; n <= 50; n++) candidates.push(mix(primary, ink, n / 50));
  candidates.push("#000000", "#ffffff");
  const score = (c) => Math.min(...backgrounds.map((bg) => contrast(c, bg)));
  for (const c of candidates) {
    if (score(c) >= 4.5) return c;
  }
  let best = candidates[0];
  let bestScore = score(best);
  for (const c of candidates.slice(1)) {
    const s = score(c);
    if (s > bestScore) {
      best = c;
      bestScore = s;
    }
  }
  return best;
}

function fmtNum(n) {
  return Number(n.toFixed(6)).toString();
}

function designTokens(cfg) {
  const theme = cfg.ui.theme;
  const colors = theme.colors;
  const { primary, surface, ink } = colors;
  const primaryHover = mix(primary, ink, 0.18);
  const primarySoft = mix(primary, surface, 0.94);
  const workspace = mix(primary, colors.background, 0.95);
  const onPrimary = readableForeground(primary, [surface, ink]);
  const values = {};
  for (const [key, val] of Object.entries(colors)) {
    values[`color-${key}`] = val.toLowerCase();
  }
  Object.assign(values, {
    "color-on-primary": onPrimary,
    "color-on-primary-hover": readableForeground(primaryHover, [surface, ink]),
    "color-primary-text": readableAccent(primary, ink, [
      surface,
      colors.background,
      primarySoft,
      workspace,
      mix(ink, surface, 0.975),
    ]),
    "color-primary-hover": primaryHover,
    "color-primary-soft": primarySoft,
    "color-surface-subtle": mix(ink, surface, 0.975),
    "color-workspace": workspace,
    "color-danger-soft": mix(colors.danger, surface, 0.93),
    "color-danger-border": mix(colors.danger, surface, 0.72),
    "font-family": FONTS[theme.font] || FONTS.system,
    "font-family-book": FONTS.serif,
    "font-size-base": `${fmtNum(theme.font_size)}px`,
    "font-size-small": `${fmtNum(theme.font_size * 0.875)}px`,
    "font-size-caption": `${fmtNum(theme.font_size * 0.75)}px`,
    "font-size-section": `${fmtNum(theme.font_size * 1.25)}px`,
    "font-size-heading": `${fmtNum(theme.font_size * 1.5)}px`,
    "font-size-title": `${fmtNum(theme.font_size * 2)}px`,
    "control-height": `${fmtNum(theme.control_height)}px`,
    "radius-sm": `${fmtNum(Math.max(0, theme.radius - 4))}px`,
    "radius-md": `${fmtNum(theme.radius)}px`,
    "radius-lg": `${fmtNum(theme.radius + 4)}px`,
    "radius-pill": "999px",
    "layout-max-width": `${fmtNum(theme.max_width)}px`,
  });
  for (let i = 1; i <= 12; i++) {
    values[`space-${i}`] = `${fmtNum(theme.space * i)}px`;
  }
  const [r, g, b] = rgb(ink);
  Object.assign(values, {
    "shadow-paper": `0 8px 24px rgba(${r},${g},${b},.10)`,
    "shadow-sheet": `0 1px 2px rgba(${r},${g},${b},.18),0 10px 30px rgba(${r},${g},${b},.16)`,
    "shadow-dialog": `0 24px 72px rgba(${r},${g},${b},.24)`,
    "color-backdrop": `rgba(${r},${g},${b},.35)`,
  });
  return values;
}

function appearanceTokens(cfg) {
  const addon = cfg.ui.reader.addons.find((a) => a.id === "appearance");
  const result = {};
  for (const row of addon.themes) {
    if (row.id === "auto") continue;
    const themed = structuredClone(cfg);
    Object.assign(themed.ui.theme.colors, {
      background: row.surface,
      surface: row.surface,
      ink: row.ink,
      muted: row.muted,
      border: row.border,
    });
    const tok = designTokens(themed);
    const out = {};
    for (const [k, v] of Object.entries(tok)) {
      if (k.startsWith("color-") || k.startsWith("shadow-")) out[k] = v;
    }
    out["color-workspace"] = row.surface;
    result[row.id] = out;
  }
  return result;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderTemplate(source, cfg) {
  const TOKEN = /\{\{(copy\.[a-z0-9_]+|reader\.labels\.[a-z0-9_]+|ui\.default_(?:view(?:_label)?|input)|app\.name|formats\.input)\}\}/g;
  return source.replace(TOKEN, (_, key) => {
    if (key.startsWith("reader.labels.")) return escapeHtml(cfg.ui.reader.labels[key.slice(14)]);
    if (key === "ui.default_view_label") {
      return escapeHtml(cfg.ui.navigation.find((r) => r.id === cfg.ui.default_view).label);
    }
    if (key.startsWith("ui.")) return escapeHtml(cfg.ui[key.slice(3)]);
    if (key === "app.name") return escapeHtml(cfg.app.name);
    if (key === "formats.input") return escapeHtml(cfg.formats.input.map((f) => f.toUpperCase()).join(", "));
    return escapeHtml(cfg.ui.copy[key.slice(5)]);
  });
}

function transformCss(source, cfg) {
  const points = cfg.ui.breakpoints;
  let out = source;
  for (const [name, key] of [
    ["regular", "compact"],
    ["large", "large"],
    ["compact", "compact"],
  ]) {
    const limit = points[key] + (name === "compact" ? 0 : 0.001);
    const dir = name === "compact" ? "max" : "min";
    out = out.replaceAll(`@media (--${name})`, `@media (${dir}-width: ${fmtNum(limit)}rem)`);
  }
  return out;
}

function renderDataScript(cfg) {
  let data = JSON.stringify(cfg.ui.copy);
  for (const [ch, esc] of [
    ["<", "\\u003c"],
    [">", "\\u003e"],
    ["&", "\\u0026"],
    ["\u2028", "\\u2028"],
    ["\u2029", "\\u2029"],
  ]) {
    data = data.replaceAll(ch, esc);
  }
  return `window.BookBridgeUI=${data};`;
}

function renderIconSvg(cfg) {
  const tok = designTokens(cfg);
  const primary = tok["color-primary"];
  const foreground = tok["color-on-primary"];
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40">` +
    `<rect width="40" height="40" rx="10" fill="${primary}"/>` +
    `<path d="M8 11c4-1 8 0 12 3 4-3 8-4 12-3v19c-4-1-8 0-12 2-4-2-8-3-12-2z" fill="${foreground}"/>` +
    `<path d="M20 14v18M12 16l4 1m-4 4 4 1m8-5 4-1m-4 6 4-1" stroke="${primary}" stroke-width="1.7" fill="none"/></svg>`
  );
}

function copyStaticTree(srcDir, dstDir, relBase = "") {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyStaticTree(srcPath, dstPath, rel);
      continue;
    }
    if (entry.name.endsWith(".map")) continue;
    if (
      rel === "plugins/workspace.html" ||
      rel === "plugins/workspace.js" ||
      rel === "plugins/pwa-sw.js" ||
      rel === "plugins/sources.mjs" ||
      rel === "plugins/sources.css" ||
      rel === "plugins/devices.mjs" ||
      rel === "plugins/devices.css"
    ) {
      continue;
    }
    if (entry.name.endsWith(".css")) {
      const css = fs.readFileSync(srcPath, "utf8");
      fs.writeFileSync(dstPath, transformCss(css, CONFIG), "utf8");
    } else if (rel === "reader/index.html") {
      const html = fs.readFileSync(srcPath, "utf8");
      const rendered = renderTemplate(html, CONFIG).replace(
        '<script src="/app.js" defer></script>',
        '<script src="/cloud/local-api-bridge.js"></script><script src="/app.js" defer></script>',
      );
      fs.writeFileSync(dstPath, rendered, "utf8");
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function listAssetUrls(dir, urlPrefix) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name.endsWith(".map")) continue;
    const abs = path.join(dir, entry.name);
    const url = `${urlPrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      out.push(...listAssetUrls(abs, url));
    } else {
      out.push(url);
    }
  }
  return out;
}

function main() {
  fs.rmSync(ASSETS_DIR, { recursive: true, force: true });
  fs.mkdirSync(ASSETS_DIR, { recursive: true });
  fs.mkdirSync(GENERATED_DIR, { recursive: true });
  fs.mkdirSync(WEB_NEXT_GENERATED, { recursive: true });

  // 1. Shared BookBridge static assets + reader + trainer + components
  copyStaticTree(STATIC_DIR, ASSETS_DIR);

  // 1b. Optional external community plugin reference manifests (never precached or linked in default UI)
  const communityPluginsDir = path.join(REPO_ROOT, "community-plugins");
  if (fs.existsSync(communityPluginsDir)) {
    copyStaticTree(communityPluginsDir, path.join(ASSETS_DIR, "community-plugins"));
  }

  // 2. Generated theme, copy catalog script, and brand icon from config.json
  const tok = designTokens(CONFIG);
  const themeCss =
    ":root {\n" +
    Object.entries(tok)
      .map(([k, v]) => `  --${k}: ${v};`)
      .join("\n") +
    "\n}\n";
  fs.writeFileSync(path.join(ASSETS_DIR, "theme.css"), themeCss, "utf8");
  fs.writeFileSync(path.join(ASSETS_DIR, "ui-data.js"), renderDataScript(CONFIG), "utf8");
  fs.writeFileSync(path.join(ASSETS_DIR, "icon.svg"), renderIconSvg(CONFIG), "utf8");
  fs.writeFileSync(path.join(ASSETS_DIR, ".assetsignore"), "*.map\n.DS_Store\n", "utf8");

  // 3. Typed SSOT config export for Cloudflare Worker and web-next Preact UI
  const coverInk = tok["color-surface"] || "#ffffff";
  const workerConfig = {
    app: CONFIG.app,
    formats: CONFIG.formats,
    languages: CONFIG.languages,
    language_iso3: CONFIG.language_iso3 || {},
    catalog: CONFIG.catalog,
    translation: {
      source: CONFIG.translation.source,
      target: CONFIG.translation.target,
      cloud: CONFIG.translation.cloud,
    },
    trainer: CONFIG.trainer,
    ui: {
      breakpoints: CONFIG.ui.breakpoints,
      sheets: { ...CONFIG.ui.sheets, breakpoint_rem: CONFIG.ui.breakpoints.compact },
      reader: CONFIG.ui.reader,
      library: { ...CONFIG.ui.library, cover_ink: coverInk },
      quick_translation: CONFIG.ui.quick_translation,
      copy: CONFIG.ui.copy,
      theme: CONFIG.ui.theme,
      toast_ms: CONFIG.ui.toast_ms,
    },
  };
  const tokensOut = appearanceTokens(CONFIG);
  const ts =
    `// AUTO-GENERATED by scripts/build-assets.mjs from ../config.json — DO NOT EDIT.\n` +
    `export const BOOKBRIDGE_CONFIG = ${JSON.stringify(workerConfig, null, 2)} as const;\n` +
    `export const APPEARANCE_TOKENS: Record<string, Record<string, string>> = ${JSON.stringify(tokensOut, null, 2)};\n`;
  fs.writeFileSync(path.join(GENERATED_DIR, "config.ts"), ts, "utf8");
  fs.writeFileSync(path.join(WEB_NEXT_GENERATED, "ssot.ts"), ts, "utf8");

  // 4. Build Preact + Signals + Tailwind CSS v4 frontend (cloudflare/web-next -> .assets/cloud)
  const viteCli = path.join(CF_ROOT, "node_modules", "vite", "bin", "vite.js");
  execFileSync(process.execPath, [viteCli, "build", "--config", path.join(WEB_NEXT_DIR, "vite.config.ts")], {
    cwd: CF_ROOT,
    stdio: "inherit",
  });

  const cloudAssetsDir = path.join(ASSETS_DIR, "cloud");
  const builtIndexPath = path.join(cloudAssetsDir, "index.html");
  if (fs.existsSync(builtIndexPath)) {
    const sharedHeadTags = [
      '<link rel="icon" href="/icon.svg">',
      '<link rel="manifest" href="/manifest.webmanifest">',
      '<link rel="stylesheet" href="/theme.css">',
      '<link rel="stylesheet" href="/components.css">',
      '<link rel="stylesheet" href="/plugins/trainer.css">',
      '<script defer src="/ui-data.js"></script>',
      '<script defer src="/app.js"></script>',
    ].join("\n  ");
    const html = fs.readFileSync(builtIndexPath, "utf8").replace("</head>", `  ${sharedHeadTags}\n</head>`);
    fs.writeFileSync(builtIndexPath, renderTemplate(html, CONFIG), "utf8");
  }

  // 5. Cabinet script, manifest, and precache Service Worker
  const cabinetSrc = path.join(WEB_DIR, "cabinet.mjs");
  if (fs.existsSync(cabinetSrc)) {
    fs.copyFileSync(cabinetSrc, path.join(cloudAssetsDir, "cabinet.mjs"));
  }
  const manifestSrc = path.join(WEB_DIR, "manifest.webmanifest");
  if (fs.existsSync(manifestSrc)) {
    const raw = fs.readFileSync(manifestSrc, "utf8");
    const rendered = raw
      .replaceAll("{{app.name}}", CONFIG.app.name)
      .replaceAll("{{theme.primary}}", tok["color-primary"])
      .replaceAll("{{theme.background}}", tok["color-background"]);
    fs.writeFileSync(path.join(ASSETS_DIR, "manifest.webmanifest"), rendered, "utf8");
  }
  const swSrc = path.join(WEB_DIR, "cloud-sw.js");
  if (fs.existsSync(swSrc)) {
    const readerEngineUrls = (CONFIG.ui.reader.engines || []).flatMap((e) => [
      e.module ? `/reader/${e.module}` : "",
      ...((e.scripts || []).map((s) => `/reader/${s}`)),
    ]);
    const readerAddonUrls = (CONFIG.ui.reader.addons || []).map((a) => (a.module ? `/reader/${a.module}` : ""));
    const readerRootFiles = fs.existsSync(path.join(ASSETS_DIR, "reader"))
      ? fs
          .readdirSync(path.join(ASSETS_DIR, "reader"))
          .filter((name) => /\.(?:html|css|mjs|js)$/i.test(name))
          .map((name) => `/reader/${name}`)
      : [];
    const precacheSet = new Set([
      "/",
      "/theme.css",
      "/components.css",
      "/style.css",
      "/ui-data.js",
      "/app.js",
      "/sheets-loader.mjs",
      "/sheets.mjs",
      "/icon.svg",
      "/manifest.webmanifest",
      "/plugins/trainer.mjs",
      "/plugins/trainer.css",
      ...readerRootFiles,
      ...listAssetUrls(path.join(ASSETS_DIR, "reader", "hyphen"), "/reader/hyphen").filter(url => url.endsWith(".mjs")),
      ...readerEngineUrls.filter(Boolean),
      ...readerAddonUrls.filter(Boolean),
      "/reader/jszip/dist/jszip.min.js",
      "/reader/epubjs/dist/epub.min.js",
      "/reader/pdfjs/legacy/build/pdf.mjs",
      "/reader/pdfjs/legacy/build/pdf.worker.mjs",
      "/reader/pdfjs/legacy/web/pdf_viewer.mjs",
      "/reader/pdfjs/legacy/web/pdf_viewer.css",
      ...listAssetUrls(path.join(ASSETS_DIR, "reader", "foliate"), "/reader/foliate"),
      ...listAssetUrls(path.join(cloudAssetsDir, "assets"), "/cloud/assets"),
      "/cloud/local-api-bridge.js",
    ]);
    const precacheList = [...precacheSet].filter((url) => fs.existsSync(path.join(ASSETS_DIR, url.slice(1))) || url === "/");
    const hashObj = crypto.createHash("sha256").update(JSON.stringify(precacheList));
    if (fs.existsSync(builtIndexPath)) hashObj.update(fs.readFileSync(builtIndexPath));
    for (const url of precacheList) {
      if (url === "/") continue;
      const diskPath = path.join(ASSETS_DIR, url.slice(1));
      if (fs.existsSync(diskPath) && fs.statSync(diskPath).isFile()) {
        hashObj.update(url).update(fs.readFileSync(diskPath));
      }
    }
    const hash = hashObj.digest("hex").slice(0, 12);
    const swRendered = fs
      .readFileSync(swSrc, "utf8")
      .replaceAll("{{CACHE_VERSION}}", hash)
      .replace("{{PRECACHE_JSON}}", JSON.stringify(precacheList));
    fs.writeFileSync(path.join(ASSETS_DIR, "sw.js"), swRendered, "utf8");
  }

  // Edge asset headers for static files served directly by Cloudflare Assets CDN (bypassing Worker).
  const edgeHeaders = [
    "/*",
    "  X-Content-Type-Options: nosniff",
    "",
    "/cloud/assets/*",
    "  Cache-Control: public, max-age=31536000, immutable",
    "",
    "/sw.js",
    "  Cache-Control: no-cache",
    "",
  ].join("\n");
  fs.writeFileSync(path.join(ASSETS_DIR, "_headers"), edgeHeaders, "utf8");

  console.log("build-assets: generated .assets/ (with Preact+Tailwind v4 bundle) and src/generated/config.ts");
}

main();

#!/usr/bin/env node
/**
 * BookBridge Standalone VPS Runtime (Node.js 22 + node:sqlite + disk/S3 blobs).
 * Zero dependency on Cloudflare Workers or Wrangler.
 *
 * Implements the same Port & Adapters contract as cloudflare/src/adapters/:
 *   - SQLite DbAdapter (backed by Node 22 built-in node:sqlite)
 *   - Local Filesystem BlobStorageAdapter (stored in DATA_DIR/blobs)
 *   - Static PWA assets served from cloudflare/.assets with strict CSP/HSTS headers
 *   - /api/health & SSRF-protected /api/catalog/proxy
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const ASSETS_DIR = path.resolve(process.env.ASSETS_DIR || path.join(REPO_ROOT, "cloudflare/.assets"));
const MIGRATIONS_DIR = path.resolve(process.env.MIGRATIONS_DIR || path.join(REPO_ROOT, "cloudflare/migrations"));
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(REPO_ROOT, "deploy/vps/data"));
const BLOBS_DIR = path.join(DATA_DIR, "blobs");
const DB_PATH = path.join(DATA_DIR, "bookbridge.sqlite");
const PORT = Number(process.env.PORT || 8788);
const HOST = process.env.HOST || "0.0.0.0";

const WORKSPACE_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data: blob: http://127.0.0.1:* http://localhost:*; font-src 'self' data: blob:; frame-src 'self'; worker-src 'self' blob:; connect-src 'self' wss: ws: https: http://127.0.0.1:* http://localhost:*; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

const READER_CSP =
  "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline' blob:; img-src 'self' data: blob:; font-src 'self' data: blob:; worker-src 'self' blob:; connect-src 'self'; frame-src 'self' blob:; frame-ancestors 'self'; base-uri 'self'; form-action 'none'";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".wasm": "application/wasm",
  ".bcmap": "application/octet-stream",
  ".pfb": "application/octet-stream",
  ".ttf": "font/ttf",
  ".woff2": "font/woff2",
  ".md": "text/markdown; charset=utf-8",
};

function initDatabase() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(BLOBS_DIR, { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  db.exec("CREATE TABLE IF NOT EXISTS _vps_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL);");

  let applied = 0;
  if (fs.existsSync(MIGRATIONS_DIR)) {
    const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      const exists = db.prepare("SELECT 1 FROM _vps_migrations WHERE name = ?").get(file);
      if (exists) continue;
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
      db.exec(sql);
      db.prepare("INSERT INTO _vps_migrations (name, applied_at) VALUES (?, ?)").run(file, Date.now());
      applied++;
    }
  }
  return { db, applied };
}

function createFsBlobAdapter(rootDir) {
  const safePath = (key) => {
    const clean = String(key || "").replace(/^\/+/, "");
    const resolved = path.resolve(rootDir, clean);
    if (!resolved.startsWith(rootDir + path.sep) && resolved !== rootDir) {
      throw new Error("Invalid blob key path");
    }
    return resolved;
  };
  return {
    exists(key) {
      return fs.existsSync(safePath(key));
    },
    put(key, data) {
      const target = safePath(key);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
    },
    get(key) {
      const target = safePath(key);
      return fs.existsSync(target) ? fs.readFileSync(target) : null;
    },
    delete(key) {
      const target = safePath(key);
      if (fs.existsSync(target)) fs.rmSync(target, { force: true });
    },
  };
}

function isBlockedExternalHost(hostname) {
  const h = hostname.toLowerCase().replace(/\.$/, "");
  if (!h || h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".localhost")) {
    return true;
  }
  if (h.includes(":")) return !/^[23][0-9a-f]{0,3}:/.test(h);
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return !h.includes(".");
  const [a, b] = m.slice(1).map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
}

function writeJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(body);
}

function securityHeaders(csp) {
  return {
    "strict-transport-security": "max-age=31536000; includeSubDomains",
    "x-content-type-options": "nosniff",
    "x-frame-options": "SAMEORIGIN",
    "referrer-policy": "no-referrer",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
    ...(csp ? { "content-security-policy": csp } : {}),
  };
}

export function startVpsServer() {
  const { db, applied } = initDatabase();
  const blobs = createFsBlobAdapter(BLOBS_DIR);

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    const pathname = decodeURIComponent(reqUrl.pathname);

    if (pathname === "/api/health" && req.method === "GET") {
      try {
        const row = db.prepare("SELECT 1 AS ok").get();
        return writeJson(res, 200, {
          ok: row?.ok === 1,
          service: "bookbridge-vps",
          runtime: "node",
          db: true,
          storage: "fs",
          blobsReady: fs.existsSync(BLOBS_DIR),
          migrationsApplied: applied,
        });
      } catch (err) {
        return writeJson(res, 503, {
          ok: false,
          service: "bookbridge-vps",
          runtime: "node",
          db: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // Guest-safe session check returns null when running standalone local-first VPS without cloud auth
    if (pathname === "/api/auth/get-session" && req.method === "GET") {
      return writeJson(res, 200, null);
    }

    if (pathname === "/api/catalog/proxy" && (req.method === "GET" || req.method === "HEAD")) {
      const target = reqUrl.searchParams.get("url") || "";
      let parsed;
      try {
        parsed = new URL(target);
      } catch {
        return writeJson(res, 400, { error: "Malformed URL." });
      }
      if (parsed.protocol !== "https:" || isBlockedExternalHost(parsed.hostname)) {
        return writeJson(res, 403, { error: "Only public HTTPS URLs are permitted." });
      }
      try {
        const upstream = await fetch(parsed.toString(), {
          method: req.method,
          redirect: "manual",
          signal: AbortSignal.timeout(20_000),
        });
        const buf = req.method === "HEAD" ? null : Buffer.from(await upstream.arrayBuffer());
        res.writeHead(upstream.status, {
          "content-type": upstream.headers.get("content-type") || "application/octet-stream",
          ...(buf ? { "content-length": buf.length } : {}),
          "x-content-type-options": "nosniff",
        });
        return res.end(buf);
      } catch {
        return writeJson(res, 502, { error: "Upstream request failed." });
      }
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      return writeJson(res, 404, { error: "Not found." });
    }

    let relPath = pathname === "/" ? "cloud/index.html" : pathname.replace(/^\/+/, "");
    if (relPath === "reader" || relPath === "reader/") relPath = "reader/index.html";

    const absFile = path.resolve(ASSETS_DIR, relPath);
    if (!absFile.startsWith(ASSETS_DIR + path.sep) && absFile !== ASSETS_DIR) {
      return writeJson(res, 403, { error: "Forbidden." });
    }
    if (!fs.existsSync(absFile) || fs.statSync(absFile).isDirectory()) {
      return writeJson(res, 404, { error: "Asset not found." });
    }

    const ext = path.extname(absFile).toLowerCase();
    const mime = MIME_TYPES[ext] || "application/octet-stream";
    const csp =
      relPath === "cloud/index.html"
        ? WORKSPACE_CSP
        : relPath === "reader/index.html"
          ? READER_CSP
          : undefined;
    const data = fs.readFileSync(absFile);
    res.writeHead(200, {
      "content-type": mime,
      "content-length": data.length,
      ...(relPath === "sw.js" ? { "cache-control": "no-cache" } : {}),
      ...securityHeaders(csp),
    });
    res.end(req.method === "HEAD" ? undefined : data);
  });

  server.listen(PORT, HOST, () => {
    console.log(`BookBridge VPS server listening on http://${HOST}:${PORT} (db=${DB_PATH}, blobs=${BLOBS_DIR})`);
  });

  return { server, db, blobs };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startVpsServer();
}

import type { AppEnv } from "../env";
import { htmlResponse } from "../core/http";

const WORKSPACE_CSP =
  "default-src 'self'; script-src 'self' https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline'; img-src 'self' https: data: blob: http://127.0.0.1:* http://localhost:*; font-src 'self' data: blob:; frame-src 'self'; worker-src 'self' blob:; connect-src 'self' blob: wss: ws: https: http://127.0.0.1:* http://localhost:*; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

const READER_CSP =
  "default-src 'none'; script-src 'self' 'wasm-unsafe-eval' https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline' blob:; img-src 'self' data: blob:; font-src 'self' data: blob:; worker-src 'self' blob:; connect-src 'self' blob: data: https://cloudflareinsights.com; frame-src 'self' blob:; frame-ancestors 'self'; base-uri 'self'; form-action 'none'";

async function fetchAssetHtml(env: AppEnv, request: Request, assetPath: string): Promise<string | null> {
  if (!env.ASSETS) return null;
  const target = new URL(assetPath, request.url);
  const resp = await env.ASSETS.fetch(new Request(target.toString(), { method: "GET" }));
  if (!resp.ok) return null;
  return resp.text();
}

export async function handleWorkspaceAssets(request: Request, env: AppEnv, url: URL): Promise<Response | null> {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  const path = url.pathname;

  if (path === "/" || path === "/cloud/index.html") {
    const html = await fetchAssetHtml(env, request, "/cloud/index.html");
    if (html !== null) return htmlResponse(html, WORKSPACE_CSP, true);
  }

  if (path === "/reader/" || path === "/reader/index.html") {
    const html = await fetchAssetHtml(env, request, "/reader/index.html");
    if (html !== null) return htmlResponse(html, READER_CSP, false);
  }

  if (!path.startsWith("/api/") && env.ASSETS) {
    const asset = await env.ASSETS.fetch(request);
    if (asset.status !== 404) {
      const headers = new Headers(asset.headers);
      headers.set("x-content-type-options", "nosniff");
      if (path === "/sw.js") {
        headers.set("cache-control", "no-cache");
      } else if (path.startsWith("/cloud/assets/")) {
        headers.set("cache-control", "public, max-age=31536000, immutable");
      }
      return new Response(asset.body, { status: asset.status, headers });
    }
  }

  return null;
}

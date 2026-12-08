# BookBridge — Production Cloudflare Deployment (`https://book.33startups.com`)

Multi-tenant, real-time synced cloud edition of BookBridge running on **Cloudflare Workers**, **D1**, **R2**, **Durable Objects**, **Workers AI**, **Turnstile**, and **Cloudflare Email Service**, compiled directly from `../config.json` and `../static/` with strict SSOT discipline.

## Architecture

```
Desktop / Mobile Browser / PWA (https://book.33startups.com)
        │  HTTPS / WSS (Better Auth session cookie or Bearer PAT bb_live_...)
        ▼
Cloudflare Worker (`src/index.ts`)
  ├── `/`                  ← `.assets/cloud/index.html` (library, trainer, reader host, AI settings)
  ├── `/cabinet`           ← Better Auth account cabinet (password ≥12 chars, OTP, PATs, Turnstile)
  ├── `/reader/`           ← Native BookBridge EPUB.js & PDF.js reader from `../static/reader/`
  ├── `/api/auth/*`        ← Better Auth (Drizzle/D1, rate limits, Email OTP, Turnstile check)
  ├── `/api/sync/ws`       ← `UserSyncDO` (WebSocket Hibernation push hub per user)
  ├── `/api/sync/delta`    ← Monotonic `sync_events` cursor feed + IndexedDB offline queue replay
  ├── `/api/books/*`       ← R2 binary storage (`<userId>/<bookId>` + SHA-256 verification + Range 206)
  ├── `/api/reader/*`      ← Position (`writer + seq`), appearance, EPUB index cache, custom fonts
  ├── `/api/annotations/*` ← Highlights & notes with soft-delete/restore and Markdown/JSON export
  ├── `/api/bookmarks/*`   ← Bookmarks with tombstones and incremental `?since=` sync
  ├── `/api/trainer/*`     ← FSRS v6 vocabulary cards, cloze/recognition checks, suggestions, CSV/Anki
  └── `/api/probe`         ← Workers AI (`@cf/meta/m2m100-1.2b` + Llama fallback) or encrypted BYOK API
```

### Modular Layout

| Path | Responsibility |
|---|---|
| `scripts/build-assets.mjs` | Compiles `../config.json`, `../static/`, and `web/` into `.assets/` + `src/generated/config.ts` |
| `src/core/{http,crypto,turnstile,sync-log}.ts` | Shared HTTP helpers, AES-GCM secret encryption, PAT hashing, Turnstile verification, sync log |
| `src/adapters/{storage-r2,translate,fsrs}.ts` | R2 streaming/SHA-256 adapter, Workers AI + BYOK translator, FSRS v6 scheduler |
| `src/do/user-sync.ts` | Durable Object WebSocket hibernation hub per `userId` |
| `src/modules/{auth,email,cabinet,books,reader,annotations,bookmarks,trainer,sync,workspace}.ts` | Domain route modules and D1 isolation |
| `web/` | Cloud workspace shell (`index.html`, `cloud.css`, `cloud-app.mjs`, `cabinet.mjs`, `format-converter.mjs`, `cloud-sync.mjs`, PWA manifest & service worker) |
| `migrations/` | D1 schemas (`0001_init.sql`, `0002_production.sql`) |
| `scripts/` | `auth-e2e.py`, `full-e2e.py`, `import-local.py` (`--token` PAT or session auth) |

## Honest Format & Platform Boundaries

- **EPUB & PDF:** Native first-class reading inside Cloudflare Workers + Workers Assets.
- **FB2, TXT & DOCX:** Originals are preserved byte-identical in R2 (`GET /api/source`); the browser assembles a cached reading EPUB (`PUT /api/books/:id/prepared-epub`) via JSZip (`web/format-converter.mjs`).
- **DjVu & PyMuPDF `layout_pdf`:** Intentionally kept in the local desktop BookBridge server (or future Cloudflare Containers), not V8 Workers.

## Local Development & Verification

```bash
cd cloudflare
npm install
npm run typecheck
npm run db:migrate:local
npx wrangler deploy --dry-run

# Create git-ignored .dev.vars with BETTER_AUTH_SECRET=<32-byte-hex>, BETTER_AUTH_URL=http://127.0.0.1:8787
npm run dev -- --port 8787

# E2E suites (clean up scratch accounts at the end):
BOOKBRIDGE_AUTH_LOG=/tmp/wrangler.log python3 scripts/auth-e2e.py --base http://127.0.0.1:8787
BOOKBRIDGE_AUTH_LOG=/tmp/wrangler.log python3 scripts/full-e2e.py --base http://127.0.0.1:8787
```

## Production Deploy

```bash
cd cloudflare
npx wrangler d1 migrations apply bookbridge-db --remote
npx wrangler secret put BETTER_AUTH_SECRET
npx wrangler secret put TURNSTILE_SECRET
# Optional: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET
npm run deploy
```

Import an existing local BookBridge library using a Personal API Token created in `/cabinet`:

```bash
python3 cloudflare/scripts/import-local.py \
  --remote-url https://book.33startups.com \
  --token bb_live_...
```

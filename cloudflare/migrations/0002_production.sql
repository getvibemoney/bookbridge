-- BookBridge Cloudflare D1 production migration (0002).
-- Extends 0001_init.sql without modifying it so wrangler d1 migrations stay monotonic.

-- Persistent Better Auth rate limiting across Worker isolates.
CREATE TABLE IF NOT EXISTS rate_limit (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  count INTEGER NOT NULL,
  last_request INTEGER NOT NULL
);

-- Personal Access Tokens for desktop BookBridge & CLI sync (works with Google/OTP accounts).
CREATE TABLE IF NOT EXISTS api_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  last_used_at INTEGER,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS api_tokens_user_idx ON api_tokens(user_id);

-- Extend books for trash, tombstones, covers, provenance, position, search, and verified upload tracking.
ALTER TABLE books ADD COLUMN trashed_at INTEGER;
ALTER TABLE books ADD COLUMN deleted_at INTEGER;
ALTER TABLE books ADD COLUMN cover_r2_key TEXT;
ALTER TABLE books ADD COLUMN origin TEXT NOT NULL DEFAULT 'source';
ALTER TABLE books ADD COLUMN source_book_id TEXT;
ALTER TABLE books ADD COLUMN opened_at INTEGER;
ALTER TABLE books ADD COLUMN position INTEGER NOT NULL DEFAULT 0;
ALTER TABLE books ADD COLUMN search TEXT NOT NULL DEFAULT '';
ALTER TABLE books ADD COLUMN uploaded INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS books_user_updated_idx ON books(user_id, updated_at);

-- Extend bookmarks so edits propagate across devices on ?since= sync.
ALTER TABLE bookmarks ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;
UPDATE bookmarks SET updated_at = created_at WHERE updated_at = 0;

-- Extend trainer_cards to full BookBridge FSRS + translation parity + tombstones.
ALTER TABLE trainer_cards ADD COLUMN key TEXT NOT NULL DEFAULT '';
ALTER TABLE trainer_cards ADD COLUMN translation TEXT NOT NULL DEFAULT '';
ALTER TABLE trainer_cards ADD COLUMN search TEXT NOT NULL DEFAULT '';
ALTER TABLE trainer_cards ADD COLUMN book_id TEXT;
ALTER TABLE trainer_cards ADD COLUMN position TEXT NOT NULL DEFAULT '';
ALTER TABLE trainer_cards ADD COLUMN lang TEXT NOT NULL DEFAULT 'en';
ALTER TABLE trainer_cards ADD COLUMN target TEXT NOT NULL DEFAULT 'ru';
ALTER TABLE trainer_cards ADD COLUMN introduced INTEGER;
ALTER TABLE trainer_cards ADD COLUMN reps INTEGER NOT NULL DEFAULT 0;
ALTER TABLE trainer_cards ADD COLUMN lapses INTEGER NOT NULL DEFAULT 0;
ALTER TABLE trainer_cards ADD COLUMN deleted_at INTEGER;
CREATE INDEX IF NOT EXISTS trainer_cards_user_due_idx ON trainer_cards(user_id, due_at);
CREATE INDEX IF NOT EXISTS trainer_cards_user_pair_idx ON trainer_cards(user_id, key, lang, target);

-- Per-book view state (scale/font_size/paper/zoom) mirroring bookbridge/reader_state.py.
CREATE TABLE IF NOT EXISTS reader_state (
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  book_id TEXT NOT NULL,
  engine TEXT NOT NULL,
  data_json TEXT NOT NULL,
  writer TEXT,
  seq INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, kind, book_id, engine)
);

-- Per-user global reading appearance overrides.
CREATE TABLE IF NOT EXISTS reader_appearance (
  user_id TEXT PRIMARY KEY REFERENCES user(id) ON DELETE CASCADE,
  data_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Disposable EPUB text location cache per user/book.
CREATE TABLE IF NOT EXISTS reader_indexes (
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  book_id TEXT NOT NULL,
  cache_key TEXT NOT NULL,
  locations_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, kind, book_id)
);

-- Custom reader fonts stored in R2.
CREATE TABLE IF NOT EXISTS reader_fonts (
  id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  family TEXT NOT NULL,
  format TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  deleted_at INTEGER,
  PRIMARY KEY (user_id, id)
);

-- Per-user AI translation settings (Workers AI default or encrypted BYOK).
CREATE TABLE IF NOT EXISTS user_ai_config (
  user_id TEXT PRIMARY KEY REFERENCES user(id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT 'workers_ai',
  base_url TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  api_key_enc TEXT NOT NULL DEFAULT '',
  source_lang TEXT NOT NULL DEFAULT 'en',
  target_lang TEXT NOT NULL DEFAULT 'ru',
  updated_at INTEGER NOT NULL
);

-- Single monotonic sync cursor and event log per user (D1 = single SSOT; DO is push-only).
CREATE TABLE IF NOT EXISTS user_sync_cursor (
  user_id TEXT PRIMARY KEY REFERENCES user(id) ON DELETE CASCADE,
  last_seq INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sync_events (
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  book_id TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, seq)
);

-- Stage 4: Multi-format edition grouping (work_key) and personal shelves/collections.
-- Strictly additive migration: zero impact on existing user rows, books, or reading state.

ALTER TABLE books ADD COLUMN work_key TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS shelves (
  id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  PRIMARY KEY (user_id, id)
);

CREATE TABLE IF NOT EXISTS shelf_books (
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  shelf_id TEXT NOT NULL,
  book_id TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, shelf_id, book_id)
);

CREATE INDEX IF NOT EXISTS idx_books_work_key ON books(user_id, work_key);
CREATE INDEX IF NOT EXISTS idx_shelves_user ON shelves(user_id, deleted_at, position);
CREATE INDEX IF NOT EXISTS idx_shelf_books_book ON shelf_books(user_id, book_id);

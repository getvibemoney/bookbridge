-- Only identifiers. No copies of a reader's text or notes.
CREATE TABLE IF NOT EXISTS mark_receipts (
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  book_id TEXT NOT NULL,
  mark_id TEXT NOT NULL,
  committed INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, operation_id)
);

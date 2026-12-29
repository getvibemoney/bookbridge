-- Stage 6 (additive only): book topic metadata, completion timestamp, and daily aggregated reading activity.
-- Zero destructive changes; safe to apply onto D1 after 0004_shelves_and_editions.sql.

ALTER TABLE books ADD COLUMN subjects_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE books ADD COLUMN lang TEXT NOT NULL DEFAULT '';
ALTER TABLE books ADD COLUMN finished_at INTEGER;

CREATE TABLE IF NOT EXISTS reading_activity (
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  day_iso TEXT NOT NULL,
  units_read INTEGER NOT NULL DEFAULT 0,
  seconds_read INTEGER NOT NULL DEFAULT 0,
  books_touched_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, day_iso)
);

CREATE INDEX IF NOT EXISTS idx_reading_activity_user_day ON reading_activity(user_id, day_iso DESC);

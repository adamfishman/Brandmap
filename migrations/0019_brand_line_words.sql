-- Words learned from brand merges. When a copy was merged into a brand whose name it starts
-- with ("Shwood Eyewear" into Shwood), the extra words are counted here by the daily cron
-- (worker/line-words.ts). A word counted in two merges is dropped like "Womens" when new names
-- are matched (app/lib/match.ts, brandLineKey).
CREATE TABLE IF NOT EXISTS brand_line_words (
  word       TEXT PRIMARY KEY,
  merges     INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- The last merge the daily cron has counted, so each run reads only newer merges
INSERT OR IGNORE INTO data_versions (name, version) VALUES ('brand_line_words_seen', 0);

-- Store-site scrapes keep the learned words with their brand list (worker/store-brands.ts), so a
-- change to the words moves the brands version and they reload. Only a word reaching two merges
-- changes what matching does, so only that moves the version.
CREATE TRIGGER IF NOT EXISTS brand_line_words_version_insert AFTER INSERT ON brand_line_words
WHEN NEW.merges >= 2
BEGIN
  UPDATE data_versions SET version = version + 1 WHERE name = 'brands';
END;

CREATE TRIGGER IF NOT EXISTS brand_line_words_version_update AFTER UPDATE OF merges ON brand_line_words
WHEN (OLD.merges >= 2) IS NOT (NEW.merges >= 2)
BEGIN
  UPDATE data_versions SET version = version + 1 WHERE name = 'brands';
END;

CREATE TRIGGER IF NOT EXISTS brand_line_words_version_delete AFTER DELETE ON brand_line_words
WHEN OLD.merges >= 2
BEGIN
  UPDATE data_versions SET version = version + 1 WHERE name = 'brands';
END;

-- An admin's decision on a link a scrape made (/admin/map): confirmed or removed.
--
-- Removed ones have to be remembered, because the next scrape finds the same brand at the same
-- store and would link them again. Recent decisions of both kinds are also taken off the saved
-- map data, so one click doesn't mean reading every link again to rebuild it.
CREATE TABLE IF NOT EXISTS link_reviews (
  brand_id    INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  store_id    INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  decision    TEXT NOT NULL,     -- 'confirmed' | 'removed'
  reviewed_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (brand_id, store_id)
);
CREATE INDEX IF NOT EXISTS idx_link_reviews_store ON link_reviews(store_id);
CREATE INDEX IF NOT EXISTS idx_link_reviews_at ON link_reviews(reviewed_at);

-- A removed link stays removed, whichever scrape or merge tries to add it back
CREATE TRIGGER IF NOT EXISTS brand_stores_keep_removed
BEFORE INSERT ON brand_stores
WHEN NEW.confirmed = 0 AND EXISTS (SELECT 1 FROM link_reviews r
  WHERE r.brand_id = NEW.brand_id AND r.store_id = NEW.store_id AND r.decision = 'removed')
BEGIN
  SELECT RAISE(IGNORE);
END;

-- unless someone links the two by hand (confirmed = 1), which takes the removal back
CREATE TRIGGER IF NOT EXISTS brand_stores_relinked
AFTER INSERT ON brand_stores
WHEN NEW.confirmed = 1
BEGIN
  DELETE FROM link_reviews WHERE brand_id = NEW.brand_id AND store_id = NEW.store_id AND decision = 'removed';
END;

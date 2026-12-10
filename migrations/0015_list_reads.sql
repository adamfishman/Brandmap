-- Fewer D1 row reads on the brand lists and store merges (D1's free tier allows 5M a day,
-- shared by several projects).

-- 1. A store merge repoints stores that were merged into the loser earlier
-- (UPDATE stores ... WHERE merged_into_id = ?, worker/merge.ts), which read every store
-- without this index.
CREATE INDEX IF NOT EXISTS idx_stores_merged_into ON stores(merged_into_id);

-- 2. The admin brand list pages through brands in name order (ORDER BY name COLLATE NOCASE, id).
-- With this index a page reads about one page of rows instead of sorting every brand.
CREATE INDEX IF NOT EXISTS idx_brands_name_nocase ON brands(name COLLATE NOCASE, id);

-- 3. Saved results of queries that read every brand (the public brands list, the admin brand
-- list's counts and letters), kept with the data version they were built from.
-- app/lib/snapshots.server.ts rebuilds one when that version has moved or it is older than its
-- time limit, so most page views read one row instead of thousands.
CREATE TABLE IF NOT EXISTS snapshots (
  name     TEXT PRIMARY KEY,
  version  INTEGER NOT NULL,
  built_at TEXT NOT NULL DEFAULT (datetime('now')),
  body     TEXT NOT NULL
);

-- 4. The brands version (migration 0013) also moves when a brand is switched on or off, since
-- the admin counts depend on it. Store-site scrapes reload their brand list on the same
-- version, which costs one extra reload after such a change.
DROP TRIGGER IF EXISTS brands_version_update;
CREATE TRIGGER IF NOT EXISTS brands_version_update
AFTER UPDATE OF name, slug, review_status, merged_into_id, active ON brands
WHEN OLD.name IS NOT NEW.name OR OLD.slug IS NOT NEW.slug
  OR OLD.review_status IS NOT NEW.review_status OR OLD.merged_into_id IS NOT NEW.merged_into_id
  OR OLD.active IS NOT NEW.active
BEGIN
  UPDATE data_versions SET version = version + 1 WHERE name = 'brands';
END;

-- 5. A version for what the public brands list shows: active brands and their name, slug,
-- tags, notes and sync type. The brands version above moves hundreds of times a day as scrapes
-- add pending brands, which would rebuild the public list on nearly every visit; this one
-- moves only when a live brand changes or a brand goes live or comes down.
INSERT OR IGNORE INTO data_versions (name, version) VALUES ('brands_public', 0);

CREATE TRIGGER IF NOT EXISTS brands_public_version_insert AFTER INSERT ON brands
WHEN NEW.active = 1
BEGIN
  UPDATE data_versions SET version = version + 1 WHERE name = 'brands_public';
END;

CREATE TRIGGER IF NOT EXISTS brands_public_version_delete AFTER DELETE ON brands
WHEN OLD.active = 1
BEGIN
  UPDATE data_versions SET version = version + 1 WHERE name = 'brands_public';
END;

CREATE TRIGGER IF NOT EXISTS brands_public_version_update
AFTER UPDATE OF name, slug, tags, sustainability_notes, scrape_strategy, active ON brands
WHEN (OLD.active = 1 OR NEW.active = 1) AND (
  OLD.active IS NOT NEW.active OR OLD.name IS NOT NEW.name OR OLD.slug IS NOT NEW.slug
  OR OLD.tags IS NOT NEW.tags OR OLD.sustainability_notes IS NOT NEW.sustainability_notes
  OR OLD.scrape_strategy IS NOT NEW.scrape_strategy)
BEGIN
  UPDATE data_versions SET version = version + 1 WHERE name = 'brands_public';
END;

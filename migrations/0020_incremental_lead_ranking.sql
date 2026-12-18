-- Rank leads bit by bit: the nightly ranking (worker/brand-triage.ts) recounts only the pending
-- brands whose counts could have changed since the last run, instead of every pending brand
-- (~310k rows read a night on production, D1's free tier allows 5M a day shared by several
-- projects). Triggers note what changed, wherever the change comes from (the app, a migration
-- or SQL run in the D1 console), and the ranking reads and clears these notes.
--
-- One-time cost: building idx_stores_retailer_host reads each store once (~5k rows) and writes
-- one index entry per store with a website. The next nightly ranking after this migration is a
-- full one (lead_rankings.full_ranked_at is empty), since changes made before the triggers
-- existed weren't noted.

-- 1. A store's retailer, as the ranking counts it: the website's host, so a chain's branches
-- count once. NULL when there's no website or only a map or social link; such a store is its
-- own retailer ('store:' || id in the ranking). Virtual, so every write keeps it current; the
-- index lets the ranking find a retailer's other branches without reading every store.
ALTER TABLE stores ADD COLUMN retailer_site TEXT GENERATED ALWAYS AS (
  CASE WHEN replace(replace(lower(trim(website_url)), 'https://', ''), 'http://', '') LIKE 'www.%'
    THEN substr(replace(replace(lower(trim(website_url)), 'https://', ''), 'http://', ''), 5)
    ELSE replace(replace(lower(trim(website_url)), 'https://', ''), 'http://', '') END
) VIRTUAL;
ALTER TABLE stores ADD COLUMN retailer_host TEXT GENERATED ALWAYS AS (
  CASE WHEN retailer_site IS NULL OR retailer_site = '' OR retailer_site LIKE '%google.%' OR retailer_site LIKE '%instagram.%'
      OR retailer_site LIKE '%facebook.%' OR retailer_site LIKE '%linktr.ee%' THEN NULL
    ELSE NULLIF(CASE WHEN instr(retailer_site, '/') > 0 THEN substr(retailer_site, 1, instr(retailer_site, '/') - 1) ELSE retailer_site END, '') END
) VIRTUAL;
CREATE INDEX IF NOT EXISTS idx_stores_retailer_host ON stores(retailer_host);

-- 2. What changed since the last ranking. Each is one row per brand, store or host however
-- often it changes, so a busy day costs a write per thing changed, not per change.
--   lead_dirty_brands: brands whose own links or review status changed
--   lead_dirty_stores: stores whose curated brands, website, country or name changed; every
--     pending brand at that store's retailer is recounted
--   lead_dirty_hosts: a website a store moved off (or a deleted store's), so the branches left
--     on it are recounted too
CREATE TABLE IF NOT EXISTS lead_dirty_brands (brand_id INTEGER PRIMARY KEY);
CREATE TABLE IF NOT EXISTS lead_dirty_stores (store_id INTEGER PRIMARY KEY);
CREATE TABLE IF NOT EXISTS lead_dirty_hosts (host TEXT PRIMARY KEY);

-- When the last full ranking ran: empty until the first one after this migration
ALTER TABLE lead_rankings ADD COLUMN full_ranked_at TEXT;

-- Links. A pending brand's counts change with its own links. A store's quality (how many
-- curated brands it carries) changes with its curated links, which brand_stores.curated marks
-- (migration 0017): publishing or unpublishing a brand flips the mark on all its links, and a
-- new link to a curated brand gets the mark from brand_stores_curated_insert.
CREATE TRIGGER IF NOT EXISTS lead_dirty_link_insert AFTER INSERT ON brand_stores
BEGIN
  INSERT OR IGNORE INTO lead_dirty_brands (brand_id) VALUES (NEW.brand_id);
  INSERT OR IGNORE INTO lead_dirty_stores (store_id) SELECT NEW.store_id WHERE NEW.curated = 1;
END;

CREATE TRIGGER IF NOT EXISTS lead_dirty_link_delete AFTER DELETE ON brand_stores
BEGIN
  INSERT OR IGNORE INTO lead_dirty_brands (brand_id) VALUES (OLD.brand_id);
  INSERT OR IGNORE INTO lead_dirty_stores (store_id) SELECT OLD.store_id WHERE OLD.curated = 1;
END;

-- Merges repoint links to the kept brand or store
CREATE TRIGGER IF NOT EXISTS lead_dirty_link_move AFTER UPDATE OF brand_id, store_id ON brand_stores
WHEN OLD.brand_id IS NOT NEW.brand_id OR OLD.store_id IS NOT NEW.store_id
BEGIN
  INSERT OR IGNORE INTO lead_dirty_brands (brand_id) VALUES (OLD.brand_id);
  INSERT OR IGNORE INTO lead_dirty_brands (brand_id) VALUES (NEW.brand_id);
  INSERT OR IGNORE INTO lead_dirty_stores (store_id) SELECT OLD.store_id WHERE OLD.curated = 1;
  INSERT OR IGNORE INTO lead_dirty_stores (store_id) SELECT NEW.store_id WHERE NEW.curated = 1 AND NEW.store_id IS NOT OLD.store_id;
END;

CREATE TRIGGER IF NOT EXISTS lead_dirty_link_curated AFTER UPDATE OF curated ON brand_stores
WHEN OLD.curated IS NOT NEW.curated
BEGIN
  INSERT OR IGNORE INTO lead_dirty_stores (store_id) VALUES (NEW.store_id);
END;

-- Brands. A new pending brand gets its (empty) counts at the next ranking; one that stops
-- or starts waiting (published, rejected, merged, sent back) is recounted or loses its row.
CREATE TRIGGER IF NOT EXISTS lead_dirty_brand_insert AFTER INSERT ON brands
WHEN NEW.review_status = 'pending'
BEGIN
  INSERT OR IGNORE INTO lead_dirty_brands (brand_id) VALUES (NEW.id);
END;

CREATE TRIGGER IF NOT EXISTS lead_dirty_brand_status AFTER UPDATE OF review_status, merged_into_id ON brands
WHEN (OLD.review_status = 'pending' AND OLD.merged_into_id IS NULL) IS NOT (NEW.review_status = 'pending' AND NEW.merged_into_id IS NULL)
BEGIN
  INSERT OR IGNORE INTO lead_dirty_brands (brand_id) VALUES (NEW.id);
END;

-- Stores. The ranking counts stores by website, shows store names and counts US stores.
CREATE TRIGGER IF NOT EXISTS lead_dirty_store_update AFTER UPDATE OF website_url, country, name ON stores
WHEN OLD.website_url IS NOT NEW.website_url OR OLD.country IS NOT NEW.country OR OLD.name IS NOT NEW.name
BEGIN
  INSERT OR IGNORE INTO lead_dirty_stores (store_id) VALUES (NEW.id);
  INSERT OR IGNORE INTO lead_dirty_hosts (host) SELECT OLD.retailer_host
  WHERE OLD.retailer_host IS NOT NULL AND OLD.retailer_host IS NOT NEW.retailer_host;
END;

-- A deleted store's links go with it (each noting its brand); its branches stay behind
CREATE TRIGGER IF NOT EXISTS lead_dirty_store_delete AFTER DELETE ON stores
WHEN OLD.retailer_host IS NOT NULL
BEGIN
  INSERT OR IGNORE INTO lead_dirty_hosts (host) VALUES (OLD.retailer_host);
END;

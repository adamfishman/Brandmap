-- Fewer D1 row reads on the Review page (D1's free tier allows 5M a day, shared by several
-- projects).
--
-- The Review page asks which curated brands share shops with the brands waiting for review,
-- and which curated brands a shop with a suggested website carries. A shop often has hundreds
-- of pending brands from store-site scrapes and only a handful of curated ones, so going
-- through every link at those shops read tens of thousands of rows per page load (and starting
-- from every curated brand's links instead still read ~74k). This marks the links of curated
-- brands (review_status IS NULL, active, not merged) and indexes only those by shop, so the
-- page reads the few curated links at the shops it needs.
--
-- The mark is only a shortcut: the queries that use it still check the brand itself, so a
-- missed mark could leave a name out but never show a brand that isn't curated.

ALTER TABLE brand_stores ADD COLUMN curated INTEGER NOT NULL DEFAULT 0;

UPDATE brand_stores SET curated = 1
WHERE brand_id IN (SELECT id FROM brands WHERE review_status IS NULL AND active = 1 AND merged_into_id IS NULL);

-- Partial: holds only curated links (~11k of ~31k), store first so a shop's curated brands
-- are one index range
CREATE INDEX IF NOT EXISTS idx_brand_stores_curated ON brand_stores(store_id, brand_id) WHERE curated = 1;

-- Keep the mark current wherever a change comes from (the app, a migration or the D1 console).
-- A brand published, rejected, switched on or off, or merged: its links follow it.
CREATE TRIGGER IF NOT EXISTS brand_stores_curated_brand
AFTER UPDATE OF review_status, active, merged_into_id ON brands
WHEN (OLD.review_status IS NULL AND OLD.active = 1 AND OLD.merged_into_id IS NULL)
  IS NOT (NEW.review_status IS NULL AND NEW.active = 1 AND NEW.merged_into_id IS NULL)
BEGIN
  UPDATE brand_stores SET curated = (NEW.review_status IS NULL AND NEW.active = 1 AND NEW.merged_into_id IS NULL)
  WHERE brand_id = NEW.id;
END;

-- A new link to a curated brand. Links to pending brands (most new links, from scrapes) keep
-- the default and cost no extra write.
CREATE TRIGGER IF NOT EXISTS brand_stores_curated_insert
AFTER INSERT ON brand_stores
WHEN EXISTS (SELECT 1 FROM brands c WHERE c.id = NEW.brand_id
  AND c.review_status IS NULL AND c.active = 1 AND c.merged_into_id IS NULL)
BEGIN
  UPDATE brand_stores SET curated = 1 WHERE id = NEW.id;
END;

-- A link moved to another brand (brand merges repoint links): it takes the new brand's mark
CREATE TRIGGER IF NOT EXISTS brand_stores_curated_move
AFTER UPDATE OF brand_id ON brand_stores
WHEN OLD.brand_id IS NOT NEW.brand_id
BEGIN
  UPDATE brand_stores SET curated = COALESCE((SELECT c.review_status IS NULL AND c.active = 1 AND c.merged_into_id IS NULL
    FROM brands c WHERE c.id = NEW.brand_id), 0)
  WHERE id = NEW.id;
END;

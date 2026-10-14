-- Geocoding, store-site brand discovery, and store website suggestions.
-- Run: wrangler d1 execute brandmap --remote --file=migrations/004_store_discovery.sql

-- 'exact' (address or the shop itself was found), 'approx' (city centre),
-- 'manual' (admin-entered), 'failed' (nothing found). NULL = not tried yet.
ALTER TABLE stores ADD COLUMN geocode_status TEXT;
ALTER TABLE stores ADD COLUMN geocoded_at TEXT;
-- Last time the store's own website was scraped for the brands it carries
ALTER TABLE stores ADD COLUMN brands_scraped_at TEXT;
-- Website found by web search, waiting for an admin to accept or dismiss
ALTER TABLE stores ADD COLUMN suggested_website_url TEXT;
ALTER TABLE stores ADD COLUMN website_searched_at TEXT;

-- Brands discovered on store sites start as 'pending' (and inactive) until reviewed.
-- 'rejected' brands stay so later scrapes don't recreate them. NULL = curated brand.
ALTER TABLE brands ADD COLUMN review_status TEXT;

-- Store-site scrapes log against the store rather than a brand
ALTER TABLE scrape_logs ADD COLUMN store_id INTEGER REFERENCES stores(id) ON DELETE SET NULL;

-- Stores already holding coordinates came from seed data or locator APIs
UPDATE stores SET geocode_status = 'exact' WHERE lat IS NOT NULL AND lng IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_brands_review_status ON brands(review_status);

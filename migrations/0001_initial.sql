-- Baseline schema. Production already had all of this when D1 migrations were
-- adopted, so it was marked applied there by hand rather than run. That includes
-- brand_stores.mainline and brand_store_collabs, which were added to prod directly
-- (mainline via ALTER TABLE, which can't be guarded) before this file existed.
-- Add schema changes as new files: wrangler d1 migrations create brandmap <name>

PRAGMA foreign_keys=ON;

-- ─────────────────────────────────────────
-- BRANDS
-- ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS brands (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  slug        TEXT NOT NULL UNIQUE,
  website_url TEXT,
  store_locator_url TEXT,
  instagram_url TEXT,
  -- Scrape strategy: 'html_static' | 'stockist_api' | 'manual'
  scrape_strategy TEXT NOT NULL DEFAULT 'manual',
  sustainability_notes TEXT,
  tags        TEXT NOT NULL DEFAULT '[]', -- JSON array e.g. ["footwear","heritage"]
  active      INTEGER NOT NULL DEFAULT 1,
  include_in_global INTEGER NOT NULL DEFAULT 1,
  last_scraped_at TEXT,
  -- 'pending' = discovered on a store site, awaiting review; 'rejected'; NULL = curated
  review_status TEXT,
  review_note TEXT,           -- why enrichment published or rejected a discovered brand
  enriched_at TEXT,           -- last web-search fill-in of missing fields (worker/brand-enrich.ts)
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_brands_slug ON brands(slug);
CREATE INDEX IF NOT EXISTS idx_brands_active ON brands(active);
CREATE INDEX IF NOT EXISTS idx_brands_review_status ON brands(review_status);

-- ─────────────────────────────────────────
-- STORES
-- ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS stores (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT NOT NULL,
  slug         TEXT NOT NULL UNIQUE,
  address      TEXT,
  city         TEXT,
  state_region TEXT,
  country      TEXT NOT NULL DEFAULT 'US',
  postal_code  TEXT,
  lat          REAL,
  lng          REAL,
  website_url  TEXT,
  instagram_url TEXT,
  google_place_id TEXT,
  phone        TEXT,
  hours        TEXT,              -- JSON object keyed by day
  is_online_only INTEGER NOT NULL DEFAULT 0,
  active       INTEGER NOT NULL DEFAULT 1,
  geocode_status TEXT,            -- 'exact' | 'approx' | 'manual' | 'failed'; NULL = not tried
  geocoded_at  TEXT,
  brands_scraped_at TEXT,         -- last scrape of the store's own site for brands
  suggested_website_url TEXT,     -- found by web search, awaiting admin review
  website_searched_at TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_stores_slug ON stores(slug);
CREATE INDEX IF NOT EXISTS idx_stores_country ON stores(country);
CREATE INDEX IF NOT EXISTS idx_stores_coords ON stores(lat, lng);

-- ─────────────────────────────────────────
-- BRAND <-> STORE RELATIONSHIP
-- ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS brand_stores (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  brand_id   INTEGER NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  store_id   INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  confirmed  INTEGER NOT NULL DEFAULT 1, -- 0 = scraped/unverified, 1 = confirmed
  source     TEXT DEFAULT 'manual',      -- 'manual' | 'scraped' | 'seed' | 'store_site'
  relationship TEXT NOT NULL DEFAULT 'stockist', -- 'stockist' | 'own' (brand's own shop)
  mainline   INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(brand_id, store_id)
);

CREATE INDEX IF NOT EXISTS idx_brand_stores_brand ON brand_stores(brand_id);
CREATE INDEX IF NOT EXISTS idx_brand_stores_store ON brand_stores(store_id);

-- ─────────────────────────────────────────
-- BRAND COLLABS AT A STORE
-- ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS brand_store_collabs (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  brand_store_id   INTEGER NOT NULL REFERENCES brand_stores(id) ON DELETE CASCADE,
  partner_name     TEXT NOT NULL,
  partner_brand_id INTEGER REFERENCES brands(id) ON DELETE SET NULL,
  store_exclusive  INTEGER NOT NULL DEFAULT 0,
  source_label     TEXT,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(brand_store_id, partner_name)
);

CREATE INDEX IF NOT EXISTS idx_brand_store_collabs_link ON brand_store_collabs(brand_store_id);
CREATE INDEX IF NOT EXISTS idx_brand_store_collabs_partner ON brand_store_collabs(partner_brand_id);

-- ─────────────────────────────────────────
-- SCRAPE LOG
-- ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS scrape_logs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  brand_id   INTEGER REFERENCES brands(id) ON DELETE SET NULL,
  store_id   INTEGER REFERENCES stores(id) ON DELETE SET NULL, -- set for store-site scrapes
  status     TEXT NOT NULL, -- 'success' | 'error' | 'skipped'
  stores_found    INTEGER DEFAULT 0,
  stores_added    INTEGER DEFAULT 0,
  stores_updated  INTEGER DEFAULT 0,
  message    TEXT,
  ran_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_scrape_logs_brand ON scrape_logs(brand_id);
CREATE INDEX IF NOT EXISTS idx_scrape_logs_ran_at ON scrape_logs(ran_at DESC);

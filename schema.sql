-- Brandmap Schema
-- Run: wrangler d1 execute brandmap --file=schema.sql

PRAGMA journal_mode=WAL;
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
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_brands_slug ON brands(slug);
CREATE INDEX IF NOT EXISTS idx_brands_active ON brands(active);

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
  source     TEXT DEFAULT 'manual',      -- 'manual' | 'scraped' | 'seed'
  relationship TEXT NOT NULL DEFAULT 'stockist', -- 'stockist' | 'own' (brand's own shop)
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(brand_id, store_id)
);

CREATE INDEX IF NOT EXISTS idx_brand_stores_brand ON brand_stores(brand_id);
CREATE INDEX IF NOT EXISTS idx_brand_stores_store ON brand_stores(store_id);

-- ─────────────────────────────────────────
-- SCRAPE LOG
-- ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS scrape_logs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  brand_id   INTEGER REFERENCES brands(id) ON DELETE SET NULL,
  status     TEXT NOT NULL, -- 'success' | 'error' | 'skipped'
  stores_found    INTEGER DEFAULT 0,
  stores_added    INTEGER DEFAULT 0,
  stores_updated  INTEGER DEFAULT 0,
  message    TEXT,
  ran_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_scrape_logs_brand ON scrape_logs(brand_id);
CREATE INDEX IF NOT EXISTS idx_scrape_logs_ran_at ON scrape_logs(ran_at DESC);

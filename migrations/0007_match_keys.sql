-- Match keys for finding duplicate stores and brands (app/lib/match.ts). Computed in the
-- worker, not SQL: they fold accents, entities and city aliases. Rows written before this
-- migration have NULL keys until the daily maintenance backfill (task match_keys) fills them.
ALTER TABLE stores ADD COLUMN match_key TEXT;  -- storeMatchKey(name, city)
ALTER TABLE stores ADD COLUMN city_key TEXT;   -- cityKey(city); NULL when missing or non-Latin
ALTER TABLE brands ADD COLUMN match_key TEXT;  -- brandMatchKey(name)

CREATE INDEX IF NOT EXISTS idx_stores_match_key ON stores(match_key, country);
CREATE INDEX IF NOT EXISTS idx_brands_match_key ON brands(match_key);

-- Stores a scrape couldn't tell apart: the new row was saved, and these existing rows
-- may be the same shop. Waiting for an admin to merge or dismiss.
CREATE TABLE IF NOT EXISTS store_match_candidates (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id     INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  candidate_id INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  reason       TEXT NOT NULL,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(store_id, candidate_id)
);

CREATE INDEX IF NOT EXISTS idx_store_match_candidates_candidate ON store_match_candidates(candidate_id);

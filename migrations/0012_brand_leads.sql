-- Lead counts for pending brands (worker/brand-triage.ts). Ranking every pending brand reads
-- every store and link (about 190k rows on production), so it runs once a night and saves each
-- brand's counts here; /admin/review and the research queue read these rows instead.
--   store_count: retailers carrying the brand (a chain's branches count once)
--   good_store_count: of those, retailers carrying GOOD_STORE_MIN or more curated brands
--   store_names: up to three stores carrying it, best first, joined with char(31)
-- A pending brand with no row was found since the last ranking.
CREATE TABLE IF NOT EXISTS brand_leads (
  brand_id INTEGER PRIMARY KEY REFERENCES brands(id) ON DELETE CASCADE,
  store_count INTEGER NOT NULL DEFAULT 0,
  good_store_count INTEGER NOT NULL DEFAULT 0,
  store_names TEXT
);

-- When the ranking last ran: one row, written by every ranking. The review page ranks on its
-- own only when this is missing (right after this migration), not whenever brand_leads is empty.
CREATE TABLE IF NOT EXISTS lead_rankings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  ranked_at TEXT NOT NULL
);

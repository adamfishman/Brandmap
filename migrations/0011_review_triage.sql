-- Review triage (/admin/review). All nullable, so the code already deployed ignores them.
--   brands.fit_score: 0-100 from brand research (worker/brand-enrich.ts). Discovered brands
--     scoring in the middle stay pending as close calls for an admin to publish or reject.
--   brands.auto_published_at: when research published a discovered brand on its own, so the
--     review page can list recent ones to spot-check.
--   stores.suggested_website_source / _confidence: where a suggested website came from
--     ('osm' | 'ai') and the search's confidence ('high' | 'medium'), to sort the suggestions.
ALTER TABLE brands ADD COLUMN fit_score INTEGER;
ALTER TABLE brands ADD COLUMN auto_published_at TEXT;
ALTER TABLE stores ADD COLUMN suggested_website_source TEXT;
ALTER TABLE stores ADD COLUMN suggested_website_confidence TEXT;

CREATE INDEX IF NOT EXISTS idx_brands_auto_published ON brands(auto_published_at);

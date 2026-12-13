-- US shops and brands first (worker/maintenance.ts, worker/brand-triage.ts, /admin/review).
--   brand_leads.us_store_count: of the retailers carrying a pending brand, those in the US.
-- brand_leads now holds every pending brand, close calls included, so the review page can put
-- close calls stocked at US shops first without counting their stores on each page load.
-- The next nightly ranking fills the new column (a one-time write of about one row per
-- pending brand stocked in the US).
ALTER TABLE brand_leads ADD COLUMN us_store_count INTEGER NOT NULL DEFAULT 0;

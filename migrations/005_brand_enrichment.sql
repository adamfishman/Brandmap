-- Brands get filled in (website, locator, description, tags) by web search; see worker/brand-enrich.ts.
-- Run: wrangler d1 execute brandmap --remote --file=migrations/005_brand_enrichment.sql
ALTER TABLE brands ADD COLUMN enriched_at TEXT;
-- Why a discovered brand was published or auto-rejected (fast fashion, not a brand, …)
ALTER TABLE brands ADD COLUMN review_note TEXT;

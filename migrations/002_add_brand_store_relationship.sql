-- Run: wrangler d1 execute brandmap --remote --file=migrations/002_add_brand_store_relationship.sql
-- 'stockist' = independent retailer carrying the brand; 'own' = the brand's own shop
ALTER TABLE brand_stores ADD COLUMN relationship TEXT NOT NULL DEFAULT 'stockist';

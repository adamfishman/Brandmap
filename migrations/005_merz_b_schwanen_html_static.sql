-- Merz b. Schwanen's store locator is a server-rendered list the scraper now parses.
-- Run: wrangler d1 execute brandmap --remote --file=migrations/005_merz_b_schwanen_html_static.sql
UPDATE brands SET scrape_strategy = 'html_static' WHERE slug = 'merz-b-schwanen' AND scrape_strategy = 'manual';

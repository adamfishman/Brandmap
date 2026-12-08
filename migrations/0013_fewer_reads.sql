-- Fewer D1 row reads from background jobs (D1's free tier allows 5M a day, shared by
-- several projects).

-- 1. A version number for the brand list. Store-site brand scrapes (worker/store-brands.ts)
-- keep the list in memory between queue messages and reload it only when this number has
-- moved, instead of reading every brand (~8.5k rows) for every store. Bumped by any insert,
-- delete, or change to a brand's name, slug, review status or merge, wherever it comes from
-- (the app, a migration, or SQL run in the D1 console).
CREATE TABLE IF NOT EXISTS data_versions (
  name TEXT PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO data_versions (name, version) VALUES ('brands', 0);

CREATE TRIGGER IF NOT EXISTS brands_version_insert AFTER INSERT ON brands
BEGIN
  UPDATE data_versions SET version = version + 1 WHERE name = 'brands';
END;

CREATE TRIGGER IF NOT EXISTS brands_version_delete AFTER DELETE ON brands
BEGIN
  UPDATE data_versions SET version = version + 1 WHERE name = 'brands';
END;

CREATE TRIGGER IF NOT EXISTS brands_version_update
AFTER UPDATE OF name, slug, review_status, merged_into_id ON brands
WHEN OLD.name IS NOT NEW.name OR OLD.slug IS NOT NEW.slug
  OR OLD.review_status IS NOT NEW.review_status OR OLD.merged_into_id IS NOT NEW.merged_into_id
BEGIN
  UPDATE data_versions SET version = version + 1 WHERE name = 'brands';
END;

-- 2. A brand website's host ("https://www.Foo.com/x" -> "foo.com", as hostOf in app/lib/url.ts
-- for http(s) URLs), indexed, so enrichment's same-website check is one index lookup instead
-- of a LIKE '%host%' scan of every brand. Computed by SQLite, so every write keeps it current.
ALTER TABLE brands ADD COLUMN website_host TEXT GENERATED ALWAYS AS (
  CASE WHEN lower(trim(website_url)) LIKE 'http://%' OR lower(trim(website_url)) LIKE 'https://%' THEN NULLIF(substr((replace(replace(replace(replace((CASE WHEN substr(lower(trim(website_url)), instr(lower(trim(website_url)), '://') + 3) LIKE 'www.%' THEN substr(substr(lower(trim(website_url)), instr(lower(trim(website_url)), '://') + 3), 5) ELSE substr(lower(trim(website_url)), instr(lower(trim(website_url)), '://') + 3) END), '?', '/'), '#', '/'), ':', '/'), '\', '/') || '/'), 1, instr((replace(replace(replace(replace((CASE WHEN substr(lower(trim(website_url)), instr(lower(trim(website_url)), '://') + 3) LIKE 'www.%' THEN substr(substr(lower(trim(website_url)), instr(lower(trim(website_url)), '://') + 3), 5) ELSE substr(lower(trim(website_url)), instr(lower(trim(website_url)), '://') + 3) END), '?', '/'), '#', '/'), ':', '/'), '\', '/') || '/'), '/') - 1), '') END
) VIRTUAL;
CREATE INDEX IF NOT EXISTS idx_brands_website_host ON brands(website_host);

-- 3. Brave searches made each month (worker/brave.ts), so the monthly cap is one row to read
-- instead of a sum over this month's usage events on every search. Starts from what
-- ai_usage_events has recorded this month.
CREATE TABLE IF NOT EXISTS brave_search_months (
  month TEXT PRIMARY KEY,          -- 'YYYY-MM', UTC
  searches INTEGER NOT NULL DEFAULT 0
);
INSERT OR IGNORE INTO brave_search_months (month, searches)
SELECT strftime('%Y-%m', 'now'), COALESCE(SUM(web_search_requests), 0) FROM ai_usage_events
WHERE search_provider = 'brave' AND created_at >= date('now', 'start of month');

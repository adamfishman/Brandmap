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

-- 2. A brand website's host, indexed, so enrichment's same-website check is one index lookup
-- instead of a LIKE '%host%' scan of every brand. Worked out as hostOf (app/lib/url.ts) does
-- with new URL() for http(s) URLs, in four generated columns so each step stays readable:
--   website_url_norm:  lowercased, tabs and line breaks removed, trimmed
--   website_authority: after "http(s):" and any slashes, up to the path, query or fragment
--   website_hostport:  after the last "@", as new URL() splits off user info
--   website_host:      without the port or "www." ("https://u@www.Foo.com:81/x" -> "foo.com")
-- It matches hostOf for plain ASCII hosts, which is every brand website so far; it doesn't
-- punycode a non-ASCII host or decode %-escapes, so such a site would only match itself.
-- Virtual, so SQLite computes them on read and every write keeps them current.
ALTER TABLE brands ADD COLUMN website_url_norm TEXT GENERATED ALWAYS AS (
  lower(trim(replace(replace(replace(website_url, char(9), ''), char(10), ''), char(13), '')))
) VIRTUAL;
ALTER TABLE brands ADD COLUMN website_authority TEXT GENERATED ALWAYS AS (
  CASE WHEN website_url_norm LIKE 'http:%' OR website_url_norm LIKE 'https:%' THEN substr((replace(replace(replace(ltrim(substr(website_url_norm, instr(website_url_norm, ':') + 1), '/\'), '\', '/'), '?', '/'), '#', '/') || '/'), 1, instr((replace(replace(replace(ltrim(substr(website_url_norm, instr(website_url_norm, ':') + 1), '/\'), '\', '/'), '?', '/'), '#', '/') || '/'), '/') - 1) END
) VIRTUAL;
-- rtrim(a, <a without its "@"s>) leaves everything up to the last "@" ('' when there is none)
ALTER TABLE brands ADD COLUMN website_hostport TEXT GENERATED ALWAYS AS (
  substr(website_authority, length(rtrim(website_authority, replace(website_authority, '@', ''))) + 1)
) VIRTUAL;
ALTER TABLE brands ADD COLUMN website_host TEXT GENERATED ALWAYS AS (
  NULLIF(CASE WHEN substr(website_hostport || ':', 1, instr(website_hostport || ':', ':') - 1) LIKE 'www.%' THEN substr(substr(website_hostport || ':', 1, instr(website_hostport || ':', ':') - 1), 5) ELSE substr(website_hostport || ':', 1, instr(website_hostport || ':', ':') - 1) END, '')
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

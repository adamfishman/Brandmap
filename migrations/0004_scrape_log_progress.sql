-- Scrape logs are written when a scrape starts (status 'running') and updated when it
-- ends, so the admin can see what's running now (worker/scrape-log.ts). ran_at is the
-- start time; finished_at is set when the scrape ends with 'success', 'error' or 'skipped'.
-- 'timeout' marks a run whose worker stopped first; its finished_at stays NULL.
ALTER TABLE scrape_logs ADD COLUMN finished_at TEXT;

-- Earlier rows were written once, at the end
UPDATE scrape_logs SET finished_at = ran_at WHERE finished_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_scrape_logs_running ON scrape_logs(ran_at) WHERE status = 'running';

-- Brave searches made each month by each AI task (worker/brave.ts), so each task can be held
-- to its share of BRAVE_MONTHLY_SEARCHES (BRAVE_TASK_SEARCHES). brave_search_months keeps the
-- month's total. Starts from what ai_usage_events has recorded this month.
CREATE TABLE IF NOT EXISTS brave_search_task_months (
  month TEXT NOT NULL,             -- 'YYYY-MM', UTC
  task TEXT NOT NULL,
  searches INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (month, task)
);
INSERT OR IGNORE INTO brave_search_task_months (month, task, searches)
SELECT strftime('%Y-%m', 'now'), task, SUM(web_search_requests) FROM ai_usage_events
WHERE search_provider = 'brave' AND created_at >= date('now', 'start of month')
GROUP BY task;

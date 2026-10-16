-- AI model settings and usage (worker/ai-models.ts, /admin/ai-models, /admin/ai-usage)

-- Models an admin can pick for an AI task. Added from /admin/ai-models out of Anthropic's
-- Models API, so a new Claude model needs no deploy. Prices are USD per million tokens
-- (the API doesn't publish prices, so they're entered by hand).
CREATE TABLE IF NOT EXISTS ai_models (
  id                TEXT PRIMARY KEY,  -- API model ID, e.g. claude-haiku-5-5
  label             TEXT NOT NULL,
  input_price       REAL NOT NULL,
  output_price      REAL NOT NULL,
  cache_write_price REAL NOT NULL,     -- 5-minute cache writes
  cache_read_price  REAL NOT NULL,
  web_search_tool   TEXT NOT NULL DEFAULT 'web_search_20250305', -- tool type this model takes
  efforts           TEXT NOT NULL DEFAULT '[]', -- JSON array of effort levels the API says it supports
  active            INTEGER NOT NULL DEFAULT 1, -- 0 = hidden from the picker; tasks on it use their default
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT OR IGNORE INTO ai_models (id, label, input_price, output_price, cache_write_price, cache_read_price, web_search_tool, efforts) VALUES
  ('claude-haiku-5-5',  'Claude Haiku 5.5',  0.10,  0.50, 0.125, 0.01, 'web_search_20250305', '["low","medium","high","xhigh","max"]'),
  ('claude-sonnet-5-5', 'Claude Sonnet 5.5', 2.00, 10.00, 2.50,  0.20, 'web_search_20260209', '["low","medium","high","xhigh","max"]'),
  ('claude-opus-5-5',   'Claude Opus 5.5',   4.00, 20.00, 5.00,  0.20, 'web_search_20260209', '["low","medium","high","xhigh","max"]');

-- Model and effort per task (keys of AI_TASKS). No row = the task's default.
CREATE TABLE IF NOT EXISTS ai_task_settings (
  task       TEXT PRIMARY KEY,
  model      TEXT NOT NULL REFERENCES ai_models(id),
  effort     TEXT,               -- NULL for a model without effort levels
  updated_by TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Audit trail for the two tables above
CREATE TABLE IF NOT EXISTS ai_setting_changes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  change     TEXT NOT NULL,
  changed_by TEXT,
  changed_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_ai_setting_changes_at ON ai_setting_changes(changed_at DESC);

-- One row per Claude API call, with the token counts from the response's usage block.
-- cost_usd is priced when recorded, so later price edits don't rewrite history.
CREATE TABLE IF NOT EXISTS ai_usage_events (
  id                          INTEGER PRIMARY KEY AUTOINCREMENT,
  task                        TEXT NOT NULL,
  model                       TEXT NOT NULL,
  effort                      TEXT,
  input_tokens                INTEGER NOT NULL DEFAULT 0,
  output_tokens               INTEGER NOT NULL DEFAULT 0,
  cache_creation_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_input_tokens     INTEGER NOT NULL DEFAULT 0,
  web_search_requests         INTEGER NOT NULL DEFAULT 0,
  cost_usd                    REAL,    -- NULL when the model had no price
  brand_id                    INTEGER REFERENCES brands(id) ON DELETE SET NULL,
  store_id                    INTEGER REFERENCES stores(id) ON DELETE SET NULL,
  created_at                  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_ai_usage_events_created ON ai_usage_events(created_at);
CREATE INDEX IF NOT EXISTS idx_ai_usage_events_task ON ai_usage_events(task, created_at);

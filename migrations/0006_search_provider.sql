-- Which search provider ran a call's web searches (a Claude web search tool version, or a
-- Workers AI provider such as ceramic or brave). NULL when the call made no searches.
-- Brave searches are capped per month (BRAVE_MONTHLY_SEARCHES), counted from this column.
ALTER TABLE ai_usage_events ADD COLUMN search_provider TEXT;

-- Earlier calls ran on whatever the model was set to then; the current setting is the best guess
UPDATE ai_usage_events SET search_provider = (
  SELECT m.web_search_tool FROM ai_models m WHERE m.id = ai_usage_events.model
) WHERE web_search_requests > 0;

CREATE INDEX IF NOT EXISTS idx_ai_usage_events_search ON ai_usage_events(search_provider, created_at);

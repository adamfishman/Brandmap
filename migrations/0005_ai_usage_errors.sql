-- Failed AI calls are recorded too, so /admin/ai-usage shows them: error holds the provider's
-- message (e.g. a 400 for a low credit balance). NULL for a call that returned an answer.
-- A failed call keeps whatever tokens it used before failing; a rejected request has none.
ALTER TABLE ai_usage_events ADD COLUMN error TEXT;

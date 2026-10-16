-- Cloudflare Workers AI as a second provider for AI tasks (worker/workers-ai.ts).
-- Its models are added to the picker here, but no task moves: every task stays on its
-- Claude default until an admin switches it at /admin/ai-models.

-- 'anthropic' (Claude Messages API) or 'workers_ai' (the AI binding). For Workers AI models,
-- web_search_tool holds the Web Search API provider instead: ceramic, linkup or exa.
ALTER TABLE ai_models ADD COLUMN provider TEXT NOT NULL DEFAULT 'anthropic';

-- Neurons a Workers AI call used: the unit of its 10,000-a-day free allowance. NULL for Claude.
ALTER TABLE ai_usage_events ADD COLUMN neurons REAL;

-- Prices from developers.cloudflare.com/workers-ai/platform/pricing (USD per million tokens).
-- Both models are open to the Workers Free plan and take function calling, for web search.
INSERT OR IGNORE INTO ai_models (id, label, provider, input_price, output_price, cache_write_price, cache_read_price, web_search_tool, efforts) VALUES
  ('@cf/google/gemma-4-26b-a4b-it', 'Gemma 4 26B (Workers AI)', 'workers_ai', 0.10, 0.30, 0, 0, 'ceramic', '[]'),
  ('@cf/zai-org/glm-4.7-flash',     'GLM 4.7 Flash (Workers AI)', 'workers_ai', 0.06, 0.40, 0, 0, 'ceramic', '[]');

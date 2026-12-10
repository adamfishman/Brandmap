-- Scraper recipes (worker/recipe.ts): how to read a brand's stockist page without a model,
-- written once by the model and checked against its own reading of the page.
--   use_recipe            1: scrapes read this brand's page with a recipe (writing one first)
--   scrape_recipe         the recipe, as JSON (the latest one written, kept when it failed too)
--   scrape_recipe_status  'ok' (weekly scrapes follow it) or 'failed' (the model reads the page)
--   scrape_recipe_note    how the last check or run went, for the admin
--   scrape_recipe_stores  shops the recipe found last time, to notice the page changing
--   scrape_recipe_at      when the recipe was last written
ALTER TABLE brands ADD COLUMN use_recipe INTEGER NOT NULL DEFAULT 0;
ALTER TABLE brands ADD COLUMN scrape_recipe TEXT;
ALTER TABLE brands ADD COLUMN scrape_recipe_status TEXT;
ALTER TABLE brands ADD COLUMN scrape_recipe_note TEXT;
ALTER TABLE brands ADD COLUMN scrape_recipe_stores INTEGER;
ALTER TABLE brands ADD COLUMN scrape_recipe_at TEXT;

-- The first two brands read this way: their pages were read by the model, which named their
-- shops differently each week (cleanup-kapital-fullcount-1, Dec 10 2026). More can be switched
-- on from the brand's admin page.
UPDATE brands SET use_recipe = 1 WHERE slug IN ('full-count', 'kapital') AND scrape_strategy = 'html_static';

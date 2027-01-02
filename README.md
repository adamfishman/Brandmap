# Brandmap

Find the brands you love, wherever you travel. A store locator for independent, heritage, and sustainable brands — built on React Router, Cloudflare Workers, and D1.

Live at [brandmap.fishman.lol](https://brandmap.fishman.lol).

## What it does

Brandmap aggregates retailer locations for curated brands (Yuketen, orSlow, Gitman Vintage, etc.) and displays them on an interactive map. Store data is kept fresh via a weekly scraper that either parses HTML with Claude or calls the Stockist.app API directly.

## Tech stack

- **React Router** (framework mode, the successor to Remix) — SSR framework
- **Cloudflare Workers** — compute
- **Cloudflare D1** (SQLite) — database
- **Vite** — build tool
- **Leaflet / react-leaflet** — maps
- **Claude API** — store locator extraction, store-site brand lists, website search and brand enrichment (model per task, set in admin; Claude Haiku 5.5 by default)
- **Cloudflare Workers AI** — optional second provider for the same tasks, picked per task in admin; no task uses it by default

## Project structure

```
app/
  routes/         # React Router routes (public + admin)
  lib/
    db.server.ts  # All D1 queries
    auth.server.ts
    types.ts
  components/     # React components (StoreMap, etc.)
worker/
  index.ts        # Worker entry point (fetch + scheduled handlers)
  scraper.ts      # Scraping logic for all brands
migrations/       # D1 schema migrations, applied in filename order
seed.sql          # Initial brands, stores, and links
cloudflare.config.ts  # Cloudflare config (D1 binding, cron, env vars)
```

## Local development

```bash
npm install
npm run dev       # Vite dev server at http://localhost:5173
```

The dev server runs the worker in Cloudflare's local runtime (`@cloudflare/vite-plugin`), with a local SQLite-backed D1.

Workers AI only runs remotely, so dev leaves it off and needs no Cloudflare login. Tasks set to a Workers AI model fail in dev unless you start it with `REMOTE_BINDINGS=1 npm run dev` while logged in to Cloudflare (`npx cf auth login`); those calls run on, and bill, your Cloudflare account.

## Tests and coverage

```bash
npm test                 # vitest
npm run test:coverage    # same, with v8 coverage and the floor check
npm run typecheck
```

`vitest.config.ts` sets coverage floors (`coverage.thresholds`) over `app/` and `worker/`. CI fails a
PR or deploy that drops below any of them, and PRs get a coverage comment. Running
`npm run test:coverage` locally raises the floors to the new whole-number coverage whenever it
improves, and never lowers them; commit the updated config with your tests.

## Database setup

The schema lives in `migrations/` and is managed with [D1 migrations](https://developers.cloudflare.com/d1/reference/migrations/). Wrangler records applied files in the database's `d1_migrations` table and only runs new ones.

For local dev:

```bash
npm run db:migrate:local
npm run db:seed:local   # applies seed.sql once (tracked in its own d1_seed table)
```

Production migrations run automatically on deploy (`.github/workflows/deploy.yml` applies them before `cf deploy`). To run them by hand: `npm run db:migrate:remote`.

To change the schema, add a migration rather than editing an existing one:

```bash
npx cf d1 migrations create add_something   # creates migrations/000N_add_something.sql
npm run db:migrate:local
```

Migrations run before the new code goes live, so keep them compatible with the code that's already deployed (add columns with defaults; drop old ones in a later release). Tests build their database from the same migrations (`tests/mocks/d1.ts`).

## Environment variables

Set these as Worker secrets (not in `cloudflare.config.ts`):

```bash
wrangler secret put ANTHROPIC_API_KEY --name brandmap      # Required for every Claude task (scraping, website search, enrichment)
wrangler secret put BRAVE_SEARCH_API_KEY --name brandmap   # Only for Workers AI models set to search with Brave
```

`ENVIRONMENT`, `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`, `AI_GATEWAY_ID`, `WORKERS_AI_DAILY_NEURONS`, `BRAVE_MONTHLY_SEARCHES` and `BRAND_RESEARCH_DAILY` are set in `cloudflare.config.ts` under `worker.env`.

## Deploying

```bash
npm run deploy    # runs: npm run build && cf deploy --prebuilt
```

## Admin

The `/admin` routes are protected by Cloudflare Access. Create an Access application for `/admin/*`, then set `CF_ACCESS_TEAM_DOMAIN` (e.g. `yourteam.cloudflareaccess.com`) and `CF_ACCESS_AUD` (the application's Audience tag) in `cloudflare.config.ts`. The worker verifies the Access JWT on every `/admin` request and returns 503 until both are set. `workersDev` is disabled because that hostname bypasses Access. From there you can:

- **Create a brand** — `/admin/brands/new`
  - Set `scrape_strategy` to control how stores are fetched (see below)
  - Set `store_locator_url` to the page the scraper should hit
- **Edit a brand** — `/admin/brands/{id}` — update fields, link/unlink stores manually
- **Create/edit stores** — `/admin/stores/new` and `/admin/stores/{id}`
- **Review discoveries** — `/admin/review` — decide close calls, watch what's waiting for research, spot-check automatic publishes, override auto-rejected brands, and accept or dismiss suggested store websites (see [Reviewing discovered brands](#reviewing-discovered-brands))
- **Map unconfirmed links** — `/admin/map` — stores with a brand link that came from a scrape and hasn't been confirmed (`brand_stores.confirmed = 0`), active stores and brands only; new ones show within 6 hours. Confirm or remove a link from the shop's popup, or confirm all of a shop's or a brand's at once. Decisions are kept in `link_reviews` (migration `0022`), and scrapes don't add a removed link back; linking the two by hand does
- **View scrape logs** — `/admin/logs` — brand stockist and store-site scrapes, including the ones running now
- **Choose AI models** — `/admin/ai-models` — model and effort per AI task, and the list of models to choose from
- **See AI usage** — `/admin/ai-usage` — tokens, web searches and estimated cost per task and model

## Scrape strategies

Each brand has a `scrape_strategy` that controls how its stores are sourced:

| Strategy | How it works |
|---|---|
| `html_static` | Fetches `store_locator_url`, cleans the HTML, sends it to the `brand_stockists` model to extract store locations as JSON. Pages longer than 12,000 characters are read in overlapping parts, one AI call each, up to six (72,000 characters); stores found in more than one part are saved once. If a part fails, the stores from the others are still saved and the scrape is logged as an error naming the part. Before this, everything past the first 12,000 characters was dropped (about half of Full Count's list). Two list layouts are read directly instead, with no model re-wording names and cities each week: the `stockists__` list (Merz b. Schwanen) and the `add_area` tables (Sugar Cane's page, `worker/area-tables.ts`). In the tables, Japanese shops are read whole, with the city looked up from the address in `worker/jp-municipalities.ts` (generated by `scripts/build-jp-municipalities.ts`); for shops outside Japan the model is asked only for the city, region and country. |
| `stockist_api` | Calls the Stockist.app JSON API directly using a per-brand key |
| `manual` | No scraping — stores are linked manually via the admin UI |

To add a brand that uses `stockist_api`, add its slug → Stockist key mapping in `getStockistKey()` in `worker/scraper.ts`. The key is found in the Stockist embed URL on the brand's site: `stockist.co/api/v1/{KEY}/...`

Scraped stores are inserted into `brand_stores` with `source='scraped'` and `confirmed=0`. Manually linked stores use `source='manual'` and `confirmed=1`.

## Triggering a scrape

Brand stockist scrapes and store-site brand scrapes run from a Cloudflare Queue, `brandmap-scrapes` (`worker/scrape-queue.ts`). Starting one sends a message and returns at once; nothing depends on a page staying open. The worker's queue handler then runs each brand or store as its own invocation, one at a time, with up to 15 minutes and its own 50-subrequest budget on the Workers Free plan. A delivery whose invocation dies is retried. A site that rate-limits the scrape (429, which Shopify does to Workers in bursts) doesn't fail it: the message goes back to the queue after 5 minutes, then 15, then an hour (honoring a longer `Retry-After`), and the log row stays `queued` with the reason meanwhile. It fails only if the last try is rate-limited too. Each scrape costs about three queue operations, against the Free plan's 10,000 a day.

Three things send scrapes, and a brand that already has one queued or running isn't sent again:
- **Weekly:** the cron every Monday at 2am UTC (`cloudflare.config.ts`) queues every scrapable brand.
- **Dashboard:** "Run Scrape Now" queues every scrapable brand.
- **Brand page:** "Scrape Now" queues that brand.

The queue must exist before a deploy that binds to it. The deploy workflow creates it if missing, which needs **Queues Edit** on the `CLOUDFLARE_API_TOKEN`; or create it once with `npx wrangler queues create brandmap-scrapes`. To run the weekly cron by hand: `npx wrangler dispatch-event scheduled --trigger "0 2 * * 1"`.

Check scrapes at `/admin/logs` (`worker/scrape-log.ts`). A queued scrape gets its row as `queued` when it's sent; it becomes `running` when the queue handler starts it (`ran_at` resets to the start) and gets its outcome (`success`, `error` or `skipped`), counts and `finished_at` when it ends. Rows that never finish read as "timed out", and the next scrape marks them `timeout`: one running for over 15 minutes (the worker was stopped), or one queued for over 24 hours (the queue's retention on the Free plan, so it never ran).

## Store data maintenance

A daily cron (4am UTC) works through these backlogs in time-boxed batches (`worker/maintenance.ts`). Each can also be run from the admin dashboard, which loops one small batch per request, or for a single store from its admin page. Store-site scrapes are only sent to the scrape queue by all three (40 stores a day from the cron), and run from there one store at a time, with the same retry-later on 429; a store already queued or being scraped isn't sent again or counted as pending.

The cron also only queues website searches (25 stores a day) and brand enrichments (100 brands a day), one message per store or brand, so each AI call runs in its own invocation with its own 50-subrequest budget. Run in a single cron invocation they used up its 50 subrequests within the first few items and every later call failed. A queued item that's since been done is skipped; one that fails stays pending and is queued again the next day. Geocoding still runs in the cron itself, 12 stores a day (up to three Nominatim requests each).

A batch stops at the first error that every later item would hit too: no Anthropic credits or a bad API key, no AI Gateway credits for Workers AI searches (402), no Brave key (or Brave refusing it) or the month's Brave searches used up, the day's Workers AI neurons used up, or the invocation's subrequests used up. The dashboard shows the error and stops looping. Queued items skip a task for an hour after its latest call failed that way, so a backlog records one failure instead of one per item.

| Task | What it does |
|---|---|
| Research discovered brands | Queues research for the best unresearched leads, `BRAND_RESEARCH_DAILY` a day (10 in `cloudflare.config.ts`; `0` turns it off). See below. |
| Geocode | Fills `lat`/`lng` from OpenStreetMap Nominatim (1 request/sec): street address first, then the shop by name in its city, then the city centre. `stores.geocode_status` records `exact`, `approx` (city centre — drawn as a dashed circle on the map), `manual` (edited in admin) or `failed`. Clear a store's coordinates in admin to re-queue it. When the hit is the shop itself (a shop-like place whose name matches), its OpenStreetMap id goes in `stores.osm_id` (`node/123`; migration `0018`); the website search saves it the same way. Two live stores with the same id show up on `/admin/duplicates` for review (R-osm), never merged automatically, since a name search can land two branches of a chain on one shop. |
| Find websites | For stores with no website, OpenStreetMap is asked first: one Nominatim lookup of the shop by name in its city (`osmStoreWebsite` in `worker/geocode.ts`), taking its `website` (or `contact:website`) tag if the place is a shop whose name matches. That costs no AI call or search. Otherwise the AI with web search looks for the store's own site. Results land in `stores.suggested_website_url`, with where they came from (`osm` or `ai`) and the AI's confidence (`high` or `medium`) in `suggested_website_source` and `suggested_website_confidence` (migration `0011`), and wait in `/admin/review`; nothing is applied automatically. Each store is searched once. |
| Scrape store sites | Reads a store's website for the brands it carries: Shopify's public `/products.json` vendor list when available, otherwise Claude reads the store's brands/designers page. Known brands are linked with `source='store_site'`, `confirmed=0`; unknown brands are created hidden with `review_status='pending'`. Stores are re-scraped every 30 days. |
| Enrich brands | The AI with web search fills in a brand's website, Instagram, store locator, description and tags (`worker/brand-enrich.ts`). Wikidata is asked first (`worker/wikidata.ts`, free and keyless): if it has an item with the brand's name whose description reads like a brand or maker, its official website and Instagram go into the prompt for the AI to check, and the AI gets 2 searches instead of 4. The AI still runs, since it judges the fit and finds the store locator. The daily batch only does this for curated brands with blank fields. Brands discovered on store sites are researched too, but only the day's best leads (see [Reviewing discovered brands](#reviewing-discovered-brands)), or one you pick on `/admin/review`. Research gives a discovered brand a fit score from 0 to 100 (`brands.fit_score`) and a one-line reason (`review_note`). At 75 or more it is published automatically (`auto_published_at` is set); under 40, or not a brand at all, it is rejected; in between it stays pending as a close call for you to decide. A discovered brand whose website matches an existing brand is merged into it. Curated brands only get empty fields filled and are never rejected. Each brand is enriched once; "Fill in from web" on a brand's admin page runs it again. |

Auto-rejected brands are listed on `/admin/review` with their reason; "Publish anyway" (or switching the brand to active) overrides it. Store scrapes keep linking rejected brands, hidden, so an override restores all their stores. Enrichment saves a brand's store locator URL but leaves `scrape_strategy` as `manual`; set it in admin to add the brand to the weekly stockist scrape.

### Reviewing discovered brands

`/admin/review` puts a pending brand in one of these places (`worker/brand-triage.ts`):

- **Your call**: researched brands scoring 40 to 74, or ones research couldn't score, best score first, with the reason, description, tags and links. Publish or reject each.
- **Waiting for research**: unresearched brands, ranked for free by the stores that carry them. A lead is strong when two or more of those stores already carry three or more Brandmap brands, and the reason names a few of them. Stores are counted by retailer: branches sharing one website count once, so a chain can't push its whole range to the top. The nightly cron researches the top `BRAND_RESEARCH_DAILY` of these; "Research next 10" and "Research now" do it on demand. With Claude Haiku and web search this costs about $0.04 a brand at most, so roughly $0.40 a day at the default.
- **Set aside**: names that aren't brands (gift cards, shipping, a bare category like "Accessories", garbled text, a number). These are never researched; "Reject all" rejects them with the reason.
- **Published automatically, last 14 days**: brands research published on its own, to spot-check; Unpublish rejects one.

Suggested store websites are sorted strongest first: a domain that carries the store's name and came from OpenStreetMap or a high-confidence search is a strong match, and "Accept the strong matches" takes all of them at once.

## AI models and usage

Every AI call goes through `callAi` in `worker/ai.ts`, which takes an AI task rather than a model. The tasks are fixed in code (`AI_TASKS` in `worker/ai-models.ts`): `websites`, `store_brands`, `enrich_brands` and `brand_stockists`. `callAi` sends the task to its model's provider: Claude (`worker/claude.ts`) or Cloudflare Workers AI (`worker/workers-ai.ts`).

- **Picking a model**: `/admin/ai-models` sets the model and effort for each task. The effort list only offers levels the chosen model takes, and a model without effort levels gets no effort setting. The setting is read on every call, so a change applies to the next call without a deploy. A task with no setting, or set to a model that has since been deactivated, runs on the default (Claude Haiku 5.5 at low effort). If the settings lookup fails, the call uses the default rather than failing.
- **New models**: when Anthropic releases a model, add it on the same page. The model list comes from Anthropic's Models API (`GET /v1/models`, with the worker's `ANTHROPIC_API_KEY`), so the ID can't be mistyped, and the server checks the ID against the API again before saving. The API also supplies the label and the effort levels the model takes; saving an edit refreshes those effort levels. Prices aren't in the API, so enter them from anthropic.com/pricing, and pick the web search tool version (`web_search_20260209` for current Sonnet and Opus models, `web_search_20250305` for Haiku). No migration or deploy is needed. Models live in the `ai_models` table, which migration `0002` seeds with Haiku, Sonnet and Opus 5.5. If the Models API can't be reached, the page still works but adding a model waits until it can.
- **Workers AI**: a second provider, added by migration `0003` with two Free-plan models (Gemma 4 26B and GLM 4.7 Flash). No task moves to it until someone switches it on the page. Other Workers AI models can be added from Cloudflare's model catalog, read through the `AI` binding; enter prices from the Workers AI pricing page. These models take no effort setting.
  - *Searching tasks*: Claude searches on its own; Workers AI models get a `web_search` function instead. The worker runs each search and hands back the top 5 results with trimmed descriptions, up to the task's search limit. The model's "web search" setting picks the search provider. Pick a model that supports function calling for these tasks.
    - `brave` (`worker/brave.ts`) calls the Brave Search API directly with the `BRAVE_SEARCH_API_KEY` secret. Brave gives about $5 of free credit a month (roughly 1,000 searches at $5 per 1,000) and bills the card on file past that, with no cap of its own. So Brave searches stop for the month once `BRAVE_MONTHLY_SEARCHES` (950 in `cloudflare.config.ts`) have been recorded since the 1st (UTC); the items stay pending until next month. Each call records its search provider in `ai_usage_events.search_provider` (migration `0006`), which the count reads. To set it up: create a key at api-dashboard.search.brave.com (the free credit needs a card), run `wrangler secret put BRAVE_SEARCH_API_KEY --name brandmap`, then on `/admin/ai-models` set a Workers AI model's web search provider to `brave` and switch the `websites` and `enrich_brands` tasks to it.
    - `ceramic` ($0.25), `linkup` ($5) and `exa` ($7 per 1,000) go through Cloudflare's Web Search API (`env.AI.websearch`) on the AI Gateway named by `AI_GATEWAY_ID` (default `default`) and are billed to AI Gateway credits, so load credits on it first.
  - *Thinking*: GLM 4.7 Flash and Gemma 4 reason before answering. The two extraction tasks (`store_brands`, `brand_stockists`) turn that off (`chat_template_kwargs.enable_thinking: false`, set by `thinking` in `AI_TASKS`): they only copy names out of a page, and with thinking on, long stockist pages (orSlow, Dehen 1920, Sugar Cane) produced 5–14k output tokens and regularly hit Workers AI's request timeout (`3046`). The searching tasks keep thinking.
  - *Daily allowance*: the Workers Free plan includes 10,000 neurons a day (reset 00:00 UTC). Each Workers AI call records its neurons, and calls stop for the day once today's total reaches `WORKERS_AI_DAILY_NEURONS` (9,500 in `cloudflare.config.ts`). A stopped item fails and is retried on a later batch.
- **Cut-off answers**: a response that stops at `max_tokens` throws instead of returning a partial answer, so the daily batch logs it and retries the item later rather than saving it as "nothing found". If one task keeps hitting this, lower its effort or pick a lighter model.
- **Audit**: task and model changes are logged with the admin's Access email in `ai_setting_changes` and listed on the page.
- **Usage**: every call saves its usage block (input, output, cache write and cache read tokens, web searches) to `ai_usage_events`, with the brand or store it was for. A Workers AI call's tokens are summed over its search rounds, and it also records neurons. The cost is estimated when the call is recorded, from the model's prices at that time plus each search's price ($10 per 1,000 for Claude), so editing a price later doesn't change past costs. Failed calls are recorded too, with the provider's error in `error` (for example Anthropic's "credit balance is too low" 400) and whatever tokens they used before failing, so `/admin/ai-usage` shows failures alongside usage. A failed insert is logged and never fails the call. `/admin/ai-usage` shows the totals by task and model, by day (by month for ranges over 92 days), and the latest calls, plus today's Workers AI neurons against the daily limit.

## Data model

```
brands          — brand metadata + scrape config
stores          — physical (and online) store locations
brand_stores    — many-to-many: which brands are carried where
scrape_logs     — audit trail per scrape run
```

Stores don't appear on a brand's map until they exist in `brand_stores`. If you create a brand and see no stores, either:
- The scraper hasn't run yet — trigger it manually (see above)
- The `store_locator_url` is missing or incorrect
- The page requires JavaScript to render (Claude only receives static HTML)

### Locations

`stores.country` is an ISO 3166-1 alpha-2 code (`US`, `JP`) and `stores.state_region` is an ISO 3166-2 subdivision code without the country prefix (`NY` for US-NY, `13` for Tokyo, `IDF` for Île-de-France). `app/lib/geo.server.ts` maps names and variants ("United States", "Tokyo", "Bavaria") to these codes. The scraper and the admin forms both run values through it, and pages show English labels. To clean up existing rows, `scripts/geo-cleanup.ts` turns an export of the stores table into a reviewable migration, plus a report of likely duplicate stores; see the header of that file.

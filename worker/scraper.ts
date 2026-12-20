/**
 * Brandmap Scraper
 * Supports three strategies per brand:
 *   html_static  — fetch URL; parse known list markup directly, else pass the page text to the AI model
 *   stockist_api — hit a known JSON endpoint directly (e.g. Stockist.app for Naked & Famous)
 *   manual       — skip, admin manages data
 */

import type { Env } from "./index";
import { finishScrapeLog, markScrapeRunning, startScrapeLog, type ScrapeStatus } from "./scrape-log";
import { callAi } from "./ai";
import { errorMessage, isStopError } from "./ai-models";
import { safeHttpUrl, storeSiteHost } from "../app/lib/url";
import { splitStreetAddress } from "../app/lib/street-address";
import { normalizeCountry, normalizeLocation, normalizeRegion } from "../app/lib/geo.server";
import { cityKey, decodeEntities, distanceKm, phoneKey, repairMojibake, storeMatchKey } from "../app/lib/match";
import { parseAreaTables, type AreaTables, type UnplacedStore } from "./area-tables";
import { parseCountryLists } from "./country-lists";
import {
  describeBlocks, judgeRecipe, pageBlocks, parseRecipe, recipeDrift, recipeStoreToScraped, runRecipe,
  type PageBlock, type Recipe, type RecipeStore,
} from "./recipe";

export interface Brand {
  id: number;
  name: string;
  slug: string;
  store_locator_url: string | null;
  scrape_strategy: "html_static" | "stockist_api" | "manual";
  include_in_global?: number;
  // Scraper recipes (worker/recipe.ts, migration 0016)
  use_recipe?: number;
  scrape_recipe?: string | null;
  scrape_recipe_status?: string | null;
  scrape_recipe_stores?: number | null;
  scrape_recipe_at?: string | null;
}

const BRAND_COLUMNS = `id, name, slug, store_locator_url, scrape_strategy, use_recipe, scrape_recipe,
  scrape_recipe_status, scrape_recipe_stores, scrape_recipe_at`;

export interface ScrapedStore {
  name: string;
  address?: string;
  city?: string;
  state_region?: string;
  country?: string;
  postal_code?: string;
  lat?: number;
  lng?: number;
  website_url?: string;
  phone?: string;
}

export async function getScrapableBrands(env: Pick<Env, "DB">): Promise<Brand[]> {
  const brands = await env.DB.prepare(
    `SELECT ${BRAND_COLUMNS}
     FROM brands WHERE active = 1 AND scrape_strategy != 'manual' AND include_in_global = 1`
  ).all<Brand>();
  return brands.results;
}

export async function getScrapeBrand(env: Pick<Env, "DB">, id: number): Promise<Brand | null> {
  return env.DB.prepare(
    `SELECT ${BRAND_COLUMNS} FROM brands WHERE id = ?`
  ).bind(id).first<Brand>();
}

// The site kept answering 429 Too Many Requests through fetchWithRetry's retries. Shopify
// does this to Workers in bursts that clear within minutes to hours, so a queued scrape
// waits and tries again (worker/scrape-queue.ts) instead of failing.
export class RateLimitedError extends Error {
  constructor(url: string, readonly retryAfterSeconds: number | null) {
    super(`Rate limited by ${new URL(url).hostname} (429)`);
  }
}

export function throwIfRateLimited(res: Response, url: string): void {
  if (res.status !== 429) return;
  const header = res.headers.get("Retry-After");
  const seconds = header === null ? NaN : Number(header);
  throw new RateLimitedError(url, Number.isFinite(seconds) && seconds > 0 ? seconds : null);
}

export interface BrandScrapeResult {
  // 'rate_limited' only when the caller asked to retry later: the log row is left for it
  status: ScrapeStatus | "rate_limited";
  retryAfterSeconds?: number | null;
  stores_found: number;
  stores_added: number;
  message: string;
}

// Logs the scrape as running while it works, then with its outcome, which it also returns.
// A scrape sent to the queue passes the log row it was queued under (worker/scrape-queue.ts),
// and can ask to get a 429 back as 'rate_limited' so it can try again later.
export async function scrapeBrand(
  brand: Brand, env: Env, opts: { queuedLogId?: number; retryRateLimited?: boolean } = {},
): Promise<BrandScrapeResult> {
  const { queuedLogId, retryRateLimited = false } = opts;
  const startTime = Date.now();
  let storesFound = 0;
  let storesAdded = 0;
  const unresolved = new Set<string>();
  let logId: number;
  if (queuedLogId) {
    logId = queuedLogId;
    await markScrapeRunning(env, logId);
  } else {
    logId = await startScrapeLog(env, { brandId: brand.id });
  }
  const finish = async (status: ScrapeStatus, message: string): Promise<BrandScrapeResult> => {
    await finishScrapeLog(env, logId, status, storesFound, storesAdded, message);
    return { status, stores_found: storesFound, stores_added: storesAdded, message };
  };

  try {
    if (!brand.store_locator_url) return await finish("skipped", "No store locator URL");

    let stores: ScrapedStore[] = [];
    // Set when part of a long page couldn't be read; the stores from the rest are still saved
    let partialError: string | undefined;
    let note: string | undefined;
    let placesGuessed: boolean | undefined;

    if (brand.scrape_strategy === "stockist_api") {
      stores = await scrapeStockistApi(brand, env);
    } else if (brand.scrape_strategy === "html_static") {
      ({ stores, note, partialError, placesGuessed } = await scrapeHtmlStatic(brand, env));
    }

    storesFound = stores.length;

    for (const store of stores) {
      const loc = normalizeLocation(store);
      if (loc.unresolved.country) unresolved.add(`country "${loc.unresolved.country}"`);
      if (loc.unresolved.state_region) unresolved.add(`region "${loc.country}/${loc.unresolved.state_region}"`);
    }
    storesAdded = await upsertStores(env, brand.id, stores, { placesGuessed });

    await env.DB.prepare(
      `UPDATE brands SET last_scraped_at = datetime('now') WHERE id = ?`
    ).bind(brand.id).run();

    const unresolvedNote = unresolved.size
      ? `; unrecognized ${[...unresolved].slice(0, 10).join(", ")}${unresolved.size > 10 ? ", …" : ""}`
      : "";
    if (partialError) return await finish("error", `${partialError}${unresolvedNote}`);
    return await finish("success", `Completed in ${Date.now() - startTime}ms${note ? `; ${note}` : ""}${unresolvedNote}`);
  } catch (err) {
    if (retryRateLimited && err instanceof RateLimitedError) {
      return { status: "rate_limited", retryAfterSeconds: err.retryAfterSeconds, stores_found: 0, stores_added: 0, message: err.message };
    }
    return finish("error", err instanceof Error ? err.message : String(err));
  }
}

// ─────────────────────────────────────────────────────────────
// STRATEGY: Stockist.app JSON API (Naked & Famous)
// ─────────────────────────────────────────────────────────────
async function scrapeStockistApi(brand: Brand, env: Env): Promise<ScrapedStore[]> {
  // Stockist.app exposes a public JSON endpoint for each store
  // The key is derived from their embed script tag
  const stockistKey = getStockistKey(brand.slug);
  if (!stockistKey) throw new Error("No Stockist.app key configured for this brand");

  const url = `https://stockist.co/api/v1/${stockistKey}/locations/all`;
  const res = await fetchWithRetry(url, {
    headers: { "User-Agent": "Brandmap/1.0 (store locator aggregator)" }
  });

  throwIfRateLimited(res, url);
  if (!res.ok) throw new Error(`Stockist API returned ${res.status}`);
  const data = await res.json() as any[];

  return data.map((loc: any) => ({
    name: loc.name || "",
    address: loc.address_1 || "",
    city: loc.city || "",
    state_region: loc.state || loc.province || "",
    country: loc.country || "US",
    postal_code: loc.zip || "",
    lat: loc.latitude ? parseFloat(loc.latitude) : undefined,
    lng: loc.longitude ? parseFloat(loc.longitude) : undefined,
    website_url: loc.url || undefined,
    phone: loc.phone || undefined,
  })).filter((s: ScrapedStore) => s.name);
}

// Map brand slugs to their Stockist.app keys
// Find these in the page source: stockist.co/api/v1/{KEY}/...
function getStockistKey(slug: string): string | null {
  const keys: Record<string, string> = {
    "naked-and-famous": "map_9q964243",
  };
  return keys[slug] ?? null;
}

// Removes script/style blocks and tags. Block removal repeats until stable so it
// can't splice a new block together (e.g. "<scr<script></script>ipt>")
export function stripTags(html: string): string {
  let text = html;
  let previous: string;
  do {
    previous = text;
    text = text.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
  } while (text !== previous);
  return text.replace(/<[^>]+>/g, " ");
}

// ─────────────────────────────────────────────────────────────
// STRATEGY: HTML Static → Claude extraction
// ─────────────────────────────────────────────────────────────
// Long pages are read in parts of PAGE_PART_CHARS, each its own AI call, so a long list isn't
// cut off and no single answer grows long enough to time out. Parts overlap by
// PAGE_PART_OVERLAP so a store split at a boundary is whole in one of them.
export const PAGE_PART_CHARS = 12_000;
const PAGE_PART_OVERLAP = 400;
// Six parts covers the longest stockist pages read this way (~35k characters)
export const MAX_PAGE_PARTS = 6;

// placesGuessed: the model named the shops' cities or regions (see matchGuessedPlace)
async function scrapeHtmlStatic(
  brand: Brand, env: Env,
): Promise<{ stores: ScrapedStore[]; note?: string; partialError?: string; placesGuessed?: boolean }> {
  const html = await fetchPageHtml(brand.store_locator_url!);

  // Structured lists are parsed directly, without AI
  const listed = parseStockistsList(html);
  if (listed.length) return { stores: listed };
  const tables = parseAreaTables(html);
  if (tables) return { ...await placeAreaTables(brand, env, tables), placesGuessed: true };
  const grouped = parseCountryLists(html);
  if (grouped.length) return { stores: grouped };

  if (brand.use_recipe) return scrapeWithRecipe(brand, env, html);
  return readWithModel(brand, env, html);
}

type PageRead = { stores: ScrapedStore[]; note?: string; partialError?: string; placesGuessed?: boolean };

// The page's text, read by the model in parts
async function readWithModel(brand: Brand, env: Env, html: string): Promise<PageRead> {
  // Strip scripts/styles, keep text
  const text = stripTags(html).replace(/\s{2,}/g, " ").trim();
  const { parts, cutOffAt } = splitPageText(text);

  const stores: ScrapedStore[] = [];
  const failures: string[] = [];
  let firstError: unknown;
  for (const [i, part] of parts.entries()) {
    try {
      stores.push(...await extractStores(brand, env, part, i, parts.length));
    } catch (err) {
      // The other parts would fail the same way (no credits) or should wait (rate limited)
      if (isStopError(errorMessage(err)) || err instanceof RateLimitedError) throw err;
      firstError ??= err;
      failures.push(`part ${i + 1} failed: ${errorMessage(err)}`);
    }
  }
  if (failures.length === parts.length) throw firstError;

  const note = cutOffAt === null ? undefined
    : `page cut off after ${cutOffAt.toLocaleString("en-US")} of ${text.length.toLocaleString("en-US")} characters`;
  const partialError = failures.length
    ? [`Read ${parts.length - failures.length} of ${parts.length} parts of the page`, ...failures, ...(note ? [note] : [])].join("; ")
    : undefined;
  return { stores: dedupeStores(stores), note, partialError, placesGuessed: true };
}

// ─────────────────────────────────────────────────────────────
// Scraper recipes (worker/recipe.ts): the page read by a recipe the model wrote once
// ─────────────────────────────────────────────────────────────
// A recipe that failed its check is written again after this long, not every week
export const RECIPE_RETRY_DAYS = 20;
// How much of the page the model sees when writing a recipe (one line per block)
const RECIPE_LISTING_CHARS = 60_000;

// With a working recipe, the page is read without the model, and the model is asked only
// where shops the brand doesn't list yet are. Without one (or when the page has changed so the
// recipe no longer fits) the model reads the page as before, and a new recipe is written and
// kept only if it finds the same shops as the model did.
async function scrapeWithRecipe(brand: Brand, env: Env, html: string): Promise<PageRead> {
  const blocks = pageBlocks(html);
  const saved = brand.scrape_recipe ? parseRecipe(brand.scrape_recipe) : null;
  let broke: string | null = null;
  if (saved && typeof saved !== "string" && brand.scrape_recipe_status === "ok") {
    const found = runRecipe(saved, blocks, brand.store_locator_url);
    broke = recipeDrift(found.length, brand.scrape_recipe_stores);
    if (!broke) {
      const placed = await placeRecipeStores(brand, env, found, [], saved.country);
      await env.DB.prepare(
        `UPDATE brands SET scrape_recipe_stores = ?, scrape_recipe_note = ? WHERE id = ?`,
      ).bind(found.length, `Read ${found.length} shops on ${today()}`, brand.id).run();
      return { ...placed, note: joinNotes(`read with its recipe`, placed.note) };
    }
  }

  const read = await readWithModel(brand, env, html);
  const lastTry = brand.scrape_recipe_at ? Date.parse(`${brand.scrape_recipe_at.replace(" ", "T")}Z`) : NaN;
  const due = broke !== null || brand.scrape_recipe_status !== "failed"
    || !(Date.now() - lastTry < RECIPE_RETRY_DAYS * 86_400_000);
  // A partly read page isn't a fair check of a recipe
  if (!due || read.partialError) {
    if (broke) await saveRecipe(env, brand.id, null, `Stopped fitting the page on ${today()}: ${broke}`, null);
    return { ...read, note: joinNotes(read.note, broke ? `recipe stopped fitting the page (${broke})` : "recipe failed its check earlier") };
  }

  let outcome: string;
  try {
    const written = parseRecipe(await writeRecipe(brand, env, blocks));
    if (typeof written === "string") {
      outcome = `the model's recipe was unusable (${written})`;
      await saveRecipe(env, brand.id, { status: "failed" }, `Unusable recipe: ${written}`, null);
    } else {
      const found = runRecipe(written, blocks, brand.store_locator_url);
      const verdict = judgeRecipe(found, read.stores, await loadBrandShops(env, brand.id));
      await saveRecipe(env, brand.id, { status: verdict.pass ? "ok" : "failed", recipe: written },
        `${verdict.pass ? "Passed" : "Failed"} its check on ${today()}: ${verdict.summary}`, found.length);
      if (verdict.pass) {
        const placed = await placeRecipeStores(brand, env, found, read.stores, written.country);
        return { ...placed, note: joinNotes(`wrote a recipe and read the page with it (${verdict.summary})`, placed.note) };
      }
      outcome = `the new recipe failed its check (${verdict.summary})`;
    }
  } catch (err) {
    if (isStopError(errorMessage(err)) || err instanceof RateLimitedError) throw err;
    outcome = `writing a recipe failed (${errorMessage(err)})`;
    await saveRecipe(env, brand.id, { status: "failed" }, `Writing a recipe failed: ${errorMessage(err)}`, null);
  }
  return { ...read, note: joinNotes(read.note, broke ? `recipe stopped fitting the page (${broke}); ${outcome}` : outcome) };
}

const today = () => new Date().toISOString().slice(0, 10);
const joinNotes = (...notes: (string | undefined)[]) => notes.filter(Boolean).join("; ") || undefined;

// status: the recipe's new status, with the recipe when a new one was written; null when only
// a working recipe broke (it's kept, marked failed, and rewritten this run or later)
// The brand's live shops, as a check on a new recipe. One indexed read per link, and only when a
// recipe is written (once, or after 20 days when it failed).
async function loadBrandShops(env: Env, brandId: number): Promise<{ name: string; city: string | null }[]> {
  const { results } = await env.DB.prepare(
    `SELECT s.name, s.city FROM brand_stores bs JOIN stores s ON s.id = bs.store_id WHERE bs.brand_id = ? AND s.active = 1`,
  ).bind(brandId).all<{ name: string; city: string | null }>();
  return results;
}

async function saveRecipe(
  env: Env, brandId: number, change: { status: "ok" | "failed"; recipe?: Recipe } | null, note: string, stores: number | null,
): Promise<void> {
  if (!change) {
    await env.DB.prepare(`UPDATE brands SET scrape_recipe_status = 'failed', scrape_recipe_note = ? WHERE id = ?`)
      .bind(note, brandId).run();
    return;
  }
  await env.DB.prepare(`
    UPDATE brands SET scrape_recipe = COALESCE(?, scrape_recipe), scrape_recipe_status = ?, scrape_recipe_note = ?,
      scrape_recipe_stores = ?, scrape_recipe_at = datetime('now')
    WHERE id = ?
  `).bind(change.recipe ? JSON.stringify(change.recipe) : null, change.status, note, stores, brandId).run();
}

async function writeRecipe(brand: Brand, env: Env, blocks: PageBlock[]): Promise<string> {
  const { listing, shown } = describeBlocks(blocks, RECIPE_LISTING_CHARS);
  const cut = shown < blocks.length ? `\n(The first ${shown} of the page's ${blocks.length} blocks are shown; the rules are applied to all of them.)\n` : "";
  const prompt = `You are writing a recipe for reading the stockist page of the brand "${brand.name}" without you.

The page has been split into blocks, one per line below: the block's number, its HTML tag with its classes (and its parent element's), "[link]" when all of its text is a link, then its text.
${cut}
A recipe is a list of rules. Each block takes the role of the FIRST rule it fits; blocks no rule fits are skipped. Roles:
- "store": a shop's name. It starts a new shop; a link on it is taken as the shop's website.
- "address": a line of the current shop's address (the lines after its name). A "Tel:" number inside a line is taken out as its phone.
- "phone": the current shop's phone number, on a line of its own.
- "country": a heading naming the country of the shops below it.
- "region": a heading naming their state, region or prefecture.
- "skip": nothing; use it to stop a later rule from catching a block.

A rule fits a block when every condition it gives holds:
- "tag": the block's tag, or several separated by spaces ("h2 h3")
- "class": one class the block or its parent has
- "linked": true when all of the block's text is a link, false when it isn't
- "text": a regular expression (JavaScript, case-insensitive) the block's text matches

Also give:
- "start": text from the first block of the shop list (a heading or the first shop), so menus and introductions before it are skipped
- "stop": text from the first block after the list ends (a footer heading, "Online", a newsletter box), if anything follows it
- "countries": only for country headings that aren't a plain country name or code, e.g. {"U.S.A.": "US", "日本": "JP"}
- "country": the 2-letter ISO code of shops no heading or address places, if the whole page is one country

Write rules that fit EVERY shop on the page, not only those shown, and nothing that isn't a shop: online-only shops, the brand's own web shop, "coming soon" notes, menus. Prefer tags, classes and "linked" over text patterns; use "text" for headings (e.g. "^(U\\\\.S\\\\.A\\\\.|CANADA|JAPAN)$") or lines such as "^(tel|phone)". Rules can't look at block numbers.

Return ONLY a JSON object, no explanation or code fences. Example:
{"start":"U.S.A.","stop":"Online Shop","rules":[{"role":"country","tag":"p","linked":false,"text":"^[A-Z .]{2,20}$"},{"role":"store","tag":"p","linked":true},{"role":"address","tag":"p","linked":false}],"countries":{"U.S.A.":"US"}}

BLOCKS:
${listing}`;

  return callAi(env, "scrape_recipes", {
    max_tokens: 4000,
    messages: [{ role: "user", content: prompt }],
  }, { brandId: brand.id });
}

// The recipe's shops with a city: from the address where it says (Japanese and US ones), else
// the brand's existing row for the same shop, else the model's reading of this page when it was
// just read, else the model is asked (placeStores). Shops it can't place are left out and read
// again next scrape, as with area tables.
async function placeRecipeStores(
  brand: Brand, env: Env, found: RecipeStore[], modelRead: ScrapedStore[], defaultCountry?: string,
): Promise<{ stores: ScrapedStore[]; note?: string; partialError?: string; placesGuessed: true }> {
  const stores = found.map((s) => recipeStoreToScraped(s, defaultCountry));
  const missing = () => stores.filter((s) => !s.city);
  if (missing().length) {
    const rows = await env.DB.prepare(`
      SELECT s.name, s.city, s.state_region, s.country, s.match_key FROM brand_stores bs
      JOIN stores s ON s.id = bs.store_id
      WHERE bs.brand_id = ? AND s.active = 1 AND s.city IS NOT NULL
    `).bind(brand.id).all<{ name: string; city: string; state_region: string | null; country: string | null; match_key: string | null }>();
    fillPlaces(missing(), rows.results);
  }
  if (missing().length && modelRead.length) fillPlaces(missing(), modelRead.map((s) => ({ ...s, city: s.city ?? null, match_key: null })));

  const unplaced = missing();
  const placed = stores.filter((s) => s.city);
  const failures: string[] = [];
  let asked = 0;
  for (const batch of chunks(unplaced, PLACE_BATCH)) {
    try {
      const got = await placeStores(brand, env, batch.map((s) => ({ name: s.name, address: s.address ?? s.name, phone: s.phone })));
      asked += batch.length;
      for (const g of got) {
        const s = batch.find((b) => b.name === g.name && (b.address ?? b.name) === g.address);
        if (s) placed.push({ ...s, city: g.city, state_region: g.state_region ?? s.state_region, country: s.country ?? g.country });
      }
    } catch (err) {
      if (isStopError(errorMessage(err)) || err instanceof RateLimitedError) throw err;
      failures.push(errorMessage(err));
    }
  }
  const left = stores.length - placed.length;
  return {
    stores: placed,
    note: asked ? `asked where ${asked} new shops are` : undefined,
    partialError: left ? [`Could not place ${left} of ${stores.length} shops`, ...new Set(failures)].join("; ") : undefined,
    placesGuessed: true,
  };
}

// Gives each shop without a city the place of the one row that is the same shop: same country,
// and the same name once that row's city is taken off the shop's name ("Standard & Strange
// OAKLAND" is the "Standard & Strange" row in Oakland)
function fillPlaces(
  stores: ScrapedStore[],
  rows: { name: string; city: string | null; state_region?: string | null; country?: string | null; match_key: string | null }[],
): void {
  for (const store of stores) {
    const country = normalizeCountry(store.country);
    const hits = rows.filter((r) => {
      if (!r.city || (country && normalizeCountry(r.country) !== country)) return false;
      const key = storeMatchKey(store.name, r.city);
      return key !== null && key === (r.match_key ?? storeMatchKey(r.name, r.city));
    });
    const places = new Set(hits.map((h) => `${h.city}|${h.country ?? ""}`));
    if (places.size !== 1) continue;
    store.city = hits[0].city!;
    store.state_region ??= hits[0].state_region ?? undefined;
    store.country ??= normalizeCountry(hits[0].country) ?? undefined;
  }
}

// Splits at a space, each part overlapping the one before. cutOffAt is where the text
// stops being read when it runs past MAX_PAGE_PARTS, else null.
export function splitPageText(text: string): { parts: string[]; cutOffAt: number | null } {
  const parts: string[] = [];
  let start = 0;
  for (;;) {
    let end = Math.min(start + PAGE_PART_CHARS, text.length);
    if (end < text.length) {
      const space = text.lastIndexOf(" ", end);
      if (space > start + PAGE_PART_CHARS / 2) end = space;
    }
    parts.push(text.slice(start, end));
    if (end >= text.length) return { parts, cutOffAt: null };
    if (parts.length === MAX_PAGE_PARTS) return { parts, cutOffAt: end };
    const space = text.indexOf(" ", end - PAGE_PART_OVERLAP);
    start = space !== -1 && space < end ? space + 1 : end;
  }
}

// The overlap between parts, and pages that list a store twice, give repeats
export function dedupeStores(stores: ScrapedStore[]): ScrapedStore[] {
  const seen = new Set<string>();
  return stores.filter((s) => {
    const key = `${s.name.trim().toLowerCase()}|${(s.city ?? "").trim().toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function extractStores(brand: Brand, env: Env, pageText: string, index: number, count: number): Promise<ScrapedStore[]> {
  const partNote = count > 1
    ? `\nThis is part ${index + 1} of ${count} of the page. Skip a store cut off at the very start or end; it appears whole in the neighbouring part.\n`
    : "";
  const prompt = `You are extracting retail stockist/store data from a brand's stockist page.

The following is text content from the stockist page for the brand "${brand.name}".
${partNote}
Extract ALL store/retailer locations mentioned. For each, return:
- name (the store's own name, without its city or a legal suffix: "Dover Street Market", not "Dover Street Market London" or "Dover Street Market Ltd"; keep a branch name or number that tells two stores in one city apart)
- city (in English and Latin script: "Prague" not "Praha", "Nara" not "奈良市", "Munich" not "München"; a city, never a country, region or "Online")
- state_region (state/province/territory abbreviation for US, Canada and Australia; the English name of the state, prefecture or region for others, e.g. "Tokyo", "Bavaria")
- country (2-letter ISO code of the country the store is in, read from its address, its section of the page or the page's language; "US" only for a store in the United States)
- website_url (if mentioned)

Return ONLY a JSON array. No explanation, no markdown, no code fences. Example:
[{"name":"Store Name","city":"Portland","state_region":"OR","country":"US","website_url":"https://example.com"}]

A store listed under two or more cities ("Bern/Basel") is one entry per city.

If no stores are found, return an empty array: []

PAGE CONTENT:
${pageText}`;

  const text = await callAi(env, "brand_stockists", {
    max_tokens: 16000,
    messages: [{ role: "user", content: prompt }],
  }, { brandId: brand.id });

  return parseStoreArray(text || "[]");
}

// ─────────────────────────────────────────────────────────────
// "add_area" tables (worker/area-tables.ts): the page gives every shop's name, address and
// phone. Japanese rows are complete; the rest still need a city, region and country.
// ─────────────────────────────────────────────────────────────
// Few enough rows per call that the answer stays short (long answers time out)
const PLACE_BATCH = 30;

async function placeAreaTables(
  brand: Brand, env: Env, tables: AreaTables,
): Promise<{ stores: ScrapedStore[]; partialError?: string }> {
  const stores = [...tables.stores];
  const failures: string[] = [];
  let unplaced = 0;
  for (const batch of chunks(tables.unplaced, PLACE_BATCH)) {
    try {
      const placed = await placeStores(brand, env, batch);
      stores.push(...placed);
      unplaced += batch.length - placed.length;
    } catch (err) {
      if (isStopError(errorMessage(err)) || err instanceof RateLimitedError) throw err;
      failures.push(errorMessage(err));
      unplaced += batch.length;
    }
  }
  // Left out rather than saved with a guessed country: they are read again next scrape
  const partialError = unplaced
    ? [`Could not place ${unplaced} of ${tables.unplaced.length} stores outside Japan`, ...new Set(failures)].join("; ")
    : undefined;
  return { stores, partialError };
}

// Asks the model only where each shop is. Its name, address and phone stay as the page has
// them, so the shop is the same row next scrape even if the model words the city differently.
export async function placeStores(brand: Brand, env: Env, shops: UnplacedStore[]): Promise<ScrapedStore[]> {
  if (!shops.length) return [];
  const prompt = `Each line below is a shop from the stockist page of the brand "${brand.name}": its number, its name and its address as printed.

For each shop, return:
- i (the shop's number)
- city (in English and Latin script; the city or town itself, not a neighbourhood, district or shopping centre: "London" not "Fitzrovia", "Bangkok" not "Pathumwan")
- state_region (state/province/territory abbreviation for US, Canada and Australia; the English name of the state, prefecture or region for others, e.g. "Tokyo", "Bavaria"; leave out if unsure)
- country (2-letter ISO code, read from the address)

Return ONLY a JSON array. No explanation, no markdown, no code fences. Example:
[{"i":1,"city":"Portland","state_region":"OR","country":"US"}]

Leave out a shop whose country you cannot tell.

SHOPS:
${shops.map((s, i) => `${i + 1}. ${s.name} | ${s.address}`).join("\n")}`;

  const text = await callAi(env, "brand_stockists", {
    max_tokens: 4000,
    messages: [{ role: "user", content: prompt }],
  }, { brandId: brand.id });

  const placed = new Map<number, ScrapedStore>();
  for (const row of parseJsonArray(text || "[]")) {
    const shop = shops[Number(row?.i) - 1];
    const country = typeof row?.country === "string" ? normalizeCountry(row.country) : null;
    if (!shop || !country || placed.has(Number(row.i))) continue;
    placed.set(Number(row.i), cleanScrapedText({
      name: shop.name,
      address: shop.address,
      phone: shop.phone,
      city: typeof row.city === "string" && row.city.trim() ? row.city : undefined,
      state_region: typeof row.state_region === "string" && row.state_region.trim() ? row.state_region : undefined,
      country,
    }));
  }
  return [...placed.values()];
}

// ─────────────────────────────────────────────────────────────
// Server-rendered "stockists__" list (Merz b. Schwanen's Shopify theme):
//   section.stockists__country[data-country] > details.stockists__group (title is a
//   city, or a state/province for countries with STATE_COUNTRIES)
//   > li.stockists__item[data-search] > .stockists__name + .stockists__address
// ─────────────────────────────────────────────────────────────
const STATE_COUNTRIES = new Set(["US", "CA", "AU"]);
// Sections without a real country: online shops are skipped, flagships take
// their country from the end of the item's data-search text
const ONLINE_SECTION = "Online";
const FLAGSHIP_SECTION = "Flagship Stores";

export function parseStockistsList(html: string): ScrapedStore[] {
  const sectionRe = /<section class="stockists__country"[^>]*data-country="([^"]*)"/g;
  const sections = [...html.matchAll(sectionRe)].map((m) => ({ index: m.index!, country: decodeEntities(m[1]) }));
  if (!sections.length) return [];
  const countryNames = sections.map((s) => s.country).filter((c) => c !== ONLINE_SECTION && c !== FLAGSHIP_SECTION);

  const stores: ScrapedStore[] = [];
  sections.forEach((section, i) => {
    if (section.country === ONLINE_SECTION) return;
    const body = html.slice(section.index, sections[i + 1]?.index ?? html.length);

    // Items follow their group title, so track the latest title seen
    const tokenRe = /stockists__group-title">([^<]*)<|<li class="stockists__item"[^>]*data-search="([^"]*)"[^>]*>([\s\S]*?)<\/li>/g;
    let group: string | undefined;
    for (const m of body.matchAll(tokenRe)) {
      if (m[1] !== undefined) { group = decodeEntities(m[1]).trim(); continue; }
      const name = decodeEntities(m[3].match(/stockists__name">([^<]*)</)?.[1] ?? "").trim();
      const address = decodeEntities(m[3].match(/stockists__address">([^<]*)</)?.[1] ?? "").trim();
      if (!name) continue;

      let countryName = section.country;
      if (countryName === FLAGSHIP_SECTION) {
        const search = decodeEntities(m[2]).toLowerCase();
        countryName = countryNames.find((c) => search.endsWith(` ${c.toLowerCase()}`)) ?? "";
        if (!countryName) continue;
      }
      const country = normalizeCountry(countryName) ?? countryName;
      stores.push({ name, address: address || undefined, country, ...cityAndRegion(country, address, group) });
    }
  });
  return stores;
}

function cityAndRegion(country: string, address: string, group?: string): { city?: string; state_region?: string } {
  const parts = address.split(",").map((p) => p.trim()).filter(Boolean);
  if (STATE_COUNTRIES.has(country)) {
    // "..., Portland, OR 97209" / "..., Calgary, AB T2N 3P6" / "..., Newtown, NSW 2042"
    const code = parts.at(-1)?.match(/^([A-Z]{2,3})\s+[A-Z0-9]/)?.[1];
    return {
      city: parts.length >= 2 ? parts.at(-2) : undefined,
      state_region: code ?? group,
    };
  }
  // Group titles are cities, sometimes with a ward first ("Chuo-ku, Tokyo"). Without
  // one, take the address's last part minus postal-code tokens ("10119 Berlin").
  const city = group?.split(",").at(-1)?.trim()
    || parts.at(-1)?.split(/\s+/).filter((w) => !/\d/.test(w)).join(" ");
  return { city: city || undefined };
}

// Claude sometimes wraps the array in code fences or a sentence despite instructions
function parseJsonArray(text: string): any[] {
  const unfenced = text.replace(/```(?:json)?/gi, "").trim();
  const start = unfenced.indexOf("[");
  const end = unfenced.lastIndexOf("]");
  try {
    if (start === -1 || end < start) throw new Error("no array");
    const parsed = JSON.parse(unfenced.slice(start, end + 1));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    throw new Error(`Failed to parse Claude response as JSON: ${text.slice(0, 200)}`);
  }
}

export function parseStoreArray(text: string): ScrapedStore[] {
  return parseJsonArray(text).filter((s: any) => s && typeof s.name === "string" && s.name).map(cleanScrapedText);
}

// Pages hand the model HTML entities and mis-decoded UTF-8 ("Malm&ouml;", "DRINKWATERâ€™S"),
// which it copies through. Fixed here so names and cities are stored readable.
const TEXT_FIELDS = ["name", "address", "city", "state_region", "postal_code"] as const;

function cleanScrapedText(store: ScrapedStore): ScrapedStore {
  const out: ScrapedStore = { ...store };
  for (const f of TEXT_FIELDS) {
    const v = out[f];
    if (typeof v === "string") out[f] = repairMojibake(decodeEntities(v)).trim();
  }
  return out;
}

// A name with the street address run into it ("Blue Owl Workshop 124 NW Canal St") keys as a
// shop of its own: split the address off, into the address field if that's empty
function withAddressSplitOff(store: ScrapedStore): ScrapedStore {
  const split = store.name ? splitStreetAddress(store.name) : null;
  if (!split) return store;
  return { ...store, name: split.name, address: store.address?.trim() ? store.address : split.address };
}

// ─────────────────────────────────────────────────────────────
// UPSERT stores + brand_store links
// ─────────────────────────────────────────────────────────────
export async function upsertStore(env: Env, brandId: number, scraped: ScrapedStore): Promise<boolean> {
  return (await upsertStores(env, brandId, [scraped])) > 0;
}

export type StoreCandidate = {
  id: number; name: string; slug: string; city: string | null; country: string | null; active: number;
  match_key: string | null; city_key: string | null; lat: number | null; lng: number | null;
  phone?: string | null;
  merged_into_id?: number | null;
  state_region?: string | null;
  website_url?: string | null;
};

// An ambiguous match: the scraped store was saved as a new row, and these may be the same shop
type PossibleTwins = { candidate: StoreCandidate; twins: StoreCandidate[]; reason: string };

// Saves a scrape's stores in a few D1 calls rather than three per store: a big
// locator page used to go past the Worker's per-invocation subrequest limit,
// and the queue retried the whole brand. Returns how many links were added.
// placesGuessed: the cities and regions came from a model, which names them differently each
// scrape, so a shop the brand already lists is looked for by name alone (matchGuessedPlace)
export async function upsertStores(
  env: Env, brandId: number, scraped: ScrapedStore[], opts: { placesGuessed?: boolean } = {},
): Promise<number> {
  // Sources disagree on "US" vs "United States", "Tokyo" vs "13"; store ISO codes
  const stores = scraped.map((s) => {
    const { country, state_region } = normalizeLocation(s);
    const store = { ...withAddressSplitOff(s), country, state_region: state_region ?? undefined };
    return {
      store,
      slug: storeSlug(store.name, store.city),
      key: storeMatchKey(store.name, store.city),
      cityKey: cityKey(store.city),
    };
  });
  if (!stores.length) return 0;

  const candidates = await loadStoreCandidates(env, stores, opts.placesGuessed);
  // Name keys this scrape lists once in a country, and this brand's rows among the candidates
  const listedOnce = new Set<string>();
  let linked = new Set<number>();
  if (opts.placesGuessed) {
    const counts = new Map<string, number>();
    for (const { store, key } of stores) {
      if (key) counts.set(`${key}|${store.country ?? ""}`, (counts.get(`${key}|${store.country ?? ""}`) ?? 0) + 1);
    }
    for (const [k, n] of counts) if (n === 1) listedOnce.add(k);
    linked = await loadLinkedStoreIds(env, brandId, candidates);
  }

  // Stores this scrape creates are matched like existing ones, so a repeat later in the list reuses them
  const pending: { candidate: StoreCandidate; store: typeof stores[number]["store"] }[] = [];
  const possibleTwins: PossibleTwins[] = [];
  // Existing rows this scrape knows an address, postal code or phone for
  const details = new Map<number, ScrapedStore>();
  const storeRefs = stores.map(({ store, slug, key, cityKey: ck }) => {
    const result = matchExistingStore(candidates, store, slug);
    if (!result.match && key && listedOnce.has(`${key}|${store.country ?? ""}`)) {
      result.match = matchGuessedPlace(candidates, store, linked);
    }
    if (!result.match) {
      const site = matchBySite(candidates, store);
      if (site.match) result.match = site.match;
      else if (site.ambiguous?.length && !result.ambiguous?.length) Object.assign(result, site);
    }
    if (result.match) {
      const id = result.match.merged_into_id ?? result.match.id;
      if (id > 0 && (store.address || store.postal_code || store.phone) && !details.has(id)) details.set(id, store);
      return result.match;
    }
    const candidate: StoreCandidate = {
      id: 0, name: store.name, slug, city: store.city ?? null, country: store.country ?? null, active: 1,
      match_key: key, city_key: ck, lat: store.lat ?? null, lng: store.lng ?? null, phone: store.phone ?? null,
      state_region: store.state_region ?? null, website_url: safeHttpUrl(store.website_url),
    };
    candidates.push(candidate);
    pending.push({ candidate, store });
    if (result.ambiguous?.length) possibleTwins.push({ candidate, twins: result.ambiguous, reason: result.reason ?? "ambiguous" });
    return candidate;
  });

  for (const chunk of chunks(pending, BATCH_SIZE)) {
    const inserted = await env.DB.batch<{ id: number }>(chunk.map(({ candidate, store }) => env.DB.prepare(`
      INSERT INTO stores (name, slug, match_key, city_key, address, city, state_region, country, postal_code, lat, lng, website_url, phone)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id
    `).bind(
      store.name, candidate.slug, candidate.match_key, candidate.city_key, store.address ?? null, store.city ?? null,
      store.state_region ?? null, store.country, store.postal_code ?? null,
      store.lat ?? null, store.lng ?? null, safeHttpUrl(store.website_url), store.phone ?? null
    )));
    inserted.forEach((r, i) => { chunk[i].candidate.id = r.results[0].id; });
  }

  // Fill in what an existing row is missing and this source has; never overwrites. The phone
  // is what lets the next scrape find the row whatever its city is called by then.
  for (const chunk of chunks([...details], BATCH_SIZE)) {
    await env.DB.batch(chunk.map(([id, store]) => env.DB.prepare(`
      UPDATE stores SET
        address = COALESCE(NULLIF(address, ''), ?), postal_code = COALESCE(NULLIF(postal_code, ''), ?),
        phone = COALESCE(NULLIF(phone, ''), ?), updated_at = datetime('now')
      WHERE id = ? AND (
        (COALESCE(address, '') = '' AND ? IS NOT NULL) OR (COALESCE(postal_code, '') = '' AND ? IS NOT NULL)
        OR (COALESCE(phone, '') = '' AND ? IS NOT NULL))
    `).bind(
      store.address || null, store.postal_code || null, store.phone || null, id,
      store.address || null, store.postal_code || null, store.phone || null,
    )));
  }

  // Twins only known from this scrape have ids now too
  const twinRows = possibleTwins.flatMap(({ candidate, twins, reason }) =>
    twins.filter((t) => t.id > 0 && t.id !== candidate.id).map((t) => [candidate.id, t.id, reason] as const));
  for (const chunk of chunks(twinRows, BATCH_SIZE)) {
    await env.DB.batch(chunk.map(([storeId, twinId, reason]) => env.DB.prepare(
      `INSERT OR IGNORE INTO store_match_candidates (store_id, candidate_id, reason) VALUES (?, ?, ?)`
    ).bind(storeId, twinId, reason)));
  }

  // Link brand <-> store (ignore if already exists)
  let added = 0;
  // A store found by its exact slug may have been merged away: link its survivor instead
  for (const chunk of chunks([...new Set(storeRefs.map((s) => s.merged_into_id ?? s.id))], BATCH_SIZE)) {
    const links = await env.DB.batch(chunk.map((storeId) => env.DB.prepare(
      `INSERT OR IGNORE INTO brand_stores (brand_id, store_id, confirmed, source) VALUES (?, ?, 0, 'scraped')`
    ).bind(brandId, storeId)));
    added += links.filter((l) => (l.meta.changes ?? 0) > 0).length;
  }
  return added;
}

const BATCH_SIZE = 100;

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// Every store sharing a match key with one of these, plus, for rows the match_keys
// backfill hasn't reached yet, the old slug lookup: slugs equal to the name or city
// slug, or starting with the name slug plus "-". A range rather than LIKE so the slug
// index is used. Slugs are [a-z0-9-], and "." sorts right after "-".
// The exact slug is needed whatever the key: slugs are unique, so a new row can't reuse one.
// Each match is its own indexed seek, joined by UNION: with an OR in one join condition
// SQLite scanned every store for every slug instead (~100K rows read for 35 slugs,
// versus ~180 this way). CROSS JOIN keeps json_each as the outer loop.
// The slug-prefix part costs about 4 reads a slug, most of the query, and only finds rows
// without a key, which the nightly backfill keys within a day (none, or a handful, on
// production). So it runs only when one row without a key exists, which costs one read.
const CANDIDATE_COLUMNS = "s.id, s.name, s.slug, s.city, s.country, s.active, s.match_key, s.city_key, s.lat, s.lng, s.phone, s.merged_into_id, s.state_region, s.website_url";

async function loadStoreCandidates(
  env: Env, stores: { store: ScrapedStore; slug: string; key: string | null }[], placesGuessed = false,
): Promise<StoreCandidate[]> {
  if (!stores.length) return [];
  const byId = new Map<number, StoreCandidate>();
  const unkeyed = await env.DB.prepare(`SELECT 1 FROM stores WHERE match_key IS NULL LIMIT 1`).first();
  for (const chunk of chunks(stores, 100)) {
    const keys = [...new Set(chunk.map((s) => s.key).filter((k): k is string => !!k))];
    const slugs = [...new Set(chunk.flatMap(({ store, slug }) => [slugify(store.name), slug]).filter(Boolean))];
    // A store listed with no city may already be on the map under its name and city, the city
    // also in its name ("ROOP TOKYO" in Tokyo: slug roop-tokyo-tokyo, match key "roop")
    // With guessed places, any row whose slug starts with the name: a city the model put in the
    // name last time ("SOHO Roppongi" in Roppongi, slug soho-roppongi-roppongi) and a new one this
    // time ("Soho Roppongi" in Minato) give two keys, so only the name finds the old row
    const cityless = [...new Set(chunk.filter(({ store }) => placesGuessed || !cityKey(store.city))
      .map(({ store }) => slugify(store.name)).filter(Boolean))];
    // For matchBySite, a store with a website and a city meets the shop's rows under a longer
    // name ("City Workshop" / "City Workshop Men's Supply Co": slug prefix) or a shorter one
    // (the first words of its name with the city: an exact slug)
    for (const { store } of chunk) {
      if (!storeSiteHost(store.website_url) || !cityKey(store.city) || NON_LATIN_LETTER.test(store.name)) continue;
      const words = slugify(store.name).split("-").filter(Boolean);
      if (words.join("").length >= 4) cityless.push(words.join("-"));
      for (let n = words.length - 1; n >= 1; n--) {
        const prefix = words.slice(0, n);
        if (prefix.join("").length < 4) break;
        slugs.push(slugify(`${prefix.join("-")}-${store.city}`));
      }
    }
    const { results } = await env.DB.prepare(
      `WITH k AS (SELECT value FROM json_each(?)), j AS (SELECT value FROM json_each(?)), p AS (SELECT value FROM json_each(?))
       SELECT ${CANDIDATE_COLUMNS} FROM k CROSS JOIN stores s ON s.match_key = k.value
       UNION
       SELECT ${CANDIDATE_COLUMNS} FROM j CROSS JOIN stores s ON s.slug = j.value
       UNION
       SELECT ${CANDIDATE_COLUMNS} FROM p CROSS JOIN stores s ON s.slug >= p.value || '-' AND s.slug < p.value || '.'` + (unkeyed ? `
       UNION
       SELECT ${CANDIDATE_COLUMNS} FROM j CROSS JOIN stores s ON s.slug >= j.value || '-' AND s.slug < j.value || '.'
        WHERE s.match_key IS NULL` : "")
    ).bind(JSON.stringify(keys), JSON.stringify(slugs), JSON.stringify(cityless)).all<StoreCandidate>();
    for (const r of results) byId.set(r.id, r);
  }
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

// Coordinates this close, on a store with the same name, are the same shop whatever the
// sources call the city ("Praha" / "Prague 1")
const SAME_PLACE_KM = 0.3;

export interface StoreMatch {
  match: StoreCandidate | null;
  // No match was safe, but these could be the same shop: logged for review
  ambiguous?: StoreCandidate[];
  reason?: string;
}

// Finds the existing row for a scraped store. Candidates must share its match key
// (name folded, suffixes and city dropped: app/lib/match.ts) and not conflict on country.
//   1. same phone number                         -> that row
//   2. same city key                             -> that row
//   3. coordinates within 300 m                  -> that row
//   4. one side has no usable city (missing, or a
//      non-Latin "文京区"), and only one row fits   -> that row
//   5. the scraped store has no city, several rows
//      fit, and only one is in its state or region -> that row
//   6. several rows fit and none is certain       -> no match; they're logged for review
// The phone comes first because sources call one shop's city different things ("London" /
// "Fitzrovia"), and a model asked for the city can answer differently each scrape.
// Different city keys with nothing else in common are a chain's branches, not twins.
// Falls back to an exact slug match, which a new row couldn't be inserted over anyway.
export function matchExistingStore(
  candidates: StoreCandidate[], store: ScrapedStore, slug: string,
): StoreMatch {
  const key = storeMatchKey(store.name, store.city);
  const ck = cityKey(store.city);
  const country = (normalizeCountry(store.country) ?? store.country ?? "").trim().toUpperCase();
  const bySlug = () => candidates.find((s) => s.slug === slug) ?? null;
  if (!key) return { match: bySlug() };

  const sameName = candidates.filter((s) => {
    if (!s.active) return false;
    const sKey = s.match_key ?? storeMatchKey(s.name, s.city);
    // With no city of its own, the store's name is read with the row's city, which drops a city
    // at the end of the name the way the row's key did ("ROOP TOKYO" with Tokyo -> "roop")
    if (sKey !== key && (ck || !s.city || storeMatchKey(store.name, s.city) !== sKey)) return false;
    // Rows written before normalization may still hold names ("United States")
    const sCountry = (normalizeCountry(s.country) ?? s.country ?? "").trim().toUpperCase();
    return !country || !sCountry || country === sCountry;
  });
  if (!sameName.length) return { match: bySlug() };

  const candidateCity = (s: StoreCandidate) => s.city_key ?? cityKey(s.city);

  const phone = phoneKey(store.phone);
  if (phone) {
    const samePhone = sameName.find((s) => phoneKey(s.phone) === phone);
    if (samePhone) return { match: samePhone };
  }

  if (ck) {
    const sameCity = sameName.find((s) => candidateCity(s) === ck);
    if (sameCity) return { match: sameCity };
  }

  if (store.lat != null && store.lng != null) {
    const here = { lat: store.lat, lng: store.lng };
    const near = sameName.find((s) => s.lat != null && s.lng != null && distanceKm(here, { lat: s.lat, lng: s.lng }) <= SAME_PLACE_KM);
    if (near) return { match: near };
  }

  // A list that names only the prefecture or state ("Kyoto": LOFTMAN) tells a chain's branches apart by it
  const region = regionCode(country, store.state_region);
  // Rows that don't conflict: either side has no city to compare, and with no city the rows in
  // another state or prefecture are other branches (WOODY HOUSE in Osaka isn't the Kyoto one).
  // Only where regions are one level: a British row's county isn't comparable with a nation.
  const compatible = ck
    ? sameName.filter((s) => !candidateCity(s))
    : sameName.filter((s) => {
      const r = region && ONE_LEVEL_REGIONS.has(country) && regionCode(country, s.state_region);
      return !r || r === region;
    });
  if (compatible.length === 1) return { match: compatible[0] };
  if (!ck && region && compatible.length > 1) {
    const sameRegion = compatible.filter((s) => regionCode(country, s.state_region) === region);
    if (sameRegion.length === 1) return { match: sameRegion[0] };
  }

  const slugMatch = bySlug();
  if (slugMatch) return { match: slugMatch };
  if (compatible.length > 1) {
    return { match: null, ambiguous: compatible.slice(0, 5), reason: ck ? "candidates have no city" : "no city to compare" };
  }
  return { match: null };
}

// Words a shop's name carries in one source and not another, past its core name
// ("City Workshop" / "City Workshop Men's Supply Co", "Mildblend" / "Mildblend Supply Co").
// Anything else is taken for a branch or another shop ("Wittmore Silver Lake", "Blue Owl Kids").
const SITE_NAME_TAILS = new Set([
  "and", "men", "mens", "women", "womens", "menswear", "womenswear", "supply", "supplies", "co", "company",
  "goods", "dry", "clothing", "clothier", "clothiers", "apparel", "outfitters", "outfitter", "boutique",
  "store", "stores", "shop", "shoppe", "trading", "mercantile", "general", "provisions", "inc", "llc", "ltd",
  "limited", "official",
]);

// Whether a key's tail is made of SITE_NAME_TAILS words alone ("menssupply" -> mens + supply)
function isNameTail(tail: string): boolean {
  const ok = [true, ...Array<boolean>(tail.length).fill(false)];
  for (let i = 1; i <= tail.length; i++) {
    for (let j = Math.max(0, i - 11); j < i && !ok[i]; j++) ok[i] = ok[j] && SITE_NAME_TAILS.has(tail.slice(j, i));
  }
  return tail.length > 0 && ok[tail.length];
}

// A shop under a longer or shorter form of its name ("City Workshop" / "City Workshop Men's
// Supply Co"): the one active row with the same website and city whose name key starts with
// the other, the longer one adding only words like "supply" or "co". Rows that add anything
// else are a chain's branches on one site ("Wittmore" / "Wittmore Silver Lake"), whichever name
// was scraped, and several qualifying rows are no safer: either way they're logged for review.
// Listing and social hosts (instagram.com/blueowl, instagram.com/blueowlkids) don't count.
export function matchBySite(candidates: StoreCandidate[], store: ScrapedStore): StoreMatch {
  const host = storeSiteHost(store.website_url);
  const ck = cityKey(store.city);
  const key = storeMatchKey(store.name, store.city);
  if (!host || !ck || !key) return { match: null };
  const country = (normalizeCountry(store.country) ?? store.country ?? "").trim().toUpperCase();
  const tails = new Map<StoreCandidate, string>();
  const rows = candidates.filter((s) => {
    if (!s.active || storeSiteHost(s.website_url) !== host) return false;
    if ((s.city_key ?? cityKey(s.city)) !== ck) return false;
    const sKey = s.match_key ?? storeMatchKey(s.name, s.city);
    if (!sKey || sKey === key) return false;
    const [short, long] = sKey.length <= key.length ? [sKey, key] : [key, sKey];
    if (short.length < 4 || !long.startsWith(short)) return false;
    const sCountry = (normalizeCountry(s.country) ?? s.country ?? "").trim().toUpperCase();
    if (country && sCountry && country !== sCountry) return false;
    tails.set(s, long.slice(short.length));
    return true;
  });
  if (rows.length === 1 && isNameTail(tails.get(rows[0])!)) return { match: rows[0] };
  if (rows.length) return { match: null, ambiguous: rows.slice(0, 5), reason: "same website and city" };
  return { match: null };
}

// Which of these rows the brand already lists: one seek per row on brand_stores' (brand_id, store_id) key
async function loadLinkedStoreIds(env: Env, brandId: number, candidates: StoreCandidate[]): Promise<Set<number>> {
  const ids = candidates.filter((s) => s.id > 0 && s.active).map((s) => s.id);
  const linked = new Set<number>();
  for (const chunk of chunks(ids, 500)) {
    const { results } = await env.DB.prepare(
      `SELECT store_id FROM brand_stores WHERE brand_id = ? AND store_id IN (SELECT value FROM json_each(?))`
    ).bind(brandId, JSON.stringify(chunk)).all<{ store_id: number }>();
    for (const r of results) linked.add(r.store_id);
  }
  return linked;
}

// Coordinates this far apart are two shops, whatever else agrees
const OTHER_PLACE_KM = 50;

// For a scrape whose places a model named: the brand's existing row with the same name in the
// same country, where the scrape lists that name only once there. The model calls one shop's
// city something new each week (TCB's SADDLEMEN in Chiba was Sosa, Asahi, Asashi, Asahoshi and
// Saori), and matchExistingStore rightly takes a different city for another branch, so every
// scrape added a copy. Listed once, the name can't be a second branch on this page.
// Not when the rows conflict: another state or prefecture, another phone number, or
// coordinates far apart. Of several rows, the one in the same region, then the oldest.
export function matchGuessedPlace(
  candidates: StoreCandidate[], store: ScrapedStore, linkedIds: Set<number>,
): StoreCandidate | null {
  const key = storeMatchKey(store.name, store.city);
  // The whole name too: a city at the end of a name is dropped from the key only when it is the
  // row's own city, so "SOHO Roppongi" in Roppongi keys as soho and in Minato as sohoroppongi
  const nameKey = storeMatchKey(store.name);
  const country = (normalizeCountry(store.country) ?? store.country ?? "").trim().toUpperCase();
  if (!key || !country) return null;
  const region = regionCode(country, store.state_region);
  const phone = phoneKey(store.phone);

  const rows = candidates.filter((s) => {
    if (s.id <= 0 || !s.active || !linkedIds.has(s.id)) return false;
    if ((s.match_key ?? storeMatchKey(s.name, s.city)) !== key && storeMatchKey(s.name) !== nameKey) return false;
    if ((normalizeCountry(s.country) ?? s.country ?? "").trim().toUpperCase() !== country) return false;
    const otherPhone = phoneKey(s.phone);
    if (phone && otherPhone && phone !== otherPhone) return false;
    if (store.lat != null && store.lng != null && s.lat != null && s.lng != null
      && distanceKm({ lat: store.lat, lng: store.lng }, { lat: s.lat, lng: s.lng }) > OTHER_PLACE_KM) return false;
    const r = regionCode(country, s.state_region);
    return !region || !r || r === region;
  });
  return rows.find((s) => region && regionCode(country, s.state_region) === region) ?? rows[0] ?? null;
}

// Countries whose region codes are all one level (states, prefectures)
const ONE_LEVEL_REGIONS = new Set(["JP", "US"]);

// A state or prefecture as its code, or null when it isn't one ("Minesota", a city)
function regionCode(country: string, region: string | null | undefined): string | null {
  return (country && normalizeRegion(country, region)) || null;
}

// ─────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────
export function slugify(str: string): string {
  return str
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 80);
}

// A letter slugify() drops altogether (kanji, kana, hangul…), unlike an accented Latin one
const NON_LATIN_LETTER = /[^\P{L}\p{Script=Latin}]/u;

// A store's slug: its name and city. slugify() keeps only ASCII, so "粋屋" in Sapporo and
// every other Japanese-named shop there would all be "sapporo", and the exact-slug match
// would take them for one store. Names or cities with such letters get a short hash of the
// full text, the same on every scrape.
export function storeSlug(name: string, city?: string | null): string {
  const text = `${name}-${city ?? ""}`;
  const base = slugify(text);
  if (!NON_LATIN_LETTER.test(text)) return base;
  // FNV-1a
  let hash = 0x811c9dc5;
  for (const ch of text.normalize("NFKC").toLowerCase()) {
    hash ^= ch.codePointAt(0)!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${base.slice(0, 72)}-${hash.toString(36)}`.replace(/^-+/, "");
}

async function fetchPageHtml(url: string): Promise<string> {
  const apiUrl = zendeskArticleApiUrl(url);
  if (apiUrl) {
    const res = await fetchWithRetry(apiUrl, { headers: { ...BROWSER_HEADERS, Accept: "application/json" } });
    throwIfRateLimited(res, apiUrl);
    if (!res.ok) throw new Error(`Zendesk API returned ${res.status}`);
    const data = await res.json() as { article?: { body?: string } };
    if (!data.article?.body) throw new Error("Zendesk API returned no article body");
    return data.article.body;
  }

  const res = await fetchWithRetry(url, { headers: BROWSER_HEADERS });
  throwIfRateLimited(res, url);
  if (!res.ok) throw new Error(`Fetch returned ${res.status}`);
  return res.text();
}

// Zendesk Help Center pages (e.g. Feit's stockist list) 403 non-browser clients, but the
// same article is served as JSON by the public Help Center API
export function zendeskArticleApiUrl(url: string): string | null {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return null; }
  const match = parsed.pathname.match(/^\/hc\/([a-z]{2}(?:-[a-z]{2})?)\/articles\/(\d+)/i);
  if (!match) return null;
  return `${parsed.origin}/api/v2/help_center/${match[1].toLowerCase()}/articles/${match[2]}.json`;
}

// Many brand sites sit behind Shopify/Cloudflare bot rules that reject non-browser user agents
const BROWSER_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36",
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
};

const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);
const MAX_RETRY_DELAY_MS = 10_000;

// Retries rate-limit and transient upstream errors, honoring Retry-After when present
export async function fetchWithRetry(
  url: string, init: RequestInit, retries = 3, baseDelayMs = 2000
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, init);
    if (!RETRYABLE_STATUSES.has(res.status) || attempt >= retries) return res;
    await sleep(retryDelayMs(res.headers.get("Retry-After"), baseDelayMs * 2 ** attempt));
  }
}

function retryDelayMs(retryAfter: string | null, fallbackMs: number): number {
  let ms = fallbackMs;
  if (retryAfter) {
    const seconds = Number(retryAfter);
    const date = Date.parse(retryAfter);
    if (!Number.isNaN(seconds)) ms = seconds * 1000;
    else if (!Number.isNaN(date)) ms = date - Date.now();
  }
  return Math.min(Math.max(ms, 0), MAX_RETRY_DELAY_MS);
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

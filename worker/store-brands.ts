/**
 * Store-site brand discovery: find which brands a store carries from its own website.
 *   1. Shopify stores expose /products.json; each product's `vendor` is the brand.
 *   2. Otherwise fetch the homepage, follow a "brands"/"designers" link, and have
 *      Claude list the brand names on that page.
 * Known brands are linked as unconfirmed; unknown ones are created as pending brands,
 * which brand-enrich.ts fills in and then publishes or rejects.
 * Collab listings ("SACAI X CARHARTT WIP") are not brands: the first-named brand gets the
 * link and the rest become brand_store_collabs rows on it (see splitCollabLabel).
 */

import type { Env } from "./index";
import { callAi, type AiEnv } from "./ai";
import { finishScrapeLog, markScrapeRunning, startScrapeLog } from "./scrape-log";
import { LEARNED_WORDS_SQL } from "./line-words";
import { brandLineKey, brandMatchKey, brandWordKey, digitReadings, withinOneEdit } from "../app/lib/match";

export { withinOneEdit };
import { fetchWithRetry, RateLimitedError, slugify, stripTags, throwIfRateLimited } from "./scraper";

export interface StoreForBrandScrape {
  id: number;
  name: string;
  website_url: string | null;
}

export interface StoreBrandScrapeResult {
  method: "shopify" | "html";
  found: number;
  linked: number;
  newBrands: number;
  collabs: number; // names parsed as collabs rather than brands
}

const BROWSER_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36",
  "Accept-Language": "en-US,en;q=0.9",
};

const SHOPIFY_PAGE_SIZE = 250;
const SHOPIFY_MAX_PAGES = 8;
const MAX_BRANDS_PER_STORE = 300;
const PAGE_TEXT_LIMIT = 30_000;

// Vendor names that aren't brands
const JUNK_NAMES = new Set([
  "gift-card", "gift-cards", "giftcard", "default", "default-vendor", "vendor", "unknown",
  "sale", "new-arrivals", "new", "archive", "shipping", "test", "sample", "various", "other", "misc",
]);

// Logs the scrape as running while it works, then with its outcome. A scrape sent to the
// queue passes the log row it was queued under (worker/scrape-queue.ts), and can ask for a
// 429 to be rethrown as RateLimitedError, leaving the row and the store for a later try.
export async function scrapeStoreBrands(
  store: StoreForBrandScrape,
  env: AiEnv,
  opts: { queuedLogId?: number; retryRateLimited?: boolean } = {},
): Promise<StoreBrandScrapeResult> {
  let logId: number;
  if (opts.queuedLogId) {
    logId = opts.queuedLogId;
    await markScrapeRunning(env, logId);
  } else {
    logId = await startScrapeLog(env, { storeId: store.id });
  }
  try {
    if (!store.website_url) throw new Error("Store has no website URL");
    const origin = new URL(store.website_url).origin;

    let method: StoreBrandScrapeResult["method"] = "shopify";
    let names = await fetchShopifyVendors(origin);
    if (names === null) {
      method = "html";
      names = await extractBrandsFromHtml(store, env);
    }

    const cleaned = cleanBrandNames(names, store.name);
    const { linked, newBrands, collabs } = await linkBrandsToStore(env, store, cleaned);

    await env.DB.prepare(`UPDATE stores SET brands_scraped_at = datetime('now') WHERE id = ?`)
      .bind(store.id).run();
    await finishScrapeLog(env, logId, "success", cleaned.length, linked,
      `${method}: ${cleaned.length} brands, ${linked} new links, ${newBrands} new pending brands, ${collabs} collabs parsed`);

    return { method, found: cleaned.length, linked, newBrands, collabs };
  } catch (err) {
    if (opts.retryRateLimited && err instanceof RateLimitedError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    // Record the attempt so the batch moves on instead of retrying a broken site every run
    await env.DB.prepare(`UPDATE stores SET brands_scraped_at = datetime('now') WHERE id = ?`)
      .bind(store.id).run();
    await finishScrapeLog(env, logId, "error", 0, 0, msg);
    throw err;
  }
}

// Returns null when the site isn't Shopify (or hides products.json)
export async function fetchShopifyVendors(origin: string): Promise<string[] | null> {
  const vendors: string[] = [];
  for (let page = 1; page <= SHOPIFY_MAX_PAGES; page++) {
    const res = await fetchWithRetry(`${origin}/products.json?limit=${SHOPIFY_PAGE_SIZE}&page=${page}`, {
      headers: { ...BROWSER_HEADERS, Accept: "application/json" },
    });
    // A rate-limited Shopify store is still a Shopify store: try again later, not the HTML path
    throwIfRateLimited(res, origin);
    if (!res.ok) return page === 1 ? null : vendors;
    let data: { products?: { vendor?: string }[] };
    try {
      data = await res.json() as typeof data;
    } catch {
      return page === 1 ? null : vendors;
    }
    if (!Array.isArray(data.products)) return page === 1 ? null : vendors;
    for (const p of data.products) if (p.vendor) vendors.push(p.vendor);
    if (data.products.length < SHOPIFY_PAGE_SIZE) break;
  }
  return vendors;
}

async function extractBrandsFromHtml(
  store: StoreForBrandScrape,
  env: AiEnv,
): Promise<string[]> {
  const homeUrl = store.website_url!;
  const home = await fetchHtml(homeUrl);
  const brandPageUrl = findBrandPageUrl(home, homeUrl);
  const page = brandPageUrl ? await fetchHtml(brandPageUrl).catch(() => home) : home;

  const text = `${htmlToText(page)}\n\nNAVIGATION LINKS: ${linkTexts(home).join(" | ")}`.slice(0, PAGE_TEXT_LIMIT);

  const prompt = `The following is text from the website of "${store.name}", an independent clothing/lifestyle store.

List every brand or label the store sells. Include only brand names, not product categories, collections, designers' first names alone, or navigation words. Do not include "${store.name}" itself.

Return ONLY a JSON array of strings, e.g. ["orSlow","Gitman Vintage"]. If you can't tell which brands are sold, return [].

PAGE CONTENT:
${text}`;

  const answer = await callAi(env, "store_brands", {
    max_tokens: 16000,
    messages: [{ role: "user", content: prompt }],
  }, { storeId: store.id });
  return parseNameArray(answer);
}

// Models sometimes break the JSON: a raw tab or newline inside a name, text with
// brackets after the array, or an unescaped quote ("Levi"s"). Parse the first whole
// array, and if it still isn't valid JSON, recover the names one item at a time.
export function parseNameArray(text: string): string[] {
  const unfenced = text.replace(/```(?:json)?/gi, "").trim();
  const start = unfenced.indexOf("[");
  if (start === -1) throw new Error(`Failed to parse Claude response: ${text.slice(0, 200)}`);
  // A stray quote can throw the bracket matching off; then fall back to the last "]"
  let end = closingBracket(unfenced, start);
  if (end === -1) end = unfenced.lastIndexOf("]");
  const body = end > start ? unfenced.slice(start, end + 1) : unfenced.slice(start);
  try {
    // Outside strings control characters are only whitespace, so spaces are safe
    const parsed = JSON.parse(body.replace(/[\u0000-\u001f]/g, " "));
    return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === "string") : [];
  } catch {
    return salvageNames(body);
  }
}

// Index of the "]" closing the array opened at `start`, skipping brackets inside strings
function closingBracket(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "[") depth++;
    else if (c === "]" && --depth === 0) return i;
  }
  return -1;
}

// One name per line when the model put them on lines, else split between quoted
// items, with or without the comma
function salvageNames(body: string): string[] {
  const inner = body.replace(/^\[/, "").replace(/\]$/, "");
  const items = inner.includes("\n") ? inner.split("\n") : inner.split(/"\s*,?\s*"/);
  return items
    .map((item) => item.trim().replace(/,$/, "").trim().replace(/^"/, "").replace(/"$/, "")
      .replace(/\\(["\\])/g, "$1").trim())
    .filter((name) => name.length > 0 && name.length <= 100);
}

// Picks the first same-site link that looks like a brand index ("Brands", "Designers", …)
export function findBrandPageUrl(html: string, baseUrl: string): string | null {
  const base = new URL(baseUrl);
  const re = /<a\b[^>]*href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  const candidates: { url: string; score: number }[] = [];
  for (const m of html.matchAll(re)) {
    const label = htmlToText(m[2]).toLowerCase();
    const href = m[1];
    let url: URL;
    try { url = new URL(href, base); } catch { continue; }
    if (url.hostname.replace(/^www\./, "") !== base.hostname.replace(/^www\./, "")) continue;
    const path = url.pathname.toLowerCase();
    let score = 0;
    if (/^(all )?(brands|designers|labels|makers)$/.test(label.trim())) score += 3;
    else if (/\b(brands|designers|labels)\b/.test(label)) score += 1;
    if (/\/(pages\/)?(brands|designers|labels|brand-list|marken|marques)\/?$/.test(path)) score += 2;
    else if (/brands|designers/.test(path) && !/\/(brands|designers)\/[^/]+/.test(path)) score += 1;
    if (score > 0) candidates.push({ url: url.toString(), score });
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.url ?? null;
}

function linkTexts(html: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)) {
    const t = htmlToText(m[1]);
    if (t && t.length <= 40) out.add(t);
  }
  return [...out].slice(0, 400);
}

function htmlToText(html: string): string {
  // &amp; decodes last so "&amp;nbsp;" stays the literal text "&nbsp;"
  return stripTags(html)
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s{2,}/g, " ")
    .trim();
}

async function fetchHtml(url: string): Promise<string> {
  const res = await fetchWithRetry(url, { headers: { ...BROWSER_HEADERS, Accept: "text/html,application/xhtml+xml" } });
  throwIfRateLimited(res, url);
  if (!res.ok) throw new Error(`Fetch ${url} returned ${res.status}`);
  return res.text();
}

// Brand names compare by slug, ignoring trailing words brands drop inconsistently
// ("Naked & Famous Denim" vs "Naked & Famous", "UES Mfg" vs "UES")
// Apostrophes and dots don't split words ("Drake's" = "Drakes", "NN.07" = "NN07"), "&" reads
// as "and", accents and HTML entities are folded (app/lib/match.ts)
export function brandKey(name: string): string {
  return brandWordKey(name);
}

export function cleanBrandNames(names: string[], storeName: string): string[] {
  // Compare without separators so "F E R A" still matches the store "FERA"
  const storeKey = brandKey(storeName).replace(/-/g, "");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of names) {
    const name = raw.replace(/\s+/g, " ").trim();
    const key = brandKey(name);
    if (name.length < 2 || name.length > 60 || !key) continue;
    if (JUNK_NAMES.has(key) || key.replace(/-/g, "") === storeKey || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
    if (out.length >= MAX_BRANDS_PER_STORE) break;
  }
  return out;
}

// Collab separators only count with a space on each side, so "Y-3", "K-Way" and
// "Love & Stones" stay whole
const COLLAB_SEP = / (?:x|X|×|AND|-) /;

// Real brand names that contain a separator (compared by brandKey). Tracked brands are
// never split either, so this only needs names that might show up before they're tracked.
const NOT_COLLABS = new Set([
  "dolce-and-gabbana", "marks-and-spencer", "abercrombie-and-fitch", "salt-and-stone", "nicholson-and-nicholson",
]);

export interface CollabLabel {
  owner: string;     // first-named brand; it owns the brand_stores link
  partners: string[];
}

// Returns null when the name isn't a collab. `isTracked` says whether the whole name is
// already a tracked brand, which is never split.
export function splitCollabLabel(name: string, isTracked: (name: string) => boolean): CollabLabel | null {
  if (NOT_COLLABS.has(brandKey(name)) || isTracked(name)) return null;
  const parts = name.split(COLLAB_SEP).map(p => p.trim());
  if (parts.length < 2 || parts.some(p => !brandKey(p))) return null;
  return { owner: parts[0], partners: parts.slice(1) };
}

interface KnownBrand { id: number; name: string; review_status: string | null }

// Finds the designer brand named first in a collab: exactly, or by word prefix in either
// direction ("BE@RBRICK AROMA ORNAMENT" -> Be@rbrick, "MM6" -> MM6 Maison Margiela when unambiguous)
export function resolveBrandPart<T>(part: string, byKey: Map<string, T>): T | undefined {
  const key = brandKey(part);
  const exact = byKey.get(key);
  if (exact) return exact;
  let best: { len: number; brand: T } | undefined;
  const longer: T[] = [];
  for (const [k, brand] of byKey) {
    if (key.startsWith(`${k}-`) && (!best || k.length > best.len)) best = { len: k.length, brand };
    if (k.startsWith(`${key}-`) && !longer.includes(brand)) longer.push(brand);
  }
  return best?.brand ?? (longer.length === 1 ? longer[0] : undefined);
}

// Every way a scraped name can find a brand we already have. Curated brands come first, so
// where a curated brand and a discovered one share a key the curated one wins.
export interface BrandLookup<T> {
  byKey: Map<string, T>;      // brandKey of name and slug: word by word, for collab prefixes
  byCompact: Map<string, T>;  // brandMatchKey: no word breaks ("Fullcount" = "Full Count")
  byLine: Map<string, T | null>; // brandLineKey of brands' own names ("Shwood Eyewear" -> shwood); null when two brands share it
  near: [string, T][];        // curated and pending brands' match keys, for near misses
  lineWords: ReadonlySet<string>; // words learned from past merges, dropped like "Womens"
}

export function buildBrandLookup<T extends { name: string; review_status: string | null }>(
  brands: (T & { slug: string })[], lineWords: ReadonlySet<string> = new Set(),
): BrandLookup<T> {
  const rank = (b: T) => (b.review_status === null ? 0 : b.review_status === "pending" ? 1 : 2);
  const ordered = [...brands].sort((a, b) => rank(a) - rank(b));
  const lookup: BrandLookup<T> = { byKey: new Map(), byCompact: new Map(), byLine: new Map(), near: [], lineWords };
  for (const b of ordered) addToLookup(lookup, b, b.slug);
  return lookup;
}

function addToLookup<T extends { name: string; review_status: string | null }>(
  lookup: BrandLookup<T>, brand: T, slug?: string,
): void {
  for (const name of slug ? [brand.name, slug] : [brand.name]) {
    const key = brandKey(name);
    if (key && !lookup.byKey.has(key)) lookup.byKey.set(key, brand);
    const compact = brandMatchKey(name);
    if (compact && !lookup.byCompact.has(compact)) lookup.byCompact.set(compact, brand);
  }
  const line = brandLineKey(brand.name, lookup.lineWords);
  if (line) {
    const held = lookup.byLine.get(line);
    // A second brand with the same line key leaves it to neither, unless the first is curated
    if (held === undefined) lookup.byLine.set(line, brand);
    else if (held !== null && held !== brand && held.review_status !== null) lookup.byLine.set(line, null);
  }
  const compact = brandMatchKey(brand.name);
  if (brand.review_status !== "rejected" && compact && compact.length >= NEAR_MISS_MIN && !/\d/.test(compact)) lookup.near.push([compact, brand]);
}

// Extra names for a brand we have; never replaces a name another brand already holds
function addAliases<T>(lookup: BrandLookup<T>, names: string[], brand: T): void {
  for (const name of names) {
    const key = brandKey(name);
    if (key && !lookup.byKey.has(key)) lookup.byKey.set(key, brand);
    const compact = brandMatchKey(name);
    if (compact && !lookup.byCompact.has(compact)) lookup.byCompact.set(compact, brand);
  }
}

// Near misses are only tried for names this long. Shorter ones hit different brands in prod:
// "Salmon" / Salomon, "Doubleu" / doublet, "Jacques" / K.Jacques. /admin/duplicates offers
// shorter ones for review instead.
const NEAR_MISS_MIN = 8;

// Finds the brand a scraped name refers to: by word key (or, with `resolve`, a collab's
// first-named brand by word prefix), then without word breaks. Then, for a name that matches
// nothing as it stands: without a line's words ("CFCL Womens" -> CFCL, "Shwood" -> Shwood Eyewear),
// with digits read as the letters a store page styled ("LEf1JE" -> Lefije), and (with `nearMiss`)
// one typo away from exactly one curated or pending brand ("Fullcont" -> Full Count).
// A rejected brand found this way is still the brand: its copy is linked to it and stays hidden.
export function findKnownBrand<T extends { review_status: string | null }>(
  name: string, lookup: BrandLookup<T>, { resolve = false, nearMiss = false } = {},
): T | undefined {
  const found = resolve ? resolveBrandPart(name, lookup.byKey) : lookup.byKey.get(brandKey(name));
  const compact = brandMatchKey(name);
  const byCompact = compact ? lookup.byCompact.get(compact) : undefined;
  // A discovered twin ("Fullcount") gives way to the curated brand ("Full Count")
  if (found && (found.review_status === null || byCompact?.review_status !== null)) return found;
  if (!compact) return found;
  if (byCompact || found) return byCompact ?? found;

  const line = brandLineKey(name, lookup.lineWords);
  // The name without its line's words is a brand ("CFCL Womens"), or a brand without its line's
  // words is the name ("Shwood" for Shwood Eyewear), or both are the same brand's line
  const byLine = (line ? lookup.byCompact.get(line) : undefined) ?? lookup.byLine.get(compact)
    ?? (line ? lookup.byLine.get(line) : undefined) ?? undefined;
  if (byLine) return byLine;
  for (const key of [compact, line].filter((k): k is string => !!k)) {
    const read = digitReadings(key).map((k) => lookup.byCompact.get(k)).find(Boolean);
    if (read) return read;
  }
  if (!nearMiss) return undefined;
  // Not names with digits: "Maker 101" and "Maker 100" are a letter apart and two lines
  for (const key of [compact, line].filter((k): k is string => !!k && k.length >= NEAR_MISS_MIN && !/\d/.test(k))) {
    const near = new Set(lookup.near.filter(([k]) => withinOneEdit(k, key)).map(([, b]) => b));
    if (near.size === 1) return [...near][0];
    if (near.size > 1) return undefined;
  }
  return undefined;
}

// A page that styles a word's first letter apart can read as "o.rslow", "d.antOn",
// "l.avEnham" (BSHOP KOBE's list), or with the letter doubled: "o.orSlow", "g.goldwin".
// Linked when it matches a brand we have; never added as new.
export function looksGarbled(name: string): boolean {
  return /^[a-z]\.[a-z]{2,}/i.test(name.trim()) && /^[a-z]/.test(name.trim());
}

// The doubled form without its stray first letter: "o.orSlow" -> "orSlow"
export function ungarble(name: string): string | null {
  const m = /^([a-z])\.(\1[\s\S]*)$/i.exec(name.trim());
  return m ? m[2] : null;
}

interface BrandRow { id: number; name: string; slug: string; review_status: string | null; merged_into_id: number | null }

// Every brand, kept in memory between queue messages while the isolate lives: each store is
// its own queue invocation, and reading all ~8.5k brands for each one was the app's biggest
// D1 cost. data_versions.brands (migrations 0013, 0015) moves on any change to a brand's name, slug,
// review status, merge or active flag, and on every insert or delete, so a run reads that one row and
// reloads the list only when it has moved. Without the row, the list is read every time.
let brandList: { version: number; brands: BrandRow[]; lineWords: Set<string> } | null = null;

const BRAND_VERSION_SQL = `SELECT version FROM data_versions WHERE name = 'brands'`;

// The line words learned from merges (worker/line-words.ts) move the same version, so they are
// read and kept with the list: a few rows, and none on a run that reuses the kept list
async function loadBrandList(env: Pick<Env, "DB">): Promise<{ brands: BrandRow[]; lineWords: Set<string>; version: number | null }> {
  const version = await readBrandVersion(env);
  if (version !== null && brandList?.version === version) return brandList;
  const all = env.DB.prepare(`SELECT id, name, slug, review_status, merged_into_id FROM brands`);
  if (version === null) {
    brandList = null;
    return { brands: (await all.all<BrandRow>()).results, lineWords: new Set(), version: null };
  }
  // Read together so the version kept is the one these rows are at
  const [v, rows, words] = await env.DB.batch([env.DB.prepare(BRAND_VERSION_SQL), all, env.DB.prepare(LEARNED_WORDS_SQL)]);
  const kept = (v.results[0] as { version: number } | undefined)?.version;
  const brands = rows.results as BrandRow[];
  const lineWords = new Set((words.results as { word: string }[]).map((w) => w.word));
  brandList = kept === undefined ? null : { version: kept, brands, lineWords };
  return { brands, lineWords, version: kept ?? null };
}

// Null before migration 0013 has run (no table, or no row); other errors are thrown
async function readBrandVersion(env: Pick<Env, "DB">): Promise<number | null> {
  try {
    return await env.DB.prepare(BRAND_VERSION_SQL).first<number>("version");
  } catch (err) {
    if (/no such table/i.test(String(err))) return null;
    throw err;
  }
}

// Adds the brands this scrape created to the kept list. Each insert moved the version by one,
// so if it moved by exactly that many, nothing else changed meanwhile; otherwise the next run
// reloads.
async function keepNewBrands(env: Pick<Env, "DB">, startVersion: number | null, created: BrandRow[]): Promise<void> {
  if (startVersion === null || brandList?.version !== startVersion) return;
  const now = await readBrandVersion(env).catch(() => null);
  // Checked again after the wait, in case another scrape in this isolate reloaded the list
  if (brandList?.version !== startVersion) return;
  brandList = now === startVersion + created.length
    ? { ...brandList, version: now, brands: [...brandList.brands, ...created] }
    : null;
}

// For tests: forget the kept brand list
export function resetBrandListCache(): void {
  brandList = null;
}

// Works out every brand, link and collab in memory, then writes them in a few D1
// batches: a store listing hundreds of brands used to make several calls per brand.
async function linkBrandsToStore(
  env: Pick<Env, "DB">, store: StoreForBrandScrape, names: string[],
): Promise<{ linked: number; newBrands: number; collabs: number }> {
  const storeId = store.id;
  const { brands, lineWords, version } = await loadBrandList(env);

  // A merged-away brand's names lead to the brand it was merged into ("Fullcount" -> Full Count)
  const lookup = buildBrandLookup<KnownBrand>(brands.filter((b) => b.merged_into_id === null), lineWords);
  const live = new Map(brands.filter((b) => b.merged_into_id === null).map((b) => [b.id, b]));
  for (const b of brands) {
    const survivor = b.merged_into_id !== null ? live.get(b.merged_into_id) : undefined;
    if (survivor) addAliases(lookup, [b.name, b.slug], survivor);
  }
  const takenSlugs = new Set(brands.map((b) => b.slug));
  const storeKey = brandKey(store.name).replace(/-/g, "");
  const isStore = (part: string) => brandKey(part).replace(/-/g, "") === storeKey;
  const isTracked = (name: string) => findKnownBrand(name, lookup) !== undefined;

  // Brands created by this scrape get their id once the insert batch runs. Null: a garbled
  // name that matches nothing we have, which is skipped rather than added.
  const created: { brand: KnownBrand; slug: string }[] = [];
  const findOrCreate = (name: string, resolve: boolean): KnownBrand | null => {
    let brand = findKnownBrand(name, lookup, { resolve, nearMiss: true });
    if (!brand && looksGarbled(name)) {
      const fixed = ungarble(name);
      return (fixed && findKnownBrand(fixed, lookup, { nearMiss: true })) || null;
    }
    if (!brand) {
      const slug = uniqueBrandSlug(takenSlugs, slugify(name));
      takenSlugs.add(slug);
      brand = { id: 0, name, review_status: "pending" };
      created.push({ brand, slug });
      addToLookup(lookup, brand);
    }
    return brand;
  };

  // Rejected brands are still linked (they're hidden anyway) so "Publish anyway" restores them.
  // A new link made only for collabs is mainline = 0 (existing links are left as they are);
  // listing the brand on its own upgrades it to 1.
  const links = new Map<KnownBrand, 0 | 1>();
  const link = (brand: KnownBrand, mainline: 0 | 1) => {
    if (!links.has(brand) || mainline) links.set(brand, mainline);
  };

  // Plain brands first, so a brand listed both alone and in a collab is linked as mainline
  const collabs: { label: string; parsed: CollabLabel }[] = [];
  for (const name of names) {
    const parsed = splitCollabLabel(name, isTracked);
    if (parsed) collabs.push({ label: name, parsed });
    else {
      const brand = findOrCreate(name, false);
      if (brand) link(brand, 1);
    }
  }

  const collabRows: { owner: KnownBrand; partnerName: string; partner?: KnownBrand; exclusive: boolean; label: string }[] = [];
  for (const { label, parsed } of collabs) {
    const owner = findOrCreate(parsed.owner, true);
    if (!owner) continue;
    link(owner, 0);
    for (const partner of parsed.partners) {
      const exclusive = isStore(partner);
      // Partners are looked up by key only, never created; an untracked partner keeps just its name
      const known = exclusive ? undefined : findKnownBrand(partner, lookup);
      collabRows.push({ owner, partnerName: exclusive ? store.name : known?.name ?? partner, partner: known, exclusive, label });
    }
  }

  for (const chunk of chunks(created, BATCH_SIZE)) {
    const inserted = await env.DB.batch<{ id: number }>(chunk.map(({ brand, slug }) => env.DB.prepare(`
      INSERT INTO brands (name, slug, match_key, scrape_strategy, tags, active, include_in_global, review_status)
      VALUES (?, ?, ?, 'manual', '[]', 0, 0, 'pending') RETURNING id
    `).bind(brand.name, slug, brandMatchKey(brand.name))));
    inserted.forEach((r, i) => { chunk[i].brand.id = r.results[0].id; });
  }
  if (created.length) {
    await keepNewBrands(env, version, created.map(({ brand, slug }) => ({
      id: brand.id, name: brand.name, slug, review_status: "pending", merged_into_id: null,
    })));
  }

  // Each link is an insert plus, for mainline, an upgrade of an existing collab-only link
  let linked = 0;
  for (const chunk of chunks([...links], BATCH_SIZE / 2)) {
    const results = await env.DB.batch(chunk.flatMap(([brand, mainline]) => [
      env.DB.prepare(
        `INSERT OR IGNORE INTO brand_stores (brand_id, store_id, confirmed, source, mainline) VALUES (?, ?, 0, 'store_site', ?)`
      ).bind(brand.id, storeId, mainline),
      env.DB.prepare(`UPDATE brand_stores SET mainline = 1 WHERE brand_id = ? AND store_id = ? AND mainline = 0 AND ? = 1`)
        .bind(brand.id, storeId, mainline),
    ]));
    linked += results.filter((r, i) => i % 2 === 0 && (r.meta.changes ?? 0) > 0).length;
  }

  if (collabRows.length) {
    const { results } = await env.DB.prepare(`SELECT id, brand_id FROM brand_stores WHERE store_id = ?`)
      .bind(storeId).all<{ id: number; brand_id: number }>();
    const linkIds = new Map(results.map((r) => [r.brand_id, r.id]));
    const rows = collabRows.filter((c) => linkIds.has(c.owner.id));
    for (const chunk of chunks(rows, BATCH_SIZE)) {
      await env.DB.batch(chunk.map((c) => env.DB.prepare(`
        INSERT OR IGNORE INTO brand_store_collabs (brand_store_id, partner_name, partner_brand_id, store_exclusive, source_label)
        VALUES (?, ?, ?, ?, ?)
      `).bind(linkIds.get(c.owner.id), c.partnerName, c.partner?.id ?? null, c.exclusive ? 1 : 0, c.label)));
    }
  }
  return { linked, newBrands: created.length, collabs: collabs.length };
}

const BATCH_SIZE = 100;

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function uniqueBrandSlug(taken: Set<string>, base: string): string {
  for (let i = 1; ; i++) {
    const slug = i === 1 ? base : `${base}-${i}`;
    if (!taken.has(slug)) return slug;
  }
}

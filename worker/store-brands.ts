/**
 * Store-site brand discovery: find which brands a store carries from its own website.
 *   1. Shopify stores expose /products.json; each product's `vendor` is the brand.
 *   2. Otherwise fetch the homepage, follow a "brands"/"designers" link, and have
 *      Claude list the brand names on that page.
 * Known brands are linked as unconfirmed; unknown ones are created as pending brands,
 * which brand-enrich.ts fills in and then publishes or rejects.
 */

import type { Env } from "./index";
import { callClaude } from "./claude";
import { fetchWithRetry, slugify } from "./scraper";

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

export async function scrapeStoreBrands(
  store: StoreForBrandScrape,
  env: Pick<Env, "DB" | "ANTHROPIC_API_KEY">,
): Promise<StoreBrandScrapeResult> {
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
    const { linked, newBrands } = await linkBrandsToStore(env, store.id, cleaned);

    await env.DB.prepare(`UPDATE stores SET brands_scraped_at = datetime('now') WHERE id = ?`)
      .bind(store.id).run();
    await logStoreScrape(env, store.id, "success", cleaned.length, linked,
      `${method}: ${cleaned.length} brands, ${linked} new links, ${newBrands} new pending brands`);

    return { method, found: cleaned.length, linked, newBrands };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Record the attempt so the batch moves on instead of retrying a broken site every run
    await env.DB.prepare(`UPDATE stores SET brands_scraped_at = datetime('now') WHERE id = ?`)
      .bind(store.id).run();
    await logStoreScrape(env, store.id, "error", 0, 0, msg);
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
  env: Pick<Env, "ANTHROPIC_API_KEY">,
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

  const answer = await callClaude(env, {
    model: "claude-haiku-5-5",
    max_tokens: 16000,
    output_config: { effort: "low" },
    messages: [{ role: "user", content: prompt }],
  });
  return parseNameArray(answer);
}

export function parseNameArray(text: string): string[] {
  const unfenced = text.replace(/```(?:json)?/gi, "").trim();
  const start = unfenced.indexOf("[");
  const end = unfenced.lastIndexOf("]");
  if (start === -1 || end < start) throw new Error(`Failed to parse Claude response: ${text.slice(0, 200)}`);
  const parsed = JSON.parse(unfenced.slice(start, end + 1));
  return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === "string") : [];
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
  return html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&nbsp;/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

async function fetchHtml(url: string): Promise<string> {
  const res = await fetchWithRetry(url, { headers: { ...BROWSER_HEADERS, Accept: "text/html,application/xhtml+xml" } });
  if (!res.ok) throw new Error(`Fetch ${url} returned ${res.status}`);
  return res.text();
}

// Brand names compare by slug, ignoring trailing words brands drop inconsistently
// ("Naked & Famous Denim" vs "Naked & Famous", "UES Mfg" vs "UES")
export function brandKey(name: string): string {
  return slugify(name)
    .replace(/^the-/, "")
    .replace(/-(denim|clothing|apparel|co|company|mfg|inc|ltd|official|studio|japan|usa)$/, "");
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

async function linkBrandsToStore(
  env: Pick<Env, "DB">, storeId: number, names: string[],
): Promise<{ linked: number; newBrands: number }> {
  const { results: brands } = await env.DB.prepare(
    `SELECT id, name, slug, review_status FROM brands`
  ).all<{ id: number; name: string; slug: string; review_status: string | null }>();

  const byKey = new Map<string, { id: number; review_status: string | null }>();
  for (const b of brands) {
    for (const key of [brandKey(b.name), brandKey(b.slug)]) {
      if (key && !byKey.has(key)) byKey.set(key, b);
    }
  }

  let linked = 0;
  let newBrands = 0;
  for (const name of names) {
    const key = brandKey(name);
    let brand = byKey.get(key);

    if (!brand) {
      const slug = await uniqueBrandSlug(env, slugify(name));
      const res = await env.DB.prepare(`
        INSERT INTO brands (name, slug, scrape_strategy, tags, active, include_in_global, review_status)
        VALUES (?, ?, 'manual', '[]', 0, 0, 'pending')
      `).bind(name, slug).run();
      brand = { id: res.meta.last_row_id as number, review_status: "pending" };
      byKey.set(key, brand);
      newBrands++;
    }

    // Rejected brands are still linked (they're hidden anyway) so "Publish anyway" restores them
    const link = await env.DB.prepare(
      `INSERT OR IGNORE INTO brand_stores (brand_id, store_id, confirmed, source) VALUES (?, ?, 0, 'store_site')`
    ).bind(brand.id, storeId).run();
    if ((link.meta.changes ?? 0) > 0) linked++;
  }
  return { linked, newBrands };
}

async function uniqueBrandSlug(env: Pick<Env, "DB">, base: string): Promise<string> {
  for (let i = 1; ; i++) {
    const slug = i === 1 ? base : `${base}-${i}`;
    const taken = await env.DB.prepare(`SELECT 1 FROM brands WHERE slug = ?`).bind(slug).first();
    if (!taken) return slug;
  }
}

async function logStoreScrape(
  env: Pick<Env, "DB">, storeId: number, status: string, found: number, added: number, message: string,
): Promise<void> {
  await env.DB.prepare(`
    INSERT INTO scrape_logs (store_id, status, stores_found, stores_added, message)
    VALUES (?, ?, ?, ?, ?)
  `).bind(storeId, status, found, added, message).run();
}

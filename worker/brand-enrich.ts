/**
 * Brand enrichment: fills in a brand's missing website, Instagram, store locator,
 * description and tags with Claude + web search.
 *   - Brands discovered on store sites (review_status 'pending') are published once
 *     filled in, or rejected (with the reason in review_note) when they aren't a brand at
 *     all or don't fit Brandmap: fast fashion, mass-market, or no evidence of quality.
 *     A discovered brand whose website matches an existing brand is merged into it.
 *   - Curated brands only get blank fields filled; nothing they have is overwritten.
 */

import type { Env } from "./index";
import { callClaude } from "./claude";
import { brandKey } from "./store-brands";
import { safeHttpUrl } from "../app/lib/url";
import { parseTags } from "../app/lib/types";

export interface BrandToEnrich {
  id: number;
  name: string;
  website_url: string | null;
  instagram_url: string | null;
  store_locator_url: string | null;
  sustainability_notes: string | null;
  tags: string;
  review_status?: string | null;
}

export interface EnrichmentAnswer {
  is_brand?: boolean;
  fits?: boolean;
  fit_reason?: string;
  name?: string;
  website_url?: string | null;
  instagram_url?: string | null;
  store_locator_url?: string | null;
  description?: string | null;
  tags?: string[];
}

export type EnrichOutcome = "published" | "updated" | "merged" | "rejected";

// Brands needing enrichment: discovered ones, plus active curated brands with blank fields
export const ENRICH_PENDING_WHERE = `enriched_at IS NULL AND (
  review_status = 'pending'
  OR (review_status IS NULL AND active = 1 AND (
    website_url IS NULL OR website_url = '' OR instagram_url IS NULL OR instagram_url = ''
    OR store_locator_url IS NULL OR store_locator_url = ''
    OR sustainability_notes IS NULL OR sustainability_notes = '' OR tags = '[]')))`;

const MAX_TAGS = 6;

export async function enrichBrand(
  brand: BrandToEnrich,
  env: Pick<Env, "DB" | "ANTHROPIC_API_KEY">,
): Promise<{ outcome: EnrichOutcome; detail: string }> {
  const [stores, vocabulary] = await Promise.all([seenAtStores(env, brand.id), tagVocabulary(env)]);

  const prompt = `Research this clothing/lifestyle brand for Brandmap, a directory of independent, heritage, craft and sustainable brands.

Brand name as listed by a retailer: ${brand.name}
${brand.website_url ? `Known website: ${brand.website_url}\n` : ""}${stores.length ? `Sold at: ${stores.join("; ")}\n` : ""}
Search the web, then reply with ONLY a JSON object and nothing else:
{
  "is_brand": true,
  "name": "the brand's own capitalization, e.g. orSlow, 3sixteen, Pure Blue Japan",
  "website_url": "the brand's official site, or null",
  "instagram_url": "https://www.instagram.com/handle, or null",
  "store_locator_url": "the brand's page listing stockists/retailers/store locations, or null",
  "description": "1-3 factual sentences: where it's from and made, materials and methods, what it's known for",
  "tags": ["2-6 lowercase hyphenated tags"],
  "fits": true,
  "fit_reason": "one short sentence on why it does or doesn't fit"
}
Prefer these existing tags where they fit: ${vocabulary.join(", ") || "denim, workwear, footwear, japanese, made-in-usa"}.
Set "is_brand": false if this isn't a product brand (for example the retailer's own store name, a gift card, or a product category). Use null for anything you can't verify; don't guess URLs. For "store_locator_url", give only a page that lists the brand's stockists or store locations, not an about or contact page.

"fits" is whether the brand belongs in Brandmap. Be strict; when in doubt it does not fit.
It fits only if ALL of these hold:
- It makes clothing, footwear, or wearable accessories (bags, belts, hats, socks, jewellery). Candles, incense, home goods, objects, cosmetics and food do not fit.
- It is independent: founder-, family- or maker-run, not owned by a larger group or conglomerate, and not a large brand sold mainly through department stores and wide wholesale.
- You found concrete evidence of care in how things are made: specialist or small-batch production, named mills or factories, domestic or ethical manufacturing, durable materials, or credible sustainability practice.
It does not fit if it is fast fashion (Zara, H&M, Shein), mass-market, a trend- or hype-driven label, a licensed or merch-led line, a generic private label, or if you couldn't find enough about it to verify the points above. Judge from what you find, not the price.`;

  const answerText = await callClaude(env, {
    model: "claude-haiku-5-5",
    max_tokens: 4096,
    output_config: { effort: "low" },
    tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 4 }],
    messages: [{ role: "user", content: prompt }],
  });

  const answer = parseEnrichmentAnswer(answerText);
  if (!answer) {
    await markEnriched(env, brand.id);
    return { outcome: "updated", detail: "no usable answer" };
  }
  return applyEnrichment(env, brand, answer);
}

export function parseEnrichmentAnswer(text: string): EnrichmentAnswer | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end < start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export async function applyEnrichment(
  env: Pick<Env, "DB">, brand: BrandToEnrich, answer: EnrichmentAnswer,
): Promise<{ outcome: EnrichOutcome; detail: string }> {
  const discovered = brand.review_status === "pending";

  const website = safeHttpUrl(answer.website_url?.trim());
  const instagram = instagramUrl(answer.instagram_url);
  const locator = stockistUrl(answer.store_locator_url);
  const description = answer.description?.trim() || null;
  const tags = cleanTags(answer.tags);

  // Curated brands are never auto-rejected; the admin chose them
  if (discovered && (answer.is_brand === false || answer.fits === false)) {
    const reason = answer.is_brand === false
      ? "Not a brand"
      : `Doesn't fit: ${answer.fit_reason?.trim() || "no reason given"}`;
    // Keep what was found so "Publish anyway" doesn't leave an empty brand
    await env.DB.prepare(`
      UPDATE brands SET active = 0, review_status = 'rejected', review_note = ?,
        website_url = COALESCE(NULLIF(website_url, ''), ?), instagram_url = COALESCE(NULLIF(instagram_url, ''), ?),
        store_locator_url = COALESCE(NULLIF(store_locator_url, ''), ?),
        sustainability_notes = COALESCE(NULLIF(sustainability_notes, ''), ?),
        tags = CASE WHEN tags = '[]' OR tags IS NULL THEN ? ELSE tags END,
        enriched_at = datetime('now'), updated_at = datetime('now')
      WHERE id = ?
    `).bind(reason.slice(0, 300), website, instagram, locator, description, JSON.stringify(tags), brand.id).run();
    return { outcome: "rejected", detail: reason };
  }
  if (answer.is_brand === false) {
    await markEnriched(env, brand.id);
    return { outcome: "updated", detail: "left as is (search says not a brand)" };
  }

  // A discovered brand with the same website or name as one we have is the same brand
  // ("MATiAS 2" / "Matias", "FULLCOUNT" / "Full Count")
  if (discovered) {
    const twin = (website && await findBrandByWebsite(env, website, brand.id))
      || await findBrandByName(env, [brand.name, answer.name ?? ""], brand.id);
    if (twin) {
      await env.DB.prepare(`
        INSERT OR IGNORE INTO brand_stores (brand_id, store_id, confirmed, source, relationship)
        SELECT ?, store_id, confirmed, source, relationship FROM brand_stores WHERE brand_id = ?
      `).bind(twin.id, brand.id).run();
      await env.DB.prepare(`DELETE FROM brand_stores WHERE brand_id = ?`).bind(brand.id).run();
      await env.DB.prepare(`DELETE FROM brands WHERE id = ?`).bind(brand.id).run();
      return { outcome: "merged", detail: `merged into ${twin.name}` };
    }
  }

  // Retailers often list brands in caps; take the brand's own spelling if it's the same name
  const name = discovered
    ? displayName(answer.name?.trim() && brandKey(answer.name) === brandKey(brand.name) ? answer.name.trim() : brand.name)
    : brand.name;

  await env.DB.prepare(`
    UPDATE brands SET
      name = ?,
      website_url = COALESCE(NULLIF(website_url, ''), ?),
      instagram_url = COALESCE(NULLIF(instagram_url, ''), ?),
      store_locator_url = COALESCE(NULLIF(store_locator_url, ''), ?),
      sustainability_notes = COALESCE(NULLIF(sustainability_notes, ''), ?),
      tags = CASE WHEN tags = '[]' OR tags IS NULL THEN ? ELSE tags END,
      active = CASE WHEN review_status = 'pending' THEN 1 ELSE active END,
      include_in_global = CASE WHEN review_status = 'pending' THEN 1 ELSE include_in_global END,
      review_status = CASE WHEN review_status = 'pending' THEN NULL ELSE review_status END,
      review_note = CASE WHEN review_status = 'pending' THEN ? ELSE review_note END,
      enriched_at = datetime('now'),
      updated_at = datetime('now')
    WHERE id = ?
  `).bind(name, website, instagram, locator, description, JSON.stringify(tags),
    answer.fit_reason?.trim().slice(0, 300) || null, brand.id).run();

  const found = [website && "website", instagram && "instagram", locator && "locator", description && "description", tags.length && "tags"]
    .filter(Boolean).join(", ");
  return { outcome: discovered ? "published" : "updated", detail: found || "nothing found" };
}

// Locator answers sometimes point at an about or contact page; keep only stockist-looking pages
export function stockistUrl(url: string | null | undefined): string | null {
  const safe = safeHttpUrl(url?.trim());
  if (!safe) return null;
  const { pathname, hash } = new URL(safe);
  return /stockist|retailer|store|shop-?list|location|where-?to-?buy|dealer|find-?us|points?-of-sale/i.test(pathname + hash)
    ? safe
    : null;
}

// All-caps retailer listings ("JAPAN BLUE") become "Japan Blue"; short one-word names stay
// as acronyms ("GRP", "UES") and mixed-case names ("orSlow", "3sixteen") are left alone
export function displayName(name: string): string {
  if (name !== name.toUpperCase() || !/[A-Z]{4}/.test(name)) return name;
  const small = new Set(["and", "of", "the", "for"]);
  const words = name.split(" ");
  return words.map((word, i) => {
    const lower = word.toLowerCase();
    if (i > 0 && small.has(lower)) return lower;
    if (words.length === 1 && word.replace(/[^A-Z]/g, "").length <= 3) return word;
    return lower.replace(/(^|[/+&.-])([a-z])/g, (_, sep, c) => sep + c.toUpperCase());
  }).join(" ");
}

function instagramUrl(url: string | null | undefined): string | null {
  const safe = safeHttpUrl(url?.trim());
  if (!safe) return null;
  const host = new URL(safe).hostname.replace(/^www\./, "");
  return host === "instagram.com" ? safe : null;
}

export function cleanTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  const out = new Set<string>();
  for (const t of tags) {
    if (typeof t !== "string") continue;
    const tag = t.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (tag && tag.length <= 30) out.add(tag);
  }
  return [...out].slice(0, MAX_TAGS);
}

function hostOf(url: string): string {
  return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
}

async function findBrandByWebsite(
  env: Pick<Env, "DB">, website: string, excludeId: number,
): Promise<{ id: number; name: string } | null> {
  const host = hostOf(website);
  const { results } = await env.DB.prepare(`
    SELECT id, name, website_url FROM brands
    WHERE id != ? AND website_url LIKE ? AND (review_status IS NULL OR review_status = 'pending')
  `).bind(excludeId, `%${host}%`).all<{ id: number; name: string; website_url: string }>();
  return results.find((b) => {
    const url = safeHttpUrl(b.website_url);
    return url !== null && hostOf(url) === host;
  }) ?? null;
}

async function findBrandByName(
  env: Pick<Env, "DB">, names: string[], excludeId: number,
): Promise<{ id: number; name: string } | null> {
  const keys = new Set(names.map(brandKey).filter(Boolean));
  const { results } = await env.DB.prepare(`
    SELECT id, name, slug FROM brands WHERE id != ? AND (review_status IS NULL OR review_status = 'pending') ORDER BY id
  `).bind(excludeId).all<{ id: number; name: string; slug: string }>();
  // Prefer curated brands (no review_status) by taking the lowest id
  return results.find((b) => keys.has(brandKey(b.name)) || keys.has(brandKey(b.slug))) ?? null;
}

async function seenAtStores(env: Pick<Env, "DB">, brandId: number): Promise<string[]> {
  const { results } = await env.DB.prepare(`
    SELECT s.name, s.website_url FROM brand_stores bs JOIN stores s ON s.id = bs.store_id
    WHERE bs.brand_id = ? ORDER BY s.id LIMIT 3
  `).bind(brandId).all<{ name: string; website_url: string | null }>();
  return results.map((s) => (s.website_url ? `${s.name} (${s.website_url})` : s.name));
}

// Tags already used by curated brands, so new brands share the same vocabulary
async function tagVocabulary(env: Pick<Env, "DB">): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT tags FROM brands WHERE active = 1 AND tags != '[]'`
  ).all<{ tags: string }>();
  const counts = new Map<string, number>();
  for (const r of results) for (const t of parseTags(r.tags)) counts.set(t, (counts.get(t) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 40).map(([t]) => t);
}

async function markEnriched(env: Pick<Env, "DB">, brandId: number): Promise<void> {
  await env.DB.prepare(`UPDATE brands SET enriched_at = datetime('now') WHERE id = ?`).bind(brandId).run();
}

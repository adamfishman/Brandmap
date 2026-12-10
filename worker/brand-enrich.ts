/**
 * Brand enrichment: fills in a brand's missing website, Instagram, store locator,
 * description and tags with AI + web search. Wikidata is asked first (worker/wikidata.ts);
 * what it lists goes into the prompt, and the AI gets fewer searches.
 *   - Brands discovered on store sites (review_status 'pending') are researched when an admin
 *     picks one on /admin/review, or a few a day by the daily cron, best leads first
 *     (worker/brand-triage.ts). Research gives a fit score from 0 to 100 with a reason:
 *     PUBLISH_AT or more publishes the brand, under REJECT_BELOW (or not a brand at all) rejects
 *     it with the reason in review_note, and anything between stays pending, filled in, as a
 *     close call for the admin to decide.
 *     A discovered brand whose name (match key) or website matches an existing brand is merged into it.
 *   - Curated brands only get blank fields filled; nothing they have is overwritten. These are
 *     the only brands the maintenance batch enriches on its own.
 */

import type { Env } from "./index";
import { callAi, type AiEnv } from "./ai";
import { brandKey } from "./store-brands";
import { brandMatchKey, sameBrandSpelling } from "../app/lib/match";
import { findBrandTwinByKey, mergeBrandInto } from "./merge";
import { hostOf, safeHttpUrl } from "../app/lib/url";
import { parseTags } from "../app/lib/types";
import { wikidataBrandFacts, wikidataPromptLines } from "./wikidata";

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
  fit_score?: number | string;
  fits?: boolean;     // older answers; fit_score wins when both are given
  fit_reason?: string;
  name?: string;
  website_url?: string | null;
  instagram_url?: string | null;
  store_locator_url?: string | null;
  description?: string | null;
  tags?: string[];
}

// "held": a discovered brand scored as a close call, filled in and left pending for review
export type EnrichOutcome = "published" | "updated" | "merged" | "rejected" | "held";

// Fit score bands for discovered brands
export const PUBLISH_AT = 75;
export const REJECT_BELOW = 40;

// Brands the batch enriches: active curated brands with blank fields. Discovered brands wait
// until an admin picks one to research (/admin/review), so AI spend goes on brands chosen by hand.
export const ENRICH_PENDING_WHERE = `enriched_at IS NULL AND review_status IS NULL AND active = 1 AND (
  website_url IS NULL OR website_url = '' OR instagram_url IS NULL OR instagram_url = ''
  OR store_locator_url IS NULL OR store_locator_url = ''
  OR sustainability_notes IS NULL OR sustainability_notes = '' OR tags = '[]')`;

const MAX_TAGS = 6;

export async function enrichBrand(
  brand: BrandToEnrich,
  env: AiEnv,
): Promise<{ outcome: EnrichOutcome; detail: string }> {
  // A discovered brand spelled like one we have ("Fullcount" / "Full Count") is that brand:
  // merged before any AI spend. Older rows get their key from the match_keys backfill.
  // A twin found only by a suffix run into the name ("MINEDENIM" / "MINE") isn't merged
  // here: it's researched, and /admin/duplicates offers the pair for review.
  if (brand.review_status === "pending") {
    const twin = await findBrandTwinByKey(env, brand.name, brand.id);
    if (twin && sameBrandSpelling(brand.name, twin.name)) {
      await mergeBrandInto(env, brand.id, twin.id, { tier: "B1", reason: "same name key", method: "enrich" });
      return { outcome: "merged", detail: `merged into ${twin.name} (same name)` };
    }
  }

  const [stores, vocabulary, wikidata] = await Promise.all([
    seenAtStores(env, brand.id), tagVocabulary(env), wikidataBrandFacts(brand.name),
  ]);

  const prompt = `Research this clothing/lifestyle brand for Brandmap, a directory of independent, heritage, craft and sustainable brands.

Brand name as listed by a retailer: ${brand.name}
${brand.website_url ? `Known website: ${brand.website_url}\n` : ""}${stores.length ? `Sold at: ${stores.join("; ")}\n` : ""}${wikidata ? `${wikidataPromptLines(wikidata)}\n` : ""}
Search the web, then reply with ONLY a JSON object and nothing else:
{
  "is_brand": true,
  "name": "the brand's own capitalization, e.g. orSlow, 3sixteen, Pure Blue Japan",
  "website_url": "the brand's official site, or null",
  "instagram_url": "https://www.instagram.com/handle, or null",
  "store_locator_url": "the brand's page listing stockists/retailers/store locations, or null",
  "description": "1-3 factual sentences: where it's from and made, materials and methods, what it's known for",
  "tags": ["2-6 lowercase hyphenated tags"],
  "fit_score": 0,
  "fit_reason": "one short sentence on why it does or doesn't fit, naming the evidence"
}
Prefer these existing tags where they fit: ${vocabulary.join(", ") || "denim, workwear, footwear, japanese, made-in-usa"}.
Set "is_brand": false if this isn't a product brand (for example the retailer's own store name, a gift card, or a product category). Don't decide that from the name alone: a name you don't recognize is still a brand when shops sell it as one or it has its own site. Use null for anything you can't verify; don't guess URLs.

"fit_score" is how well the brand belongs in Brandmap, from 0 to 100:
- 90-100: plainly the same kind of maker as orSlow, Yuketen, Gitman Vintage, Merz b. Schwanen or Dehen 1920
- 75-89: a good fit, with clear evidence of how and where things are made
- 40-74: unsure: mixed or thin evidence, or a fine brand that sits at the edge of the scope
- 0-39: doesn't fit
A brand fits if it shows real care in how things are made: independent or family-run labels, heritage makers, small-batch or specialist production (Japanese denim mills, loopwheel knits, Goodyear-welted boots), named domestic or ethical factories, durable materials, or credible sustainability practice. It does not fit if it is fast fashion (Zara, H&M, Shein, Uniqlo-style volume), a mass-market or mall brand, a trend-driven label with no evidence of quality or responsible production, a dropshipped or generic private label, or a merch/novelty line. Judge from what you find, not the price. Use the middle of the range when the evidence is thin rather than guessing high or low.`;

  const answerText = await callAi(env, "enrich_brands", {
    max_tokens: 4096,
    // Wikidata's website and Instagram leave mostly the store locator and the fit to search for
    webSearchMaxUses: wikidata ? 2 : 4,
    // On Workers AI the first search is ours, so the answer never rests on the model's memory alone
    firstSearch: `${brand.name} brand`,
    messages: [{ role: "user", content: prompt }],
  }, { brandId: brand.id });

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
  const locator = safeHttpUrl(answer.store_locator_url?.trim());
  const description = answer.description?.trim() || null;
  const tags = cleanTags(answer.tags);

  const score = fitScore(answer);

  // Curated brands are never auto-rejected; the admin chose them
  if (discovered && (answer.is_brand === false || (score !== null && score < REJECT_BELOW))) {
    const reason = answer.is_brand === false
      ? "Not a brand"
      : `Doesn't fit: ${answer.fit_reason?.trim() || "no reason given"}`;
    // Keep what was found so "Publish anyway" doesn't leave an empty brand
    await env.DB.prepare(`
      UPDATE brands SET active = 0, review_status = 'rejected', review_note = ?, fit_score = ?,
        website_url = COALESCE(NULLIF(website_url, ''), ?), instagram_url = COALESCE(NULLIF(instagram_url, ''), ?),
        store_locator_url = COALESCE(NULLIF(store_locator_url, ''), ?),
        sustainability_notes = COALESCE(NULLIF(sustainability_notes, ''), ?),
        tags = CASE WHEN tags = '[]' OR tags IS NULL THEN ? ELSE tags END,
        enriched_at = datetime('now'), updated_at = datetime('now')
      WHERE id = ?
    `).bind(reason.slice(0, 300), answer.is_brand === false ? 0 : score, website, instagram, locator, description,
      JSON.stringify(tags), brand.id).run();
    return { outcome: "rejected", detail: reason };
  }
  if (answer.is_brand === false) {
    await markEnriched(env, brand.id);
    return { outcome: "updated", detail: "left as is (search says not a brand)" };
  }

  // A discovered brand with the same website as one we have is the same brand ("MATiAS 2" / "Matias")
  if (discovered && website) {
    const twin = await findBrandByWebsite(env, website, brand.id);
    if (twin) {
      await mergeBrandInto(env, brand.id, twin.id, { tier: "website", reason: "same website", method: "enrich" });
      return { outcome: "merged", detail: `merged into ${twin.name}` };
    }
  }

  // Retailers often list brands in caps; take the brand's own spelling if it's the same name
  const name = discovered && answer.name?.trim() && brandKey(answer.name) === brandKey(brand.name)
    ? answer.name.trim()
    : brand.name;

  // A discovered brand without a clear score is a close call too: someone should look
  const publish = discovered && score !== null && score >= PUBLISH_AT;
  const hold = discovered && !publish;

  await env.DB.prepare(`
    UPDATE brands SET
      name = ?,
      match_key = ?,
      website_url = COALESCE(NULLIF(website_url, ''), ?),
      instagram_url = COALESCE(NULLIF(instagram_url, ''), ?),
      store_locator_url = COALESCE(NULLIF(store_locator_url, ''), ?),
      sustainability_notes = COALESCE(NULLIF(sustainability_notes, ''), ?),
      tags = CASE WHEN tags = '[]' OR tags IS NULL THEN ? ELSE tags END,
      fit_score = CASE WHEN ? = 1 THEN ? ELSE fit_score END,
      active = CASE WHEN ? = 1 THEN 1 ELSE active END,
      include_in_global = CASE WHEN ? = 1 THEN 1 ELSE include_in_global END,
      review_status = CASE WHEN ? = 1 THEN NULL ELSE review_status END,
      review_note = CASE WHEN ? = 1 THEN ? ELSE review_note END,
      auto_published_at = CASE WHEN ? = 1 THEN datetime('now') ELSE auto_published_at END,
      enriched_at = datetime('now'),
      updated_at = datetime('now')
    WHERE id = ?
  `).bind(name, brandMatchKey(name), website, instagram, locator, description, JSON.stringify(tags),
    discovered ? 1 : 0, score, publish ? 1 : 0, publish ? 1 : 0, publish ? 1 : 0,
    discovered ? 1 : 0, answer.fit_reason?.trim().slice(0, 300) || null, publish ? 1 : 0, brand.id).run();

  const found = [website && "website", instagram && "instagram", locator && "locator", description && "description", tags.length && "tags"]
    .filter(Boolean).join(", ");
  if (hold) return { outcome: "held", detail: `close call (${score === null ? "no score" : `score ${score}`}), waiting for review` };
  return { outcome: publish ? "published" : "updated", detail: found || "nothing found" };
}

// The answer's 0-100 score; a bare fits true/false (older prompt) counts as 100/0
export function fitScore(answer: EnrichmentAnswer): number | null {
  const raw = typeof answer.fit_score === "string" ? Number(answer.fit_score) : answer.fit_score;
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.round(Math.min(100, Math.max(0, raw)));
  if (answer.fits === true) return 100;
  if (answer.fits === false) return 0;
  return null;
}

function instagramUrl(url: string | null | undefined): string | null {
  const safe = safeHttpUrl(url?.trim());
  if (!safe) return null;
  return hostOf(safe) === "instagram.com" ? safe : null;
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

async function findBrandByWebsite(
  env: Pick<Env, "DB">, website: string, excludeId: number,
): Promise<{ id: number; name: string } | null> {
  const host = hostOf(website);
  if (!host) return null;
  // website_host (migration 0013) is indexed, so this reads only the brands on that host.
  // It's computed in SQL; hostOf below still decides, as before.
  const { results } = await env.DB.prepare(`
    SELECT id, name, website_url FROM brands
    WHERE website_host = ? AND id != ? AND (review_status IS NULL OR review_status = 'pending')
  `).bind(host, excludeId).all<{ id: number; name: string; website_url: string }>();
  return results.find((b) => {
    const url = safeHttpUrl(b.website_url);
    return url !== null && hostOf(url) === host;
  }) ?? null;
}

async function seenAtStores(env: Pick<Env, "DB">, brandId: number): Promise<string[]> {
  const { results } = await env.DB.prepare(`
    SELECT s.name, s.website_url FROM brand_stores bs JOIN stores s ON s.id = bs.store_id
    WHERE bs.brand_id = ? ORDER BY s.id LIMIT 3
  `).bind(brandId).all<{ name: string; website_url: string | null }>();
  return results.map((s) => (s.website_url ? `${s.name} (${s.website_url})` : s.name));
}

// Tags already used by curated brands, so new brands share the same vocabulary. Kept for an
// hour between queue messages: each brand is enriched in its own invocation, and the list
// (one row per tagged brand) barely moves in a night.
const TAG_VOCABULARY_TTL_MS = 60 * 60_000;
let tagVocabularyCache: { at: number; tags: string[] } | null = null;

export function resetTagVocabularyCache(): void {
  tagVocabularyCache = null;
}

async function tagVocabulary(env: Pick<Env, "DB">): Promise<string[]> {
  if (tagVocabularyCache && Date.now() - tagVocabularyCache.at < TAG_VOCABULARY_TTL_MS) return tagVocabularyCache.tags;
  const tags = await readTagVocabulary(env);
  tagVocabularyCache = { at: Date.now(), tags };
  return tags;
}

async function readTagVocabulary(env: Pick<Env, "DB">): Promise<string[]> {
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

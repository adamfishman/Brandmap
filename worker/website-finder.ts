/**
 * Finds a store's official website. OpenStreetMap is asked first: it often lists a shop's
 * site, and costs no AI call or web search. Otherwise the AI searches the web (the model set
 * for the "websites" task). Either way the result is saved as stores.suggested_website_url
 * for an admin to accept or dismiss; nothing is applied automatically.
 */

import { callAi, type AiEnv } from "./ai";
import { NOMINATIM_GAP_MS, osmStoreWebsite } from "./geocode";
import { hostOf, safeHttpUrl } from "../app/lib/url";

export interface StoreForWebsiteSearch {
  id: number;
  name: string;
  address: string | null;
  city: string | null;
  state_region: string | null;
  country: string | null;
}

// Hosts that are listings or social profiles, never a store's own site
const NOT_A_STORE_SITE = [
  "instagram.com", "facebook.com", "twitter.com", "x.com", "tiktok.com", "pinterest.com",
  "yelp.com", "google.com", "goo.gl", "tripadvisor.com", "foursquare.com", "linkedin.com",
  "wikipedia.org", "mapquest.com", "yellowpages.com", "stockist.co",
];

export type WebsiteSource = "osm" | "ai";

export async function findStoreWebsite(
  store: StoreForWebsiteSearch,
  env: AiEnv,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<{ url: string | null; source: WebsiteSource }> {
  const { url: osm, osmId } = await osmWebsite(store);
  if (osm) {
    await saveSuggestion(env, store.id, osm, "osm", null, osmId);
    // Nominatim allows one request a second, and batches run the next store straight away
    await sleep(NOMINATIM_GAP_MS);
    return { url: osm, source: "osm" };
  }

  const location = [store.address, store.city, store.state_region, store.country].filter(Boolean).join(", ");
  const prompt = `Find the official website of this independent retail store:

Name: ${store.name}
Location: ${location || "unknown"}

Search the web, then reply with ONLY a JSON object and nothing else:
{"url": "https://...", "confidence": "high" | "medium" | "low"}
Use the store's own website — not Instagram, Facebook, Google Maps, Yelp, a brand's stockist page, or a different store with a similar name. If you can't find one, reply {"url": null, "confidence": "low"}.`;

  // A refusal throws and the batch logs it and moves on. Two searches: in December 2026,
  // lookups that went on to a third search found a site 9 times in 47.
  const answer = await callAi(env, "websites", {
    max_tokens: 4096,
    webSearchMaxUses: 2,
    messages: [{ role: "user", content: prompt }],
  }, { storeId: store.id });

  const { url, confidence } = parseWebsiteAnswerDetail(answer);
  await saveSuggestion(env, store.id, url, "ai", confidence, osmId);
  return { url, source: "ai" };
}

// OSM's site for the store, checked like an AI answer, and the shop's OSM id when OSM has
// the shop (with a site or not); nulls on a miss or if Nominatim fails
async function osmWebsite(store: StoreForWebsiteSearch): Promise<{ url: string | null; osmId: string | null }> {
  try {
    const { url: site, osmId } = await osmStoreWebsite(store);
    return { url: site ? checkedStoreUrl(site) : null, osmId };
  } catch (err) {
    console.log(`[website-finder] store ${store.id}: OpenStreetMap lookup failed, searching instead: ${err instanceof Error ? err.message : err}`);
    return { url: null, osmId: null };
  }
}

// The shop's OSM id rides on the same write; one already on the store is kept
async function saveSuggestion(
  env: Pick<AiEnv, "DB">, storeId: number, url: string | null, source: WebsiteSource, confidence: WebsiteConfidence | null,
  osmId: string | null = null,
): Promise<void> {
  await env.DB.prepare(`
    UPDATE stores SET suggested_website_url = ?, suggested_website_source = ?, suggested_website_confidence = ?,
      osm_id = COALESCE(osm_id, ?), website_searched_at = datetime('now') WHERE id = ?
  `).bind(url, url ? source : null, url ? confidence : null, osmId, storeId).run();
}

export type WebsiteConfidence = "high" | "medium";

export function parseWebsiteAnswer(text: string): string | null {
  return parseWebsiteAnswerDetail(text).url;
}

// The answer's URL and confidence; low-confidence answers count as not found
export function parseWebsiteAnswerDetail(text: string): { url: string | null; confidence: WebsiteConfidence | null } {
  const none = { url: null, confidence: null };
  const start = text.lastIndexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end < start) return none;
  let parsed: { url?: unknown; confidence?: unknown };
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return none;
  }
  if (typeof parsed.url !== "string" || parsed.confidence === "low") return none;
  const url = checkedStoreUrl(parsed.url);
  if (!url) return none;
  return { url, confidence: parsed.confidence === "high" ? "high" : "medium" };
}

// Words that say nothing about which shop a name is
const NAME_FILLER = new Set(["the", "and", "of", "co", "company", "shop", "store", "stores", "supply", "goods", "clothing", "menswear", "mens", "inc", "ltd", "llc"]);

// Whether a suggested website's domain carries the store's name: "Standard & Strange" and
// standardandstrange.com do; "Milworks" and some-directory.com don't. A quick check for review.
export function websiteMatchesName(storeName: string, url: string): boolean {
  const host = hostOf(url);
  if (!host) return false;
  const label = host.split(".").slice(0, -1).join("").replace(/[^a-z0-9]/g, "");
  if (!label) return false;
  const ascii = storeName.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/&/g, " and ");
  const words = ascii.split(/[^a-z0-9]+/).filter(Boolean);
  const all = words.join("");
  const core = words.filter((w) => !NAME_FILLER.has(w)).join("");
  if (all.length >= 4 && (label.includes(all) || (label.length >= 4 && all.includes(label)))) return true;
  if (core.length >= 4 && (label.includes(core) || (label.length >= 4 && core.includes(label)))) return true;
  return words.some((w) => w.length >= 5 && !NAME_FILLER.has(w) && label.includes(w));
}

// An http(s) URL that isn't a listing or social profile, or null
function checkedStoreUrl(raw: string): string | null {
  const url = safeHttpUrl(raw.trim());
  if (!url) return null;
  const host = hostOf(url)!;
  if (NOT_A_STORE_SITE.some(h => host === h || host.endsWith(`.${h}`))) return null;
  return url;
}

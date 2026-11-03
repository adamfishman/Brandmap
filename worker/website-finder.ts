/**
 * Finds a store's official website. OpenStreetMap is asked first: it often lists a shop's
 * site, and costs no AI call or web search. Otherwise the AI searches the web (the model set
 * for the "websites" task). Either way the result is saved as stores.suggested_website_url
 * for an admin to accept or dismiss; nothing is applied automatically.
 */

import { callAi, type AiEnv } from "./ai";
import { NOMINATIM_GAP_MS, osmStoreWebsite } from "./geocode";
import { safeHttpUrl } from "../app/lib/url";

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
  const osm = await osmWebsite(store);
  if (osm) {
    await saveSuggestion(env, store.id, osm);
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

  // A refusal throws and the batch logs it and moves on
  const answer = await callAi(env, "websites", {
    max_tokens: 4096,
    webSearchMaxUses: 3,
    messages: [{ role: "user", content: prompt }],
  }, { storeId: store.id });

  const url = parseWebsiteAnswer(answer);
  await saveSuggestion(env, store.id, url);
  return { url, source: "ai" };
}

// OSM's site for the store, checked like an AI answer; null on a miss or if Nominatim fails
async function osmWebsite(store: StoreForWebsiteSearch): Promise<string | null> {
  try {
    const site = await osmStoreWebsite(store);
    return site ? checkedStoreUrl(site) : null;
  } catch (err) {
    console.log(`[website-finder] store ${store.id}: OpenStreetMap lookup failed, searching instead: ${err instanceof Error ? err.message : err}`);
    return null;
  }
}

async function saveSuggestion(env: Pick<AiEnv, "DB">, storeId: number, url: string | null): Promise<void> {
  await env.DB.prepare(`
    UPDATE stores SET suggested_website_url = ?, website_searched_at = datetime('now') WHERE id = ?
  `).bind(url, storeId).run();
}

export function parseWebsiteAnswer(text: string): string | null {
  const start = text.lastIndexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end < start) return null;
  let parsed: { url?: unknown; confidence?: unknown };
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (typeof parsed.url !== "string" || parsed.confidence === "low") return null;
  return checkedStoreUrl(parsed.url);
}

// An http(s) URL that isn't a listing or social profile, or null
function checkedStoreUrl(raw: string): string | null {
  const url = safeHttpUrl(raw.trim());
  if (!url) return null;
  const host = new URL(url).hostname.replace(/^www\./, "");
  if (NOT_A_STORE_SITE.some(h => host === h || host.endsWith(`.${h}`))) return null;
  return url;
}

/**
 * Finds a store's official website with Claude + web search. Results are saved as
 * stores.suggested_website_url for an admin to accept or dismiss; nothing is applied
 * automatically.
 */

import type { Env } from "./index";
import { callClaude } from "./claude";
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

export async function findStoreWebsite(
  store: StoreForWebsiteSearch,
  env: Pick<Env, "DB" | "ANTHROPIC_API_KEY">,
): Promise<string | null> {
  const location = [store.address, store.city, store.state_region, store.country].filter(Boolean).join(", ");
  const prompt = `Find the official website of this independent retail store:

Name: ${store.name}
Location: ${location || "unknown"}

Search the web, then reply with ONLY a JSON object and nothing else:
{"url": "https://...", "confidence": "high" | "medium" | "low"}
Use the store's own website — not Instagram, Facebook, Google Maps, Yelp, a brand's stockist page, or a different store with a similar name. If you can't find one, reply {"url": null, "confidence": "low"}.`;

  // Haiku has no server-side refusal fallback and takes the basic web search tool;
  // a refusal throws and the batch logs it and moves on
  const answer = await callClaude(env, {
    model: "claude-haiku-5-5",
    max_tokens: 4096,
    output_config: { effort: "low" },
    tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 3 }],
    messages: [{ role: "user", content: prompt }],
  });

  const url = parseWebsiteAnswer(answer);

  await env.DB.prepare(`
    UPDATE stores SET suggested_website_url = ?, website_searched_at = datetime('now') WHERE id = ?
  `).bind(url, store.id).run();

  return url;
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
  const url = safeHttpUrl(parsed.url.trim());
  if (!url) return null;
  const host = new URL(url).hostname.replace(/^www\./, "");
  if (NOT_A_STORE_SITE.some(h => host === h || host.endsWith(`.${h}`))) return null;
  return url;
}

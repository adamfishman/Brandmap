/**
 * Brave Search API, a web search provider for Workers AI models (web_search_tool "brave").
 *   - Called directly with our own key (BRAVE_SEARCH_API_KEY secret), not through AI Gateway:
 *     Brave isn't one of Cloudflare's Web Search API providers.
 *   - Brave gives about $5 of free credit a month (~1,000 searches) and bills anything past it
 *     to the card on file, with no cap of its own. So searches stop for the month once
 *     BRAVE_MONTHLY_SEARCHES have been made since the 1st (UTC), counted in brave_search_months
 *     (migration 0013): one row to read per search, not a sum over the month's usage events.
 * https://api-dashboard.search.brave.com/app/documentation/web-search/get-started
 */

import type { Env } from "./index";

const BRAVE_URL = "https://api.search.brave.com/res/v1/web/search";
export const DEFAULT_BRAVE_MONTHLY_SEARCHES = 950;

export type BraveEnv = Pick<Env, "DB"> & Partial<Pick<Env, "BRAVE_SEARCH_API_KEY" | "BRAVE_MONTHLY_SEARCHES">>;

export interface SearchItem { url?: string; title?: string; description?: string }

export function braveMonthlyLimit(env: { BRAVE_MONTHLY_SEARCHES?: string }): number {
  const n = Number(env.BRAVE_MONTHLY_SEARCHES);
  return env.BRAVE_MONTHLY_SEARCHES && Number.isFinite(n) && n >= 0 ? n : DEFAULT_BRAVE_MONTHLY_SEARCHES;
}

// Brave searches made since the 1st of this month (UTC)
export async function braveSearchesThisMonth(env: Pick<Env, "DB">): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT searches FROM brave_search_months WHERE month = strftime('%Y-%m', 'now')`
  ).first<{ searches: number }>();
  return row?.searches ?? 0;
}

// Searches Brave answered that the D1 count missed (a failed write), this month
let uncounted: { month: string; searches: number } = { month: "", searches: 0 };

function currentMonth(): string {
  return new Date().toISOString().slice(0, 7);
}

function uncountedSearches(month: string): number {
  return uncounted.month === month ? uncounted.searches : 0;
}

// For tests: forget searches the count missed
export function resetUncountedBraveSearches(): void {
  uncounted = { month: "", searches: 0 };
}

// One search. Throws when the key is missing, the month's searches are used up, or Brave refuses.
export async function braveSearch(env: BraveEnv, query: string, count: number): Promise<SearchItem[]> {
  if (!env.BRAVE_SEARCH_API_KEY) {
    throw new Error("No Brave Search API key; set it with: wrangler secret put BRAVE_SEARCH_API_KEY --name brandmap");
  }
  const limit = braveMonthlyLimit(env);
  const used = await braveSearchesThisMonth(env) + uncountedSearches(currentMonth());
  if (used >= limit) {
    throw new Error(`Brave search monthly limit reached (${used} of ${limit} searches); retry next month or raise BRAVE_MONTHLY_SEARCHES`);
  }

  const url = new URL(BRAVE_URL);
  url.searchParams.set("q", query);
  url.searchParams.set("count", String(count));
  url.searchParams.set("text_decorations", "false");
  const res = await fetch(url.toString(), {
    headers: { Accept: "application/json", "X-Subscription-Token": env.BRAVE_SEARCH_API_KEY },
  });
  if (!res.ok) {
    // 401/403 bad key, 402 out of credit, 429 rate limited
    const detail = (await res.text().catch(() => "")).slice(0, 200);
    throw new Error(`Brave search error: ${res.status}${detail ? ` ${detail}` : ""}`);
  }
  // Counted once Brave answers, so a refused search isn't counted against the month. A failed
  // count is logged, not thrown: the search is already paid for, so its results are kept.
  await env.DB.prepare(`
    INSERT INTO brave_search_months (month, searches) VALUES (strftime('%Y-%m', 'now'), 1)
    ON CONFLICT(month) DO UPDATE SET searches = searches + 1
  `).run().catch((err) => {
    // Kept in memory so the cap still holds in this isolate while D1 writes fail
    const month = currentMonth();
    uncounted = { month, searches: uncountedSearches(month) + 1 };
    console.error("[brave] couldn't count the search", err);
  });
  const data = await res.json() as { web?: { results?: { url?: string; title?: string; description?: string; extra_snippets?: string[] }[] } };
  return (data.web?.results ?? []).map((r) => ({
    url: r.url,
    title: stripTags(r.title),
    description: stripTags([r.description, ...(r.extra_snippets ?? [])].filter(Boolean).join(" ")),
  }));
}

// text_decorations=false asks Brave for plain text, but entities still turn up. The text only
// goes into a model prompt; angle brackets are dropped so nothing tag-like can reach it.
function stripTags(text: string | undefined): string | undefined {
  if (!text) return text;
  return text.replace(/[<>]/g, "")
    .replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&lt;|&gt;/g, "").replace(/&amp;/g, "&")
    .trim();
}

/**
 * Brave Search API, a web search provider for Workers AI models (web_search_tool "brave").
 *   - Called directly with our own key (BRAVE_SEARCH_API_KEY secret), not through AI Gateway:
 *     Brave isn't one of Cloudflare's Web Search API providers.
 *   - Brave gives about $5 of free credit a month (~1,000 searches) and bills anything past it
 *     to the card on file, with no cap of its own. So searches stop for the month once
 *     BRAVE_MONTHLY_SEARCHES have been made since the 1st (UTC), counted in brave_search_months
 *     (migration 0013): one row to read per search, not a sum over the month's usage events.
 *   - Each AI task is also held to its share of the month (BRAVE_TASK_SEARCHES, counted per
 *     task in brave_search_task_months, migration 0021), so the nightly store website lookups
 *     can't spend the searches brand enrichment needs, or the reverse.
 * https://api-dashboard.search.brave.com/app/documentation/web-search/get-started
 */

import type { Env } from "./index";

const BRAVE_URL = "https://api.search.brave.com/res/v1/web/search";
export const DEFAULT_BRAVE_MONTHLY_SEARCHES = 950;
// Each task's share of the month, as "task:searches,task:searches". Tasks not listed share
// whatever the listed ones leave of BRAVE_MONTHLY_SEARCHES.
export const DEFAULT_BRAVE_TASK_SEARCHES = "websites:600,enrich_brands:350";

export type BraveEnv = Pick<Env, "DB"> & Partial<Pick<Env, "BRAVE_SEARCH_API_KEY" | "BRAVE_MONTHLY_SEARCHES" | "BRAVE_TASK_SEARCHES">>;

export interface SearchItem { url?: string; title?: string; description?: string }

export function braveMonthlyLimit(env: { BRAVE_MONTHLY_SEARCHES?: string }): number {
  const n = Number(env.BRAVE_MONTHLY_SEARCHES);
  return env.BRAVE_MONTHLY_SEARCHES && Number.isFinite(n) && n >= 0 ? n : DEFAULT_BRAVE_MONTHLY_SEARCHES;
}

function parseTaskSearches(spec: string): Map<string, number> | null {
  const shares = new Map<string, number>();
  for (const part of spec.split(",").map((p) => p.trim()).filter(Boolean)) {
    const [task, n] = part.split(":").map((x) => x.trim());
    const searches = Number(n);
    if (!task || n === undefined || n === "" || !Number.isFinite(searches) || searches < 0) return null;
    shares.set(task, Math.floor(searches));
  }
  return shares;
}

// The searches `task` may make this month: its listed share, or for a task not listed, what
// the listed shares leave of the monthly limit. Never more than the monthly limit itself.
// A BRAVE_TASK_SEARCHES that doesn't parse falls back to the default shares.
export function braveTaskLimit(env: { BRAVE_MONTHLY_SEARCHES?: string; BRAVE_TASK_SEARCHES?: string }, task: string): number {
  const total = braveMonthlyLimit(env);
  const shares = (env.BRAVE_TASK_SEARCHES && parseTaskSearches(env.BRAVE_TASK_SEARCHES)) || parseTaskSearches(DEFAULT_BRAVE_TASK_SEARCHES)!;
  const listed = shares.get(task);
  if (listed !== undefined) return Math.min(listed, total);
  let taken = 0;
  for (const n of shares.values()) taken += n;
  return Math.max(0, total - taken);
}

// Brave searches made since the 1st of this month (UTC), in all and by `task`; one read
export async function braveSearchesThisMonth(env: Pick<Env, "DB">, task = ""): Promise<{ total: number; task: number }> {
  const row = await env.DB.prepare(`
    SELECT
      (SELECT searches FROM brave_search_months WHERE month = strftime('%Y-%m', 'now')) AS total,
      (SELECT searches FROM brave_search_task_months WHERE month = strftime('%Y-%m', 'now') AND task = ?) AS task
  `).bind(task).first<{ total: number | null; task: number | null }>();
  return { total: row?.total ?? 0, task: row?.task ?? 0 };
}

// An even share of what's left of `task`'s searches this month, for each day left in it
// (today included), so a daily job doesn't spend the month's searches in its first weeks
export async function braveDailyAllowance(env: BraveEnv, task: string, now = new Date()): Promise<number> {
  const month = now.toISOString().slice(0, 7);
  const counted = await braveSearchesThisMonth(env, task);
  const missed = uncountedSearches(month, task);
  const left = Math.max(0, Math.min(
    braveTaskLimit(env, task) - counted.task - missed.task,
    braveMonthlyLimit(env) - counted.total - missed.total,
  ));
  const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  const daysLeft = daysInMonth - now.getUTCDate() + 1;
  return Math.ceil(left / daysLeft);
}

// Searches Brave answered that the D1 count missed (a failed write), this month, in all and
// by task
let uncounted: { month: string; total: number; byTask: Map<string, number> } = { month: "", total: 0, byTask: new Map() };

function currentMonth(): string {
  return new Date().toISOString().slice(0, 7);
}

function uncountedSearches(month: string, task: string): { total: number; task: number } {
  if (uncounted.month !== month) return { total: 0, task: 0 };
  return { total: uncounted.total, task: uncounted.byTask.get(task) ?? 0 };
}

// For tests: forget searches the count missed
export function resetUncountedBraveSearches(): void {
  uncounted = { month: "", total: 0, byTask: new Map() };
}

// One search for `task` (an AI task; "" counts toward the month only). Throws when the key is
// missing, the month's or the task's searches are used up, or Brave refuses.
export async function braveSearch(env: BraveEnv, query: string, count: number, task = ""): Promise<SearchItem[]> {
  if (!env.BRAVE_SEARCH_API_KEY) {
    throw new Error("No Brave Search API key; set it with: wrangler secret put BRAVE_SEARCH_API_KEY --name brandmap");
  }
  const month = currentMonth();
  const counted = await braveSearchesThisMonth(env, task);
  const missed = uncountedSearches(month, task);
  const limit = braveMonthlyLimit(env);
  const used = counted.total + missed.total;
  if (used >= limit) {
    throw new Error(`Brave search monthly limit reached (${used} of ${limit} searches); retry next month or raise BRAVE_MONTHLY_SEARCHES`);
  }
  if (task) {
    const taskLimit = braveTaskLimit(env, task);
    const taskUsed = counted.task + missed.task;
    if (taskUsed >= taskLimit) {
      throw new Error(`Brave search monthly limit reached for ${task} (${taskUsed} of ${taskLimit} searches); retry next month or change BRAVE_TASK_SEARCHES`);
    }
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
  const writes = [env.DB.prepare(`
    INSERT INTO brave_search_months (month, searches) VALUES (strftime('%Y-%m', 'now'), 1)
    ON CONFLICT(month) DO UPDATE SET searches = searches + 1
  `)];
  if (task) {
    writes.push(env.DB.prepare(`
      INSERT INTO brave_search_task_months (month, task, searches) VALUES (strftime('%Y-%m', 'now'), ?, 1)
      ON CONFLICT(month, task) DO UPDATE SET searches = searches + 1
    `).bind(task));
  }
  await env.DB.batch(writes).catch((err) => {
    // Kept in memory so the caps still hold in this isolate while D1 writes fail. A batch is
    // one transaction, so neither count was written.
    const now = currentMonth();
    if (uncounted.month !== now) uncounted = { month: now, total: 0, byTask: new Map() };
    uncounted.total++;
    if (task) uncounted.byTask.set(task, (uncounted.byTask.get(task) ?? 0) + 1);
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

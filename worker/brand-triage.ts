/**
 * Triage for brands discovered on store sites, before any AI spend. A pending brand is a
 * better lead the more of the stores carrying it already carry the brands on Brandmap: a
 * label stocked next to orSlow and Yuketen at three shops is worth researching first; one
 * seen once at a general store is not. Names that are plainly not brands (gift cards, sale
 * pages, product categories, garbled store-page text) are set aside, never researched.
 *
 * The daily cron ranks every pending brand once and saves the counts to brand_leads (ranking
 * reads every store and link). The review page lists unresearched brands in that order, and
 * the cron sends the best few leads to the scrape queue for research (BRAND_RESEARCH_DAILY a
 * day), where enrichBrand scores each one for fit (worker/brand-enrich.ts).
 */

import type { Env } from "./index";
import type { MaintenanceMessage } from "./scrape-queue";
import { enrichBrand } from "./brand-enrich";
import { recentStopError } from "./ai-models";
import { looksGarbled } from "./store-brands";
import { CLOSE_CALL_SQL } from "./review-sql";

// A store that carries at least this many curated brands is one whose taste we trust
export const GOOD_STORE_MIN = 3;

// Research a few leads a day unless BRAND_RESEARCH_DAILY says otherwise ("0" turns it off)
export const DEFAULT_RESEARCH_DAILY = 10;

export type LeadLevel = "strong" | "some" | "weak" | "set_aside";

export interface LeadInput {
  name: string;
  storeCount: number;      // retailers carrying the brand (a chain's branches count once)
  goodStoreCount: number;  // of those, stores that carry GOOD_STORE_MIN+ curated brands
  alongside?: string[];    // curated brands most often stocked at the same stores
  storeNames?: string[];   // stores carrying it, best first
}

export interface Lead { level: LeadLevel; rank: number; reason: string }

// Whole names that are a category or a page, not a maker
const CATEGORY_NAMES = new Set([
  "accessories", "apparel", "apothecary", "bags", "belts", "books", "bottoms", "candles", "caps", "clothing",
  "denim", "footwear", "gifts", "gloves", "grooming", "hats", "home", "homeware", "homewares", "jackets",
  "jewellery", "jewelry", "knitwear", "magazines", "men", "mens", "misc", "miscellaneous", "new", "new arrivals",
  "other", "others", "outerwear", "pants", "sale", "samples", "scarves", "shirts", "shoes", "shorts", "socks",
  "sweaters", "tees", "t shirts", "tops", "trousers", "unbranded", "various", "vintage", "wallets", "women", "womens",
]);
// Phrases that never name a brand, anywhere in the name
const NOT_A_BRAND = /\b(gift ?cards?|gift ?certificates?|e-?gift|gift ?vouchers?|vouchers?|clearance|final sale|archive sale|shipping|returns|store credit|in-?store pick ?up|pre-?order|sold out)\b/i;

// Why a name is not worth researching, or null if it might be a brand
export function setAsideReason(name: string): string | null {
  const plain = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  if (!plain) return "No letters or numbers in the name";
  if (looksGarbled(name)) return "Garbled name from a store page";
  if (NOT_A_BRAND.test(name)) return "A store page or service, not a brand";
  if (CATEGORY_NAMES.has(plain) || CATEGORY_NAMES.has(plain.replace(/^the /, ""))) return "A product category, not a brand";
  if (/^\d+$/.test(plain)) return "Only a number";
  return null;
}

export function triageLead(input: LeadInput): Lead {
  const aside = setAsideReason(input.name);
  if (aside) return { level: "set_aside", rank: -1, reason: aside };

  const { storeCount, goodStoreCount } = input;
  const alongside = input.alongside?.filter(Boolean).slice(0, 3) ?? [];
  const withBrands = alongside.length ? ` that also carry ${listNames(alongside)}` : "";
  const rank = goodStoreCount * 3 + Math.min(storeCount, 10);
  const stores = (n: number) => `${n} store${n === 1 ? "" : "s"}`;

  if (goodStoreCount >= 2) {
    return { level: "strong", rank, reason: `At ${stores(goodStoreCount)}${withBrands}` };
  }
  if (goodStoreCount === 1) {
    const at = input.storeNames?.[0];
    const where = storeCount === 1 && at ? `At ${at}, which also carries ${listNames(alongside) || "Brandmap brands"}`
      : `At ${stores(storeCount)}, one of which carries ${listNames(alongside) || "Brandmap brands"}`;
    return { level: "some", rank, reason: where };
  }
  if (storeCount >= 3) {
    return { level: "some", rank, reason: `At ${stores(storeCount)}, none of them carrying much of what's on Brandmap` };
  }
  const at = input.storeNames?.length ? input.storeNames.slice(0, 2).join(" and ") : null;
  return {
    level: "weak", rank,
    reason: at ? `Only at ${at}, which carr${storeCount === 1 ? "ies" : "y"} few Brandmap brands` : "Not linked to any store",
  };
}

function listNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

export interface PendingLead {
  id: number;
  name: string;
  store_count: number;
  good_store_count: number;
  us_store_count: number;  // retailers in the US carrying it
  enriched_at: string | null;
  // False for a brand found since the last ranking: its counts come with the next one
  ranked: boolean;
  alongside: string[];
  store_names: string[];
  lead: Lead;
}

// A chain's branches share one website, so stores are counted by retailer: the store's
// website host, or the store itself when it has none (or only a map or social link).
// Without this, one chain with dozens of branches put its whole range at the top.
const HOST_SQL = `CASE WHEN instr(h, '/') > 0 THEN substr(h, 1, instr(h, '/') - 1) ELSE h END`;
const RETAILER_CTES = `WITH hosts AS (
      SELECT id, country, CASE WHEN h LIKE 'www.%' THEN substr(h, 5) ELSE h END AS h FROM (
        SELECT id, country, replace(replace(lower(trim(website_url)), 'https://', ''), 'http://', '') AS h FROM stores)),
    retailer AS (
      SELECT id, country, CASE WHEN h = '' OR h IS NULL OR h LIKE '%google.%' OR h LIKE '%instagram.%' OR h LIKE '%facebook.%' OR h LIKE '%linktr.ee%'
        THEN 'store:' || id ELSE ${HOST_SQL} END AS k FROM hosts),
    store_quality AS (
      SELECT bs.store_id, COUNT(*) AS curated FROM brand_stores bs JOIN brands c ON c.id = bs.brand_id
      WHERE c.review_status IS NULL AND c.active = 1 AND c.merged_into_id IS NULL
      GROUP BY bs.store_id),
    retailer_quality AS (
      SELECT r.k, MAX(sq.curated) AS curated FROM retailer r JOIN store_quality sq ON sq.store_id = r.id GROUP BY r.k)`;

const PENDING_SQL = `b.review_status = 'pending' AND b.merged_into_id IS NULL AND NOT ${CLOSE_CALL_SQL}`;
// Ranked: every pending brand, close calls included, so the review page can put close calls
// stocked at US shops first from the saved counts
const RANKED_SQL = `b.review_status = 'pending' AND b.merged_into_id IS NULL`;

// Ranks every pending brand (unresearched leads and close calls) and saves its counts to brand_leads. This reads every
// store and link (about 190k rows on production, where D1's free tier allows 5M a day), so it
// runs from the daily cron and the review page's "Rank again" button, never on a page load.
// Rows that didn't change aren't rewritten, and brands no longer waiting lose theirs.
export async function rankPendingBrands(env: Pick<Env, "DB">): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(`
      DELETE FROM brand_leads WHERE brand_id NOT IN (SELECT b.id FROM brands b WHERE ${RANKED_SQL})
    `),
    env.DB.prepare(`
      ${RETAILER_CTES},
      -- One row per pending brand and retailer, so the counts below are plain sums. Three
      -- COUNT(DISTINCT ...) terms in one query make D1 refuse it ("more than 100 aggregate
      -- terms"), which failed every nightly ranking from migration 0017 on.
      carried AS (
        SELECT bs.brand_id, r.k, MAX(r.country = 'US') AS us,
          MAX(COALESCE(rq.curated, 0) >= ${GOOD_STORE_MIN}) AS good
        FROM brands b
        JOIN brand_stores bs ON bs.brand_id = b.id
        JOIN retailer r ON r.id = bs.store_id
        LEFT JOIN retailer_quality rq ON rq.k = r.k
        WHERE ${RANKED_SQL}
        GROUP BY bs.brand_id, r.k),
      ranked AS (
        SELECT b.id, COUNT(c.k) AS store_count,
          COALESCE(SUM(c.good), 0) AS good_store_count,
          COALESCE(SUM(c.us), 0) AS us_store_count,
          (SELECT GROUP_CONCAT(name, char(31)) FROM (
             SELECT MIN(s.name) AS name, MAX(COALESCE(q.curated, 0)) AS curated FROM brand_stores x
             JOIN stores s ON s.id = x.store_id JOIN retailer y ON y.id = x.store_id
             LEFT JOIN retailer_quality q ON q.k = y.k
             WHERE x.brand_id = b.id GROUP BY y.k ORDER BY curated DESC, name LIMIT 3)) AS store_names
        FROM brands b
        LEFT JOIN carried c ON c.brand_id = b.id
        WHERE ${RANKED_SQL}
        GROUP BY b.id)
      INSERT INTO brand_leads (brand_id, store_count, good_store_count, us_store_count, store_names)
      SELECT id, store_count, good_store_count, us_store_count, store_names FROM ranked WHERE true
      ON CONFLICT (brand_id) DO UPDATE SET
        store_count = excluded.store_count, good_store_count = excluded.good_store_count,
        us_store_count = excluded.us_store_count, store_names = excluded.store_names
      WHERE brand_leads.store_count IS NOT excluded.store_count
        OR brand_leads.good_store_count IS NOT excluded.good_store_count
        OR brand_leads.us_store_count IS NOT excluded.us_store_count
        OR brand_leads.store_names IS NOT excluded.store_names
    `),
    env.DB.prepare(`
      INSERT INTO lead_rankings (id, ranked_at) VALUES (1, datetime('now'))
      ON CONFLICT (id) DO UPDATE SET ranked_at = excluded.ranked_at
    `),
  ]);
}

// Every unresearched pending brand with its lead, best first, from the saved ranking: about
// three rows read per pending brand. `withDetails` adds the curated brands stocked alongside
// (one extra query) for the first that many rows only. Ranks first if no ranking has run yet;
// an empty brand_leads alone means nothing was waiting at the last ranking.
export async function loadPendingLeads(env: Pick<Env, "DB">, withDetails = 0): Promise<PendingLead[]> {
  const ran = await env.DB.prepare(`SELECT 1 AS ok FROM lead_rankings WHERE id = 1`).first();
  if (!ran) await rankPendingBrands(env);
  const { results } = await env.DB.prepare(`
    SELECT b.id, b.name, b.enriched_at, l.brand_id IS NOT NULL AS ranked,
      COALESCE(l.store_count, 0) AS store_count, COALESCE(l.good_store_count, 0) AS good_store_count,
      COALESCE(l.us_store_count, 0) AS us_store_count, l.store_names
    FROM brands b
    LEFT JOIN brand_leads l ON l.brand_id = b.id
    WHERE ${PENDING_SQL}
  `).all<{
    id: number; name: string; enriched_at: string | null; ranked: number; store_count: number; good_store_count: number;
    us_store_count: number; store_names: string | null;
  }>();

  const rows = results.map((r) => ({
    id: r.id, name: r.name, enriched_at: r.enriched_at, ranked: r.ranked === 1, store_count: r.store_count,
    good_store_count: r.good_store_count, us_store_count: r.us_store_count,
    store_names: r.store_names ? r.store_names.split("\u001f") : [], alongside: [] as string[],
  }));
  // Order by the counts first; the names alongside only change the wording
  const ranked = rows
    .map((r) => ({ ...r, lead: leadFor(r) }))
    .sort(byLead);

  const detailed = ranked.filter((r) => r.ranked && r.lead.level !== "set_aside").slice(0, withDetails);
  if (detailed.length) {
    const alongside = await curatedAlongside(env, detailed.map((r) => r.id));
    for (const r of detailed) {
      r.alongside = alongside.get(r.id) ?? [];
      r.lead = triageLead({
        name: r.name, storeCount: r.store_count, goodStoreCount: r.good_store_count, alongside: r.alongside, storeNames: r.store_names,
      });
    }
  }
  return ranked;
}

// A brand found since the last ranking sorts below every ranked lead, set-aside names apart
function leadFor(r: { name: string; ranked: boolean; store_count: number; good_store_count: number; store_names: string[] }): Lead {
  const lead = triageLead({ name: r.name, storeCount: r.store_count, goodStoreCount: r.good_store_count, storeNames: r.store_names });
  if (r.ranked || lead.level === "set_aside") return lead;
  return { level: "weak", rank: -0.5, reason: "Found since the last ranking; ranked tonight" };
}

type Sortable = { lead: Lead; store_count: number; us_store_count: number; name: string };

// Strong and some leads stocked at a US shop come first, since US brands are filled in first;
// weak leads stay last wherever they're stocked
export function usFirst(l: { lead: Lead; us_store_count: number }): number {
  return l.us_store_count > 0 && (l.lead.level === "strong" || l.lead.level === "some") ? 0 : 1;
}

function byLead(a: Sortable, b: Sortable): number {
  return usFirst(a) - usFirst(b) || b.lead.rank - a.lead.rank || b.store_count - a.store_count || a.name.localeCompare(b.name);
}

// The curated brands most often stocked at the same stores as each brand, up to three each
async function curatedAlongside(env: Pick<Env, "DB">, ids: number[]): Promise<Map<number, string[]>> {
  // Reads the leads' links and the curated links at those same stores (brand_stores.curated and
  // its partial index, migration 0017), about 4k rows for 100 leads, and counts the pairs here.
  // Going through every brand at the leads' stores read ~1.1M rows (store-site scrapes leave
  // hundreds of pending brands at one store); counting the pairs in SQL read ~70k, since D1
  // counts every joined row and every row of the temporary GROUP BY and ORDER BY tables.
  const { results: links } = await env.DB.prepare(`
    WITH leads AS MATERIALIZED (
      SELECT store_id, brand_id FROM brand_stores WHERE brand_id IN (SELECT value FROM json_each(?))
    )
    SELECT 1 AS lead, store_id, brand_id FROM leads
    UNION ALL
    SELECT 0 AS lead, bs.store_id, bs.brand_id FROM brand_stores bs INDEXED BY idx_brand_stores_curated
    WHERE bs.curated = 1 AND bs.store_id IN (SELECT store_id FROM leads)
  `).bind(JSON.stringify(ids)).all<{ lead: number; store_id: number; brand_id: number }>();

  const curatedAt = new Map<number, number[]>();
  for (const l of links) {
    if (l.lead) continue;
    const at = curatedAt.get(l.store_id) ?? [];
    at.push(l.brand_id);
    curatedAt.set(l.store_id, at);
  }
  const shared = new Map<number, Map<number, number>>();
  for (const l of links) {
    if (!l.lead) continue;
    for (const c of curatedAt.get(l.store_id) ?? []) {
      if (c === l.brand_id) continue;
      const counts = shared.get(l.brand_id) ?? new Map<number, number>();
      counts.set(c, (counts.get(c) ?? 0) + 1);
      shared.set(l.brand_id, counts);
    }
  }

  const out = new Map<number, string[]>();
  const curatedIds = [...new Set([...curatedAt.values()].flat())];
  if (!curatedIds.length) return out;
  // The brand row has the last word: a stale mark can't name a brand that isn't curated
  const { results: brands } = await env.DB.prepare(`
    SELECT id, name FROM brands
    WHERE id IN (SELECT value FROM json_each(?)) AND review_status IS NULL AND active = 1 AND merged_into_id IS NULL
  `).bind(JSON.stringify(curatedIds)).all<{ id: number; name: string }>();
  const names = new Map(brands.map((b) => [b.id, b.name]));

  for (const [id, counts] of shared) {
    const top = [...counts]
      .filter(([c]) => names.has(c))
      .map(([c, n]) => ({ name: names.get(c)!, n }))
      .sort((a, b) => b.n - a.n || compareNoCase(a.name, b.name))
      .slice(0, 3)
      .map((r) => r.name);
    if (top.length) out.set(id, top);
  }
  return out;
}

// SQLite's COLLATE NOCASE order: ASCII letters folded, everything else compared as is
function compareNoCase(a: string, b: string): number {
  const fold = (s: string) => s.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
  const x = fold(a), y = fold(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

export function dailyResearchLimit(env: { BRAND_RESEARCH_DAILY?: string }): number {
  const n = Number(env.BRAND_RESEARCH_DAILY);
  return env.BRAND_RESEARCH_DAILY !== undefined && env.BRAND_RESEARCH_DAILY !== "" && Number.isFinite(n) && n >= 0
    ? Math.floor(n) : DEFAULT_RESEARCH_DAILY;
}

// Sends the best `limit` leads that haven't been researched to the scrape queue, one message
// each. Set-aside names and brands whose research came back empty are left for the admin.
export async function queueBrandResearch(
  env: Pick<Env, "DB" | "SCRAPE_QUEUE">, limit: number,
): Promise<{ queued: number; names: string[] }> {
  if (limit <= 0) return { queued: 0, names: [] };
  const leads = (await loadPendingLeads(env))
    .filter((l) => l.ranked && l.lead.level !== "set_aside" && l.enriched_at === null)
    .slice(0, limit);
  const messages: MaintenanceMessage[] = leads.map((l) => ({ kind: "maintenance", task: "research_brands", id: l.id }));
  for (let i = 0; i < messages.length; i += 100) {
    await env.SCRAPE_QUEUE.sendBatch(messages.slice(i, i + 100).map((body) => ({ body })));
  }
  return { queued: messages.length, names: leads.map((l) => l.name) };
}

// The queue handler's side of queueBrandResearch. A brand researched meanwhile (from the
// review page, or a duplicate message) is skipped, so a second queueing costs nothing.
export async function runBrandResearch(env: Env, id: number): Promise<void> {
  const brand = await env.DB.prepare(`
    SELECT * FROM brands WHERE id = ? AND review_status = 'pending' AND enriched_at IS NULL AND merged_into_id IS NULL
  `).bind(id).first<any>();
  if (!brand) return;
  const stop = await recentStopError(env, "enrich_brands");
  if (stop) {
    console.log(`[brand-triage] research ${id}: skipped, recent call failed with: ${stop}`);
    return;
  }
  try {
    const r = await enrichBrand(brand, env);
    console.log(`[brand-triage] research ${id} (${brand.name}): ${r.outcome}: ${r.detail}`);
  } catch (err) {
    // Recorded in ai_usage_events; the brand stays pending and unresearched for the next run
    console.log(`[brand-triage] research ${id}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// Rejects the set-aside names among `ids` (re-checked here), with the reason as the note
export async function rejectSetAside(env: Pick<Env, "DB">, ids: number[]): Promise<number> {
  if (!ids.length) return 0;
  const { results } = await env.DB.prepare(`
    SELECT id, name FROM brands WHERE review_status = 'pending' AND id IN (SELECT value FROM json_each(?))
  `).bind(JSON.stringify(ids)).all<{ id: number; name: string }>();
  const statements = results
    .map((b) => ({ id: b.id, reason: setAsideReason(b.name) }))
    .filter((b): b is { id: number; reason: string } => b.reason !== null)
    .map((b) => env.DB.prepare(`
      UPDATE brands SET review_status = 'rejected', active = 0, review_note = ?, updated_at = datetime('now')
      WHERE id = ? AND review_status = 'pending'
    `).bind(`Set aside in review: ${b.reason}`, b.id));
  for (let i = 0; i < statements.length; i += 100) await env.DB.batch(statements.slice(i, i + 100));
  return statements.length;
}

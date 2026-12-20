/**
 * Store data maintenance, run in time-boxed batches by the daily cron and by the
 * admin dashboard (one batch per request):
 *   geocode      — fill in lat/lng for stores missing coordinates
 *   websites     — find sites for stores missing one: OpenStreetMap first, then web search
 *                  (saved as suggestions; the daily cron sends these to the scrape queue,
 *                  one store per job)
 *   store_brands — scrape store websites for the brands they carry (sent to the scrape queue,
 *                  worker/scrape-queue.ts, which runs each store as its own job)
 *   enrich_brands — fill in curated brands' blank details by web search
 *                  (the daily cron sends these to the scrape queue, one brand per job)
 * The daily cron also queues research for the best few discovered brands (worker/brand-triage.ts).
 * A batch stops at the first error later items would hit too (isStopError: out of credits,
 * subrequests used up), so one outage doesn't fail the whole backlog item by item.
 */

import type { Env } from "./index";
import { geocodeStore, NOMINATIM_GAP_MS } from "./geocode";
import { queueStoreScrapes, type MaintenanceMessage } from "./scrape-queue";
import { activeScrapeIdsSql } from "./scrape-log";
import { findStoreWebsite } from "./website-finder";
import { enrichBrand, ENRICH_PENDING_WHERE } from "./brand-enrich";
import { dailyResearchLimit, queueBrandResearch, rankPendingBrands, runBrandResearch } from "./brand-triage";
import { getTaskConfig, isStopError, recentStopError } from "./ai-models";
import { braveDailyAllowance } from "./brave";
import { learnLineWords } from "./line-words";
import { brandMatchKey, cityKey, storeMatchKey } from "../app/lib/match";

export const MAINTENANCE_TASKS = ["geocode", "websites", "store_brands", "enrich_brands"] as const;
export type MaintenanceTask = typeof MAINTENANCE_TASKS[number];

// The AI tasks the daily cron queues instead of running: each call can take ten subrequests,
// and one cron invocation only gets 50 on the Workers Free plan
export const QUEUED_TASKS = ["websites", "enrich_brands"] as const;
export type QueuedMaintenanceTask = typeof QUEUED_TASKS[number];

// sendBatch takes at most 100 messages
const SEND_BATCH = 100;

export function isMaintenanceTask(v: unknown): v is MaintenanceTask {
  return typeof v === "string" && (MAINTENANCE_TASKS as readonly string[]).includes(v);
}

// Re-scrape store sites monthly; brand lineups change by season
const STORE_BRANDS_STALE = "-30 days";

const TABLE: Record<MaintenanceTask, "stores" | "brands"> = {
  geocode: "stores", websites: "stores", store_brands: "stores", enrich_brands: "brands",
};

const PENDING_WHERE: Record<MaintenanceTask, string> = {
  geocode: `active = 1 AND is_online_only = 0 AND (lat IS NULL OR lng IS NULL) AND geocode_status IS NULL`,
  websites: `active = 1 AND (website_url IS NULL OR website_url = '') AND website_searched_at IS NULL`,
  // Stores already queued or being scraped aren't pending; they're on their way
  store_brands: `active = 1 AND website_url IS NOT NULL AND website_url != ''
    AND (brands_scraped_at IS NULL OR brands_scraped_at < datetime('now', '${STORE_BRANDS_STALE}'))
    AND id NOT IN (${activeScrapeIdsSql("store_id")})`,
  enrich_brands: ENRICH_PENDING_WHERE,
};

// US shops come first in the store queues, since filling in US shops is the priority; the
// sort adds no reads, because each queue already reads every pending row to pick its batch
const US_FIRST = "country IS NOT 'US'";
const ORDER_BY: Record<MaintenanceTask, string> = {
  geocode: `${US_FIRST}, id`,
  websites: `${US_FIRST}, id`,
  // Never-scraped stores first, US ones before the rest; monthly re-scrapes stay oldest first
  store_brands: `brands_scraped_at IS NOT NULL, brands_scraped_at IS NULL AND ${US_FIRST}, brands_scraped_at, id`,
  enrich_brands: "id",
};

export interface BatchItem { id: number; name: string; kind: "stores" | "brands"; ok: boolean; detail: string }
// stopped: the error that ended the batch early, which every later item would hit too
export interface BatchResult { processed: number; remaining: number; items: BatchItem[]; stopped?: string }

export interface BatchLimits { maxItems: number; maxMs: number }

// One SUM per pending task on this table, so a page can count every task in one scan
export function pendingCountColumns(table: "stores" | "brands"): string {
  return MAINTENANCE_TASKS.filter((t) => TABLE[t] === table)
    .map((t) => `COALESCE(SUM(CASE WHEN ${PENDING_WHERE[t]} THEN 1 ELSE 0 END), 0) AS pending_${t}`)
    .join(",\n    ");
}

export async function countPending(env: Pick<Env, "DB">, task: MaintenanceTask): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${TABLE[task]} WHERE ${PENDING_WHERE[task]}`)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

export async function runMaintenanceBatch(
  env: Env, task: MaintenanceTask, limits: BatchLimits,
): Promise<BatchResult> {
  const started = Date.now();
  const { results: rows } = await env.DB.prepare(
    `SELECT * FROM ${TABLE[task]} WHERE ${PENDING_WHERE[task]} ORDER BY ${ORDER_BY[task]} LIMIT ?`
  ).bind(limits.maxItems).all<any>();

  // Store-site scrapes are only sent to the queue here; queued ones drop out of pending
  if (task === "store_brands") {
    const { queued } = await queueStoreScrapes(env, rows);
    const items = rows.map((r: any) => ({ id: r.id, name: r.name, kind: "stores" as const, ok: true, detail: "queued" }));
    return { processed: queued, remaining: await countPending(env, task), items };
  }

  const items: BatchItem[] = [];
  let stopped: string | undefined;
  for (const [i, row] of rows.entries()) {
    if (i > 0 && Date.now() - started > limits.maxMs) break;
    if (i > 0 && task === "geocode") await sleep(NOMINATIM_GAP_MS);
    const item = await runOne(env, task, row);
    items.push(item);
    if (!item.ok && isStopError(item.detail)) {
      stopped = item.detail;
      break;
    }
  }

  return { processed: items.length, remaining: await countPending(env, task), items, ...(stopped ? { stopped } : {}) };
}

// Sends one message per pending store or brand; runQueuedMaintenance runs each
export async function queueMaintenance(
  env: Pick<Env, "DB" | "SCRAPE_QUEUE">, task: QueuedMaintenanceTask, maxItems: number,
): Promise<number> {
  const { results: rows } = await env.DB.prepare(
    `SELECT id FROM ${TABLE[task]} WHERE ${PENDING_WHERE[task]} ORDER BY ${ORDER_BY[task]} LIMIT ?`
  ).bind(maxItems).all<{ id: number }>();
  const messages: MaintenanceMessage[] = rows.map((r) => ({ kind: "maintenance", task, id: r.id }));
  for (let i = 0; i < messages.length; i += SEND_BATCH) {
    await env.SCRAPE_QUEUE.sendBatch(messages.slice(i, i + SEND_BATCH).map((body) => ({ body })));
  }
  return messages.length;
}

// The queue handler's side of queueMaintenance. Outcomes are recorded in ai_usage_events;
// a failed item stays pending, so the next daily run queues it again.
export async function runQueuedMaintenance(env: Env, message: MaintenanceMessage): Promise<void> {
  if (message.task === "research_brands") return runBrandResearch(env, message.id);
  // Already done (a duplicate message, or run from the dashboard meanwhile), or deleted
  const row = await env.DB.prepare(`SELECT * FROM ${TABLE[message.task]} WHERE id = ? AND ${PENDING_WHERE[message.task]}`)
    .bind(message.id).first<any>();
  if (!row) return;
  const stop = await recentStopError(env, message.task);
  if (stop) {
    console.log(`[maintenance] ${message.task} ${message.id}: skipped, recent call failed with: ${stop}`);
    return;
  }
  const item = await runOne(env, message.task, row);
  if (!item.ok) console.log(`[maintenance] ${message.task} ${message.id}: ${item.detail}`);
}

// `row` is a store, or a brand for enrich_brands
export async function runOne(env: Env, task: MaintenanceTask, store: any): Promise<BatchItem> {
  const base = { id: store.id as number, name: store.name as string, kind: TABLE[task] };
  try {
    if (task === "enrich_brands") {
      const r = await enrichBrand(store, env);
      return { ...base, ok: r.outcome !== "rejected", detail: `${r.outcome}: ${r.detail}` };
    }
    if (task === "geocode") {
      const r = await geocodeStore(store);
      await env.DB.prepare(`
        UPDATE stores SET lat = ?, lng = ?, geocode_status = ?, osm_id = COALESCE(?, osm_id), geocoded_at = datetime('now')
        WHERE id = ?
      `).bind(r.lat, r.lng, r.status, r.osmId, store.id).run();
      return { ...base, ok: r.status !== "failed", detail: r.status };
    }
    if (task === "websites") {
      const { url, source } = await findStoreWebsite(store, env);
      return { ...base, ok: url !== null, detail: url ? (source === "osm" ? `${url} (from OpenStreetMap)` : url) : "not found" };
    }
    const { queued } = await queueStoreScrapes(env, [store]);
    return { ...base, ok: true, detail: queued ? "Brand scrape queued; follow it in the scrape logs" : "A brand scrape for this store is already queued or running" };
  } catch (err) {
    // Nominatim errors leave geocode_status NULL so the store is retried next batch
    return { ...base, ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

// Daily cron. Everything but geocoding is only queued here and runs afterwards from the
// scrape queue, so brands that store-site scrapes discover are enriched by the next day's run.
export async function runDailyMaintenance(env: Env): Promise<void> {
  await runMaintenanceBatch(env, "store_brands", { maxItems: 40, maxMs: 3 * 60_000 });
  await queueMaintenance(env, "websites", await websitesBatchSize(env, 25));
  await queueMaintenance(env, "enrich_brands", 100);
  // Discovered brands, best leads first, so the review page shows them scored. Only brands
  // whose counts could have changed since last night are recounted (worker/brand-triage.ts).
  try {
    await rankPendingBrands(env);
  } catch (e) {
    // Research is still queued below, from the last saved ranking
    console.error("brand lead ranking failed", e);
  }
  try {
    await queueBrandResearch(env, dailyResearchLimit(env));
  } catch (e) {
    console.error("brand research queueing failed", e);
  }
  // Up to three Nominatim requests a store, within what's left of the 50 subrequests
  await runMaintenanceBatch(env, "geocode", { maxItems: 12, maxMs: 4 * 60_000 });
  // Words learned from the day's brand merges, for matching new names (worker/line-words.ts)
  try {
    await learnLineWords(env);
  } catch (e) {
    console.error("line word learning failed", e);
  }
  // Last: a few subrequests, and nothing else waits on it
  try {
    await backfillMatchKeys(env);
  } catch (e) {
    console.error("match key backfill failed", e);
  }
}

// The nightly store website lookups, held to an even daily share of what's left of their
// Brave searches this month (BRAVE_TASK_SEARCHES) when the task searches with Brave. Most
// lookups take one search, so a store is counted as one; the monthly cap is the hard stop.
export async function websitesBatchSize(env: Env, max: number): Promise<number> {
  const config = await getTaskConfig(env, "websites");
  if (config.model.web_search_tool !== "brave") return max;
  return Math.min(max, await braveDailyAllowance(env, "websites"));
}

// Rows written before migration 0007 have no match keys (app/lib/match.ts). Fills them in
// up to `limit` rows a table per run: one read and one write per 500 rows, so the daily
// cron spends about six subrequests. A row whose name has no key gets "" so it isn't retried.
const BACKFILL_CHUNK = 500;

export async function backfillMatchKeys(
  env: Pick<Env, "DB">, limit = 1000,
): Promise<{ stores: number; brands: number }> {
  const { results: stores } = await env.DB.prepare(
    `SELECT id, name, city FROM stores WHERE match_key IS NULL ORDER BY id LIMIT ?`
  ).bind(limit).all<{ id: number; name: string; city: string | null }>();
  for (let i = 0; i < stores.length; i += BACKFILL_CHUNK) {
    const rows = stores.slice(i, i + BACKFILL_CHUNK)
      .map((s) => ({ id: s.id, k: storeMatchKey(s.name, s.city) ?? "", c: cityKey(s.city) }));
    await env.DB.prepare(`
      UPDATE stores SET match_key = j.k, city_key = j.c
      FROM (SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.k') AS k, json_extract(value, '$.c') AS c
            FROM json_each(?)) AS j
      WHERE stores.id = j.id
    `).bind(JSON.stringify(rows)).run();
  }

  const { results: brands } = await env.DB.prepare(
    `SELECT id, name FROM brands WHERE match_key IS NULL ORDER BY id LIMIT ?`
  ).bind(limit).all<{ id: number; name: string }>();
  for (let i = 0; i < brands.length; i += BACKFILL_CHUNK) {
    const rows = brands.slice(i, i + BACKFILL_CHUNK).map((b) => ({ id: b.id, k: brandMatchKey(b.name) ?? "" }));
    await env.DB.prepare(`
      UPDATE brands SET match_key = j.k
      FROM (SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.k') AS k FROM json_each(?)) AS j
      WHERE brands.id = j.id
    `).bind(JSON.stringify(rows)).run();
  }
  return { stores: stores.length, brands: brands.length };
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

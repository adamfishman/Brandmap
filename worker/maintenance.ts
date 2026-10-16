/**
 * Store data maintenance, run in time-boxed batches by the daily cron and by the
 * admin dashboard (one batch per request):
 *   geocode      — fill in lat/lng for stores missing coordinates
 *   websites     — web-search for stores missing a website (saved as suggestions)
 *   store_brands — scrape store websites for the brands they carry (sent to the scrape queue,
 *                  worker/scrape-queue.ts, which runs each store as its own job)
 *   enrich_brands — fill in brand details by web search; publish or reject discovered brands
 */

import type { Env } from "./index";
import { geocodeStore, NOMINATIM_GAP_MS } from "./geocode";
import { queueStoreScrapes } from "./scrape-queue";
import { activeScrapeIdsSql } from "./scrape-log";
import { findStoreWebsite } from "./website-finder";
import { enrichBrand, ENRICH_PENDING_WHERE } from "./brand-enrich";

export const MAINTENANCE_TASKS = ["geocode", "websites", "store_brands", "enrich_brands"] as const;
export type MaintenanceTask = typeof MAINTENANCE_TASKS[number];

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

const ORDER_BY: Record<MaintenanceTask, string> = {
  geocode: "id",
  websites: "id",
  store_brands: "brands_scraped_at IS NOT NULL, brands_scraped_at, id",
  // Discovered brands first: they stay hidden until enriched
  enrich_brands: "review_status IS NULL, id",
};

export interface BatchItem { id: number; name: string; kind: "stores" | "brands"; ok: boolean; detail: string }
export interface BatchResult { processed: number; remaining: number; items: BatchItem[] }

export interface BatchLimits { maxItems: number; maxMs: number }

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
  for (const [i, row] of rows.entries()) {
    if (i > 0 && Date.now() - started > limits.maxMs) break;
    if (i > 0 && task === "geocode") await sleep(NOMINATIM_GAP_MS);
    items.push(await runOne(env, task, row));
  }

  return { processed: items.length, remaining: await countPending(env, task), items };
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
        UPDATE stores SET lat = ?, lng = ?, geocode_status = ?, geocoded_at = datetime('now') WHERE id = ?
      `).bind(r.lat, r.lng, r.status, store.id).run();
      return { ...base, ok: r.status !== "failed", detail: r.status };
    }
    if (task === "websites") {
      const url = await findStoreWebsite(store, env);
      return { ...base, ok: url !== null, detail: url ?? "not found" };
    }
    const { queued } = await queueStoreScrapes(env, [store]);
    return { ...base, ok: true, detail: queued ? "Brand scrape queued; follow it in the scrape logs" : "A brand scrape for this store is already queued or running" };
  } catch (err) {
    // Nominatim errors leave geocode_status NULL so the store is retried next batch
    return { ...base, ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

// Daily cron: work through each backlog within the scheduled handler's time limit
export async function runDailyMaintenance(env: Env): Promise<void> {
  // Inside the scheduled handler's 15-minute limit. Store-site scrapes are only queued here
  // and run afterwards, so brands they discover are enriched by the next day's run.
  await runMaintenanceBatch(env, "geocode", { maxItems: 400, maxMs: 4 * 60_000 });
  await runMaintenanceBatch(env, "websites", { maxItems: 25, maxMs: 2 * 60_000 });
  await runMaintenanceBatch(env, "store_brands", { maxItems: 40, maxMs: 3 * 60_000 });
  await runMaintenanceBatch(env, "enrich_brands", { maxItems: 100, maxMs: 4 * 60_000 });
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

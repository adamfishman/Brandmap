/**
 * Store data maintenance, run in time-boxed batches by the daily cron and by the
 * admin dashboard (one batch per request):
 *   geocode      — fill in lat/lng for stores missing coordinates
 *   websites     — web-search for stores missing a website (saved as suggestions)
 *   store_brands — scrape store websites for the brands they carry
 */

import type { Env } from "./index";
import { geocodeStore, NOMINATIM_GAP_MS } from "./geocode";
import { scrapeStoreBrands } from "./store-brands";
import { findStoreWebsite } from "./website-finder";

export const MAINTENANCE_TASKS = ["geocode", "websites", "store_brands"] as const;
export type MaintenanceTask = typeof MAINTENANCE_TASKS[number];

export function isMaintenanceTask(v: unknown): v is MaintenanceTask {
  return typeof v === "string" && (MAINTENANCE_TASKS as readonly string[]).includes(v);
}

// Re-scrape store sites monthly; brand lineups change by season
const STORE_BRANDS_STALE = "-30 days";

const PENDING_WHERE: Record<MaintenanceTask, string> = {
  geocode: `active = 1 AND is_online_only = 0 AND (lat IS NULL OR lng IS NULL) AND geocode_status IS NULL`,
  websites: `active = 1 AND (website_url IS NULL OR website_url = '') AND website_searched_at IS NULL`,
  store_brands: `active = 1 AND website_url IS NOT NULL AND website_url != ''
    AND (brands_scraped_at IS NULL OR brands_scraped_at < datetime('now', '${STORE_BRANDS_STALE}'))`,
};

const ORDER_BY: Record<MaintenanceTask, string> = {
  geocode: "id",
  websites: "id",
  store_brands: "brands_scraped_at IS NOT NULL, brands_scraped_at, id",
};

export interface BatchItem { id: number; name: string; ok: boolean; detail: string }
export interface BatchResult { processed: number; remaining: number; items: BatchItem[] }

export interface BatchLimits { maxItems: number; maxMs: number }

export async function countPending(env: Pick<Env, "DB">, task: MaintenanceTask): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM stores WHERE ${PENDING_WHERE[task]}`)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

export async function runMaintenanceBatch(
  env: Env, task: MaintenanceTask, limits: BatchLimits,
): Promise<BatchResult> {
  const started = Date.now();
  const { results: stores } = await env.DB.prepare(
    `SELECT * FROM stores WHERE ${PENDING_WHERE[task]} ORDER BY ${ORDER_BY[task]} LIMIT ?`
  ).bind(limits.maxItems).all<any>();

  const items: BatchItem[] = [];
  for (const [i, store] of stores.entries()) {
    if (i > 0 && Date.now() - started > limits.maxMs) break;
    if (i > 0 && task === "geocode") await sleep(NOMINATIM_GAP_MS);
    items.push(await runOne(env, task, store));
  }

  return { processed: items.length, remaining: await countPending(env, task), items };
}

export async function runOne(env: Env, task: MaintenanceTask, store: any): Promise<BatchItem> {
  const base = { id: store.id as number, name: store.name as string };
  try {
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
    const r = await scrapeStoreBrands(store, env);
    return { ...base, ok: true, detail: `${r.found} brands (${r.method}), ${r.linked} new links, ${r.newBrands} new pending` };
  } catch (err) {
    // Nominatim errors leave geocode_status NULL so the store is retried next batch
    return { ...base, ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

// Daily cron: work through each backlog within the scheduled handler's time limit
export async function runDailyMaintenance(env: Env): Promise<void> {
  await runMaintenanceBatch(env, "geocode", { maxItems: 400, maxMs: 5 * 60_000 });
  await runMaintenanceBatch(env, "websites", { maxItems: 25, maxMs: 3 * 60_000 });
  await runMaintenanceBatch(env, "store_brands", { maxItems: 40, maxMs: 4 * 60_000 });
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * scrape_logs rows for brand stockist scrapes (worker/scraper.ts) and store-site brand
 * scrapes (worker/store-brands.ts). A row is written as 'running' when a scrape starts
 * and gets its final status when it ends, so the admin can see what's running now.
 *
 * A worker can be stopped mid-scrape (the cron's time limit, a waitUntil cut short), which
 * leaves its row 'running'. Rows running longer than SCRAPE_TIMEOUT_MINUTES read as
 * 'timeout' (scrapeLogStatusSql), and the next scrape to start marks them so in the table.
 */

import type { Env } from "./index";

export const SCRAPE_TIMEOUT_MINUTES = 15;

export type ScrapeStatus = "success" | "error" | "skipped";

export interface ScrapeLogTarget {
  brandId?: number;
  storeId?: number;
}

const STALE = `status = 'running' AND ran_at < datetime('now', '-${SCRAPE_TIMEOUT_MINUTES} minutes')`;

// A row's status with stale 'running' rows read as 'timeout'; `alias` is the table alias
export function scrapeLogStatusSql(alias: string): string {
  return `CASE WHEN ${alias}.status = 'running' AND ${alias}.ran_at < datetime('now', '-${SCRAPE_TIMEOUT_MINUTES} minutes')
    THEN 'timeout' ELSE ${alias}.status END`;
}

// Writes the 'running' row and returns its id
export async function startScrapeLog(env: Pick<Env, "DB">, target: ScrapeLogTarget): Promise<number> {
  await expireStaleScrapeLogs(env);
  const row = await env.DB.prepare(`
    INSERT INTO scrape_logs (brand_id, store_id, status) VALUES (?, ?, 'running') RETURNING id
  `).bind(target.brandId ?? null, target.storeId ?? null).first<{ id: number }>();
  if (!row) throw new Error("Couldn't write the scrape log");
  return row.id;
}

export async function finishScrapeLog(
  env: Pick<Env, "DB">, id: number, status: ScrapeStatus, found: number, added: number, message: string,
): Promise<void> {
  await env.DB.prepare(`
    UPDATE scrape_logs SET status = ?, stores_found = ?, stores_added = ?, message = ?, finished_at = datetime('now')
    WHERE id = ?
  `).bind(status, found, added, message, id).run();
}

export async function expireStaleScrapeLogs(env: Pick<Env, "DB">): Promise<void> {
  await env.DB.prepare(`
    UPDATE scrape_logs SET status = 'timeout',
      message = 'Did not finish: the worker stopped before the scrape ended'
    WHERE ${STALE}
  `).run();
}

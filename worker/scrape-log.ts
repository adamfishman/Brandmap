/**
 * scrape_logs rows for brand stockist scrapes (worker/scraper.ts) and store-site brand
 * scrapes (worker/store-brands.ts), so the admin can see what's waiting and running.
 *   queued  → a brand scrape sent to the scrape queue (worker/scrape-queue.ts), not yet started
 *   running → started; ran_at is reset to the start time
 *   success | error | skipped → finished, with finished_at
 *
 * Some rows never finish: a worker can be stopped mid-scrape, and a queued message can
 * expire before it runs. Rows running longer than SCRAPE_TIMEOUT_MINUTES, or queued longer
 * than QUEUED_TIMEOUT_HOURS, read as 'timeout' (scrapeLogStatusSql), and the next scrape to
 * start or be queued marks them so in the table.
 */

import type { Env } from "./index";

export const SCRAPE_TIMEOUT_MINUTES = 15;
// Free-plan queues keep messages for 24 hours; one still queued after that never ran
export const QUEUED_TIMEOUT_HOURS = 24;

export type ScrapeStatus = "success" | "error" | "skipped";

export interface ScrapeLogTarget {
  brandId?: number;
  storeId?: number;
}

function staleSql(alias: string): string {
  return `(${alias}.status = 'running' AND ${alias}.ran_at < datetime('now', '-${SCRAPE_TIMEOUT_MINUTES} minutes'))
    OR (${alias}.status = 'queued' AND ${alias}.ran_at < datetime('now', '-${QUEUED_TIMEOUT_HOURS} hours'))`;
}

// A row's status with stale 'running' and 'queued' rows read as 'timeout'; `alias` is the table alias
export function scrapeLogStatusSql(alias: string): string {
  return `CASE WHEN ${staleSql(alias)} THEN 'timeout' ELSE ${alias}.status END`;
}

// Writes the 'running' row and returns its id
export async function startScrapeLog(env: Pick<Env, "DB">, target: ScrapeLogTarget): Promise<number> {
  return insertScrapeLog(env, target, "running");
}

// Writes the 'queued' row for a scrape sent to the queue and returns its id. The caller
// expires stale rows once for the whole batch it queues (queueBrandScrapes).
export async function queueScrapeLog(env: Pick<Env, "DB">, target: ScrapeLogTarget): Promise<number> {
  return insertScrapeLog(env, target, "queued");
}

async function insertScrapeLog(env: Pick<Env, "DB">, target: ScrapeLogTarget, status: "running" | "queued"): Promise<number> {
  if (status === "running") await expireStaleScrapeLogs(env);
  const row = await env.DB.prepare(`
    INSERT INTO scrape_logs (brand_id, store_id, status) VALUES (?, ?, ?) RETURNING id
  `).bind(target.brandId ?? null, target.storeId ?? null, status).first<{ id: number }>();
  if (!row) throw new Error("Couldn't write the scrape log");
  return row.id;
}

// A queued scrape starting (or a retried one starting again): running from now
export async function markScrapeRunning(env: Pick<Env, "DB">, id: number): Promise<void> {
  await env.DB.prepare(`
    UPDATE scrape_logs SET status = 'running', ran_at = datetime('now'), message = NULL WHERE id = ?
  `).bind(id).run();
}

// A started scrape sent back to the queue to try again later, with why
export async function requeueScrapeLog(env: Pick<Env, "DB">, id: number, message: string): Promise<void> {
  await env.DB.prepare(`
    UPDATE scrape_logs SET status = 'queued', ran_at = datetime('now'), message = ? WHERE id = ?
  `).bind(message, id).run();
}

export async function finishScrapeLog(
  env: Pick<Env, "DB">, id: number, status: ScrapeStatus, found: number, added: number, message: string,
): Promise<void> {
  await env.DB.prepare(`
    UPDATE scrape_logs SET status = ?, stores_found = ?, stores_added = ?, message = ?, finished_at = datetime('now')
    WHERE id = ?
  `).bind(status, found, added, message, id).run();
}

// Brands (brand_id) or stores (store_id) with a scrape queued or running, as a subquery;
// stale rows don't count, so a scrape that never finished can be sent again
export function activeScrapeIdsSql(column: "brand_id" | "store_id"): string {
  return `SELECT ${column} FROM scrape_logs l
    WHERE ${column} IS NOT NULL AND status IN ('queued', 'running') AND NOT (${staleSql("l")})`;
}

export async function activeScrapeIds(env: Pick<Env, "DB">, column: "brand_id" | "store_id"): Promise<Set<number>> {
  const { results } = await env.DB.prepare(activeScrapeIdsSql(column)).all<Record<string, number>>();
  return new Set(results.map((r) => r[column]));
}

export async function expireStaleScrapeLogs(env: Pick<Env, "DB">): Promise<void> {
  await env.DB.prepare(`
    UPDATE scrape_logs SET message = CASE status
        WHEN 'queued' THEN 'Never ran: the queue dropped it before it started'
        ELSE 'Did not finish: the worker stopped before the scrape ended' END,
      status = 'timeout'
    WHERE ${staleSql("scrape_logs")}
  `).run();
}

/**
 * Scrapes run from a Cloudflare Queue, so starting one never depends on a page staying open
 * or on waitUntil's 30 seconds:
 *   - Brand stockist scrapes: the brand page's Scrape button, the dashboard's Scrape all and
 *     the weekly cron send one message per brand (queueBrandScrapes).
 *   - Store-site brand scrapes: the store page's button, the dashboard's Scrape store sites
 *     and the daily batch send one message per store (queueStoreScrapes, via maintenance.ts).
 *   Each gets a 'queued' scrape_logs row and the sender returns at once.
 *   - The daily cron's website searches and brand enrichments go through here too, one
 *     message per store or brand (queueMaintenance in maintenance.ts), so each AI call gets
 *     its own subrequest budget. They log to ai_usage_events, not scrape_logs.
 *   - The worker's queue handler (handleScrapeBatch) runs each scrape as its own invocation:
 *     up to 15 minutes, and its own 50-subrequest budget on the Workers Free plan.
 *   - cloudflare.config.ts takes messages one at a time, one invocation at a time, so scrapes don't
 *     burst Shopify's shared edge. A message whose invocation dies is retried.
 *   - A site that rate-limits us (429) usually clears within minutes to hours, so the message
 *     goes back to the queue with a growing delay (RATE_LIMIT_DELAYS) and the scrape stays
 *     'queued' meanwhile. It fails only after the last delay.
 */

import type { Env } from "./index";
import { getScrapeBrand, RateLimitedError, scrapeBrand, type Brand } from "./scraper";
import { scrapeStoreBrands, type StoreForBrandScrape } from "./store-brands";
import { activeScrapeIds, expireStaleScrapeLogs, finishScrapeLog, queueScrapeLog, requeueScrapeLog } from "./scrape-log";
import type { QueuedMaintenanceTask } from "./maintenance";

export interface BrandScrapeMessage {
  kind: "brand";
  brandId: number;
  logId: number;
}

export interface StoreScrapeMessage {
  kind: "store";
  storeId: number;
  logId: number;
}

// A website search or brand enrichment from the daily maintenance run (worker/maintenance.ts),
// or research of a discovered brand (worker/brand-triage.ts)
export interface MaintenanceMessage {
  kind: "maintenance";
  task: QueuedMaintenanceTask | "research_brands";
  id: number;
}

// The messages that run a scrape under a scrape_logs row
type ScrapeJob = BrandScrapeMessage | StoreScrapeMessage;
export type ScrapeMessage = ScrapeJob | MaintenanceMessage;

// sendBatch takes at most 100 messages
const SEND_BATCH = 100;

// Seconds to wait before each retry of a rate-limited scrape: 5 minutes, 15 minutes, an hour.
// cloudflare.config.ts's maxRetries must allow at least this many retries.
export const RATE_LIMIT_DELAYS = [5 * 60, 15 * 60, 60 * 60];
const MAX_RETRY_DELAY = 12 * 60 * 60;

export interface QueueResult {
  queued: number;
  alreadyQueued: number;
}

// Sends a stockist scrape for each brand that doesn't already have one queued or running
export function queueBrandScrapes(env: Pick<Env, "DB" | "SCRAPE_QUEUE">, brands: Pick<Brand, "id">[]): Promise<QueueResult> {
  return queueScrapes(env, "brand", brands.map((b) => b.id));
}

// Sends a store-site brand scrape for each store that doesn't already have one queued or running
export function queueStoreScrapes(env: Pick<Env, "DB" | "SCRAPE_QUEUE">, stores: { id: number }[]): Promise<QueueResult> {
  return queueScrapes(env, "store", stores.map((s) => s.id));
}

async function queueScrapes(env: Pick<Env, "DB" | "SCRAPE_QUEUE">, kind: ScrapeJob["kind"], ids: number[]): Promise<QueueResult> {
  await expireStaleScrapeLogs(env);
  const active = await activeScrapeIds(env, kind === "brand" ? "brand_id" : "store_id");
  const toSend = ids.filter((id) => !active.has(id));

  const messages: ScrapeJob[] = [];
  for (const id of toSend) {
    messages.push(kind === "brand"
      ? { kind, brandId: id, logId: await queueScrapeLog(env, { brandId: id }) }
      : { kind, storeId: id, logId: await queueScrapeLog(env, { storeId: id }) });
  }
  for (let i = 0; i < messages.length; i += SEND_BATCH) {
    const chunk = messages.slice(i, i + SEND_BATCH);
    try {
      await env.SCRAPE_QUEUE.sendBatch(chunk.map((body) => ({ body })));
    } catch (err) {
      // Nothing will run these, so don't leave them reading as queued
      const message = `Couldn't queue the scrape: ${err instanceof Error ? err.message : String(err)}`;
      for (const m of messages.slice(i)) await finishScrapeLog(env, m.logId, "error", 0, 0, message);
      throw err;
    }
  }
  return { queued: messages.length, alreadyQueued: ids.length - toSend.length };
}

// The worker's queue handler. Scrapes log their own outcome, so each message is acked once
// its scrape ends; a message is retried only when rate-limited or if the invocation dies.
export async function handleScrapeBatch(batch: MessageBatch<ScrapeMessage>, env: Env): Promise<void> {
  for (const message of batch.messages) {
    const body = message.body;
    // attempts counts this delivery, so the first rate limit waits RATE_LIMIT_DELAYS[0]
    const delay = RATE_LIMIT_DELAYS[message.attempts - 1];
    const retryRateLimited = delay !== undefined;
    let rateLimited: { message: string; retryAfterSeconds: number | null } | null = null;

    if (body?.kind === "brand") {
      const brand = await getScrapeBrand(env, body.brandId);
      if (!brand) {
        await finishScrapeLog(env, body.logId, "skipped", 0, 0, "Brand no longer exists");
      } else {
        const result = await scrapeBrand(brand, env, { queuedLogId: body.logId, retryRateLimited });
        if (result.status === "rate_limited") {
          rateLimited = { message: result.message, retryAfterSeconds: result.retryAfterSeconds ?? null };
        }
      }
    } else if (body?.kind === "store") {
      const store = await getScrapeStore(env, body.storeId);
      if (!store) {
        await finishScrapeLog(env, body.logId, "skipped", 0, 0, "Store no longer exists");
      } else {
        try {
          await scrapeStoreBrands(store, env, { queuedLogId: body.logId, retryRateLimited });
        } catch (err) {
          // Other errors are already logged on the row by scrapeStoreBrands
          if (err instanceof RateLimitedError) rateLimited = { message: err.message, retryAfterSeconds: err.retryAfterSeconds };
        }
      }
    } else if (body?.kind === "maintenance") {
      // Logs its outcome to ai_usage_events; a failed item stays pending for the next run
      const { runQueuedMaintenance } = await import("./maintenance");
      await runQueuedMaintenance(env, body);
    } else {
      console.error("[scrape-queue] unknown message", body);
    }

    if (rateLimited && delay !== undefined && "logId" in body) {
      // Honor a longer Retry-After, within the queue's 12-hour cap on retry delays
      const delaySeconds = Math.min(Math.max(delay, rateLimited.retryAfterSeconds ?? 0), MAX_RETRY_DELAY);
      await requeueScrapeLog(env, body.logId,
        `${rateLimited.message}; trying again in ${formatDelay(delaySeconds)} (retry ${message.attempts} of ${RATE_LIMIT_DELAYS.length})`);
      message.retry({ delaySeconds });
      continue;
    }
    message.ack();
  }
}

async function getScrapeStore(env: Pick<Env, "DB">, id: number): Promise<StoreForBrandScrape | null> {
  return env.DB.prepare(`SELECT id, name, website_url FROM stores WHERE id = ?`).bind(id).first<StoreForBrandScrape>();
}

function formatDelay(seconds: number): string {
  return seconds >= 3600 && seconds % 3600 === 0 ? `${seconds / 3600} h` : `${Math.round(seconds / 60)} min`;
}

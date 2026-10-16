/**
 * Brand stockist scrapes run from a Cloudflare Queue, so starting one never depends on a
 * page staying open or on waitUntil's 30 seconds:
 *   - The brand page's Scrape button, the dashboard's Scrape all and the weekly cron send
 *     one message per brand (queueBrandScrapes) and return at once, each with a 'queued'
 *     scrape_logs row.
 *   - The worker's queue handler (handleScrapeBatch) runs each brand as its own invocation:
 *     up to 15 minutes, and its own 50-subrequest budget on the Workers Free plan.
 *   - wrangler.toml takes messages one at a time, one invocation at a time, so brands don't
 *     burst Shopify's shared edge. A message whose invocation dies is retried.
 *   - A site that rate-limits us (429) usually clears within minutes to hours, so the message
 *     goes back to the queue with a growing delay (RATE_LIMIT_DELAYS) and the scrape stays
 *     'queued' meanwhile. It fails only after the last delay.
 */

import type { Env } from "./index";
import { getScrapeBrand, scrapeBrand, type Brand } from "./scraper";
import { brandsWithActiveScrape, expireStaleScrapeLogs, finishScrapeLog, queueScrapeLog, requeueScrapeLog } from "./scrape-log";

export interface BrandScrapeMessage {
  kind: "brand";
  brandId: number;
  logId: number;
}

export type ScrapeMessage = BrandScrapeMessage;

// sendBatch takes at most 100 messages
const SEND_BATCH = 100;

// Seconds to wait before each retry of a rate-limited scrape: 5 minutes, 15 minutes, an hour.
// wrangler.toml's max_retries must allow at least this many retries.
export const RATE_LIMIT_DELAYS = [5 * 60, 15 * 60, 60 * 60];
const MAX_RETRY_DELAY = 12 * 60 * 60;

export interface QueueResult {
  queued: number;
  alreadyQueued: number;
}

// Sends a scrape for each brand that doesn't already have one queued or running
export async function queueBrandScrapes(
  env: Pick<Env, "DB" | "SCRAPE_QUEUE">, brands: Pick<Brand, "id">[],
): Promise<QueueResult> {
  await expireStaleScrapeLogs(env);
  const active = await brandsWithActiveScrape(env);
  const toSend = brands.filter((b) => !active.has(b.id));

  const messages: ScrapeMessage[] = [];
  for (const brand of toSend) {
    messages.push({ kind: "brand", brandId: brand.id, logId: await queueScrapeLog(env, { brandId: brand.id }) });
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
  return { queued: messages.length, alreadyQueued: brands.length - toSend.length };
}

// The worker's queue handler. scrapeBrand logs its own errors and never throws, so each
// message is acked once its scrape ends; a message is only retried if the invocation dies.
export async function handleScrapeBatch(batch: MessageBatch<ScrapeMessage>, env: Env): Promise<void> {
  for (const message of batch.messages) {
    const body = message.body;
    if (body?.kind !== "brand") {
      console.error("[scrape-queue] unknown message", body);
      message.ack();
      continue;
    }
    const brand = await getScrapeBrand(env, body.brandId);
    if (!brand) {
      await finishScrapeLog(env, body.logId, "skipped", 0, 0, "Brand no longer exists");
      message.ack();
      continue;
    }
    // attempts counts this delivery, so the first rate limit waits RATE_LIMIT_DELAYS[0]
    const delay = RATE_LIMIT_DELAYS[message.attempts - 1];
    const result = await scrapeBrand(brand, env, { queuedLogId: body.logId, retryRateLimited: delay !== undefined });
    if (result.status === "rate_limited" && delay !== undefined) {
      // Honor a longer Retry-After, within the queue's 12-hour cap on retry delays
      const delaySeconds = Math.min(Math.max(delay, result.retryAfterSeconds ?? 0), MAX_RETRY_DELAY);
      await requeueScrapeLog(env, body.logId,
        `${result.message}; trying again in ${formatDelay(delaySeconds)} (retry ${message.attempts} of ${RATE_LIMIT_DELAYS.length})`);
      message.retry({ delaySeconds });
      continue;
    }
    message.ack();
  }
}

function formatDelay(seconds: number): string {
  return seconds >= 3600 && seconds % 3600 === 0 ? `${seconds / 3600} h` : `${Math.round(seconds / 60)} min`;
}

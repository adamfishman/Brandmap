import { describe, it, expect, vi, afterEach } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { makeContext } from '../mocks/context';
import { handleScrapeBatch, queueBrandScrapes, queueStoreScrapes, type ScrapeMessage } from '../../worker/scrape-queue';
import { getScrapableBrands } from '../../worker/scraper';
import { countPending, runMaintenanceBatch, runOne } from '../../worker/maintenance';
import worker from '../../worker/index';
import { getRecentScrapeLogs } from '~/lib/db.server';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(__dirname, '../../migrations');

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function freshEnv() {
  const db = makeD1(MIGRATIONS);
  const queue = { send: vi.fn(async () => {}), sendBatch: vi.fn(async (_m: { body: ScrapeMessage }[]) => {}) };
  return { db, queue, env: { DB: db, ANTHROPIC_API_KEY: 'test-key', ENVIRONMENT: 'test', SCRAPE_QUEUE: queue } as any };
}

const insertBrand = (db: D1Database, id: number, extra = `'html_static', 'https://b${id}.example', 1, 1`) =>
  db.prepare(`INSERT INTO brands (id, name, slug, tags, scrape_strategy, store_locator_url, active, include_in_global)
    VALUES (${id}, 'Brand ${id}', 'brand-${id}', '[]', ${extra})`).run();

// A one-message batch like the queue delivers, with ack/retry spies
function batchOf(body: ScrapeMessage, attempts = 1) {
  const message = { id: 'm1', timestamp: new Date(), attempts, body, ack: vi.fn(), retry: vi.fn() };
  return { batch: { queue: 'brandmap-scrapes', messages: [message], ackAll: vi.fn(), retryAll: vi.fn() } as any, message };
}

const logs = (db: D1Database) =>
  db.prepare(`SELECT id, brand_id, store_id, status, message, finished_at FROM scrape_logs ORDER BY id`).all<any>().then((r) => r.results);

describe('queueBrandScrapes', () => {
  it('sends one message per brand, each with a queued log row', async () => {
    const { db, env, queue } = freshEnv();
    await insertBrand(db, 1);
    await insertBrand(db, 2);

    expect(await queueBrandScrapes(env, [{ id: 1 }, { id: 2 }])).toEqual({ queued: 2, alreadyQueued: 0 });

    const rows = await logs(db);
    expect(rows).toMatchObject([{ brand_id: 1, status: 'queued' }, { brand_id: 2, status: 'queued' }]);
    expect(queue.sendBatch).toHaveBeenCalledWith([
      { body: { kind: 'brand', brandId: 1, logId: rows[0].id } },
      { body: { kind: 'brand', brandId: 2, logId: rows[1].id } },
    ]);
  });

  it('skips brands already queued or running, but not ones whose scrape went stale', async () => {
    const { db, env } = freshEnv();
    for (const id of [1, 2, 3]) await insertBrand(db, id);
    await db.prepare(`INSERT INTO scrape_logs (brand_id, status) VALUES (1, 'queued'), (2, 'running')`).run();
    await db.prepare(`INSERT INTO scrape_logs (brand_id, status, ran_at) VALUES (3, 'running', datetime('now', '-1 hour'))`).run();

    expect(await queueBrandScrapes(env, [{ id: 1 }, { id: 2 }, { id: 3 }])).toEqual({ queued: 1, alreadyQueued: 2 });
  });

  it('sends in chunks of 100', async () => {
    const { db, env, queue } = freshEnv();
    const brands = Array.from({ length: 150 }, (_, i) => ({ id: i + 1 }));
    for (const b of brands) await insertBrand(db, b.id);

    await queueBrandScrapes(env, brands);
    expect(queue.sendBatch.mock.calls.map(([m]) => m.length)).toEqual([100, 50]);
  });

  it('marks the rows as errors when the queue refuses them', async () => {
    const { db, env, queue } = freshEnv();
    await insertBrand(db, 1);
    queue.sendBatch.mockRejectedValueOnce(new Error('Queue brandmap-scrapes does not exist'));

    await expect(queueBrandScrapes(env, [{ id: 1 }])).rejects.toThrow('does not exist');
    expect(await logs(db)).toMatchObject([{ status: 'error', message: "Couldn't queue the scrape: Queue brandmap-scrapes does not exist" }]);
  });
});

describe('handleScrapeBatch', () => {
  it('runs the brand under its queued row, then acks', async () => {
    const { db, env } = freshEnv();
    await insertBrand(db, 1, `'html_static', NULL, 1, 1`);
    const [{ id: logId }] = await db.prepare(`INSERT INTO scrape_logs (brand_id, status) VALUES (1, 'queued') RETURNING id`).all<any>().then((r) => r.results);

    const { batch, message } = batchOf({ kind: 'brand', brandId: 1, logId });
    await handleScrapeBatch(batch, env);

    // No store locator URL, so the scrape ends at once, in the same row
    expect(await logs(db)).toMatchObject([{ id: logId, brand_id: 1, status: 'skipped', message: 'No store locator URL' }]);
    expect(message.ack).toHaveBeenCalled();
  });

  it('shows the row as running while the scrape works', async () => {
    const { db, env } = freshEnv();
    await insertBrand(db, 1);
    const [{ id: logId }] = await db.prepare(`INSERT INTO scrape_logs (brand_id, status) VALUES (1, 'queued') RETURNING id`).all<any>().then((r) => r.results);
    let during: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async () => { during = await logs(db); throw new Error('offline'); }));

    await handleScrapeBatch(batchOf({ kind: 'brand', brandId: 1, logId }).batch, env);

    expect(during).toMatchObject([{ id: logId, status: 'running' }]);
    expect(await logs(db)).toMatchObject([{ id: logId, status: 'error' }]);
  });

  it('skips a brand deleted since it was queued', async () => {
    const { db, env } = freshEnv();
    const [{ id: logId }] = await db.prepare(`INSERT INTO scrape_logs (status) VALUES ('queued') RETURNING id`).all<any>().then((r) => r.results);
    const { batch, message } = batchOf({ kind: 'brand', brandId: 99, logId });

    await handleScrapeBatch(batch, env);
    expect(await logs(db)).toMatchObject([{ status: 'skipped', message: 'Brand no longer exists' }]);
    expect(message.ack).toHaveBeenCalled();
  });
});

describe('rate-limited scrapes', () => {
  // fetchWithRetry sleeps between its own retries; fast-forward through them
  async function runHandler(env: any, batch: any) {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const done = handleScrapeBatch(batch, env);
    await vi.runAllTimersAsync();
    await done;
  }

  async function queuedBrand(db: D1Database) {
    await insertBrand(db, 1);
    return (await db.prepare(`INSERT INTO scrape_logs (brand_id, status) VALUES (1, 'queued') RETURNING id`).first<any>()).id as number;
  }

  const stub429 = (headers: Record<string, string> = {}) =>
    vi.stubGlobal('fetch', vi.fn(async () => new Response('slow down', { status: 429, headers })));

  it('go back to the queue with a delay, still queued, instead of failing', async () => {
    const { db, env } = freshEnv();
    const logId = await queuedBrand(db);
    stub429();
    const { batch, message } = batchOf({ kind: 'brand', brandId: 1, logId });

    await runHandler(env, batch);

    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 300 });
    expect(message.ack).not.toHaveBeenCalled();
    expect(await logs(db)).toMatchObject([{
      id: logId, status: 'queued', finished_at: null,
      message: 'Rate limited by b1.example (429); trying again in 5 min (retry 1 of 3)',
    }]);
  });

  it('wait longer on each retry, or as long as the site asks', async () => {
    const { db, env } = freshEnv();
    const logId = await queuedBrand(db);

    stub429();
    const second = batchOf({ kind: 'brand', brandId: 1, logId }, 3);
    await runHandler(env, second.batch);
    expect(second.message.retry).toHaveBeenCalledWith({ delaySeconds: 3600 });
    expect((await logs(db))[0].message).toContain('trying again in 1 h (retry 3 of 3)');

    stub429({ 'Retry-After': '1200' });
    const first = batchOf({ kind: 'brand', brandId: 1, logId }, 1);
    await runHandler(env, first.batch);
    expect(first.message.retry).toHaveBeenCalledWith({ delaySeconds: 1200 });
  });

  it('fail once the retries are used up', async () => {
    const { db, env } = freshEnv();
    const logId = await queuedBrand(db);
    stub429();
    const { batch, message } = batchOf({ kind: 'brand', brandId: 1, logId }, 4);

    await runHandler(env, batch);

    expect(message.retry).not.toHaveBeenCalled();
    expect(message.ack).toHaveBeenCalled();
    expect(await logs(db)).toMatchObject([{ id: logId, status: 'error', message: 'Rate limited by b1.example (429)' }]);
  });

  it('other errors still fail at once', async () => {
    const { db, env } = freshEnv();
    const logId = await queuedBrand(db);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('gone', { status: 404 })));
    const { batch, message } = batchOf({ kind: 'brand', brandId: 1, logId });

    await runHandler(env, batch);
    expect(message.retry).not.toHaveBeenCalled();
    expect(await logs(db)).toMatchObject([{ status: 'error', message: 'Fetch returned 404' }]);
  });
});

describe('store-site scrapes', () => {
  const insertStore = (db: D1Database, id: number, scrapedAt: string | null = null) =>
    db.prepare(`INSERT INTO stores (id, name, slug, website_url, active, brands_scraped_at) VALUES (?, ?, ?, ?, 1, ?)`)
      .bind(id, `Store ${id}`, `store-${id}`, `https://s${id}.example`, scrapedAt).run();
  const shopify = (vendors: string[]) => vi.stubGlobal('fetch', vi.fn(async () =>
    Response.json({ products: vendors.map((vendor) => ({ vendor })) })));

  it('queue from the dashboard batch, which then counts them as no longer pending', async () => {
    const { db, env, queue } = freshEnv();
    for (const id of [1, 2, 3]) await insertStore(db, id);
    await insertStore(db, 4, new Date().toISOString().slice(0, 19).replace('T', ' ')); // scraped just now
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const result = await runMaintenanceBatch(env, 'store_brands', { maxItems: 2, maxMs: 1000 });

    expect(result).toMatchObject({ processed: 2, remaining: 1 });
    expect(queue.sendBatch.mock.calls[0][0].map((m) => m.body)).toMatchObject([{ kind: 'store', storeId: 1 }, { kind: 'store', storeId: 2 }]);
    expect(await logs(db)).toMatchObject([{ store_id: 1, status: 'queued' }, { store_id: 2, status: 'queued' }]);
    expect(fetchMock).not.toHaveBeenCalled();

    // The next batch picks up where it left off
    await runMaintenanceBatch(env, 'store_brands', { maxItems: 2, maxMs: 1000 });
    expect(await countPending(env, 'store_brands')).toBe(0);
  });

  it('queue US shops never scraped first, then the rest, then monthly re-scrapes', async () => {
    const { db, env, queue } = freshEnv();
    await insertStore(db, 1, '2026-01-01 00:00:00');   // US, due a re-scrape
    await insertStore(db, 2);                           // abroad, never scraped
    await insertStore(db, 3);                           // US, never scraped
    await db.prepare(`UPDATE stores SET country = 'JP' WHERE id = 2`).run();
    vi.stubGlobal('fetch', vi.fn());

    await runMaintenanceBatch(env, 'store_brands', { maxItems: 3, maxMs: 1000 });
    expect(queue.sendBatch.mock.calls[0][0].map((m) => m.body)).toMatchObject([
      { kind: 'store', storeId: 3 }, { kind: 'store', storeId: 2 }, { kind: 'store', storeId: 1 },
    ]);
  });

  it('queue from the store page instead of running in the request', async () => {
    const { db, env, queue } = freshEnv();
    await insertStore(db, 1);
    const item = await runOne(env, 'store_brands', { id: 1, name: 'Store 1', website_url: 'https://s1.example' });
    expect(item).toMatchObject({ ok: true, detail: 'Brand scrape queued; follow it in the scrape logs' });
    expect(queue.sendBatch).toHaveBeenCalledTimes(1);

    expect((await runOne(env, 'store_brands', { id: 1, name: 'Store 1', website_url: 'https://s1.example' })).detail)
      .toBe('A brand scrape for this store is already queued or running');
  });

  it('run under the queued row when the message arrives', async () => {
    const { db, env } = freshEnv();
    await insertStore(db, 1);
    await queueStoreScrapes(env, [{ id: 1 }]);
    const [{ id: logId }] = await logs(db);
    shopify(['orSlow', 'Kapital']);
    const { batch, message } = batchOf({ kind: 'store', storeId: 1, logId });

    await handleScrapeBatch(batch, env);

    expect(await logs(db)).toMatchObject([{ id: logId, store_id: 1, status: 'success' }]);
    expect(message.ack).toHaveBeenCalled();
  });

  it('go back to the queue when the site rate-limits, without marking the store scraped', async () => {
    const { db, env } = freshEnv();
    await insertStore(db, 1);
    await queueStoreScrapes(env, [{ id: 1 }]);
    const [{ id: logId }] = await logs(db);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('slow down', { status: 429 })));
    const { batch, message } = batchOf({ kind: 'store', storeId: 1, logId });

    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const done = handleScrapeBatch(batch, env);
    await vi.runAllTimersAsync();
    await done;

    expect(message.retry).toHaveBeenCalledWith({ delaySeconds: 300 });
    expect(await logs(db)).toMatchObject([{ id: logId, status: 'queued', message: 'Rate limited by s1.example (429); trying again in 5 min (retry 1 of 3)' }]);
    expect(await db.prepare(`SELECT brands_scraped_at FROM stores WHERE id = 1`).first('brands_scraped_at')).toBeNull();
  });

  it('log other failures once and ack', async () => {
    const { db, env } = freshEnv();
    await insertStore(db, 1);
    await queueStoreScrapes(env, [{ id: 1 }]);
    const [{ id: logId }] = await logs(db);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('gone', { status: 404 })));
    const { batch, message } = batchOf({ kind: 'store', storeId: 1, logId });

    await handleScrapeBatch(batch, env);

    expect(message.retry).not.toHaveBeenCalled();
    expect(message.ack).toHaveBeenCalled();
    expect(await logs(db)).toMatchObject([{ id: logId, status: 'error' }]);
  });
});

describe('weekly cron', () => {
  it('queues the scrapable brands instead of scraping them', async () => {
    const { db, env, queue } = freshEnv();
    await insertBrand(db, 1);                                          // scrapable
    await insertBrand(db, 2, `'manual', NULL, 1, 1`);                  // manual
    await insertBrand(db, 3, `'html_static', 'https://x', 0, 1`);      // inactive
    await insertBrand(db, 4, `'html_static', 'https://x', 1, 0`);      // not in the global map
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const waits: Promise<unknown>[] = [];

    await worker.scheduled({ cron: '0 2 * * 1', scheduledTime: Date.now(), noRetry() {} } as any, env, { waitUntil: (p: Promise<unknown>) => waits.push(p) } as any);
    await Promise.all(waits);

    expect((await getScrapableBrands(env)).map((b) => b.id)).toEqual([1]);
    expect(queue.sendBatch.mock.calls[0][0].map((m) => m.body)).toMatchObject([{ kind: 'brand', brandId: 1 }]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('queued rows that never run', () => {
  it('read as timed out after 24 hours, and are marked so when the next scrape is queued', async () => {
    const { db, env } = freshEnv();
    await insertBrand(db, 1);
    await db.prepare(`INSERT INTO scrape_logs (brand_id, status, ran_at) VALUES (1, 'queued', datetime('now', '-25 hours'))`).run();
    await db.prepare(`INSERT INTO scrape_logs (brand_id, status, ran_at) VALUES (1, 'queued', datetime('now', '-2 hours'))`).run();

    const { results } = await getRecentScrapeLogs(makeContext(db), 10);
    expect(results.map((r: any) => r.status).sort()).toEqual(['queued', 'timeout']);

    await queueBrandScrapes(env, [{ id: 1 }]); // already queued, but still expires stale rows first
    expect((await logs(db))[0]).toMatchObject({ status: 'timeout', message: 'Never ran: the queue dropped it before it started' });
  });
});

describe('daily maintenance', () => {
  const insertStore = (db: D1Database, id: number) =>
    db.prepare(`INSERT INTO stores (id, name, slug, city, active) VALUES (?, ?, ?, 'Portland', 1)`).bind(id, `Store ${id}`, `store-${id}`).run();
  const creditError = () => new Response(JSON.stringify({ error: { message: 'Your credit balance is too low to access the Anthropic API.' } }), { status: 400 });
  const claudeAnswer = (text: string) => Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });
  const usage = (db: D1Database) =>
    db.prepare(`SELECT task, store_id, error FROM ai_usage_events ORDER BY id`).all<any>().then((r) => r.results);
  // Website searches ask OpenStreetMap first; it finds nothing here, and the returned mock
  // counts only the AI calls
  const stubClaude = (respond: () => Response) => {
    const claude = vi.fn(respond);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => String(url).includes('nominatim') ? Response.json([]) : claude()));
    return claude;
  };

  it('queues website searches and brand enrichments instead of calling AI in the cron', async () => {
    const { db, env, queue } = freshEnv();
    await insertStore(db, 1);
    await db.prepare(`INSERT INTO brands (id, name, slug, tags, active, review_status) VALUES
      (5, 'Kapital', 'kapital', '[]', 1, NULL), (6, 'Found on a store site', 'found', '[]', 0, 'pending')`).run();
    const fetchMock = vi.fn(async (_url: string) => Response.json([]));
    vi.stubGlobal('fetch', fetchMock);
    const waits: Promise<unknown>[] = [];

    await worker.scheduled({ cron: '0 4 * * *', scheduledTime: Date.now(), noRetry() {} } as any, env, { waitUntil: (p: Promise<unknown>) => waits.push(p) } as any);
    await Promise.all(waits);

    const sent = queue.sendBatch.mock.calls.flatMap(([m]) => m.map((x) => x.body));
    expect(sent).toEqual([
      { kind: 'maintenance', task: 'websites', id: 1 },
      { kind: 'maintenance', task: 'enrich_brands', id: 5 },
      { kind: 'maintenance', task: 'research_brands', id: 6 },
    ]);
    // Only geocoding (Nominatim) runs in the cron itself
    expect(fetchMock.mock.calls.every(([url]) => String(url).includes('nominatim'))).toBe(true);
  });

  it('runs a queued website search, and skips it once done', async () => {
    const { db, env } = freshEnv();
    await insertStore(db, 1);
    const fetchMock = stubClaude(() => claudeAnswer('{"url": "https://store1.example", "confidence": "high"}'));

    const { batch, message } = batchOf({ kind: 'maintenance', task: 'websites', id: 1 });
    await handleScrapeBatch(batch, env);
    expect(message.ack).toHaveBeenCalled();
    expect(await db.prepare(`SELECT suggested_website_url FROM stores WHERE id = 1`).first('suggested_website_url')).toBe('https://store1.example');

    // A duplicate message finds the store no longer pending
    await handleScrapeBatch(batchOf({ kind: 'maintenance', task: 'websites', id: 1 }).batch, env);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('skips queued items for an hour after a call fails for lack of credits', async () => {
    const { db, env } = freshEnv();
    for (const id of [1, 2, 3]) await insertStore(db, id);
    const fetchMock = stubClaude(() => creditError());

    for (const id of [1, 2, 3]) {
      const { batch, message } = batchOf({ kind: 'maintenance', task: 'websites', id });
      await handleScrapeBatch(batch, env);
      expect(message.ack).toHaveBeenCalled();
    }

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await usage(db)).toMatchObject([{ task: 'websites', store_id: 1, error: expect.stringContaining('credit balance is too low') }]);
    // All three stay pending for the next day's run
    expect(await countPending(env, 'websites')).toBe(3);
  });

  it('tries again once the failure is over an hour old', async () => {
    const { db, env } = freshEnv();
    await insertStore(db, 1);
    await db.prepare(`INSERT INTO ai_usage_events (task, model, error, created_at)
      VALUES ('websites', 'claude-haiku-5-5', 'Claude API error: 400 Your credit balance is too low', datetime('now', '-2 hours'))`).run();
    const fetchMock = stubClaude(() => claudeAnswer('{"url": null, "confidence": "low"}'));

    await handleScrapeBatch(batchOf({ kind: 'maintenance', task: 'websites', id: 1 }).batch, env);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('dashboard batches stop at the first error every later item would hit', async () => {
    const { db, env } = freshEnv();
    for (const id of [1, 2, 3]) await insertStore(db, id);
    const fetchMock = stubClaude(() => creditError());

    const result = await runMaintenanceBatch(env, 'websites', { maxItems: 3, maxMs: 60_000 });

    expect(result).toMatchObject({ processed: 1, remaining: 3, stopped: expect.stringContaining('credit balance is too low') });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

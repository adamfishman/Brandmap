import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { makeContext, routeArgs } from '../mocks/context';
import { ACCESS_ENV, signAccessJwt, stubAccessCerts } from '../mocks/access';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(__dirname, '../../migrations');

beforeEach(() => stubAccessCerts());
afterEach(() => vi.unstubAllGlobals());

// Admin routes need Access configured and a signed JWT on the request. SCRAPE_QUEUE is a
// stand-in for the queue binding; its sendBatch calls are kept for assertions.
function adminContext(db: D1Database, queue = makeQueue()) {
  return makeContext(db, 'test', { ...ACCESS_ENV, SCRAPE_QUEUE: queue as any });
}

function makeQueue() {
  return { send: vi.fn(async () => {}), sendBatch: vi.fn(async (_messages: { body: any }[]) => {}) };
}

async function adminRequest(url: string, init: RequestInit = {}) {
  return new Request(url, { ...init, headers: { 'CF-Access-Jwt-Assertion': await signAccessJwt() } });
}

async function setup() {
  const db = makeD1(MIGRATIONS);
  const queue = makeQueue();
  const ctx = adminContext(db, queue);

  await db.prepare(`INSERT INTO brands (name, slug, tags, active, scrape_strategy) VALUES ('A', 'a', '[]', 1, 'manual')`).run();
  await db.prepare(`INSERT INTO brands (name, slug, tags, active, scrape_strategy, store_locator_url) VALUES ('B', 'b', '[]', 1, 'html_static', 'https://b.example.com')`).run();
  await db.prepare(`INSERT INTO brands (name, slug, tags, active, scrape_strategy) VALUES ('C', 'c', '[]', 0, 'manual')`).run();
  await db.prepare(`INSERT INTO stores (name, slug, city, country, active) VALUES ('S1', 's1', 'Portland', 'US', 1)`).run();
  await db.prepare(`INSERT INTO scrape_logs (status, stores_found, stores_added) VALUES ('success', 3, 1)`).run();

  return { db, ctx, queue };
}

describe('admin dashboard loader', () => {
  it('returns brandCount, storeCount, and lastScrape', async () => {
    const { ctx } = await setup();
    const { loader } = await import('~/routes/_admin.admin._index');

    const req = await adminRequest('http://localhost/admin');
    const res = await loader(routeArgs({ request: req, context: ctx, params: {} }));
    const data = res as any;

    expect(data.brandCount).toBe(2); // only active brands
    expect(data.storeCount).toBe(1);
    expect(data.lastScrape).not.toBeNull();
    expect(data.lastScrape.status).toBe('success');
    expect(data.scrapableBrands).toEqual([{ id: 2, name: 'B' }]); // active, non-manual only
  });

  it('counts pending maintenance like countPending, in one scan per table', async () => {
    const { db, ctx } = await setup();
    // S1 has no coordinates and no website; S2 is online-only with a stale website scrape
    await db.prepare(`INSERT INTO stores (name, slug, country, active, is_online_only, website_url, lat, lng, suggested_website_url)
      VALUES ('S2', 's2', 'US', 1, 1, 'https://s2.example', 1, 2, 'https://s2.example')`).run();
    await db.prepare(`INSERT INTO stores (name, slug, country, active) VALUES ('Gone', 'gone', 'US', 0)`).run();
    const { loader } = await import('~/routes/_admin.admin._index');
    const { countPending, MAINTENANCE_TASKS } = await import('../../worker/maintenance');
    const prepare = vi.spyOn(db, 'prepare');
    const data = await loader(routeArgs({ request: await adminRequest('http://localhost/admin'), context: ctx, params: {} })) as any;
    const loaderSql = prepare.mock.calls.map(([sql]) => String(sql));
    prepare.mockRestore();

    for (const task of MAINTENANCE_TASKS) expect(data.pending[task], task).toBe(await countPending({ DB: db }, task));
    expect(data.pending).toMatchObject({ geocode: 1, websites: 1, store_brands: 1 });
    expect(data).toMatchObject({ storeCount: 2, mappedCount: 1, reviewCount: 1 });
    // All six stores counts come from one query
    expect(loaderSql.filter((sql) => /\bFROM stores\b/.test(sql) && !/brand_stores/.test(sql))).toHaveLength(1);
  });

  it('returns lastScrape=null when no logs exist', async () => {
    const db = makeD1(MIGRATIONS);
    const ctx = adminContext(db);
    const { loader } = await import('~/routes/_admin.admin._index');

    const req = await adminRequest('http://localhost/admin');
    const res = await loader(routeArgs({ request: req, context: ctx, params: {} }));
    const data = res as any;

    expect(data.brandCount).toBe(0);
    expect(data.lastScrape).toBeNull();
  });
});

describe('admin dashboard scrape all', () => {
  it('queues every scrapable brand with a queued log row, and returns at once', async () => {
    const { db, ctx, queue } = await setup();
    const { action } = await import('~/routes/_admin.admin._index');

    const req = await adminRequest('http://localhost/admin', { method: 'POST' });
    expect(await action(routeArgs({ request: req, context: ctx, params: {} }))).toEqual({ queued: 1, alreadyQueued: 0 });

    const log = await db.prepare(`SELECT id, brand_id, status FROM scrape_logs WHERE brand_id IS NOT NULL`).first<any>();
    expect(log).toMatchObject({ brand_id: 2, status: 'queued' });
    expect(queue.sendBatch).toHaveBeenCalledWith([{ body: { kind: 'brand', brandId: 2, logId: log.id } }]);

    // Pressing it again doesn't double up while the first is waiting
    const again = await adminRequest('http://localhost/admin', { method: 'POST' });
    expect(await action(routeArgs({ request: again, context: ctx, params: {} }))).toEqual({ queued: 0, alreadyQueued: 1 });
  });

  it('throws 401 without an Access JWT', async () => {
    const { ctx } = await setup();
    const { action } = await import('~/routes/_admin.admin._index');
    const req = new Request('http://localhost/admin', { method: 'POST' });
    await expect(action(routeArgs({ request: req, context: ctx, params: {} }))).rejects.toMatchObject({ status: 401 });
  });
});

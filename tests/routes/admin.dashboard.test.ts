import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { makeContext, routeArgs } from '../mocks/context';
import { ACCESS_ENV, signAccessJwt, stubAccessCerts } from '../mocks/access';

// Prevent the scraper from running actual network/DB operations
vi.mock('../../worker/scraper', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../worker/scraper')>();
  return {
    getScrapableBrands: actual.getScrapableBrands,
    scrapeBrand: vi.fn(async (brand: { id: number }, env: { DB: D1Database }) => {
      await env.DB.prepare(
        `INSERT INTO scrape_logs (brand_id, status, stores_found, stores_added, message) VALUES (?, 'success', 4, 2, 'ok')`
      ).bind(brand.id).run();
      return { status: 'success', stores_found: 4, stores_added: 2, message: 'ok' };
    }),
  };
});

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(__dirname, '../../migrations');

beforeEach(() => stubAccessCerts());
afterEach(() => vi.unstubAllGlobals());

// Admin routes need Access configured and a signed JWT on the request.
function adminContext(db: D1Database) {
  return makeContext(db, 'test', ACCESS_ENV);
}

async function adminRequest(url: string, init: RequestInit = {}) {
  return new Request(url, { ...init, headers: { 'CF-Access-Jwt-Assertion': await signAccessJwt() } });
}

async function setup() {
  const db = makeD1(MIGRATIONS);
  const ctx = adminContext(db);

  await db.prepare(`INSERT INTO brands (name, slug, tags, active, scrape_strategy) VALUES ('A', 'a', '[]', 1, 'manual')`).run();
  await db.prepare(`INSERT INTO brands (name, slug, tags, active, scrape_strategy, store_locator_url) VALUES ('B', 'b', '[]', 1, 'html_static', 'https://b.example.com')`).run();
  await db.prepare(`INSERT INTO brands (name, slug, tags, active, scrape_strategy) VALUES ('C', 'c', '[]', 0, 'manual')`).run();
  await db.prepare(`INSERT INTO stores (name, slug, city, country, active) VALUES ('S1', 's1', 'Portland', 'US', 1)`).run();
  await db.prepare(`INSERT INTO scrape_logs (status, stores_found, stores_added) VALUES ('success', 3, 1)`).run();

  return { db, ctx };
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

describe('admin scrape action', () => {
  it('scrapes one brand and returns its result', async () => {
    const { ctx } = await setup();
    const { action } = await import('~/routes/admin.scrape.$id');

    const req = await adminRequest('http://localhost/admin/scrape/2', { method: 'POST' });
    const res = await action(routeArgs({ request: req, context: ctx, params: { id: '2' } }));
    const data = res as any;

    expect(data).toMatchObject({ id: 2, name: 'B', status: 'success', stores_found: 4, stores_added: 2 });
  });

  it('throws 404 for an unknown brand', async () => {
    const { ctx } = await setup();
    const { action } = await import('~/routes/admin.scrape.$id');

    const req = await adminRequest('http://localhost/admin/scrape/999', { method: 'POST' });
    await expect(action(routeArgs({ request: req, context: ctx, params: { id: '999' } })))
      .rejects.toMatchObject({ status: 404 });
  });

  it('throws 401 without an Access JWT', async () => {
    const { ctx } = await setup();
    const { action } = await import('~/routes/admin.scrape.$id');

    const req = new Request('http://localhost/admin/scrape/2', { method: 'POST' });
    await expect(action(routeArgs({ request: req, context: ctx, params: { id: '2' } })))
      .rejects.toMatchObject({ status: 401 });
  });
});

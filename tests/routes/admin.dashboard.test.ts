import { describe, it, expect, vi } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { makeContext } from '../mocks/context';

// Prevent the scraper from running actual network/DB operations
vi.mock('../../worker/scraper', () => ({
  runAllScrapers: vi.fn().mockResolvedValue(undefined),
}));

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA = path.resolve(__dirname, '../../schema.sql');

async function setup() {
  const db = makeD1(SCHEMA);
  const ctx = makeContext(db);

  await db.prepare(`INSERT INTO brands (name, slug, tags, active, scrape_strategy) VALUES ('A', 'a', '[]', 1, 'manual')`).run();
  await db.prepare(`INSERT INTO brands (name, slug, tags, active, scrape_strategy) VALUES ('B', 'b', '[]', 1, 'manual')`).run();
  await db.prepare(`INSERT INTO brands (name, slug, tags, active, scrape_strategy) VALUES ('C', 'c', '[]', 0, 'manual')`).run();
  await db.prepare(`INSERT INTO stores (name, slug, city, country, active) VALUES ('S1', 's1', 'Portland', 'US', 1)`).run();
  await db.prepare(`INSERT INTO scrape_logs (status, stores_found, stores_added) VALUES ('success', 3, 1)`).run();

  return { db, ctx };
}

describe('admin dashboard loader', () => {
  it('returns brandCount, storeCount, and lastScrape', async () => {
    const { ctx } = await setup();
    const { loader } = await import('~/routes/_admin.admin._index');

    const req = new Request('http://localhost/admin');
    const res = await loader({ request: req, context: ctx, params: {} });
    const data = await (res as Response).json() as any;

    expect(data.brandCount).toBe(2); // only active brands
    expect(data.storeCount).toBe(1);
    expect(data.lastScrape).not.toBeNull();
    expect(data.lastScrape.status).toBe('success');
  });

  it('returns lastScrape=null when no logs exist', async () => {
    const db = makeD1(SCHEMA);
    const ctx = makeContext(db);
    const { loader } = await import('~/routes/_admin.admin._index');

    const req = new Request('http://localhost/admin');
    const res = await loader({ request: req, context: ctx, params: {} });
    const data = await (res as Response).json() as any;

    expect(data.brandCount).toBe(0);
    expect(data.lastScrape).toBeNull();
  });
});

describe('admin dashboard action', () => {
  it('calls ctx.waitUntil and returns { started: true }', async () => {
    const db = makeD1(SCHEMA);
    const waitUntil = vi.fn();
    const ctx = {
      cloudflare: {
        env: { DB: db, ANTHROPIC_API_KEY: 'test', ADMIN_SECRET: 'test', ENVIRONMENT: 'test' },
        ctx: { waitUntil, passThroughOnException: vi.fn() },
      },
    } as any;

    const { action } = await import('~/routes/_admin.admin._index');

    const req = new Request('http://localhost/admin', { method: 'POST' });
    const res = await action({ request: req, context: ctx, params: {} });
    const data = await (res as Response).json() as any;

    expect(data.started).toBe(true);
    expect(waitUntil).toHaveBeenCalledOnce();
  });
});

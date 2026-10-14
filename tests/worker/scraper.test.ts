import { describe, it, expect, vi, afterEach } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { scrapeBrand, runAllScrapers, upsertStore, slugify } from '../../worker/scraper';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA = path.resolve(__dirname, '../../schema.sql');

function freshEnv() {
  const db = makeD1(SCHEMA);
  return { db, env: { DB: db, ANTHROPIC_API_KEY: 'test-key', ADMIN_SECRET: 'test', ENVIRONMENT: 'test' } as any };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// runAllScrapers sleeps between brands; fast-forward through it
async function runWithFakeTimers(env: any) {
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  const done = runAllScrapers(env);
  await vi.runAllTimersAsync();
  await done;
}

// ─── slugify ──────────────────────────────────────────────────

describe('slugify', () => {
  it('lowercases and replaces spaces', () => {
    expect(slugify('Hello World')).toBe('hello-world');
  });

  it('collapses consecutive special chars into one hyphen', () => {
    expect(slugify('foo  &  bar')).toBe('foo-bar');
  });

  it('strips leading and trailing hyphens', () => {
    expect(slugify('  hello  ')).toBe('hello');
  });

  it('truncates to 80 characters', () => {
    const long = 'a'.repeat(100);
    expect(slugify(long)).toHaveLength(80);
  });

  it('removes non-ascii characters', () => {
    expect(slugify('Café Store')).toBe('caf-store');
  });
});

// ─── scrapeBrand ─────────────────────────────────────────────

describe('scrapeBrand — skipped', () => {
  it('logs skipped when store_locator_url is null', async () => {
    const { db, env } = freshEnv();
    const brand = { id: 1, name: 'Manual Co', slug: 'manual-co', store_locator_url: null, scrape_strategy: 'manual' as const };
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, tags) VALUES (1, 'Manual Co', 'manual-co', 'manual', '[]')`).run();

    await scrapeBrand(brand, env);

    const log = await db.prepare(`SELECT status, message FROM scrape_logs LIMIT 1`).first<{ status: string; message: string }>();
    expect(log?.status).toBe('skipped');
  });
});

describe('scrapeBrand — stockist_api', () => {
  it('fetches stores, upserts them, logs success', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags) VALUES (1, 'Naked & Famous', 'naked-and-famous', 'stockist_api', 'https://stockist.co', '[]')`).run();

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => [
        { name: 'Test Shop', city: 'Portland', state: 'OR', country: 'US', address_1: '123 Main St', zip: '97201' },
      ],
    }));

    const brand = { id: 1, name: 'Naked & Famous', slug: 'naked-and-famous', store_locator_url: 'https://stockist.co', scrape_strategy: 'stockist_api' as const };
    await scrapeBrand(brand, env);

    const log = await db.prepare(`SELECT status FROM scrape_logs LIMIT 1`).first<{ status: string }>();
    expect(log?.status).toBe('success');

    const store = await db.prepare(`SELECT slug FROM stores LIMIT 1`).first<{ slug: string }>();
    expect(store).not.toBeNull();
  });

  it('logs error when no Stockist key configured', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags) VALUES (1, 'Unknown Brand', 'unknown-brand', 'stockist_api', 'https://example.com', '[]')`).run();

    const brand = { id: 1, name: 'Unknown Brand', slug: 'unknown-brand', store_locator_url: 'https://example.com', scrape_strategy: 'stockist_api' as const };
    await scrapeBrand(brand, env);

    const log = await db.prepare(`SELECT status, message FROM scrape_logs LIMIT 1`).first<{ status: string; message: string }>();
    expect(log?.status).toBe('error');
    expect(log?.message).toContain('No Stockist.app key');
  });
});

describe('scrapeBrand — html_static', () => {
  it('fetches HTML, sends to Claude, upserts returned stores', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags) VALUES (1, 'Eco Brand', 'eco-brand', 'html_static', 'https://eco.example.com/stockists', '[]')`).run();

    const claudeResponse = JSON.stringify([
      { name: 'Green Shop', city: 'Seattle', state_region: 'WA', country: 'US' },
    ]);

    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => '<html><body>Green Shop Seattle WA</body></html>',
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ content: [{ type: 'text', text: claudeResponse }] }),
      }),
    );

    const brand = { id: 1, name: 'Eco Brand', slug: 'eco-brand', store_locator_url: 'https://eco.example.com/stockists', scrape_strategy: 'html_static' as const };
    await scrapeBrand(brand, env);

    const log = await db.prepare(`SELECT status FROM scrape_logs LIMIT 1`).first<{ status: string }>();
    expect(log?.status).toBe('success');

    const stores = await db.prepare(`SELECT * FROM stores`).all<{ slug: string }>();
    expect(stores.results.length).toBeGreaterThan(0);
  });
});

describe('scrapeBrand — error handling', () => {
  it('logs error and does not rethrow when fetch throws', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags) VALUES (1, 'Fail Brand', 'fail-brand', 'html_static', 'https://fail.example.com', '[]')`).run();

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Network error')));

    const brand = { id: 1, name: 'Fail Brand', slug: 'fail-brand', store_locator_url: 'https://fail.example.com', scrape_strategy: 'html_static' as const };
    await expect(scrapeBrand(brand, env)).resolves.toBeUndefined();

    const log = await db.prepare(`SELECT status, message FROM scrape_logs LIMIT 1`).first<{ status: string; message: string }>();
    expect(log?.status).toBe('error');
    expect(log?.message).toContain('Network error');
  });
});

// ─── upsertStore ─────────────────────────────────────────────

describe('upsertStore', () => {
  it('new store: inserts store + brand_stores link, returns true', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Test Brand', 'test-brand', '[]')`).run();

    const added = await upsertStore(env, 1, { name: 'Green Shop', city: 'Portland', state_region: 'OR', country: 'US' });
    expect(added).toBe(true);

    const store = await db.prepare(`SELECT * FROM stores WHERE slug LIKE 'green-shop%'`).first<{ id: number }>();
    expect(store).not.toBeNull();

    const link = await db.prepare(`SELECT * FROM brand_stores WHERE brand_id = 1 AND store_id = ?`).bind(store!.id).first();
    expect(link).not.toBeNull();
  });

  it('existing store (same slug): reuses store id, inserts link, returns true', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Brand A', 'brand-a', '[]')`).run();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (2, 'Brand B', 'brand-b', '[]')`).run();

    const store = { name: 'Green Shop', city: 'Portland', state_region: 'OR', country: 'US' };
    await upsertStore(env, 1, store);
    const added = await upsertStore(env, 2, store); // different brand, same store
    expect(added).toBe(true);

    const count = await db.prepare(`SELECT COUNT(*) as cnt FROM stores WHERE slug LIKE 'green-shop%'`).first<{ cnt: number }>();
    expect(count?.cnt).toBe(1); // only 1 store record
  });

  it('duplicate link: INSERT OR IGNORE fires, returns false', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Brand', 'brand', '[]')`).run();

    const store = { name: 'Repeat Shop', city: 'Austin', state_region: 'TX', country: 'US' };
    await upsertStore(env, 1, store); // first time
    const added = await upsertStore(env, 1, store); // duplicate
    expect(added).toBe(false);
  });

  it('city-less scrape reuses the existing same-name store in that country', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Brand A', 'brand-a', '[]')`).run();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (2, 'Brand B', 'brand-b', '[]')`).run();

    await upsertStore(env, 1, { name: 'SON OF A STAG', city: 'London', country: 'GB' });
    const added = await upsertStore(env, 2, { name: 'Son of a Stag', city: '', country: 'GB' });
    expect(added).toBe(true);

    const count = await db.prepare(`SELECT COUNT(*) as cnt FROM stores WHERE slug LIKE 'son-of-a-stag%'`).first<{ cnt: number }>();
    expect(count?.cnt).toBe(1);
  });

  it('skips deactivated duplicates and links the active store', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Brand', 'brand', '[]')`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country) VALUES (10, 'SON OF A STAG', 'son-of-a-stag-london', 'London', 'GB')`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country, active) VALUES (11, 'SON OF A STAG', 'son-of-a-stag', '', 'GB', 0)`).run();

    await upsertStore(env, 1, { name: 'SON OF A STAG', city: '', country: 'GB' });

    const link = await db.prepare(`SELECT store_id FROM brand_stores WHERE brand_id = 1`).first<{ store_id: number }>();
    expect(link?.store_id).toBe(10);
  });

  it('does not merge same-name stores in different cities', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Brand', 'brand', '[]')`).run();

    await upsertStore(env, 1, { name: 'Rivet & Hide', city: 'London', country: 'GB' });
    await upsertStore(env, 1, { name: 'Rivet & Hide', city: 'Manchester', country: 'GB' });

    const count = await db.prepare(`SELECT COUNT(*) as cnt FROM stores WHERE slug LIKE 'rivet-hide%'`).first<{ cnt: number }>();
    expect(count?.cnt).toBe(2);
  });

  it('city-less scrape does not guess between same-name stores in several cities', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Brand', 'brand', '[]')`).run();

    await upsertStore(env, 1, { name: 'Rivet & Hide', city: 'London', country: 'GB' });
    await upsertStore(env, 1, { name: 'Rivet & Hide', city: 'Manchester', country: 'GB' });
    await upsertStore(env, 1, { name: 'Rivet & Hide', country: 'GB' });

    const linked = await db.prepare(`SELECT s.slug FROM brand_stores bs JOIN stores s ON s.id = bs.store_id WHERE bs.brand_id = 1 ORDER BY s.slug`).all<{ slug: string }>();
    expect(linked.results.map((r) => r.slug)).toEqual(['rivet-hide', 'rivet-hide-london', 'rivet-hide-manchester']);
  });

  it('stores ISO country and region codes', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Brand', 'brand', '[]')`).run();

    await upsertStore(env, 1, { name: 'Shop A', city: 'Pittsburgh', state_region: 'Pennsylvania', country: 'United States' });
    await upsertStore(env, 1, { name: 'Shop B', city: 'Nagoya', state_region: 'Aichi', country: 'Japan' });
    await upsertStore(env, 1, { name: 'Shop C', city: 'Berlin', state_region: '', country: 'DE' });

    const rows = await db.prepare(`SELECT name, country, state_region FROM stores ORDER BY name`).all();
    expect(rows.results).toEqual([
      { name: 'Shop A', country: 'US', state_region: 'PA' },
      { name: 'Shop B', country: 'JP', state_region: '23' },
      { name: 'Shop C', country: 'DE', state_region: null },
    ]);
  });

  it('matches an existing store whose country was stored as a name', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Brand', 'brand', '[]')`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, state_region, country) VALUES (10, 'Dant', 'dant-indianapolis', 'Indianapolis', 'IN', 'United States')`).run();

    await upsertStore(env, 1, { name: 'Dant', state_region: 'IN', country: 'US' });

    const link = await db.prepare(`SELECT store_id FROM brand_stores WHERE brand_id = 1`).first<{ store_id: number }>();
    expect(link?.store_id).toBe(10);
  });
});

// ─── runAllScrapers ───────────────────────────────────────────

describe('runAllScrapers', () => {
  it('iterates only non-manual active brands', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags, active) VALUES (1, 'Manual Brand', 'manual', 'manual', null, '[]', 1)`).run();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags, active) VALUES (2, 'Auto Brand', 'auto', 'stockist_api', 'https://example.com', '[]', 1)`).run();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags, active) VALUES (3, 'Inactive', 'inactive', 'html_static', 'https://example.com', '[]', 0)`).run();

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('expected in test')));

    await runWithFakeTimers(env);

    const logs = await db.prepare(`SELECT brand_id FROM scrape_logs`).all<{ brand_id: number }>();
    const loggedIds = logs.results.map(r => r.brand_id);

    // Only brand 2 (stockist_api, active) should be attempted
    expect(loggedIds).toContain(2);
    expect(loggedIds).not.toContain(1); // manual skipped
    expect(loggedIds).not.toContain(3); // inactive skipped
  });

  it('skips brands with include_in_global = 0', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags, active, include_in_global) VALUES (1, 'Excluded Brand', 'excluded', 'stockist_api', 'https://example.com', '[]', 1, 0)`).run();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags, active, include_in_global) VALUES (2, 'Included Brand', 'included', 'stockist_api', 'https://example.com', '[]', 1, 1)`).run();

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('expected in test')));

    await runWithFakeTimers(env);

    const logs = await db.prepare(`SELECT brand_id FROM scrape_logs`).all<{ brand_id: number }>();
    const loggedIds = logs.results.map(r => r.brand_id);

    expect(loggedIds).toContain(2);
    expect(loggedIds).not.toContain(1); // include_in_global=0 excluded
  });
});

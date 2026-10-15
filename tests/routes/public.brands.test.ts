import { describe, it, expect, vi } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { makeContext, routeArgs } from '../mocks/context';

// Prevent Leaflet from crashing in Node.js
vi.mock('~/components/StoreMap', () => ({ default: () => null }));

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(__dirname, '../../migrations');

async function setup() {
  const db = makeD1(MIGRATIONS);
  const ctx = makeContext(db);

  await db.prepare(`INSERT INTO brands (id, name, slug, tags, active, scrape_strategy) VALUES (1, 'Alpha', 'alpha', '["footwear"]', 1, 'manual')`).run();
  await db.prepare(`INSERT INTO brands (id, name, slug, tags, active, scrape_strategy) VALUES (2, 'Beta', 'beta', '["denim"]', 1, 'manual')`).run();
  await db.prepare(`INSERT INTO brands (id, name, slug, tags, active, scrape_strategy) VALUES (3, 'Inactive', 'inactive', '[]', 0, 'manual')`).run();
  await db.prepare(`INSERT INTO stores (id, name, slug, city, state_region, country, active) VALUES (1, 'Shop One', 'shop-one', 'Portland', 'OR', 'US', 1)`).run();
  await db.prepare(`INSERT INTO brand_stores (brand_id, store_id, confirmed, source) VALUES (1, 1, 1, 'manual')`).run();

  return { db, ctx };
}

describe('brands index loader', () => {
  it('returns only active brands and allTags', async () => {
    const { ctx } = await setup();
    const { loader } = await import('~/routes/_public.brands._index');

    const req = new Request('http://localhost/brands');
    const res = await loader(routeArgs({ request: req, context: ctx, params: {} }));
    const data = res as any;

    expect(data.brands).toHaveLength(2);
    expect(data.brands.map((b: any) => b.slug)).not.toContain('inactive');
    expect(data.allTags).toContain('footwear');
    expect(data.allTags).toContain('denim');
  });

  it('counts each brand\'s active physical stores and countries', async () => {
    const { db, ctx } = await setup();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country, active) VALUES (2, 'Shop Two', 'shop-two', 'Tokyo', 'JP', 1)`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country, active) VALUES (3, 'Closed', 'closed', 'Paris', 'FR', 0)`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, country, is_online_only, active) VALUES (4, 'Webshop', 'webshop', 'US', 1, 1)`).run();
    for (const storeId of [2, 3, 4]) {
      await db.prepare(`INSERT INTO brand_stores (brand_id, store_id, confirmed, source) VALUES (1, ?, 1, 'manual')`).bind(storeId).run();
    }
    const { loader } = await import('~/routes/_public.brands._index');

    const req = new Request('http://localhost/brands');
    const data = await loader(routeArgs({ request: req, context: ctx, params: {} })) as any;

    const alpha = data.brands.find((b: any) => b.slug === 'alpha');
    const beta = data.brands.find((b: any) => b.slug === 'beta');
    expect(alpha.store_count).toBe(2);
    expect(alpha.country_count).toBe(2);
    expect(beta.store_count).toBe(0);
    expect(beta.country_count).toBe(0);
  });
});

describe('brand slug loader', () => {
  it('returns brand with stores', async () => {
    const { ctx } = await setup();
    const { loader } = await import('~/routes/_public.brands.$slug');

    const req = new Request('http://localhost/brands/alpha');
    const res = await loader(routeArgs({ request: req, context: ctx, params: { slug: 'alpha' } }));
    const data = res as any;

    expect(data.brand.slug).toBe('alpha');
    expect(data.brand.stores).toHaveLength(1);
    expect(data.brand.stores[0].slug).toBe('shop-one');
  });

  it('throws 404 for unknown slug', async () => {
    const { ctx } = await setup();
    const { loader } = await import('~/routes/_public.brands.$slug');

    const req = new Request('http://localhost/brands/nope');
    await expect(
      loader(routeArgs({ request: req, context: ctx, params: { slug: 'nope' } }))
    ).rejects.toBeInstanceOf(Response);
  });

  it('throws 404 for inactive brand', async () => {
    const { ctx } = await setup();
    const { loader } = await import('~/routes/_public.brands.$slug');

    const req = new Request('http://localhost/brands/inactive');
    let thrown: unknown;
    try {
      await loader(routeArgs({ request: req, context: ctx, params: { slug: 'inactive' } }));
    } catch (e) {
      thrown = e;
    }
    expect((thrown as Response).status).toBe(404);
  });
});

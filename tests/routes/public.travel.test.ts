import { describe, it, expect, vi } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { makeContext, routeArgs } from '../mocks/context';

vi.mock('~/components/StoreMap', () => ({ default: () => null }));

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(__dirname, '../../migrations');

async function setup() {
  const db = makeD1(MIGRATIONS);
  const ctx = makeContext(db);

  await db.prepare(`INSERT INTO stores (id, name, slug, city, state_region, country, active) VALUES (1, 'PDX Shop', 'pdx-shop', 'Portland', 'OR', 'US', 1)`).run();
  await db.prepare(`INSERT INTO stores (id, name, slug, city, state_region, country, active) VALUES (2, 'Seattle Shop', 'seattle-shop', 'Seattle', 'WA', 'US', 1)`).run();

  return { db, ctx };
}

describe('travel loader', () => {
  it('matches region names against stored ISO codes', async () => {
    const { db, ctx } = await setup();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, state_region, country, active) VALUES (3, 'Kichijoji Shop', 'kichijoji-shop', 'Musashino', '13', 'JP', 1)`).run();
    const { loader } = await import('~/routes/_public.travel');

    const req = new Request('http://localhost/travel?city=Tokyo');
    const data = await loader(routeArgs({ request: req, context: ctx, params: {} })) as any;

    expect(data.stores.map((s: any) => s.slug)).toEqual(['kichijoji-shop']);
    expect(data.stores[0].region_label).toBe('Tokyo');
  });

  it('returns empty stores and city="" when no ?city param', async () => {
    const { ctx } = await setup();
    const { loader } = await import('~/routes/_public.travel');

    const req = new Request('http://localhost/travel');
    const res = await loader(routeArgs({ request: req, context: ctx, params: {} }));
    const data = res as any;

    expect(data.stores).toEqual([]);
    expect(data.city).toBe('');
  });

  it('returns matched stores when ?city=Portland', async () => {
    const { ctx } = await setup();
    const { loader } = await import('~/routes/_public.travel');

    const req = new Request('http://localhost/travel?city=Portland');
    const res = await loader(routeArgs({ request: req, context: ctx, params: {} }));
    const data = res as any;

    expect(data.city).toBe('Portland');
    expect(data.stores).toHaveLength(1);
    expect(data.stores[0].slug).toBe('pdx-shop');
  });

  it('finds "City, ST" searches and reports the place searched around', async () => {
    const { ctx } = await setup();
    const { loader } = await import('~/routes/_public.travel');

    const req = new Request('http://localhost/travel?city=Portlnad%2C+OR');
    const data = await loader(routeArgs({ request: req, context: ctx, params: {} })) as any;

    expect(data.stores.map((s: any) => s.slug)).toEqual(['pdx-shop']);
    expect(data).toMatchObject({ city: 'Portlnad, OR', place: 'Portland, OR', corrected: true });
  });

  it('searches around ?near=lat,lng, nearest first', async () => {
    const { db, ctx } = await setup();
    await db.prepare(`UPDATE stores SET lat = 45.5152, lng = -122.6784 WHERE id = 1`).run();
    await db.prepare(`UPDATE stores SET lat = 47.6062, lng = -122.3321 WHERE id = 2`).run();
    const { loader } = await import('~/routes/_public.travel');

    const req = new Request('http://localhost/travel?near=45.52,-122.68');
    const data = await loader(routeArgs({ request: req, context: ctx, params: {} })) as any;

    expect(data).toMatchObject({ near: true, city: '', radiusKm: 100 });
    expect(data.stores.map((s: any) => s.slug)).toEqual(['pdx-shop']);
  });

  it('ignores a ?near that is not a position', async () => {
    const { ctx } = await setup();
    const { loader } = await import('~/routes/_public.travel');

    const req = new Request('http://localhost/travel?near=somewhere');
    const data = await loader(routeArgs({ request: req, context: ctx, params: {} })) as any;

    expect(data).toMatchObject({ near: false, city: '', stores: [] });
  });

  it('returns empty array when city does not match', async () => {
    const { ctx } = await setup();
    const { loader } = await import('~/routes/_public.travel');

    const req = new Request('http://localhost/travel?city=Tokyo');
    const res = await loader(routeArgs({ request: req, context: ctx, params: {} }));
    const data = res as any;

    expect(data.city).toBe('Tokyo');
    expect(data.stores).toHaveLength(0);
  });
});

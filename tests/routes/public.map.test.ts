import { describe, it, expect, vi } from 'vitest';
import { makeD1 } from '../mocks/d1';
import { makeContext, routeArgs } from '../mocks/context';
import { loader } from '~/routes/_public.map';

vi.mock('~/components/MapExplorer', () => ({ default: () => null }));

async function load(db: D1Database) {
  return loader(routeArgs({ request: new Request('http://localhost/map'), context: makeContext(db), params: {} })) as Promise<any>;
}

describe('map loader', () => {
  it('returns geolocated active stores with their active brands', async () => {
    const db = makeD1();
    await db.prepare(`INSERT INTO brands (id, name, slug, active) VALUES (1, 'Zeta', 'zeta', 1), (2, 'Alpha', 'alpha', 1), (3, 'Gone', 'gone', 0)`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, lat, lng, active) VALUES (1, 'Mapped', 'mapped', 45.5, -122.6, 1)`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, lat, lng, active) VALUES (2, 'No Coords', 'no-coords', NULL, NULL, 1)`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, lat, lng, active) VALUES (3, 'Closed', 'closed', 40.7, -74.0, 0)`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, lat, lng, active) VALUES (4, 'Unlinked', 'unlinked', 47.6, -122.3, 1)`).run();
    await db.prepare(`INSERT INTO brand_stores (brand_id, store_id) VALUES (1, 1), (2, 1), (3, 1)`).run();

    const data = await load(db);

    expect(data.stores.map((s: any) => s.slug).sort()).toEqual(['mapped', 'unlinked']);
    const mapped = data.stores.find((s: any) => s.slug === 'mapped');
    expect(mapped.brands.map((b: any) => b.slug)).toEqual(['alpha', 'zeta']); // inactive brand dropped, sorted by name
    expect(data.stores.find((s: any) => s.slug === 'unlinked').brands).toEqual([]);
    expect(data.brands.map((b: any) => b.slug).sort()).toEqual(['alpha', 'zeta']);
  });

  it('returns empty lists when there is nothing to map', async () => {
    expect(await load(makeD1())).toEqual({ stores: [], brands: [] });
  });
});

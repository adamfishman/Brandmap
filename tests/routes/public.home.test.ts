import { describe, it, expect } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { makeContext, routeArgs } from '../mocks/context';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(__dirname, '../../migrations');

describe('home loader', () => {
  it('counts active brands, physical stores and countries, and ranks tags', async () => {
    const db = makeD1(MIGRATIONS);
    const ctx = makeContext(db);
    await db.prepare(`INSERT INTO brands (name, slug, tags, active) VALUES ('A', 'a', '["denim","footwear"]', 1)`).run();
    await db.prepare(`INSERT INTO brands (name, slug, tags, active) VALUES ('B', 'b', '["denim"]', 1)`).run();
    await db.prepare(`INSERT INTO brands (name, slug, tags, active) VALUES ('Off', 'off', '["hidden"]', 0)`).run();
    await db.prepare(`INSERT INTO stores (name, slug, country, active, is_online_only) VALUES ('S1', 's1', 'US', 1, 0)`).run();
    await db.prepare(`INSERT INTO stores (name, slug, country, active, is_online_only) VALUES ('S2', 's2', 'JP', 1, 0)`).run();
    await db.prepare(`INSERT INTO stores (name, slug, country, active, is_online_only) VALUES ('S3', 's3', 'US', 1, 0)`).run();
    await db.prepare(`INSERT INTO stores (name, slug, country, active, is_online_only) VALUES ('Web', 'web', 'FR', 1, 1)`).run();
    await db.prepare(`INSERT INTO stores (name, slug, country, active, is_online_only) VALUES ('Gone', 'gone', 'DE', 0, 0)`).run();

    const { loader } = await import('~/routes/_public._index');
    const data = await loader(routeArgs({ request: new Request('http://localhost/'), context: ctx, params: {} })) as any;

    expect(data.brandCount).toBe(2);
    expect(data.storeCount).toBe(3);
    expect(data.countryCount).toBe(2);
    expect(data.topTags).toEqual([{ tag: 'denim', count: 2 }, { tag: 'footwear', count: 1 }]);
  });

  it('lists cities with the most physical stores, one pin each, most first', async () => {
    const db = makeD1(MIGRATIONS);
    const ctx = makeContext(db);
    const add = (slug: string, city: string | null, country: string, lat: number | null, lng: number | null, extra = '1, 0') =>
      db.prepare(`INSERT INTO stores (name, slug, city, country, lat, lng, active, is_online_only) VALUES (?, ?, ?, ?, ?, ?, ${extra})`)
        .bind(slug, slug, city, country, lat, lng).run();
    await add('t1', 'Tokyo', 'JP', 35.6, 139.6);
    await add('t2', ' tokyo ', 'JP', 35.8, 139.8);
    await add('t3', 'Tokyo', 'JP', null, null); // counted, no pin of its own
    await add('p1', 'Portland', 'US', 45.5, -122.6);
    await add('p2', 'Portland', 'US', 45.5, -122.7);
    await add('m1', 'Portland', 'US', 43.6, -70.2, '0, 0'); // inactive
    await add('w1', 'Portland', 'US', 45.5, -122.6, '1, 1'); // online only
    await add('n1', 'Nowhere', 'FR', null, null); // no coordinates at all: no pin
    await add('b1', '', 'JP', 34.0, 135.0); // no city name

    const { loader } = await import('~/routes/_public._index');
    const data = await loader(routeArgs({ request: new Request('http://localhost/'), context: ctx, params: {} })) as any;

    expect(data.cities).toEqual([
      { city: 'Tokyo', country: 'JP', countryName: 'Japan', lat: 35.7, lng: 139.7, count: 3 },
      { city: 'Portland', country: 'US', countryName: 'United States', lat: 45.5, lng: -122.65, count: 2 },
    ]);
  });

  it('serves a saved snapshot on the next visit instead of reading the tables again', async () => {
    const db = makeD1(MIGRATIONS);
    const ctx = makeContext(db);
    await db.prepare(`INSERT INTO stores (name, slug, city, country, lat, lng, active, is_online_only) VALUES ('S', 's', 'Oslo', 'NO', 59.9, 10.7, 1, 0)`).run();
    const { loader } = await import('~/routes/_public._index');
    const first = await loader(routeArgs({ request: new Request('http://localhost/'), context: ctx, params: {} })) as any;
    expect(first.storeCount).toBe(1);

    // A new store doesn't bump the brands version, so the snapshot stands until it ages out
    await db.prepare(`INSERT INTO stores (name, slug, city, country, lat, lng, active, is_online_only) VALUES ('S2', 's2', 'Oslo', 'NO', 59.9, 10.7, 1, 0)`).run();
    const second = await loader(routeArgs({ request: new Request('http://localhost/'), context: ctx, params: {} })) as any;
    expect(second.storeCount).toBe(1);

    // A new live brand bumps it, so the next visit rebuilds
    await db.prepare(`INSERT INTO brands (name, slug, tags, active) VALUES ('A', 'a', '[]', 1)`).run();
    const third = await loader(routeArgs({ request: new Request('http://localhost/'), context: ctx, params: {} })) as any;
    expect(third.storeCount).toBe(2);
    expect(third.brandCount).toBe(1);
  });

  it('handles an empty database', async () => {
    const ctx = makeContext(makeD1(MIGRATIONS));
    const { loader } = await import('~/routes/_public._index');
    const data = await loader(routeArgs({ request: new Request('http://localhost/'), context: ctx, params: {} })) as any;
    expect(data).toEqual({ brandCount: 0, storeCount: 0, countryCount: 0, topTags: [], cities: [] });
  });
});

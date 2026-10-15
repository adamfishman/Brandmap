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

  it('handles an empty database', async () => {
    const ctx = makeContext(makeD1(MIGRATIONS));
    const { loader } = await import('~/routes/_public._index');
    const data = await loader(routeArgs({ request: new Request('http://localhost/'), context: ctx, params: {} })) as any;
    expect(data).toEqual({ brandCount: 0, storeCount: 0, countryCount: 0, topTags: [] });
  });
});

import { describe, it, expect, vi } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { makeContext } from '../mocks/context';

vi.mock('~/components/StoreMap', () => ({ default: () => null }));

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA = path.resolve(__dirname, '../../schema.sql');

async function setup() {
  const db = makeD1(SCHEMA);
  const ctx = makeContext(db);

  await db.prepare(`INSERT INTO stores (id, name, slug, city, state_region, country, active) VALUES (1, 'PDX Shop', 'pdx-shop', 'Portland', 'OR', 'US', 1)`).run();
  await db.prepare(`INSERT INTO stores (id, name, slug, city, state_region, country, active) VALUES (2, 'Seattle Shop', 'seattle-shop', 'Seattle', 'WA', 'US', 1)`).run();

  return { db, ctx };
}

describe('travel loader', () => {
  it('returns empty stores and city="" when no ?city param', async () => {
    const { ctx } = await setup();
    const { loader } = await import('~/routes/_public.travel');

    const req = new Request('http://localhost/travel');
    const res = await loader({ request: req, context: ctx, params: {} });
    const data = await (res as Response).json() as any;

    expect(data.stores).toEqual([]);
    expect(data.city).toBe('');
  });

  it('returns matched stores when ?city=Portland', async () => {
    const { ctx } = await setup();
    const { loader } = await import('~/routes/_public.travel');

    const req = new Request('http://localhost/travel?city=Portland');
    const res = await loader({ request: req, context: ctx, params: {} });
    const data = await (res as Response).json() as any;

    expect(data.city).toBe('Portland');
    expect(data.stores).toHaveLength(1);
    expect(data.stores[0].slug).toBe('pdx-shop');
  });

  it('returns empty array when city does not match', async () => {
    const { ctx } = await setup();
    const { loader } = await import('~/routes/_public.travel');

    const req = new Request('http://localhost/travel?city=Tokyo');
    const res = await loader({ request: req, context: ctx, params: {} });
    const data = await (res as Response).json() as any;

    expect(data.city).toBe('Tokyo');
    expect(data.stores).toHaveLength(0);
  });
});

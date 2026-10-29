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

const args = (request: Request, context: any) => routeArgs({ request, context, params: {} });

// ── Public layout: shows the admin bar only to a signed-in admin ──────────────
describe('public layout', () => {
  async function isAdminFor(headers: HeadersInit, env = 'production', extra: Record<string, string> = ACCESS_ENV) {
    const { loader } = await import('~/routes/_public');
    const context = makeContext(makeD1(MIGRATIONS), env, extra);
    return ((await loader(args(new Request('https://brandmap.example/', { headers }), context))) as any).isAdmin;
  }

  it('is false for an anonymous visitor', async () => {
    expect(await isAdminFor({})).toBe(false);
  });

  it('is true with a valid Access header, or the CF_Authorization cookie Access sets on the site', async () => {
    const token = await signAccessJwt();
    expect(await isAdminFor({ 'CF-Access-Jwt-Assertion': token })).toBe(true);
    expect(await isAdminFor({ Cookie: `theme=dark; CF_Authorization=${token}; other=1` })).toBe(true);
  });

  it('is false for a forged or empty cookie', async () => {
    const forged = await signAccessJwt({ aud: ['another-app'] });
    expect(await isAdminFor({ Cookie: `CF_Authorization=${forged}` })).toBe(false);
    expect(await isAdminFor({ Cookie: 'CF_Authorization=' })).toBe(false);
  });

  it('is false when Access is not configured, even with a token', async () => {
    const token = await signAccessJwt();
    expect(await isAdminFor({ 'CF-Access-Jwt-Assertion': token }, 'production', {})).toBe(false);
  });

  it('is true in development', async () => {
    expect(await isAdminFor({}, 'development', {})).toBe(true);
  });
});

// ── /map ─────────────────────────────────────────────────────────────────────
describe('map', () => {
  it('returns mappable active stores with their active brands, plus the brand list', async () => {
    const db = makeD1(MIGRATIONS);
    const run = (sql: string) => db.prepare(sql).run();
    await run(`INSERT INTO brands (name, slug, active) VALUES ('Alden', 'alden', 1), ('Hidden', 'hidden', 0)`);
    await run(`INSERT INTO stores (name, slug, country, lat, lng, active) VALUES
      ('Leffot', 'leffot', 'US', 40.7, -74.0, 1),
      ('No Coords', 'no-coords', 'US', NULL, NULL, 1),
      ('Closed', 'closed', 'US', 45.5, -122.6, 0)`);
    await run(`INSERT INTO brand_stores (brand_id, store_id) SELECT b.id, s.id FROM brands b, stores s`);

    const { loader } = await import('~/routes/_public.map');
    const data: any = await loader(args(new Request('https://brandmap.example/map'), makeContext(db)));
    expect(data.stores.map((s: any) => [s.name, s.brands.map((b: any) => b.name)])).toEqual([['Leffot', ['Alden']]]);
    expect(data.brands.map((b: any) => b.name)).toEqual(['Alden']);
  });

  it('is empty, not an error, before any stores exist', async () => {
    const { loader } = await import('~/routes/_public.map');
    const data: any = await loader(args(new Request('https://brandmap.example/map'), makeContext(makeD1(MIGRATIONS))));
    expect(data).toEqual({ stores: [], brands: [] });
  });
});

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { makeContext, routeArgs } from '../mocks/context';
import { ACCESS_ENV, signAccessJwt, stubAccessCerts } from '../mocks/access';

const MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../migrations');

beforeEach(() => stubAccessCerts());
afterEach(() => vi.unstubAllGlobals());

describe('admin map loader', () => {
  it('needs an admin sign-in', async () => {
    const ctx = makeContext(makeD1(MIGRATIONS), 'test', ACCESS_ENV);
    const { loader } = await import('~/routes/_admin.admin.map');
    const load = (headers: HeadersInit) => loader(routeArgs({
      request: new Request('http://localhost/admin/map', { headers }), context: ctx, params: {},
    }));

    await expect(load({})).rejects.toBeInstanceOf(Response);
    expect(await load({ 'CF-Access-Jwt-Assertion': await signAccessJwt() })).toEqual({ stores: [], brands: [] });
  });
});

describe('admin map action', () => {
  async function post(fields: Record<string, string>, signedIn = true) {
    const db = makeD1(MIGRATIONS);
    await db.batch([
      db.prepare(`INSERT INTO brands (id, name, slug) VALUES (1, 'B', 'b')`),
      db.prepare(`INSERT INTO stores (id, name, slug, country) VALUES (1, 'S', 's', 'US')`),
      db.prepare(`INSERT INTO brand_stores (brand_id, store_id, confirmed) VALUES (1, 1, 0)`),
    ]);
    const { action } = await import('~/routes/_admin.admin.map');
    const request = new Request('http://localhost/admin/map', {
      method: 'POST', body: new URLSearchParams(fields),
      headers: signedIn ? { 'CF-Access-Jwt-Assertion': await signAccessJwt() } : {},
    });
    const result = action(routeArgs({ request, context: makeContext(db, 'test', ACCESS_ENV), params: {} }));
    const settled = await result.then((data) => ({ data }), (error) => ({ error: error as Response }));
    const link = await db.prepare(`SELECT confirmed FROM brand_stores`).first<number>('confirmed');
    return { ...settled, link } as { data?: unknown; error?: Response; link: number | null };
  }

  it('confirms or removes the posted links', async () => {
    expect(await post({ decision: 'confirmed', links: '[[1,1]]' })).toEqual({ data: { links: [[1, 1]] }, link: 1 });
    expect((await post({ decision: 'removed', links: '[[1,1]]' })).link).toBeNull();
  });

  it('changes nothing without a sign-in or with a malformed post', async () => {
    const out = await post({ decision: 'removed', links: '[[1,1]]' }, false);
    expect([out.error?.status, out.link]).toEqual([401, 0]);
    for (const fields of [{ decision: 'nope', links: '[[1,1]]' }, { decision: 'removed', links: '[[1]]' }, { decision: 'removed', links: '{' }]) {
      const bad = await post(fields);
      expect([bad.error?.status, bad.link]).toEqual([400, 0]);
    }
  });
});

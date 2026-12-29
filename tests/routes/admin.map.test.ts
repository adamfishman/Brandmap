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

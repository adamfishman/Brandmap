import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ACCESS_ENV, signAccessJwt, stubAccessCerts } from '../mocks/access';
import worker from '../../worker/index';
import { runAllScrapers } from '../../worker/scraper';

// Stand in for React Router's request handler (the server build is aliased to a stub in vitest.config.ts).
const handler = vi.hoisted(() => vi.fn(async () => new Response('app')));
vi.mock('react-router', () => ({ createRequestHandler: () => handler }));
vi.mock('../../worker/scraper', () => ({ runAllScrapers: vi.fn(async () => {}) }));

const env = { DB: {}, ENVIRONMENT: 'production', ...ACCESS_ENV } as any;
const ctx = () => ({ waitUntil: vi.fn(), passThroughOnException: vi.fn() }) as any;

beforeEach(() => {
  stubAccessCerts();
  handler.mockClear();
});
afterEach(() => vi.unstubAllGlobals());

describe('worker fetch', () => {
  it('passes public requests straight to the app with the load context', async () => {
    const c = ctx();
    const req = new Request('http://localhost/brands');
    const res = await worker.fetch(req, env, c);
    expect(await res.text()).toBe('app');
    expect(handler).toHaveBeenCalledWith(req, { cloudflare: { env, ctx: c } });
  });

  it.each([
    '/admin',
    '/admin/brands',
    '/ADMIN/brands',
    '/%61dmin/brands',
    '/admin.data',
    '/admin%E0%A4%A', // malformed percent-encoding fails closed
  ])('blocks %s without an Access JWT', async (path) => {
    const res = await worker.fetch(new Request(`http://localhost${path}`), env, ctx());
    expect(res.status).toBe(401);
    expect(handler).not.toHaveBeenCalled();
  });

  it('lets an authenticated admin request through', async () => {
    const req = new Request('http://localhost/admin/brands', { headers: { 'CF-Access-Jwt-Assertion': await signAccessJwt() } });
    const res = await worker.fetch(req, env, ctx());
    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledOnce();
  });

  it('does not treat lookalike paths as admin', async () => {
    const res = await worker.fetch(new Request('http://localhost/administrators'), env, ctx());
    expect(res.status).toBe(200);
  });

  it('returns 503 when Access is not configured', async () => {
    const res = await worker.fetch(new Request('http://localhost/admin'), { ENVIRONMENT: 'production' } as any, ctx());
    expect(res.status).toBe(503);
  });

  it('rethrows non-Response errors from the auth check', async () => {
    const badEnv = { ...env };
    Object.defineProperty(badEnv, 'ENVIRONMENT', { get: () => { throw new Error('boom'); } });
    await expect(worker.fetch(new Request('http://localhost/admin'), badEnv, ctx())).rejects.toThrow('boom');
  });
});

describe('worker scheduled', () => {
  it('runs all scrapers in the background', async () => {
    const c = ctx();
    await worker.scheduled({} as any, env, c);
    expect(runAllScrapers).toHaveBeenCalledWith(env);
    expect(c.waitUntil).toHaveBeenCalledOnce();
  });
});

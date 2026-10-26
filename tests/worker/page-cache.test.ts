import { describe, it, expect, vi } from 'vitest';
import { withPageCache, PAGE_CACHE_SECONDS } from '../../worker/page-cache';

// Minimal stand-in for caches.default, keyed by URL
function fakeCache() {
  const store = new Map<string, Response>();
  return {
    store,
    cache: {
      match: vi.fn(async (req: Request) => store.get(req.url)?.clone()),
      put: vi.fn(async (req: Request, res: Response) => { store.set(req.url, res); }),
    } as unknown as Cache,
  };
}

async function run(request: Request, cache: Cache, render: () => Promise<Response>) {
  const pending: Promise<unknown>[] = [];
  const res = await withPageCache(request, { waitUntil: (p) => pending.push(p) }, cache, render);
  await Promise.all(pending);
  return res;
}

const page = (body = 'page', init?: ResponseInit) => async () => new Response(body, init);

describe('withPageCache', () => {
  it('serves a repeat visit from the cache without rendering', async () => {
    const { cache } = fakeCache();
    const render = vi.fn(page('brands'));
    const first = await run(new Request('https://brandmap.test/brands'), cache, render);
    expect(first.headers.get('Cache-Control')).toBe(`public, max-age=0, s-maxage=${PAGE_CACHE_SECONDS}`);
    expect(await first.text()).toBe('brands');

    const second = await run(new Request('https://brandmap.test/brands'), cache, render);
    expect(await second.text()).toBe('brands');
    expect(render).toHaveBeenCalledTimes(1);
  });

  it('never caches or serves cached pages for signed-in admins', async () => {
    const { cache, store } = fakeCache();
    await run(new Request('https://brandmap.test/'), cache, page('public'));

    const render = vi.fn(page('with admin bar'));
    const byCookie = new Request('https://brandmap.test/', { headers: { Cookie: 'theme=dark; CF_Authorization=abc' } });
    const byHeader = new Request('https://brandmap.test/', { headers: { 'CF-Access-Jwt-Assertion': 'abc' } });
    expect(await (await run(byCookie, cache, render)).text()).toBe('with admin bar');
    expect(await (await run(byHeader, cache, render)).text()).toBe('with admin bar');
    expect(render).toHaveBeenCalledTimes(2);
    expect(await store.get('https://brandmap.test/')!.text()).toBe('public');
  });

  it('skips non-GET requests, errors, redirects and cookie-setting responses', async () => {
    const { cache, store } = fakeCache();
    await run(new Request('https://brandmap.test/a', { method: 'POST' }), cache, page());
    await run(new Request('https://brandmap.test/b'), cache, page('missing', { status: 404 }));
    await run(new Request('https://brandmap.test/c'), cache, page('', { status: 302, headers: { Location: '/' } }));
    await run(new Request('https://brandmap.test/d'), cache, page('x', { headers: { 'Set-Cookie': 'a=1' } }));
    await run(new Request('https://brandmap.test/e'), cache, page('x', { headers: { 'Cache-Control': 'no-store' } }));
    expect(store.size).toBe(0);
  });

  it('keeps query strings apart', async () => {
    const { cache } = fakeCache();
    await run(new Request('https://brandmap.test/travel?city=Tokyo'), cache, page('tokyo'));
    const res = await run(new Request('https://brandmap.test/travel?city=Paris'), cache, page('paris'));
    expect(await res.text()).toBe('paris');
  });
});

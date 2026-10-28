import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { ACCESS_ENV, signAccessJwt, stubAccessCerts } from '../mocks/access';

// worker/index.ts: the /admin gate in front of React Router, the page cache for
// public pages, and the cron and queue entry points.

// Stands in for the React Router server build, which only exists after `react-router build`.
const render = vi.hoisted(() => vi.fn(async (_req: Request, _ctx: unknown) => new Response('page', { status: 200 })));
vi.mock('react-router', async (orig) => ({
  ...(await orig<typeof import('react-router')>()),
  createRequestHandler: () => render,
}));

const maintenance = vi.hoisted(() => ({ runDailyMaintenance: vi.fn(async () => {}) }));
vi.mock('../../worker/maintenance', async (orig) => ({
  ...(await orig<typeof import('../../worker/maintenance')>()),
  runDailyMaintenance: maintenance.runDailyMaintenance,
}));
const scrapes = vi.hoisted(() => ({
  queueBrandScrapes: vi.fn(async () => ({ queued: 0, alreadyQueued: 0 })),
  handleScrapeBatch: vi.fn(async () => {}),
}));
vi.mock('../../worker/scrape-queue', async (orig) => ({
  ...(await orig<typeof import('../../worker/scrape-queue')>()),
  ...scrapes,
}));
const scraper = vi.hoisted(() => ({ getScrapableBrands: vi.fn(async () => [{ id: 1 }, { id: 2 }]) }));
vi.mock('../../worker/scraper', async (orig) => ({
  ...(await orig<typeof import('../../worker/scraper')>()),
  ...scraper,
}));

import worker from '../../worker/index';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const cache = { match: vi.fn(async () => undefined as Response | undefined), put: vi.fn(async () => {}) };

beforeEach(() => {
  stubAccessCerts();
  vi.stubGlobal('caches', { default: cache });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const env = (extra: Record<string, unknown> = {}) => ({ ENVIRONMENT: 'production', ...ACCESS_ENV, ...extra }) as any;
function ctx() {
  const waits: Promise<unknown>[] = [];
  return { waitUntil: (p: Promise<unknown>) => { waits.push(p); }, passThroughOnException() {}, settle: () => Promise.all(waits) };
}

async function fetchAs(url: string, headers: HeadersInit = {}, e = env()) {
  return worker.fetch(new Request(url, { headers }), e, ctx() as any);
}

describe('the /admin gate', () => {
  // React Router matches routes case-insensitively and percent-decoded, and serves
  // loader data at <path>.data, so all of these reach admin code.
  it.each([
    '/admin', '/admin/', '/admin/brands/1', '/ADMIN/brands', '/Admin', '/%61dmin/brands', '/%2561dmin',
    '/admin.data', '/admin/brands.data', '/admin/stores/3.data?_routes=routes/_admin.admin.stores.$id',
    '/%E0%A4%A', // malformed escape: treated as admin rather than skipping the check
  ])('rejects %s without an Access token, before React Router runs', async (p) => {
    const res = await fetchAs(`https://brandmap.example${p}`);
    if (p === '/%2561dmin') {
      // Decodes once to "/%61dmin", which is not an admin path; React Router decodes once too.
      expect(render).toHaveBeenCalled();
      return;
    }
    expect(res.status).toBe(401);
    expect(render).not.toHaveBeenCalled();
  });

  it('lets an Access-authenticated request through, uncached', async () => {
    const res = await fetchAs('https://brandmap.example/admin/brands', { 'CF-Access-Jwt-Assertion': await signAccessJwt() });
    expect(res.status).toBe(200);
    expect(render).toHaveBeenCalledTimes(1);
    expect(cache.match).not.toHaveBeenCalled();
  });

  it('gives each request a context carrying env and ctx', async () => {
    const e = env();
    await fetchAs('https://brandmap.example/admin', { 'CF-Access-Jwt-Assertion': await signAccessJwt() }, e);
    const { cloudflareContext } = await import('~/load-context');
    const context = render.mock.calls[0][1] as any;
    expect(context.get(cloudflareContext).env).toBe(e);
  });

  it('fails closed with 503 when Access is not configured', async () => {
    const res = await fetchAs('https://brandmap.example/admin', { 'CF-Access-Jwt-Assertion': await signAccessJwt() }, env({ CF_ACCESS_AUD: '' }));
    expect(res.status).toBe(503);
    expect(render).not.toHaveBeenCalled();
  });

  it('does not gate paths that only start with "admin"', async () => {
    await fetchAs('https://brandmap.example/administrators-guide');
    expect(render).toHaveBeenCalledTimes(1);
  });

  it('skips the gate and the cache in development', async () => {
    const res = await fetchAs('https://brandmap.example/admin', {}, env({ ENVIRONMENT: 'development' }));
    expect(res.status).toBe(200);
    await fetchAs('https://brandmap.example/brands', {}, env({ ENVIRONMENT: 'development' }));
    expect(render).toHaveBeenCalledTimes(2);
    expect(cache.match).not.toHaveBeenCalled();
  });

  it('fails closed when Access keys rotate and the certs endpoint is unreachable', async () => {
    // An unknown kid forces a refetch of Access's signing keys; if that fails, deny.
    const rotated = await signAccessJwt({}, { kid: 'rotated-key' });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('certs endpoint down'); }));
    const res = await fetchAs('https://brandmap.example/admin', { 'CF-Access-Jwt-Assertion': rotated });
    expect(res.status).toBe(401);
    expect(render).not.toHaveBeenCalled();
  });
});

describe('public pages', () => {
  it('render through the page cache and are stored on a miss', async () => {
    const c = ctx();
    const res = await worker.fetch(new Request('https://brandmap.example/brands'), env(), c as any);
    await c.settle();
    expect(await res.text()).toBe('page');
    expect(cache.match).toHaveBeenCalledTimes(1);
    expect(cache.put).toHaveBeenCalledTimes(1);
  });

  it('are served from the cache on a hit without rendering', async () => {
    cache.match.mockResolvedValueOnce(new Response('cached'));
    const res = await fetchAs('https://brandmap.example/brands');
    expect(await res.text()).toBe('cached');
    expect(render).not.toHaveBeenCalled();
  });
});

describe('cron triggers', () => {
  const crons = (readFileSync(path.resolve(__dirname, '../../wrangler.toml'), 'utf8')
    .match(/^crons\s*=\s*\[(.*)\]/m)?.[1] ?? '')
    .split(',').map((s) => s.trim().replace(/^"|"$/g, '')).filter(Boolean);

  it('wrangler.toml declares the daily maintenance cron the worker listens for', () => {
    // worker/index.ts compares controller.cron against this exact string; a typo in either
    // place would silently run the weekly scrape every day instead.
    expect(crons).toContain('0 4 * * *');
    expect(crons).toHaveLength(2);
  });

  it('the daily cron runs maintenance', async () => {
    const c = ctx();
    await worker.scheduled({ cron: '0 4 * * *' } as any, env(), c as any);
    await c.settle();
    expect(maintenance.runDailyMaintenance).toHaveBeenCalledTimes(1);
    expect(scrapes.queueBrandScrapes).not.toHaveBeenCalled();
  });

  it('the weekly cron queues every scrapable brand', async () => {
    const weekly = crons.find((c) => c !== '0 4 * * *')!;
    const c = ctx();
    const e = env();
    await worker.scheduled({ cron: weekly } as any, e, c as any);
    await c.settle();
    expect(scrapes.queueBrandScrapes).toHaveBeenCalledWith(e, [{ id: 1 }, { id: 2 }]);
    expect(maintenance.runDailyMaintenance).not.toHaveBeenCalled();
  });
});

describe('queue consumer', () => {
  it('hands the batch to the scrape handler', async () => {
    const batch = { messages: [], queue: 'brandmap-scrapes' } as any;
    const e = env();
    await worker.queue(batch, e);
    expect(scrapes.handleScrapeBatch).toHaveBeenCalledWith(batch, e);
  });
});

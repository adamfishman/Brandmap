import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { makeContext, routeArgs } from '../mocks/context';
import { ACCESS_ENV, signAccessJwt, stubAccessCerts } from '../mocks/access';

vi.mock('../../worker/brand-enrich', async (orig) => ({
  ...(await orig<typeof import('../../worker/brand-enrich')>()),
  enrichBrand: vi.fn(),
}));
vi.mock('../../worker/maintenance', async (orig) => ({
  ...(await orig<typeof import('../../worker/maintenance')>()),
  runMaintenanceBatch: vi.fn(async () => ({ done: 0, remaining: 0, items: [] })),
}));
import { enrichBrand } from '../../worker/brand-enrich';
import { runMaintenanceBatch } from '../../worker/maintenance';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(__dirname, '../../migrations');

beforeEach(() => stubAccessCerts());
afterEach(() => { vi.unstubAllGlobals(); vi.mocked(enrichBrand).mockReset(); vi.mocked(runMaintenanceBatch).mockClear(); });

async function setup() {
  const db = makeD1(MIGRATIONS);
  const context = makeContext(db, 'test', { ...ACCESS_ENV });
  const run = (sql: string, ...a: unknown[]) => db.prepare(sql).bind(...a).run();
  const row = <T = any>(sql: string, ...a: unknown[]) => db.prepare(sql).bind(...a).first<T>();
  return { db, context, run, row };
}

async function req(url: string, form?: Record<string, string>) {
  const headers = { 'CF-Access-Jwt-Assertion': await signAccessJwt() };
  if (!form) return new Request(url, { headers });
  const body = new FormData();
  for (const [k, v] of Object.entries(form)) body.set(k, v);
  return new Request(url, { method: 'POST', headers, body });
}

const args = (request: Request, context: any, params: Record<string, string> = {}) =>
  routeArgs({ request, context, params });

async function thrownStatus(p: Promise<unknown>): Promise<number> {
  try { await p; } catch (e) { if (e instanceof Response) return e.status; throw e; }
  throw new Error('expected a thrown Response');
}

// ── /admin/review ────────────────────────────────────────────────────────────
describe('review queue', () => {
  async function seed() {
    const s = await setup();
    await s.run(`INSERT INTO brands (name, slug, active, review_status, review_note) VALUES ('Fake Co', 'fake-co', 0, 'rejected', 'not a brand')`);
    await s.run(`INSERT INTO brands (name, slug, active, review_status) VALUES ('Found', 'found', 0, 'pending')`);
    await s.run(`INSERT INTO brands (name, slug, active, review_status) VALUES ('Found Too', 'found-too', 0, 'pending')`);
    await s.run(`INSERT INTO stores (name, slug, country, suggested_website_url) VALUES ('Leffot', 'leffot', 'US', 'https://leffot.example')`);
    await s.run(`INSERT INTO stores (name, slug, country, active, suggested_website_url) VALUES ('Gone', 'gone', 'US', 0, 'https://gone.example')`);
    await s.run(`INSERT INTO brand_stores (brand_id, store_id) SELECT b.id, s.id FROM brands b, stores s WHERE b.slug = 'found' AND s.slug = 'leffot'`);
    const id = async (table: string, slug: string) => (await s.row<{ id: number }>(`SELECT id FROM ${table} WHERE slug = ?`, slug))!.id;
    return { ...s, fake: await id('brands', 'fake-co'), found: await id('brands', 'found'), leffot: await id('stores', 'leffot') };
  }
  const post = async (context: any, form: Record<string, string>) => {
    const { action } = await import('~/routes/_admin.admin.review');
    return action(args(await req('http://x/admin/review', form), context));
  };

  it('lists rejected brands, website suggestions for active stores, and discovered brands', async () => {
    const { context } = await seed();
    const { loader } = await import('~/routes/_admin.admin.review');
    const data: any = await loader(args(await req('http://x/admin/review'), context));
    expect(data.rejected.map((b: any) => [b.name, b.review_note])).toEqual([['Fake Co', 'not a brand']]);
    expect(data.websites.map((s: any) => s.name)).toEqual(['Leffot']);
    // Most-stocked first
    expect(data.discovered.map((b: any) => [b.name, b.store_count, b.store_names])).toEqual([
      ['Found', 1, 'Leffot'], ['Found Too', 0, null],
    ]);
    expect(data.discoveredCount).toBe(2);
  });

  it('publishes a rejected brand, and only a rejected one', async () => {
    const { context, fake, found, row } = await seed();
    expect(await post(context, { _action: 'publish_brand', id: String(fake) })).toEqual({ ok: true });
    expect(await row(`SELECT active, include_in_global, review_status FROM brands WHERE id = ?`, fake))
      .toEqual({ active: 1, include_in_global: 1, review_status: null });

    await post(context, { _action: 'publish_brand', id: String(found) });
    expect(await row(`SELECT active, review_status FROM brands WHERE id = ?`, found))
      .toEqual({ active: 0, review_status: 'pending' });
  });

  it('accepts and dismisses website suggestions', async () => {
    const { context, leffot, row, run } = await seed();
    await post(context, { _action: 'accept_website', id: String(leffot) });
    expect(await row(`SELECT website_url, suggested_website_url FROM stores WHERE id = ?`, leffot))
      .toEqual({ website_url: 'https://leffot.example', suggested_website_url: null });
    await run(`UPDATE stores SET suggested_website_url = 'https://other.example' WHERE id = ?`, leffot);
    await post(context, { _action: 'dismiss_website', id: String(leffot) });
    expect(await row(`SELECT website_url, suggested_website_url FROM stores WHERE id = ?`, leffot))
      .toEqual({ website_url: 'https://leffot.example', suggested_website_url: null });
  });

  it('researches a discovered brand and reports the outcome or the failure', async () => {
    const { context, found } = await seed();
    vi.mocked(enrichBrand).mockResolvedValueOnce({ outcome: 'published', detail: 'workwear maker' } as any);
    expect(await post(context, { _action: 'research_brand', id: String(found) }))
      .toEqual({ ok: true, researched: 'Found — published: workwear maker' });
    vi.mocked(enrichBrand).mockRejectedValueOnce(new Error('timeout'));
    expect(await post(context, { _action: 'research_brand', id: String(found) }))
      .toEqual({ ok: false, researched: 'Found — failed: timeout' });
  });

  it('404s researching a missing brand, and 400s an unknown action', async () => {
    const { context } = await seed();
    const { action } = await import('~/routes/_admin.admin.review');
    expect(await thrownStatus(action(args(await req('http://x/admin/review', { _action: 'research_brand', id: '999' }), context)))).toBe(404);
    expect(await thrownStatus(action(args(await req('http://x/admin/review', { _action: 'nuke', id: '1' }), context)))).toBe(400);
    expect(enrichBrand).not.toHaveBeenCalled();
  });
});

// ── /admin/logs ──────────────────────────────────────────────────────────────
describe('scrape logs', () => {
  it('returns recent logs newest first, named by brand or store', async () => {
    const { context, run } = await setup();
    await run(`INSERT INTO brands (name, slug) VALUES ('Alden', 'alden')`);
    await run(`INSERT INTO stores (name, slug, country) VALUES ('Leffot', 'leffot', 'US')`);
    await run(`INSERT INTO scrape_logs (brand_id, status, ran_at) VALUES (1, 'success', '2026-10-01 10:00:00')`);
    await run(`INSERT INTO scrape_logs (store_id, status, ran_at) VALUES (1, 'error', '2026-10-02 10:00:00')`);
    const { loader } = await import('~/routes/_admin.admin.logs');
    const data: any = await loader(args(await req('http://x/admin/logs'), context));
    expect(data.logs.map((l: any) => [l.brand_name, l.store_name, l.status])).toEqual([
      [null, 'Leffot', 'error'], ['Alden', null, 'success'],
    ]);
  });

  it('caps the list at 50', async () => {
    const { context, run } = await setup();
    for (let i = 0; i < 55; i++) await run(`INSERT INTO scrape_logs (status) VALUES ('success')`);
    const { loader } = await import('~/routes/_admin.admin.logs');
    const data: any = await loader(args(await req('http://x/admin/logs'), context));
    expect(data.logs).toHaveLength(50);
  });
});

// ── /admin/maintenance/:task ─────────────────────────────────────────────────
describe('maintenance batch endpoint', () => {
  it.each([
    ['geocode', { maxItems: 15, maxMs: 20_000 }],
    ['websites', { maxItems: 3, maxMs: 20_000 }],
    ['store_brands', { maxItems: 3, maxMs: 20_000 }],
    ['enrich_brands', { maxItems: 3, maxMs: 20_000 }],
  ])('runs one bounded %s batch', async (task, limits) => {
    const { context } = await setup();
    const { action } = await import('~/routes/admin.maintenance.$task');
    await action(args(await req(`http://x/admin/maintenance/${task}`, {}), context, { task }));
    expect(runMaintenanceBatch).toHaveBeenCalledWith(expect.anything(), task, limits);
  });

  it('404s an unknown task without running anything', async () => {
    const { context } = await setup();
    const { action } = await import('~/routes/admin.maintenance.$task');
    expect(await thrownStatus(action(args(await req('http://x/admin/maintenance/everything', {}), context, { task: 'everything' }))))
      .toBe(404);
    expect(runMaintenanceBatch).not.toHaveBeenCalled();
  });
});

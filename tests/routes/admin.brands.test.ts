import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { makeContext, routeArgs } from '../mocks/context';
import { ACCESS_ENV, signAccessJwt, stubAccessCerts } from '../mocks/access';

// The AI fill-in is tested in its own suite; here it only needs to answer.
vi.mock('../../worker/brand-enrich', () => ({ enrichBrand: vi.fn() }));
import { enrichBrand } from '../../worker/brand-enrich';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(__dirname, '../../migrations');

beforeEach(() => stubAccessCerts());
afterEach(() => { vi.unstubAllGlobals(); vi.mocked(enrichBrand).mockReset(); });

function makeQueue() {
  return { send: vi.fn(async () => {}), sendBatch: vi.fn(async (_m: { body: any }[]) => {}) };
}

async function setup() {
  const db = makeD1(MIGRATIONS);
  const queue = makeQueue();
  const context = makeContext(db, 'test', { ...ACCESS_ENV, SCRAPE_QUEUE: queue as any });
  const run = (sql: string, ...args: unknown[]) => db.prepare(sql).bind(...args).run();
  const row = <T = any>(sql: string, ...args: unknown[]) => db.prepare(sql).bind(...args).first<T>();
  return { db, queue, context, run, row };
}

async function req(url: string, form?: Record<string, string>) {
  const headers = { 'CF-Access-Jwt-Assertion': await signAccessJwt({ email: 'adam@example.com' }) };
  if (!form) return new Request(url, { headers });
  const body = new FormData();
  for (const [k, v] of Object.entries(form)) body.set(k, v);
  return new Request(url, { method: 'POST', headers, body });
}

const args = (request: Request, context: any, params: Record<string, string> = {}) =>
  routeArgs({ request, context, params });

async function redirectTo(p: Promise<unknown>): Promise<string> {
  const res = await p;
  expect(res).toBeInstanceOf(Response);
  expect((res as Response).status).toBe(302);
  return (res as Response).headers.get('Location')!;
}

async function thrownStatus(p: Promise<unknown>): Promise<number> {
  try { await p; } catch (e) { if (e instanceof Response) return e.status; throw e; }
  throw new Error('expected a thrown Response');
}

// ── /admin/brands ────────────────────────────────────────────────────────────
describe('brand list', () => {
  async function seed() {
    const s = await setup();
    await s.run(`INSERT INTO brands (name, slug, active) VALUES ('beta', 'beta', 1)`);
    await s.run(`INSERT INTO brands (name, slug, active) VALUES ('Alpha', 'alpha', 1)`);
    await s.run(`INSERT INTO brands (name, slug, active, review_status) VALUES ('Gamma', 'gamma', 0, 'pending')`);
    await s.run(`INSERT INTO brands (name, slug, active, review_status) VALUES ('Delta', 'delta', 0, 'rejected')`);
    return s;
  }

  it('lists every brand A–Z ignoring case, with a count per status', async () => {
    const { context } = await seed();
    const { loader } = await import('~/routes/_admin.admin.brands._index');
    const data: any = await loader(args(await req('http://x/admin/brands'), context));
    expect(data.brands.map((b: any) => b.name)).toEqual(['Alpha', 'beta', 'Delta', 'Gamma']);
    expect(data.total).toBe(4);
    expect(data.status).toBe('');
    expect(data.statusCounts).toEqual({ active: 2, inactive: 2, pending: 1, rejected: 1 });
  });

  it('filters by status and ignores an unknown one', async () => {
    const { context } = await seed();
    const { loader } = await import('~/routes/_admin.admin.brands._index');
    const pending: any = await loader(args(await req('http://x/admin/brands?status=pending'), context));
    expect(pending.brands.map((b: any) => b.name)).toEqual(['Gamma']);
    expect(pending.status).toBe('pending');
    const bogus: any = await loader(args(await req('http://x/admin/brands?status=nope'), context));
    expect(bogus.brands).toHaveLength(4);
    expect(bogus.status).toBe('');
  });

  it('toggles a brand and returns to the same filter, dropping the letter jump', async () => {
    const { context, row } = await seed();
    const { action } = await import('~/routes/_admin.admin.brands._index');
    const gamma = await row<{ id: number }>(`SELECT id FROM brands WHERE slug = 'gamma'`);
    const to = await redirectTo(action(args(
      await req('http://x/admin/brands?status=pending&index=G', { id: String(gamma!.id), active: '1' }), context)));
    expect(to).toBe('/admin/brands?status=pending');
    // Activating an auto-reviewed brand clears its review status
    expect(await row(`SELECT active, review_status FROM brands WHERE slug = 'gamma'`))
      .toEqual({ active: 1, review_status: null });
  });

  it('deactivates without touching the review status', async () => {
    const { context, row } = await seed();
    const { action } = await import('~/routes/_admin.admin.brands._index');
    const delta = await row<{ id: number }>(`SELECT id FROM brands WHERE slug = 'delta'`);
    await run(action(args(await req('http://x/admin/brands', { id: String(delta!.id), active: '0' }), context)));
    expect(await row(`SELECT review_status FROM brands WHERE slug = 'delta'`)).toEqual({ review_status: 'rejected' });
  });
});

const run = async (p: Promise<unknown>) => { await p; };

// ── /admin/brands/new ────────────────────────────────────────────────────────
describe('new brand', () => {
  it('creates a brand, deriving the slug and parsing tags', async () => {
    const { context, row } = await setup();
    const { action } = await import('~/routes/_admin.admin.brands.new');
    const to = await redirectTo(action(args(await req('http://x/admin/brands/new', {
      name: '  Red Wing Shoes ', tags: ' boots, heritage ,, ', include_in_global: '1',
      website_url: 'https://redwing.example', scrape_strategy: 'html_static',
    }), context)));
    const brand = await row<any>(`SELECT * FROM brands WHERE slug = 'red-wing-shoes'`);
    expect(to).toBe(`/admin/brands/${brand.id}`);
    expect(brand.name).toBe('Red Wing Shoes');
    expect(JSON.parse(brand.tags)).toEqual(['boots', 'heritage']);
    expect(brand.include_in_global).toBe(1);
    expect(brand.website_url).toBe('https://redwing.example');
    expect(brand.store_locator_url).toBeNull();
    expect(brand.scrape_strategy).toBe('html_static');
  });

  it('keeps an explicit slug', async () => {
    const { context, row } = await setup();
    const { action } = await import('~/routes/_admin.admin.brands.new');
    await redirectTo(action(args(await req('http://x/admin/brands/new', { name: 'Iron Heart', slug: 'ih' }), context)));
    expect(await row(`SELECT name FROM brands WHERE slug = 'ih'`)).toEqual({ name: 'Iron Heart' });
  });

  it('requires a name', async () => {
    const { context } = await setup();
    const { action } = await import('~/routes/_admin.admin.brands.new');
    expect(await action(args(await req('http://x/admin/brands/new', { name: '   ' }), context)))
      .toEqual({ error: 'Name and slug are required.' });
  });

  it('requires a slug when the name has no slug-able characters', async () => {
    const { context } = await setup();
    const { action } = await import('~/routes/_admin.admin.brands.new');
    expect(await action(args(await req('http://x/admin/brands/new', { name: '!!!' }), context)))
      .toEqual({ error: 'Name and slug are required.' });
  });

  it('reports a duplicate slug as a form error instead of crashing', async () => {
    const { context, run: exec } = await setup();
    await exec(`INSERT INTO brands (name, slug) VALUES ('Taken', 'taken')`);
    const { action } = await import('~/routes/_admin.admin.brands.new');
    expect(await action(args(await req('http://x/admin/brands/new', { name: 'Taken' }), context)))
      .toEqual({ error: 'A brand with the slug "taken" already exists.' });
  });
});

// ── /admin/brands/:id ────────────────────────────────────────────────────────
describe('brand editor', () => {
  async function seed() {
    const s = await setup();
    await s.run(`INSERT INTO brands (name, slug, tags, store_locator_url, scrape_strategy)
                 VALUES ('Alden', 'alden', '["shoes"]', 'https://alden.example/stores', 'html_static')`);
    const brandId = (await s.row<{ id: number }>(`SELECT id FROM brands WHERE slug = 'alden'`))!.id;
    for (const [name, city] of [['Leffot', 'New York'], ['Brigance', 'Portland'], ['Shop Closed', 'Nowhere']]) {
      await s.run(`INSERT INTO stores (name, slug, city, country, active) VALUES (?, ?, ?, 'US', ?)`,
        name, name.toLowerCase().replace(/ /g, '-'), city, name === 'Shop Closed' ? 0 : 1);
    }
    const store = async (slug: string) => (await s.row<{ id: number }>(`SELECT id FROM stores WHERE slug = ?`, slug))!.id;
    return { ...s, brandId, leffot: await store('leffot'), brigance: await store('brigance'), closed: await store('shop-closed') };
  }

  const url = (id: number, qs = '') => `http://x/admin/brands/${id}${qs}`;

  it('404s for a missing brand', async () => {
    const { context } = await setup();
    const { loader } = await import('~/routes/_admin.admin.brands.$id');
    expect(await thrownStatus(loader(args(await req(url(999)), context, { id: '999' })))).toBe(404);
  });

  it('loads the brand with linked stores and search matches that are active and not yet linked', async () => {
    const { context, brandId, leffot, run: exec } = await seed();
    await exec(`INSERT INTO brand_stores (brand_id, store_id) VALUES (?, ?)`, brandId, leffot);
    const { loader } = await import('~/routes/_admin.admin.brands.$id');
    const data: any = await loader(args(await req(url(brandId, '?q=o&page=-3')), context, { id: String(brandId) }));
    expect(data.brand.name).toBe('Alden');
    expect(data.linkedStores.map((s: any) => s.name)).toEqual(['Leffot']);
    expect(data.linkedTotal).toBe(1);
    expect(data.page).toBe(1);
    expect(data.pageCount).toBe(1);
    // "o" matches all three; Leffot is already linked and Shop Closed is inactive
    expect(data.matches.map((s: any) => s.name)).toEqual(['Brigance']);
  });

  it('links, sets the relationship and mainline, adds and removes a collab, and unlinks', async () => {
    const { context, brandId, leffot, row, run: exec } = await seed();
    const { action } = await import('~/routes/_admin.admin.brands.$id');
    const post = async (form: Record<string, string>) =>
      redirectTo(action(args(await req(url(brandId, '?q=lef'), form), context, { id: String(brandId) })));
    const link = () => row<any>(`SELECT * FROM brand_stores WHERE brand_id = ? AND store_id = ?`, brandId, leffot);

    expect(await post({ _action: 'link', store_id: String(leffot) })).toBe(`/admin/brands/${brandId}?q=lef`);
    expect(await link()).toMatchObject({ confirmed: 1, source: 'manual', relationship: 'stockist', mainline: 1 });

    await post({ _action: 'set_relationship', store_id: String(leffot), relationship: 'own' });
    expect((await link()).relationship).toBe('own');
    // Anything but "own" means stockist
    await post({ _action: 'set_relationship', store_id: String(leffot), relationship: 'bogus' });
    expect((await link()).relationship).toBe('stockist');

    await post({ _action: 'set_mainline', store_id: String(leffot), mainline: '0' });
    expect((await link()).mainline).toBe(0);

    // A store exclusive is recorded under the store's own name
    await post({ _action: 'add_collab', store_id: String(leffot), partner_name: 'ignored', store_exclusive: '1' });
    const exclusive = await row<any>(`SELECT * FROM brand_store_collabs WHERE store_exclusive = 1`);
    expect(exclusive).toMatchObject({ partner_name: 'Leffot', partner_brand_id: null });

    // A partner collab links to the partner brand when one exists, by slug or name
    await exec(`INSERT INTO brands (name, slug) VALUES ('Engineered Garments', 'engineered-garments')`);
    await post({ _action: 'add_collab', store_id: String(leffot), partner_name: ' engineered garments ' });
    const partner = await row<any>(`SELECT c.*, b.slug FROM brand_store_collabs c LEFT JOIN brands b ON b.id = c.partner_brand_id WHERE store_exclusive = 0`);
    expect(partner).toMatchObject({ partner_name: 'Engineered Garments', slug: 'engineered-garments' });

    // A blank partner name is ignored
    await post({ _action: 'add_collab', store_id: String(leffot), partner_name: '   ' });
    expect(await row(`SELECT COUNT(*) AS n FROM brand_store_collabs`)).toEqual({ n: 2 });

    await post({ _action: 'remove_collab', collab_id: String(exclusive.id) });
    expect(await row(`SELECT COUNT(*) AS n FROM brand_store_collabs`)).toEqual({ n: 1 });

    await post({ _action: 'unlink', store_id: String(leffot) });
    expect(await link()).toBeNull();
  });

  it("won't remove another brand's collab", async () => {
    const { context, brandId, leffot, run: exec, row } = await seed();
    await exec(`INSERT INTO brands (name, slug) VALUES ('Other', 'other')`);
    const other = (await row<{ id: number }>(`SELECT id FROM brands WHERE slug = 'other'`))!.id;
    await exec(`INSERT INTO brand_stores (brand_id, store_id) VALUES (?, ?)`, other, leffot);
    const bs = (await row<{ id: number }>(`SELECT id FROM brand_stores WHERE brand_id = ?`, other))!.id;
    await exec(`INSERT INTO brand_store_collabs (brand_store_id, partner_name) VALUES (?, 'Theirs')`, bs);
    const collabId = (await row<{ id: number }>(`SELECT id FROM brand_store_collabs`))!.id;

    const { action } = await import('~/routes/_admin.admin.brands.$id');
    await redirectTo(action(args(await req(url(brandId), { _action: 'remove_collab', collab_id: String(collabId) }),
      context, { id: String(brandId) })));
    expect(await row(`SELECT COUNT(*) AS n FROM brand_store_collabs`)).toEqual({ n: 1 });
  });

  it('saves the edit form', async () => {
    const { context, brandId, row } = await seed();
    const { action } = await import('~/routes/_admin.admin.brands.$id');
    const result = await action(args(await req(url(brandId), {
      name: ' Alden Shoe Co ', tags: 'shoes, cordovan', active: '1', include_in_global: '1',
      website_url: '', store_locator_url: 'https://alden.example/find', scrape_strategy: 'manual',
    }), context, { id: String(brandId) }));
    expect(result).toEqual({ ok: true });
    const brand = await row<any>(`SELECT * FROM brands WHERE id = ?`, brandId);
    expect(brand).toMatchObject({
      name: 'Alden Shoe Co', active: 1, include_in_global: 1, website_url: null,
      store_locator_url: 'https://alden.example/find', scrape_strategy: 'manual',
    });
    expect(JSON.parse(brand.tags)).toEqual(['shoes', 'cordovan']);
  });

  it('refuses to save without a name', async () => {
    const { context, brandId, row } = await seed();
    const { action } = await import('~/routes/_admin.admin.brands.$id');
    expect(await action(args(await req(url(brandId), { name: '  ', active: '1' }), context, { id: String(brandId) })))
      .toEqual({ error: 'Name is required.' });
    expect((await row<any>(`SELECT name FROM brands WHERE id = ?`, brandId)).name).toBe('Alden');
  });

  it('rejects an unknown action instead of saving an empty form over the brand', async () => {
    const { context, brandId, row } = await seed();
    const { action } = await import('~/routes/_admin.admin.brands.$id');
    expect(await thrownStatus(action(args(await req(url(brandId), { _action: 'archive' }), context, { id: String(brandId) }))))
      .toBe(400);
    expect(await row(`SELECT name, store_locator_url FROM brands WHERE id = ?`, brandId))
      .toEqual({ name: 'Alden', store_locator_url: 'https://alden.example/stores' });
  });

  it('deactivates on delete', async () => {
    const { context, brandId, row } = await seed();
    const { action } = await import('~/routes/_admin.admin.brands.$id');
    expect(await redirectTo(action(args(await req(url(brandId), { _action: 'delete' }), context, { id: String(brandId) }))))
      .toBe('/admin/brands');
    expect(await row(`SELECT active FROM brands WHERE id = ?`, brandId)).toEqual({ active: 0 });
  });

  it('queues a scrape', async () => {
    const { context, brandId, queue } = await seed();
    const { action } = await import('~/routes/_admin.admin.brands.$id');
    expect(await action(args(await req(url(brandId), { _action: 'scrape' }), context, { id: String(brandId) })))
      .toEqual({ scrapeQueued: true });
    expect(queue.sendBatch).toHaveBeenCalledTimes(1);
  });

  it('404s when scraping or enriching a missing brand', async () => {
    const { context } = await setup();
    const { action } = await import('~/routes/_admin.admin.brands.$id');
    for (const _action of ['scrape', 'enrich']) {
      expect(await thrownStatus(action(args(await req(url(42), { _action }), context, { id: '42' })))).toBe(404);
    }
  });

  it('reports the enrichment outcome, and goes back to the list after a merge', async () => {
    const { context, brandId } = await seed();
    const { action } = await import('~/routes/_admin.admin.brands.$id');
    const enrich = async () => action(args(await req(url(brandId), { _action: 'enrich' }), context, { id: String(brandId) }));

    vi.mocked(enrichBrand).mockResolvedValueOnce({ outcome: 'updated', detail: 'added website' } as any);
    expect(await enrich()).toEqual({ enriched: 'updated: added website' });

    vi.mocked(enrichBrand).mockResolvedValueOnce({ outcome: 'merged', detail: 'into Alden Shoe' } as any);
    expect(await redirectTo(enrich())).toBe('/admin/brands');

    vi.mocked(enrichBrand).mockRejectedValueOnce(new Error('AI budget spent'));
    expect(await enrich()).toEqual({ enriched: 'failed: AI budget spent' });
  });
});

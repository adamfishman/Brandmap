import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { makeD1 } from '../mocks/d1';
import { routeArgs } from '../mocks/context';
import { adminContext, adminForm, adminRequest, stubAccessCerts } from '../mocks/access';
import * as brandsIndex from '~/routes/_admin.admin.brands._index';
import * as brandsNew from '~/routes/_admin.admin.brands.new';
import * as brandEdit from '~/routes/_admin.admin.brands.$id';
import { scrapeBrand } from '../../worker/scraper';

vi.mock('../../worker/scraper', () => ({ scrapeBrand: vi.fn(async () => {}) }));

beforeEach(() => stubAccessCerts());
afterEach(() => vi.unstubAllGlobals());

async function setup() {
  const db = makeD1();
  const ctx = adminContext(db);
  await db.prepare(`INSERT INTO brands (id, name, slug, tags, active, scrape_strategy, store_locator_url) VALUES (1, 'Alpha', 'alpha', '["denim"]', 1, 'html_static', 'https://alpha.example.com')`).run();
  await db.prepare(`INSERT INTO brands (id, name, slug, tags, active) VALUES (2, 'Beta', 'beta', '[]', 0)`).run();
  await db.prepare(`INSERT INTO stores (id, name, slug, city, country) VALUES (1, 'Linked Shop', 'linked-shop', 'Portland', 'US')`).run();
  await db.prepare(`INSERT INTO stores (id, name, slug, city, country) VALUES (2, 'Other Shop', 'other-shop', 'Portland', 'US')`).run();
  await db.prepare(`INSERT INTO brand_stores (brand_id, store_id) VALUES (1, 1)`).run();
  return { db, ctx };
}

const args = (request: Request, context: any, params: Record<string, string> = {}) =>
  routeArgs({ request, context, params });

function expectRedirect(res: unknown, location: string) {
  expect(res).toBeInstanceOf(Response);
  expect((res as Response).status).toBe(302);
  expect((res as Response).headers.get('Location')).toBe(location);
}

describe('admin auth guard', () => {
  it('rejects every brand loader and action without an Access JWT', async () => {
    const { ctx } = await setup();
    const get = () => new Request('http://localhost/admin/brands/1');
    const post = () => new Request('http://localhost/admin/brands/1', { method: 'POST', body: new URLSearchParams() });

    for (const call of [
      () => brandsIndex.loader(args(get(), ctx)),
      () => brandsIndex.action(args(post(), ctx)),
      () => brandsNew.action(args(post(), ctx)),
      () => brandEdit.loader(args(get(), ctx, { id: '1' })),
      () => brandEdit.action(args(post(), ctx, { id: '1' })),
    ]) {
      await expect(call()).rejects.toMatchObject({ status: 401 });
    }
  });
});

describe('admin brands index', () => {
  it('loader lists active and inactive brands', async () => {
    const { ctx } = await setup();
    const data = await brandsIndex.loader(args(await adminRequest('http://localhost/admin/brands'), ctx)) as any;
    expect(data.brands.map((b: any) => b.slug).sort()).toEqual(['alpha', 'beta']);
  });

  it('action toggles a brand active flag and redirects', async () => {
    const { db, ctx } = await setup();
    const res = await brandsIndex.action(args(await adminForm('http://localhost/admin/brands', { id: '2', active: '1' }), ctx));
    expectRedirect(res, '/admin/brands');
    expect(await db.prepare(`SELECT active FROM brands WHERE id = 2`).first('active')).toBe(1);

    await brandsIndex.action(args(await adminForm('http://localhost/admin/brands', { id: '2', active: '0' }), ctx));
    expect(await db.prepare(`SELECT active FROM brands WHERE id = 2`).first('active')).toBe(0);
  });
});

describe('admin new brand action', () => {
  it('creates a brand, deriving the slug and parsing tags', async () => {
    const { db, ctx } = await setup();
    const res = await brandsNew.action(args(await adminForm('http://localhost/admin/brands/new', {
      name: '  Gamma & Co  ', tags: 'boots, , heritage ', website_url: 'https://gamma.example.com',
      scrape_strategy: 'stockist_api', include_in_global: '1',
    }), ctx));

    const row = await db.prepare(`SELECT * FROM brands WHERE slug = 'gamma-co'`).first<any>();
    expectRedirect(res, `/admin/brands/${row.id}`);
    expect(row).toMatchObject({
      name: 'Gamma & Co', tags: '["boots","heritage"]', website_url: 'https://gamma.example.com',
      store_locator_url: null, scrape_strategy: 'stockist_api', include_in_global: 1,
    });
  });

  it('uses an explicit slug and excludes from global when unchecked', async () => {
    const { db, ctx } = await setup();
    await brandsNew.action(args(await adminForm('http://localhost/admin/brands/new', { name: 'Delta', slug: 'custom' }), ctx));
    const row = await db.prepare(`SELECT include_in_global, tags FROM brands WHERE slug = 'custom'`).first<any>();
    expect(row).toEqual({ include_in_global: 0, tags: '[]' });
  });

  it('returns an error when name is missing', async () => {
    const { db, ctx } = await setup();
    const res = await brandsNew.action(args(await adminForm('http://localhost/admin/brands/new', { name: '   ' }), ctx));
    expect(res).toEqual({ error: 'Name and slug are required.' });
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM brands`).first('n')).toBe(2);
  });
});

describe('admin edit brand loader', () => {
  it('returns the brand, linked stores and search matches', async () => {
    const { ctx } = await setup();
    const data = await brandEdit.loader(args(await adminRequest('http://localhost/admin/brands/1?q=shop'), ctx, { id: '1' })) as any;

    expect(data.brand.slug).toBe('alpha');
    expect(data.linkedStores.map((s: any) => s.slug)).toEqual(['linked-shop']);
    expect(data.linkedTotal).toBe(1);
    expect(data.matches.map((s: any) => s.slug)).toEqual(['other-shop']); // already-linked excluded
    expect(data).toMatchObject({ q: 'shop', page: 1, pageCount: 1 });
  });

  it('clamps invalid page numbers to 1', async () => {
    const { ctx } = await setup();
    for (const page of ['0', '-3', 'abc']) {
      const data = await brandEdit.loader(args(await adminRequest(`http://localhost/admin/brands/1?page=${page}`), ctx, { id: '1' })) as any;
      expect(data.page).toBe(1);
    }
  });

  it('throws 404 for an unknown brand', async () => {
    const { ctx } = await setup();
    await expect(brandEdit.loader(args(await adminRequest('http://localhost/admin/brands/99'), ctx, { id: '99' })))
      .rejects.toMatchObject({ status: 404 });
  });
});

describe('admin edit brand action', () => {
  const url = 'http://localhost/admin/brands/1?q=shop';
  const post = async (ctx: any, fields: Record<string, string>) =>
    brandEdit.action(args(await adminForm(url, fields), ctx, { id: '1' }));

  it('updates brand fields', async () => {
    const { db, ctx } = await setup();
    const res = await post(ctx, { name: 'Alpha Renamed', tags: 'a, b', active: '1', scrape_strategy: 'manual', instagram_url: 'https://instagram.com/alpha' });
    expect(res).toEqual({ ok: true });
    const row = await db.prepare(`SELECT * FROM brands WHERE id = 1`).first<any>();
    expect(row).toMatchObject({
      name: 'Alpha Renamed', tags: '["a","b"]', active: 1, scrape_strategy: 'manual',
      instagram_url: 'https://instagram.com/alpha', include_in_global: 0,
    });
  });

  it('links, sets the relationship of, and unlinks a store, keeping the query string', async () => {
    const { db, ctx } = await setup();
    const link = () => db.prepare(`SELECT relationship FROM brand_stores WHERE brand_id = 1 AND store_id = 2`).first<any>();

    expectRedirect(await post(ctx, { _action: 'link', store_id: '2' }), '/admin/brands/1?q=shop');
    expect(await link()).toEqual({ relationship: 'stockist' });

    expectRedirect(await post(ctx, { _action: 'set_relationship', store_id: '2', relationship: 'own' }), '/admin/brands/1?q=shop');
    expect(await link()).toEqual({ relationship: 'own' });

    await post(ctx, { _action: 'set_relationship', store_id: '2', relationship: 'bogus' });
    expect(await link()).toEqual({ relationship: 'stockist' });

    expectRedirect(await post(ctx, { _action: 'unlink', store_id: '2' }), '/admin/brands/1?q=shop');
    expect(await link()).toBeNull();
  });

  it('soft-deletes the brand and redirects to the list', async () => {
    const { db, ctx } = await setup();
    expectRedirect(await post(ctx, { _action: 'delete' }), '/admin/brands');
    expect(await db.prepare(`SELECT active FROM brands WHERE id = 1`).first('active')).toBe(0);
  });

  it('queues a scrape in the background', async () => {
    const { ctx } = await setup();
    expect(await post(ctx, { _action: 'scrape' })).toEqual({ scraped: true });
    expect(ctx.cloudflare.ctx.waitUntil).toHaveBeenCalledOnce();
    expect(scrapeBrand).toHaveBeenCalledWith(
      expect.objectContaining({ id: 1, slug: 'alpha', scrape_strategy: 'html_static', store_locator_url: 'https://alpha.example.com' }),
      ctx.cloudflare.env,
    );
  });

  it('throws 404 when scraping an unknown brand', async () => {
    const { ctx } = await setup();
    await expect(brandEdit.action(args(await adminForm('http://localhost/admin/brands/99', { _action: 'scrape' }), ctx, { id: '99' })))
      .rejects.toMatchObject({ status: 404 });
  });
});

describe('admin brand meta', () => {
  it('titles the page by brand name', () => {
    expect(brandEdit.meta({ data: { brand: { name: 'Alpha' } } } as any)).toEqual([{ title: 'Edit Alpha — Admin' }]);
    expect(brandEdit.meta({ data: undefined } as any)).toEqual([{ title: 'Edit Brand — Admin' }]);
  });
});

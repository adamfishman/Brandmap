import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { makeD1 } from '../mocks/d1';
import { routeArgs } from '../mocks/context';
import { adminContext, adminForm, adminRequest, stubAccessCerts } from '../mocks/access';
import * as storesIndex from '~/routes/_admin.admin.stores._index';
import * as storesNew from '~/routes/_admin.admin.stores.new';
import * as storeEdit from '~/routes/_admin.admin.stores.$id';

beforeEach(() => stubAccessCerts());
afterEach(() => vi.unstubAllGlobals());

async function setup() {
  const db = makeD1();
  const ctx = adminContext(db);
  await db.prepare(`INSERT INTO stores (id, name, slug, city, country, active) VALUES (1, 'Zed Shop', 'zed-shop', 'Austin', 'US', 1)`).run();
  await db.prepare(`INSERT INTO stores (id, name, slug, city, country, active) VALUES (2, 'Alpha Shop', 'alpha-shop', 'Tokyo', 'JP', 0)`).run();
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
  it('rejects every store loader and action without an Access JWT', async () => {
    const { ctx } = await setup();
    const get = () => new Request('http://localhost/admin/stores/1');
    const post = () => new Request('http://localhost/admin/stores/1', { method: 'POST', body: new URLSearchParams() });

    for (const call of [
      () => storesIndex.loader(args(get(), ctx)),
      () => storesNew.action(args(post(), ctx)),
      () => storeEdit.loader(args(get(), ctx, { id: '1' })),
      () => storeEdit.action(args(post(), ctx, { id: '1' })),
    ]) {
      await expect(call()).rejects.toMatchObject({ status: 401 });
    }
  });
});

describe('admin stores index loader', () => {
  const load = async (ctx: any, qs = '') =>
    storesIndex.loader(args(await adminRequest(`http://localhost/admin/stores${qs}`), ctx)) as Promise<any>;

  it('lists all stores with defaults', async () => {
    const { ctx } = await setup();
    const data = await load(ctx);
    expect(data).toMatchObject({ total: 2, page: 1, pageCount: 1, sort: null, dir: 'asc', country: '' });
    expect(data.countries.sort()).toEqual(['JP', 'US']);
  });

  it('applies sort, direction and country filters', async () => {
    const { ctx } = await setup();
    const sorted = await load(ctx, '?sort=name&dir=desc');
    expect(sorted).toMatchObject({ sort: 'name', dir: 'desc' });
    expect(sorted.stores.map((s: any) => s.slug)).toEqual(['zed-shop', 'alpha-shop']);

    const filtered = await load(ctx, '?country=JP');
    expect(filtered.stores.map((s: any) => s.slug)).toEqual(['alpha-shop']);
    expect(filtered.country).toBe('JP');
  });

  it('ignores unknown sort columns and bad pages', async () => {
    const { ctx } = await setup();
    const data = await load(ctx, '?sort=password&dir=sideways&page=-2');
    expect(data).toMatchObject({ sort: null, dir: 'asc', page: 1 });
  });
});

describe('admin new store action', () => {
  it('creates a store with derived slug and parsed coordinates', async () => {
    const { db, ctx } = await setup();
    const res = await storesNew.action(args(await adminForm('http://localhost/admin/stores/new', {
      name: 'New Spot!', city: 'Lisbon', country: 'PT', lat: '38.7', lng: 'not-a-number', is_online_only: '1',
    }), ctx));

    const row = await db.prepare(`SELECT * FROM stores WHERE slug = 'new-spot'`).first<any>();
    expectRedirect(res, `/admin/stores/${row.id}`);
    expect(row).toMatchObject({ name: 'New Spot!', city: 'Lisbon', country: 'PT', lat: 38.7, lng: null, is_online_only: 1, address: null });
  });

  it('defaults country to US', async () => {
    const { db, ctx } = await setup();
    await storesNew.action(args(await adminForm('http://localhost/admin/stores/new', { name: 'Plain', slug: 'plain' }), ctx));
    expect(await db.prepare(`SELECT country FROM stores WHERE slug = 'plain'`).first('country')).toBe('US');
  });

  it('returns an error when name is missing', async () => {
    const { ctx } = await setup();
    const res = await storesNew.action(args(await adminForm('http://localhost/admin/stores/new', { name: '' }), ctx));
    expect(res).toEqual({ error: 'Name and slug are required.' });
  });
});

describe('admin edit store', () => {
  const url = 'http://localhost/admin/stores/1';

  it('loader returns the store', async () => {
    const { ctx } = await setup();
    const data = await storeEdit.loader(args(await adminRequest(url), ctx, { id: '1' })) as any;
    expect(data.store.slug).toBe('zed-shop');
  });

  it('loader throws 404 for an unknown store', async () => {
    const { ctx } = await setup();
    await expect(storeEdit.loader(args(await adminRequest(url), ctx, { id: '99' }))).rejects.toMatchObject({ status: 404 });
  });

  it('action updates fields, clearing invalid coordinates', async () => {
    const { db, ctx } = await setup();
    const res = await storeEdit.action(args(await adminForm(url, {
      name: 'Zed Renamed', city: 'Dallas', lat: '32.7', lng: 'x', phone: '555', active: '1',
    }), ctx, { id: '1' }));
    expect(res).toEqual({ ok: true });
    const row = await db.prepare(`SELECT * FROM stores WHERE id = 1`).first<any>();
    expect(row).toMatchObject({ name: 'Zed Renamed', city: 'Dallas', country: 'US', lat: 32.7, lng: null, phone: '555', active: 1, is_online_only: 0 });
  });

  it('action soft-deletes the store and redirects', async () => {
    const { db, ctx } = await setup();
    expectRedirect(await storeEdit.action(args(await adminForm(url, { _action: 'delete' }), ctx, { id: '1' })), '/admin/stores');
    expect(await db.prepare(`SELECT active FROM stores WHERE id = 1`).first('active')).toBe(0);
  });

  it('meta titles the page by store name', () => {
    expect(storeEdit.meta({ data: { store: { name: 'Zed' } } } as any)).toEqual([{ title: 'Edit Zed — Admin' }]);
    expect(storeEdit.meta({ data: undefined } as any)).toEqual([{ title: 'Edit Store — Admin' }]);
  });
});

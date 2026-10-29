import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { makeContext, routeArgs } from '../mocks/context';
import { ACCESS_ENV, signAccessJwt, stubAccessCerts } from '../mocks/access';
import { normalizeRegion } from '~/lib/geo.server';

// Geocoding, website search and store-site scrapes have their own suites; the
// store editor only needs to hand off to them and report the result.
vi.mock('../../worker/maintenance', async (orig) => ({
  ...(await orig<typeof import('../../worker/maintenance')>()),
  runOne: vi.fn(),
}));
import { runOne } from '../../worker/maintenance';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(__dirname, '../../migrations');

beforeEach(() => stubAccessCerts());
afterEach(() => { vi.unstubAllGlobals(); vi.mocked(runOne).mockReset(); });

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

async function redirectTo(p: Promise<unknown>): Promise<string> {
  const res = await p;
  expect((res as Response).status).toBe(302);
  return (res as Response).headers.get('Location')!;
}

// ── /admin/stores ────────────────────────────────────────────────────────────
describe('store list', () => {
  async function seed() {
    const s = await setup();
    const add = (name: string, city: string, country: string, active = 1) =>
      s.run(`INSERT INTO stores (name, slug, city, country, active) VALUES (?, ?, ?, ?, ?)`,
        name, name.toLowerCase().replace(/\W+/g, '-'), city, country, active);
    await add('Leffot', 'New York', 'US');
    await add('brigance', 'Portland', 'US');
    await add('Clutch Cafe', 'London', 'GB');
    await add('Gone', 'Tokyo', 'JP', 0);
    await s.run(`INSERT INTO stores (name, slug, city, country) VALUES ('No City', 'no-city', NULL, 'US')`);
    return s;
  }

  const load = async (context: any, qs = '') => {
    const { loader } = await import('~/routes/_admin.admin.stores._index');
    return loader(args(await req(`http://x/admin/stores${qs}`), context)) as Promise<any>;
  };

  it('lists every store with counts, country names, and a single page', async () => {
    const { context } = await seed();
    const data = await load(context);
    expect(data.total).toBe(5);
    expect(data.page).toBe(1);
    expect(data.pageCount).toBe(1);
    expect(data.sort).toBeNull();
    expect(data.dir).toBe('asc');
    expect(data.statusCounts).toMatchObject({ active: 4, inactive: 1 });
    expect(data.countries.map((c: any) => c.code)).toEqual(['JP', 'GB', 'US']); // sorted by name
    expect(data.countries.find((c: any) => c.code === 'GB').name).toMatch(/United Kingdom/);
  });

  it('filters by country and status', async () => {
    const { context } = await seed();
    const us = await load(context, '?country=US&status=active');
    expect(us.stores.map((s: any) => s.name).sort()).toEqual(['Leffot', 'No City', 'brigance']);
    expect(us.country).toBe('US');
    expect(us.status).toBe('active');
    const inactive = await load(context, '?status=inactive');
    expect(inactive.stores.map((s: any) => s.name)).toEqual(['Gone']);
  });

  it('sorts by a known column case-insensitively, blanks last, and ignores an unknown one', async () => {
    const { context } = await seed();
    const byCity = await load(context, '?sort=city&dir=desc');
    expect(byCity.stores.map((s: any) => s.city)).toEqual(['Tokyo', 'Portland', 'New York', 'London', null]);
    expect(byCity.sort).toBe('city');
    expect(byCity.dir).toBe('desc');

    const byName = await load(context, '?sort=name');
    expect(byName.stores.map((s: any) => s.name)).toEqual(['brigance', 'Clutch Cafe', 'Gone', 'Leffot', 'No City']);

    // Not a sortable column (and not an injection vector): falls back to the default order
    const bogus = await load(context, '?sort=1;DROP TABLE stores&dir=sideways');
    expect(bogus.sort).toBeNull();
    expect(bogus.dir).toBe('asc');
    expect(bogus.total).toBe(5);
  });

  it('clamps a nonsense page number to 1', async () => {
    const { context } = await seed();
    expect((await load(context, '?page=abc')).page).toBe(1);
    expect((await load(context, '?page=-4')).page).toBe(1);
  });
});

// ── /admin/stores/new ────────────────────────────────────────────────────────
describe('new store', () => {
  const create = async (context: any, form: Record<string, string>) => {
    const { action } = await import('~/routes/_admin.admin.stores.new');
    return action(args(await req('http://x/admin/stores/new', form), context));
  };

  it('offers the full country list', async () => {
    const { context } = await setup();
    const { loader } = await import('~/routes/_admin.admin.stores.new');
    const data: any = await loader(args(await req('http://x/admin/stores/new'), context));
    expect(data.countries.length).toBeGreaterThan(200);
  });

  it('creates a store, normalizing the country and region and deriving the slug', async () => {
    const { context, row } = await setup();
    const to = await redirectTo(create(context, {
      name: 'Self Edge NYC', country: 'usa', state_region: 'New York', city: 'New York',
      lat: '40.72', lng: 'not-a-number', is_online_only: '1', phone: '',
    }));
    const store = await row<any>(`SELECT * FROM stores WHERE slug = 'self-edge-nyc'`);
    expect(to).toBe(`/admin/stores/${store.id}`);
    expect(store).toMatchObject({
      country: 'US', state_region: normalizeRegion('US', 'NY'), city: 'New York',
      lat: 40.72, lng: null, is_online_only: 1, phone: null,
    });
  });

  it('rejects an unknown country or a region that is not in it', async () => {
    const { context, row } = await setup();
    expect(await create(context, { name: 'A', country: 'Atlantis' }))
      .toEqual({ error: 'Unrecognized country "Atlantis".' });
    expect(((await create(context, { name: 'A', country: 'US', state_region: 'Bavaria' })) as any).error)
      .toMatch(/isn't a recognized region of United States/);
    expect(await row(`SELECT COUNT(*) AS n FROM stores`)).toEqual({ n: 0 });
  });

  it('requires a name', async () => {
    const { context } = await setup();
    expect(await create(context, { name: '', country: 'US' })).toEqual({ error: 'Name and slug are required.' });
  });

  it('reports a duplicate slug as a form error instead of crashing', async () => {
    const { context, run } = await setup();
    await run(`INSERT INTO stores (name, slug, country) VALUES ('Leffot', 'leffot', 'US')`);
    expect(await create(context, { name: 'Leffot', country: 'US' }))
      .toEqual({ error: 'A store with the slug "leffot" already exists.' });
  });
});

// ── /admin/stores/:id ────────────────────────────────────────────────────────
describe('store editor', () => {
  async function seed() {
    const s = await setup();
    await s.run(`INSERT INTO stores (name, slug, city, country, state_region, lat, lng, suggested_website_url)
                 VALUES ('Leffot', 'leffot', 'New York', 'US', ?, 40.7, -74.0, 'https://leffot.example')`,
      normalizeRegion('US', 'NY'));
    return { ...s, id: (await s.row<{ id: number }>(`SELECT id FROM stores WHERE slug = 'leffot'`))!.id };
  }
  const url = (id: number) => `http://x/admin/stores/${id}`;
  const post = async (context: any, id: number, form: Record<string, string>) => {
    const { action } = await import('~/routes/_admin.admin.stores.$id');
    return action(args(await req(url(id), form), context, { id: String(id) }));
  };

  it('404s for a missing store', async () => {
    const { context } = await setup();
    const { loader } = await import('~/routes/_admin.admin.stores.$id');
    expect(await thrownStatus(loader(args(await req(url(5)), context, { id: '5' })))).toBe(404);
  });

  it('loads the store with geo labels and the country list', async () => {
    const { context, id } = await seed();
    const { loader } = await import('~/routes/_admin.admin.stores.$id');
    const data: any = await loader(args(await req(url(id)), context, { id: String(id) }));
    expect(data.store.name).toBe('Leffot');
    expect(data.country).toBe('US');
    expect(data.countries.length).toBeGreaterThan(200);
  });

  it('saves the edit form, clearing coordinates that are blank or invalid', async () => {
    const { context, id, row } = await seed();
    expect(await post(context, id, {
      name: ' Leffot NYC ', country: 'US', state_region: 'NY', city: 'New York',
      lat: '', lng: 'abc', active: '1', website_url: 'https://leffot.example',
    })).toEqual({ ok: true });
    expect(await row(`SELECT name, lat, lng, active, website_url FROM stores WHERE id = ?`, id))
      .toEqual({ name: 'Leffot NYC', lat: null, lng: null, active: 1, website_url: 'https://leffot.example' });
  });

  it('returns a location error without saving', async () => {
    const { context, id, row } = await seed();
    expect(await post(context, id, { name: 'Leffot', country: 'Narnia' }))
      .toEqual({ error: 'Unrecognized country "Narnia".' });
    expect((await row<any>(`SELECT country FROM stores WHERE id = ?`, id)).country).toBe('US');
  });

  it('refuses to save without a name', async () => {
    const { context, id, row } = await seed();
    expect(await post(context, id, { name: '', country: 'US' })).toEqual({ error: 'Name is required.' });
    expect((await row<any>(`SELECT name FROM stores WHERE id = ?`, id)).name).toBe('Leffot');
  });

  it('rejects an unknown action instead of saving an empty form over the store', async () => {
    const { context, id, row } = await seed();
    const { action } = await import('~/routes/_admin.admin.stores.$id');
    expect(await thrownStatus(action(args(await req(url(id), { _action: 'archive' }), context, { id: String(id) }))))
      .toBe(400);
    expect(await row(`SELECT name, lat FROM stores WHERE id = ?`, id)).toEqual({ name: 'Leffot', lat: 40.7 });
  });

  it('accepts and dismisses a suggested website', async () => {
    const { context, id, row, run } = await seed();
    expect(await post(context, id, { _action: 'accept_website' })).toEqual({ message: 'Website saved.' });
    expect(await row(`SELECT website_url, suggested_website_url FROM stores WHERE id = ?`, id))
      .toEqual({ website_url: 'https://leffot.example', suggested_website_url: null });

    await run(`UPDATE stores SET suggested_website_url = 'https://wrong.example' WHERE id = ?`, id);
    expect(await post(context, id, { _action: 'dismiss_website' })).toEqual({ message: 'Suggestion dismissed.' });
    expect(await row(`SELECT website_url, suggested_website_url FROM stores WHERE id = ?`, id))
      .toEqual({ website_url: 'https://leffot.example', suggested_website_url: null });
  });

  it.each([
    ['geocode', 'geocode'],
    ['find_website', 'websites'],
    ['scrape_brands', 'store_brands'],
  ])('runs the %s task (%s) for this store and reports the result', async (_action, task) => {
    const { context, id } = await seed();
    vi.mocked(runOne).mockResolvedValueOnce({ ok: true, detail: 'done' } as any);
    expect(await post(context, id, { _action })).toEqual({ message: 'done' });
    expect(vi.mocked(runOne).mock.calls[0][1]).toBe(task);
    expect(vi.mocked(runOne).mock.calls[0][2]).toMatchObject({ id, name: 'Leffot' });

    vi.mocked(runOne).mockResolvedValueOnce({ ok: false, detail: 'no match' } as any);
    expect(await post(context, id, { _action })).toEqual({ error: 'no match' });
  });

  it('404s when running a task for a missing store', async () => {
    const { context } = await setup();
    const { action } = await import('~/routes/_admin.admin.stores.$id');
    expect(await thrownStatus(action(args(await req(url(77), { _action: 'geocode' }), context, { id: '77' })))).toBe(404);
    expect(runOne).not.toHaveBeenCalled();
  });

  it('deactivates on delete', async () => {
    const { context, id, row } = await seed();
    expect(await redirectTo(post(context, id, { _action: 'delete' }))).toBe('/admin/stores');
    expect(await row(`SELECT active FROM stores WHERE id = ?`, id)).toEqual({ active: 0 });
  });
});

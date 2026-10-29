import { describe, it, expect, vi } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { makeContext, routeArgs } from '../mocks/context';

vi.mock('~/components/StoreMap', () => ({ default: () => null }));

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(__dirname, '../../migrations');

async function setup() {
  const db = makeD1(MIGRATIONS);
  const ctx = makeContext(db);

  await db.prepare(`INSERT INTO brands (id, name, slug, tags, active, scrape_strategy) VALUES (1, 'Cool Brand', 'cool-brand', '[]', 1, 'manual')`).run();
  await db.prepare(`INSERT INTO stores (id, name, slug, city, state_region, country, active) VALUES (1, 'Active Store', 'active-store', 'Portland', 'OR', 'US', 1)`).run();
  await db.prepare(`INSERT INTO stores (id, name, slug, city, state_region, country, active) VALUES (2, 'Inactive Store', 'inactive-store', 'Seattle', 'WA', 'US', 0)`).run();
  await db.prepare(`INSERT INTO brand_stores (brand_id, store_id, confirmed, source) VALUES (1, 1, 1, 'manual')`).run();

  return { db, ctx };
}

describe('stores index loader', () => {
  it('returns only active stores', async () => {
    const { ctx } = await setup();
    const { loader } = await import('~/routes/_public.stores._index');

    const req = new Request('http://localhost/stores');
    const res = await loader(routeArgs({ request: req, context: ctx, params: {} }));
    const data = res as any;

    expect(data.stores).toHaveLength(1);
    expect(data.stores[0].slug).toBe('active-store');
    // Only the columns the list shows and filters on, plus display labels
    expect(Object.keys(data.stores[0]).sort()).toEqual([
      'address', 'city', 'country', 'country_label', 'id', 'is_online_only', 'name', 'phone', 'region_label', 'slug', 'state_region',
    ]);
  });
});

describe('stores index page', () => {
  async function render(storeCount: number, url = '/stores') {
    const { renderToString } = await import('react-dom/server');
    const { createElement } = await import('react');
    const { StaticRouterProvider, createStaticHandler, createStaticRouter } = await import('react-router');
    const { default: Page } = await import('~/routes/_public.stores._index');
    const stores = Array.from({ length: storeCount }, (_, i) => ({
      id: i, name: `Store ${i}`, slug: `store-${i}`, address: null, city: 'Portland', state_region: 'OR', country: 'US',
      country_label: 'United States', region_label: 'Oregon', phone: null, is_online_only: 0,
    }));
    const handler = createStaticHandler([{ path: '/stores', Component: Page, loader: () => ({ stores }) }]);
    const context = await handler.query(new Request(`http://localhost${url}`)) as any;
    const router = createStaticRouter(handler.dataRoutes, context);
    return renderToString(createElement(StaticRouterProvider, { router, context, hydrate: false })).replace(/<!-- -->/g, "");
  }
  const rows = (html: string) => html.match(/class="store-row"/g)?.length ?? 0;

  it('draws the first page of stores and offers the rest', async () => {
    const { STORES_PER_PAGE } = await import('~/routes/_public.stores._index');
    const html = await render(STORES_PER_PAGE + 50);
    expect(rows(html)).toBe(STORES_PER_PAGE);
    expect(html).toContain(`Showing ${STORES_PER_PAGE} of ${STORES_PER_PAGE + 50}`);
    expect(html).toContain('Show 50 more');
  });

  it('draws every store when they fit on one page', async () => {
    const html = await render(30);
    expect(rows(html)).toBe(30);
    expect(html).not.toContain('more</button>');
  });
});

describe('store slug loader', () => {
  it('returns store with brands', async () => {
    const { ctx } = await setup();
    const { loader } = await import('~/routes/_public.stores.$slug');

    const req = new Request('http://localhost/stores/active-store');
    const res = await loader(routeArgs({ request: req, context: ctx, params: { slug: 'active-store' } }));
    const data = res as any;

    expect(data.store.slug).toBe('active-store');
    expect(data.store.brands).toHaveLength(1);
    expect(data.store.brands[0].slug).toBe('cool-brand');
  });

  it('throws 404 for unknown slug', async () => {
    const { ctx } = await setup();
    const { loader } = await import('~/routes/_public.stores.$slug');

    const req = new Request('http://localhost/stores/nope');
    let thrown: unknown;
    try {
      await loader(routeArgs({ request: req, context: ctx, params: { slug: 'nope' } }));
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(404);
  });

  it('throws 404 for inactive store', async () => {
    const { ctx } = await setup();
    const { loader } = await import('~/routes/_public.stores.$slug');

    const req = new Request('http://localhost/stores/inactive-store');
    let thrown: unknown;
    try {
      await loader(routeArgs({ request: req, context: ctx, params: { slug: 'inactive-store' } }));
    } catch (e) {
      thrown = e;
    }
    expect((thrown as Response).status).toBe(404);
  });
});

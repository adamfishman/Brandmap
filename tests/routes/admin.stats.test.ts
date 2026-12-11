import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { makeContext, routeArgs } from '../mocks/context';
import { ACCESS_ENV, signAccessJwt, stubAccessCerts } from '../mocks/access';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(__dirname, '../../migrations');

beforeEach(() => stubAccessCerts());
afterEach(() => vi.unstubAllGlobals());

async function adminRequest(url: string) {
  return new Request(url, { headers: { 'CF-Access-Jwt-Assertion': await signAccessJwt() } });
}

const ago = (days: number) => `datetime('now', '-${days} days')`;

async function setup() {
  const db = makeD1(MIGRATIONS);
  const exec = (sql: string) => db.prepare(sql).run();
  // Two curated brands from long ago, one published from a crawl, one pending, one rejected
  await exec(`INSERT INTO brands (id, name, slug, active, created_at) VALUES (1, 'Alpha', 'alpha', 1, ${ago(400)})`);
  await exec(`INSERT INTO brands (id, name, slug, active, created_at) VALUES (2, 'Beta', 'beta', 1, ${ago(400)})`);
  await exec(`INSERT INTO brands (id, name, slug, active, review_note, created_at) VALUES (3, 'Gamma', 'gamma', 1, 'fits', ${ago(10)})`);
  await exec(`INSERT INTO brands (id, name, slug, active, review_status, created_at) VALUES (4, 'Delta', 'delta', 0, 'pending', ${ago(2)})`);
  await exec(`INSERT INTO brands (id, name, slug, active, review_status, review_note) VALUES (5, 'Nope', 'nope', 0, 'rejected', 'no')`);

  await exec(`INSERT INTO stores (id, name, slug, city, country, lat, lng, website_url, created_at) VALUES (1, 'Portland Shop', 'p', 'Portland', 'US', 45.5, -122.6, 'https://p.example', ${ago(400)})`);
  await exec(`INSERT INTO stores (id, name, slug, city, country, lat, lng, created_at) VALUES (2, 'Seattle Shop', 's', 'Seattle', 'US', 47.6, -122.3, ${ago(20)})`);
  await exec(`INSERT INTO stores (id, name, slug, city, country, lat, lng, created_at) VALUES (3, 'Honolulu Shop', 'h', 'Honolulu', 'US', 21.3, -157.8, ${ago(3)})`);
  await exec(`INSERT INTO stores (id, name, slug, city, country, created_at) VALUES (4, 'Tokyo Shop', 't', 'Tokyo', 'JP', ${ago(1)})`);
  await exec(`INSERT INTO stores (id, name, slug, country, is_online_only) VALUES (5, 'Web Shop', 'w', 'US', 1)`);
  await exec(`INSERT INTO stores (id, name, slug, country, active) VALUES (6, 'Closed', 'c', 'US', 0)`);

  // Alpha + Beta share two stores; Gamma was found at Seattle
  for (const [b, s, d] of [[1, 1, 400], [2, 1, 400], [1, 2, 20], [2, 2, 20], [3, 2, 10], [1, 3, 3], [4, 3, 2], [1, 6, 5]]) {
    await exec(`INSERT INTO brand_stores (brand_id, store_id, created_at) VALUES (${b}, ${s}, ${ago(d)})`);
  }

  await exec(`INSERT INTO scrape_logs (status, ran_at) VALUES ('success', ${ago(1)})`);
  await exec(`INSERT INTO scrape_logs (status, ran_at) VALUES ('error', ${ago(1)})`);
  await exec(`INSERT INTO scrape_logs (status, ran_at) VALUES ('skipped', ${ago(5)})`);
  await exec(`INSERT INTO scrape_logs (status, ran_at) VALUES ('success', ${ago(200)})`);
  await exec(`INSERT INTO scrape_logs (status) VALUES ('running')`);

  const ctx = makeContext(db, 'test', ACCESS_ENV);
  return { db, ctx };
}

async function load(ctx: any, query = '') {
  const { loader } = await import('~/routes/_admin.admin.stats');
  return loader(routeArgs({ request: await adminRequest(`http://localhost/admin/stats${query}`), context: ctx, params: {} })) as any;
}

describe('admin stats loader', () => {
  it('requires an admin', async () => {
    const { ctx } = await setup();
    const { loader } = await import('~/routes/_admin.admin.stats');
    await expect(loader(routeArgs({ request: new Request('http://localhost/admin/stats'), context: ctx, params: {} })))
      .rejects.toBeDefined();
  });

  it('counts totals and the last week', async () => {
    const { ctx } = await setup();
    const data = await load(ctx);
    expect(data.range).toBe('90d');
    expect(data.totals).toMatchObject({
      stores: 5, brands: 3, pending: 1, links: 6, // live links skip pending Delta and the closed store
      storesThisWeek: 3, // Honolulu, Tokyo and Web Shop (created now)
      brandsThisWeek: 1, // Delta, pending
      linksThisWeek: 1,
    });
  });

  it('builds running totals that end at the live counts', async () => {
    const { ctx } = await setup();
    const data = await load(ctx, '?range=30d');
    const { growth, timeline } = data;
    expect(timeline.granularity).toBe('day');
    expect(growth.stores).toHaveLength(30);
    expect(growth.stores[0]).toBe(1); // only Portland predates the window
    expect(growth.stores.at(-1)).toBe(5);
    expect(growth.brands.curated.at(-1)).toBe(2);
    expect(growth.brands.discovered.at(-1)).toBe(1);
    expect(growth.brands.pending.at(-1)).toBe(1);
    expect(growth.brands.pending[0]).toBe(0);
    expect(growth.links.at(-1)).toBe(6);
    expect(growth.storesAdded.reduce((a: number, b: number) => a + b, 0)).toBe(4); // Seattle, Honolulu, Tokyo, Web Shop
  });

  it('counts finished scrapes in range by outcome', async () => {
    const { ctx } = await setup();
    const sum = (a: number[]) => a.reduce((s, n) => s + n, 0);
    const month = (await load(ctx, '?range=30d')).crawl;
    expect([sum(month.success), sum(month.error), sum(month.skipped)]).toEqual([1, 1, 1]);
    const all = (await load(ctx, '?range=all')).crawl;
    expect(sum(all.success)).toBe(2);
  });

  it('lists recent stores and brands, newest first, with where they came from', async () => {
    const { ctx } = await setup();
    const data = await load(ctx);
    expect(data.recentStores.map((s: any) => s.name).slice(0, 2)).toEqual(['Web Shop', 'Tokyo Shop']);
    expect(data.recentStores.find((s: any) => s.name === 'Tokyo Shop')).toMatchObject({ country: 'Japan', ago: 'yesterday' });
    expect(data.recentStores.find((s: any) => s.name === 'Seattle Shop')).toMatchObject({ via: 'Alpha', brands: 3 });
    expect(data.recentStores.some((s: any) => s.name === 'Closed')).toBe(false);
    expect(data.recentBrands.map((b: any) => [b.name, b.kind])).toEqual([
      ['Delta', 'pending'], ['Gamma', 'discovered'], ['Beta', 'curated'], ['Alpha', 'curated'],
    ]);
    expect(data.recentBrands.find((b: any) => b.name === 'Gamma').via).toBe('Seattle Shop');
  });

  it('reports coverage, top lists, pairs and trivia', async () => {
    const { ctx } = await setup();
    const data = await load(ctx);
    expect(data.coverage).toMatchObject({ total: 5, online: 1, geocoded: 3, website: 1, countries: 2, cities: 4, unlinked: 2 });
    expect(data.brandCoverage).toMatchObject({ active: 3, orphans: 0, pending: 1, rejected: 1 });
    expect(data.top.brands[0]).toMatchObject({ name: 'Alpha', n: 3 });
    expect(data.top.stores[0]).toMatchObject({ name: 'Seattle Shop', n: 3 });
    expect(data.top.countries[0]).toMatchObject({ name: 'United States', n: 4 });
    expect(data.pairs[0]).toMatchObject({ a_name: 'Alpha', b_name: 'Beta', n: 2 });
    expect(data.trivia.isolated).toMatchObject({ name: 'Honolulu Shop', nearest: { name: 'Portland Shop' } });
    expect(data.trivia.northernmost.name).toBe('Seattle Shop');
    expect(data.trivia.southernmost.name).toBe('Honolulu Shop');
    expect(data.brandsPerStore.median).toBe(1);
    expect(data.trivia.storesPerBrand).toBeCloseTo(6 / 3);
  });

  it('counts possible duplicates by match key', async () => {
    const { db, ctx } = await setup();
    const exec = (sql: string) => db.prepare(sql).run();
    await exec(`UPDATE stores SET match_key = lower(replace(name, ' ', '')), city_key = lower(city)`);
    await exec(`UPDATE brands SET match_key = lower(name)`);
    // A second Portland Shop in Portland (one group, one extra), one in another city (not a dupe),
    // and a pending twin of Alpha; the rejected Nope twin doesn't count
    await exec(`INSERT INTO stores (id, name, slug, city, country, match_key, city_key) VALUES
      (7, 'PORTLAND SHOP', 'p2', 'Portland', 'US', 'portlandshop', 'portland'),
      (8, 'Portland Shop', 'p3', 'Eugene', 'US', 'portlandshop', 'eugene'),
      (9, 'Portland Shop', 'p4', NULL, 'US', 'portlandshop', NULL)`);
    await exec(`INSERT INTO brands (id, name, slug, active, review_status, match_key) VALUES
      (6, 'ALPHA', 'alpha-2', 0, 'pending', 'alpha'), (7, 'NOPE', 'nope-2', 0, 'pending', 'nope')`);
    await exec(`INSERT INTO store_match_candidates (store_id, candidate_id, reason) VALUES (9, 1, 'no city to compare'), (9, 7, 'no city to compare')`);
    await exec(`INSERT INTO stores (id, name, slug, country) VALUES (10, 'New', 'new', 'US')`);
    await exec(`UPDATE stores SET match_key = NULL WHERE id = 10`);

    const data = await load(ctx, '?range=all');
    expect(data.duplicates).toEqual({ store_groups: 1, store_extra: 1, brand_groups: 1, brand_extra: 1, ambiguous: 1, unkeyed: 1 });
  });

  it('works on an empty database', async () => {
    const db = makeD1(MIGRATIONS);
    const data = await load(makeContext(db, 'test', ACCESS_ENV), '?range=all');
    expect(data.timeline.dates).toHaveLength(1);
    expect(data.totals).toMatchObject({ stores: 0, brands: 0, links: 0 });
    expect(data.trivia).toMatchObject({ isolated: null, northernmost: null, biggestDay: null });
    expect(data.pairs).toEqual([]);
    expect(data.duplicates).toEqual({ store_groups: 0, store_extra: 0, brand_groups: 0, brand_extra: 0, ambiguous: 0, unkeyed: 0 });
  });

  it('saves the figures for a day and serves every range from that copy', async () => {
    const { db, ctx } = await setup();
    const first = await load(ctx, '?range=30d');
    expect(first.builtAgo).toBe('just now');
    await db.prepare(`INSERT INTO stores (name, slug, country) VALUES ('Later Shop', 'later', 'US')`).run();
    const second = await load(ctx, '?range=1y');
    expect(second.totals.stores).toBe(5); // still the saved copy
    expect(second.builtAt).toBe(first.builtAt);

    // A copy older than a day is rebuilt
    await db.prepare(`UPDATE snapshots SET built_at = datetime('now', '-25 hours') WHERE name = 'admin_stats'`).run();
    expect((await load(ctx)).totals.stores).toBe(6);
  });

  it('rebuilds the figures on Refresh', async () => {
    const { db, ctx } = await setup();
    await load(ctx);
    await db.prepare(`INSERT INTO stores (name, slug, country) VALUES ('Later Shop', 'later', 'US')`).run();
    const { action } = await import('~/routes/_admin.admin.stats');
    const request = new Request('http://localhost/admin/stats', {
      method: 'POST', headers: { 'CF-Access-Jwt-Assertion': await signAccessJwt() }, body: new FormData(),
    });
    expect(await action(routeArgs({ request, context: ctx, params: {} }) as any)).toEqual({ ok: true });
    expect((await load(ctx)).totals.stores).toBe(6);
  });

  it('refuses Refresh to anyone but an admin', async () => {
    const { ctx } = await setup();
    const { action } = await import('~/routes/_admin.admin.stats');
    const request = new Request('http://localhost/admin/stats', { method: 'POST', body: new FormData() });
    await expect(action(routeArgs({ request, context: ctx, params: {} }) as any)).rejects.toBeDefined();
  });
});

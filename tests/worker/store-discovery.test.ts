import { describe, it, expect, vi, afterEach } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { makeContext } from '../mocks/context';
import { geocodeStore, sameName } from '../../worker/geocode';
import {
  brandKey, buildBrandLookup, cleanBrandNames, findBrandPageUrl, findKnownBrand, looksGarbled, ungarble, parseNameArray, resolveBrandPart,
  scrapeStoreBrands, splitCollabLabel, withinOneEdit,
} from '../../worker/store-brands';
import { findStoreWebsite, parseWebsiteAnswer } from '../../worker/website-finder';
import { backfillMatchKeys, countPending, runMaintenanceBatch } from '../../worker/maintenance';
import { applyEnrichment, cleanTags, enrichBrand } from '../../worker/brand-enrich';
import { hostOf } from '~/lib/url';
import {
  acceptSuggestedWebsite, getDiscoveredBrands, getRejectedBrands, getStoreById, publishRejectedBrand, setBrandActive, updateStore, createStore,
} from '~/lib/db.server';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(__dirname, '../../migrations');

function freshEnv() {
  const db = makeD1(MIGRATIONS);
  return { db, env: { DB: db, ANTHROPIC_API_KEY: 'test-key', ENVIRONMENT: 'test' } as any };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const json = (body: unknown, status = 200) => ({
  ok: status < 400, status, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body),
});
const html = (body: string, status = 200) => ({
  ok: status < 400, status, headers: new Headers(), json: async () => { throw new Error('not json'); }, text: async () => body,
});
const claudeText = (text: string) => json({ stop_reason: 'end_turn', content: [{ type: 'text', text }] });

// Routes fetch calls by URL substring; the first matching rule wins
function stubFetch(rules: [string, (url: string, init?: any) => any][]) {
  const fn = vi.fn(async (url: string, init?: any) => {
    for (const [match, respond] of rules) if (url.includes(match)) return respond(url, init);
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

const noSleep = async () => {};

// ─── geocodeStore ─────────────────────────────────────────────

describe('geocodeStore', () => {
  const base = { name: 'Son of a Stag', address: null, city: 'London', state_region: 'ENG', country: 'GB', postal_code: null };

  it('uses the street address when there is one', async () => {
    const fetchMock = stubFetch([['nominatim', () => json([{ lat: '51.5', lon: '-0.07', category: 'place', type: 'house' }])]]);
    const r = await geocodeStore({ ...base, address: '91 Brick Ln' }, noSleep);
    expect(r).toEqual({ status: 'exact', lat: 51.5, lng: -0.07, osmId: null });
    const url = new URL(fetchMock.mock.calls[0][0]);
    expect(url.searchParams.get('street')).toBe('91 Brick Ln');
    expect(url.searchParams.get('countrycodes')).toBe('gb');
    expect(fetchMock.mock.calls[0][1].headers['User-Agent']).toMatch(/Brandmap/);
  });

  it('accepts a name search only when it matched a shop', async () => {
    stubFetch([['nominatim', () => json([{ lat: '51.52', lon: '-0.07', category: 'shop', type: 'clothes' }])]]);
    const r = await geocodeStore(base, noSleep);
    expect(r.status).toBe('exact');
  });

  it("keeps the shop's OpenStreetMap id only when the hit is the shop by name", async () => {
    stubFetch([['nominatim', () => json([{ lat: '51.52', lon: '-0.07', category: 'shop', type: 'clothes', name: 'Son Of A Stag', osm_type: 'node', osm_id: 4521 }])]]);
    expect(await geocodeStore(base, noSleep)).toEqual({ status: 'exact', lat: 51.52, lng: -0.07, osmId: 'node/4521' });

    // Another shop at the address, or a house with no name: coordinates, but no id
    stubFetch([['nominatim', () => json([{ lat: '51.5', lon: '-0.07', category: 'shop', name: 'Stag Hardware', osm_type: 'way', osm_id: 9 }])]]);
    expect((await geocodeStore({ ...base, address: '91 Brick Ln' }, noSleep)).osmId).toBeNull();
    stubFetch([['nominatim', () => json([{ lat: '51.5', lon: '-0.07', category: 'place', type: 'house', osm_type: 'node', osm_id: 7 }])]]);
    expect((await geocodeStore({ ...base, address: '91 Brick Ln' }, noSleep)).osmId).toBeNull();
  });

  it('falls back to the city centre as approximate', async () => {
    let call = 0;
    stubFetch([['nominatim', () => (++call === 1
      ? json([{ lat: '1', lon: '1', category: 'highway', type: 'residential' }])
      : json([{ lat: '51.50', lon: '-0.12', category: 'boundary', type: 'administrative' }]))]]);
    const r = await geocodeStore(base, noSleep);
    expect(r).toEqual({ status: 'approx', lat: 51.5, lng: -0.12, osmId: null });
  });

  it('sends region names, not ISO subdivision codes', async () => {
    const fetchMock = stubFetch([['nominatim', () => json([])]]);
    await geocodeStore({ ...base, city: 'Tokyo', state_region: '13', country: 'JP' }, noSleep);
    const cityCall = new URL(fetchMock.mock.calls[1][0]);
    expect(cityCall.searchParams.get('state')).toBe('Tokyo');
    expect(cityCall.searchParams.get('countrycodes')).toBe('jp');
  });

  it('fails without an address or city', async () => {
    const fetchMock = stubFetch([]);
    const r = await geocodeStore({ ...base, city: null }, noSleep);
    expect(r.status).toBe('failed');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('runMaintenanceBatch — geocode', () => {
  it('fills coordinates for stores missing them and skips online-only stores', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country) VALUES (1, 'A', 'a', 'Portland', 'US')`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country, is_online_only) VALUES (2, 'B', 'b', 'Portland', 'US', 1)`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country, lat, lng) VALUES (3, 'C', 'c', 'Portland', 'US', 1, 1)`).run();
    expect(await countPending(env, 'geocode')).toBe(1);

    stubFetch([['nominatim', () => json([{ lat: '45.5', lon: '-122.6', category: 'boundary' }])]]);
    const res = await runMaintenanceBatch(env, 'geocode', { maxItems: 10, maxMs: 60_000 });

    expect(res).toMatchObject({ processed: 1, remaining: 0 });
    const s = await db.prepare(`SELECT lat, lng, geocode_status FROM stores WHERE id = 1`).first<any>();
    expect(s).toEqual({ lat: 45.5, lng: -122.6, geocode_status: 'approx' });
  });

  it("saves the shop's OpenStreetMap id with its coordinates", async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country) VALUES (1, 'Blue Owl', 'blue-owl', 'Seattle', 'US')`).run();
    stubFetch([['nominatim', () => json([{ lat: '47.6', lon: '-122.3', category: 'shop', name: 'Blue Owl Workshop', osm_type: 'way', osm_id: 88 }])]]);
    await runMaintenanceBatch(env, 'geocode', { maxItems: 10, maxMs: 60_000 });
    expect(await db.prepare(`SELECT osm_id, geocode_status FROM stores WHERE id = 1`).first<any>())
      .toEqual({ osm_id: 'way/88', geocode_status: 'exact' });
  });

  it('pins US shops before shops abroad', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country) VALUES (1, 'A', 'a', 'Tokyo', 'JP'), (2, 'B', 'b', 'Portland', 'US')`).run();
    stubFetch([['nominatim', () => json([{ lat: '45.5', lon: '-122.6', category: 'boundary' }])]]);
    const res = await runMaintenanceBatch(env, 'geocode', { maxItems: 1, maxMs: 60_000 });
    expect(res.items.map((i) => i.id)).toEqual([2]);
  });

  it('leaves the store queued when Nominatim errors', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country) VALUES (1, 'A', 'a', 'Portland', 'US')`).run();
    stubFetch([['nominatim', () => json({}, 403)]]);
    const res = await runMaintenanceBatch(env, 'geocode', { maxItems: 10, maxMs: 60_000 });
    expect(res.items[0].ok).toBe(false);
    expect(await countPending(env, 'geocode')).toBe(1);
  });
});

// ─── store-site brand scraping ────────────────────────────────

describe('brand name helpers', () => {
  it('matches brands across common suffixes', () => {
    expect(brandKey('Naked & Famous Denim')).toBe(brandKey('Naked & Famous'));
    expect(brandKey('orSlow')).toBe(brandKey('ORSLOW'));
  });

  it('drops junk, duplicates and the store itself', () => {
    expect(cleanBrandNames(['orSlow', 'ORSLOW', 'Gift Card', 'Lost & Found', ' Merz b. Schwanen ', 'x'], 'Lost & Found'))
      .toEqual(['orSlow', 'Merz b. Schwanen']);
    expect(cleanBrandNames(['F E R A', 'Kapital'], 'FERA')).toEqual(['Kapital']);
  });

  it('finds a same-site brands page', () => {
    const page = `<a href="https://instagram.com/brands">Brands</a>
      <a href="/collections/shirts">Shirts</a>
      <a href="/pages/brands">Our Brands</a>`;
    expect(findBrandPageUrl(page, 'https://www.shop.com/')).toBe('https://www.shop.com/pages/brands');
    expect(findBrandPageUrl('<a href="/about">About</a>', 'https://shop.com')).toBeNull();
  });
});

describe('scrapeStoreBrands — Shopify', () => {
  it('links known brands (rejected ones too, hidden) and creates pending ones', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Naked & Famous Denim', 'naked-and-famous', '[]')`).run();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags, active, review_status) VALUES (2, 'Junk Co', 'junk-co', '[]', 0, 'rejected')`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, website_url) VALUES (10, 'Lost & Found', 'lost-found', 'https://lostandfound.example/shop')`).run();

    stubFetch([['/products.json', (url) => url.includes('page=1')
      ? json({ products: [
          { vendor: 'Naked & Famous' }, { vendor: 'Kapital' }, { vendor: 'Kapital' },
          { vendor: 'Lost & Found' }, { vendor: 'Gift Card' }, { vendor: 'Junk Co' },
        ] })
      : json({ products: [] })]]);

    const r = await scrapeStoreBrands({ id: 10, name: 'Lost & Found', website_url: 'https://lostandfound.example/shop' }, env);
    expect(r).toEqual({ method: 'shopify', found: 3, linked: 3, newBrands: 1, collabs: 0 });

    const links = await db.prepare(`SELECT brand_id, confirmed, source FROM brand_stores ORDER BY brand_id`).all<any>();
    expect(links.results).toEqual([
      { brand_id: 1, confirmed: 0, source: 'store_site' },
      { brand_id: 2, confirmed: 0, source: 'store_site' },
      { brand_id: 3, confirmed: 0, source: 'store_site' },
    ]);
    const kapital = await db.prepare(`SELECT name, slug, active, review_status FROM brands WHERE id = 3`).first<any>();
    expect(kapital).toEqual({ name: 'Kapital', slug: 'kapital', active: 0, review_status: 'pending' });

    const store = await db.prepare(`SELECT brands_scraped_at FROM stores WHERE id = 10`).first<any>();
    expect(store.brands_scraped_at).toBeTruthy();
    const log = await db.prepare(`SELECT store_id, brand_id, status FROM scrape_logs`).first<any>();
    expect(log).toEqual({ store_id: 10, brand_id: null, status: 'success' });

    // A second scrape adds nothing new
    const again = await scrapeStoreBrands({ id: 10, name: 'Lost & Found', website_url: 'https://lostandfound.example' }, env);
    expect(again).toMatchObject({ linked: 0, newBrands: 0 });
  });
});

describe('scrapeStoreBrands — batching', () => {
  it('writes a long brand list in a few D1 calls', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Kapital', 'kapital', '[]')`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, website_url) VALUES (10, 'Shop', 'shop', 'https://shop.example')`).run();

    const vendors = ['Kapital', ...Array.from({ length: 150 }, (_, i) => `Maker ${i}`)];
    stubFetch([['/products.json', (url) => url.includes('page=1')
      ? json({ products: vendors.map((vendor) => ({ vendor })) })
      : json({ products: [] })]]);
    const prepare = vi.spyOn(db, 'prepare');
    const batch = vi.spyOn(db, 'batch');

    const r = await scrapeStoreBrands({ id: 10, name: 'Shop', website_url: 'https://shop.example' }, env);
    expect(r).toMatchObject({ found: 151, linked: 151, newBrands: 150 });

    // The brand list (one batch with its version), then 150 new brands and 151 links: two
    // insert batches and four link batches, no per-brand lookups
    expect(batch).toHaveBeenCalledTimes(7);
    expect(prepare.mock.calls.filter(([sql]) => String(sql).includes('SELECT 1 FROM brands'))).toHaveLength(0);
  });
});

describe('scrapeStoreBrands — brand list kept between stores', () => {
  const listReads = (prepare: { mock: { calls: unknown[][] } }) =>
    prepare.mock.calls.filter(([sql]) => String(sql).includes('merged_into_id FROM brands')).length;

  async function setup() {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Kapital', 'kapital', '[]')`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, website_url) VALUES (10, 'One', 'one', 'https://one.example'), (11, 'Two', 'two', 'https://two.example'), (12, 'Three', 'three', 'https://three.example')`).run();
    let vendors: string[] = [];
    stubFetch([['/products.json', (url) => json({ products: url.includes('page=1') ? vendors.map((vendor) => ({ vendor })) : [] })]]);
    const prepare = vi.spyOn(db, 'prepare');
    const scrape = (id: number, list: string[]) => {
      vendors = list;
      return scrapeStoreBrands({ id, name: `Store ${id}`, website_url: `https://s${id}.example` }, env);
    };
    return { db, prepare, scrape };
  }

  it('reads every brand once, then only the version, while nothing changes', async () => {
    const { prepare, scrape } = await setup();
    await scrape(10, ['Kapital']);
    await scrape(11, ['Kapital']);
    await scrape(12, ['KAPITAL']);
    expect(listReads(prepare)).toBe(1);
  });

  it('keeps the brands a scrape creates, so the next store finds them without a reload', async () => {
    const { db, prepare, scrape } = await setup();
    expect(await scrape(10, ['Kapital', 'New Maker'])).toMatchObject({ newBrands: 1 });
    expect(await scrape(11, ['New Maker'])).toMatchObject({ newBrands: 0, linked: 1 });
    expect(listReads(prepare)).toBe(1);
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM brands WHERE name = 'New Maker'`).first('n')).toBe(1);
  });

  it('reloads when a brand changes anywhere else, such as a merge or a new brand', async () => {
    const { db, prepare, scrape } = await setup();
    await scrape(10, ['Kapital']);
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (2, 'Kapital Kountry', 'kapital-kountry', '[]')`).run();
    await db.prepare(`UPDATE brands SET merged_into_id = 1 WHERE id = 2`).run();
    expect(await scrape(11, ['Kapital Kountry'])).toMatchObject({ newBrands: 0, linked: 1 });
    expect(listReads(prepare)).toBe(2);
    // Linked to the brand it was merged into
    expect(await db.prepare(`SELECT brand_id FROM brand_stores WHERE store_id = 11`).first('brand_id')).toBe(1);
  });

  it('ignores changes that don\'t touch names, slugs, review status or merges', async () => {
    const { db, prepare, scrape } = await setup();
    await scrape(10, ['Kapital']);
    await db.prepare(`UPDATE brands SET tags = '["denim"]', review_status = review_status WHERE id = 1`).run();
    await scrape(11, ['Kapital']);
    expect(listReads(prepare)).toBe(1);
  });

  it('reads the list every time without the version row', async () => {
    const { db, prepare, scrape } = await setup();
    for (const t of ['brands_version_insert', 'brands_version_delete', 'brands_version_update', 'brands_public_version_insert', 'brands_public_version_delete', 'brands_public_version_update']) await db.prepare(`DROP TRIGGER ${t}`).run();
    await db.prepare(`DROP TABLE data_versions`).run();
    await scrape(10, ['Kapital']);
    await scrape(11, ['Kapital', 'Other Maker']);
    expect(listReads(prepare)).toBe(2);
  });
});

describe('splitCollabLabel', () => {
  const tracked = new Set(['sacai', 'tom-and-teddy']);
  const isKnown = (s: string) => tracked.has(brandKey(s));

  it('splits on x, X and ×, first-named brand first', () => {
    expect(splitCollabLabel('SACAI X CARHARTT WIP', isKnown)).toEqual({ owner: 'SACAI', partners: ['CARHARTT WIP'] });
    expect(splitCollabLabel('sacai x Levi\'s', isKnown)).toEqual({ owner: 'sacai', partners: ["Levi's"] });
    expect(splitCollabLabel('Moon Boot × Guest in Residence', isKnown)).toEqual({ owner: 'Moon Boot', partners: ['Guest in Residence'] });
    expect(splitCollabLabel('A X B X C', isKnown)).toEqual({ owner: 'A', partners: ['B', 'C'] });
  });

  it('splits on " AND " and " - "', () => {
    expect(splitCollabLabel('GIORGIO ARMANI - 10 CORSO COMO', isKnown)).toEqual({ owner: 'GIORGIO ARMANI', partners: ['10 CORSO COMO'] });
    expect(splitCollabLabel('VALENTINO GARAVANI AND VANS', isKnown)).toEqual({ owner: 'VALENTINO GARAVANI', partners: ['VANS'] });
  });

  it('only splits on separators with spaces around them', () => {
    expect(splitCollabLabel('Y-3', isKnown)).toBeNull();
    expect(splitCollabLabel('K-Way', isKnown)).toBeNull();
    expect(splitCollabLabel('Love & Stones', isKnown)).toBeNull();
    expect(splitCollabLabel('Malcolm X', isKnown)).toBeNull();
    expect(splitCollabLabel('Andersen-Andersen', isKnown)).toBeNull();
  });

  it('never splits denylisted names or tracked brands', () => {
    expect(splitCollabLabel('NICHOLSON AND NICHOLSON', isKnown)).toBeNull();
    expect(splitCollabLabel('Dolce and Gabbana', isKnown)).toBeNull();
    expect(splitCollabLabel('TOM AND TEDDY', isKnown)).toBeNull();
  });
});

describe('resolveBrandPart', () => {
  const byKey = new Map([
    ['be-rbrick', 'Be@rbrick'], ['mm6-maison-margiela', 'MM6 Maison Margiela'],
    ['junya-watanabe', 'Junya Watanabe'], ['junya-watanabe-man', 'Junya Watanabe Man'],
  ]);
  it('matches exactly or by unambiguous word prefix', () => {
    expect(resolveBrandPart('BE@RBRICK AROMA ORNAMENT', byKey)).toBe('Be@rbrick');
    expect(resolveBrandPart('MM6', byKey)).toBe('MM6 Maison Margiela');
    expect(resolveBrandPart('JUNYA WATANABE MAN', byKey)).toBe('Junya Watanabe Man');
    expect(resolveBrandPart('JUNYA', byKey)).toBeUndefined(); // two candidates
    expect(resolveBrandPart('Kapital', byKey)).toBeUndefined();
  });
});

describe('scrapeStoreBrands — collabs', () => {
  it('links the first-named brand and records partners instead of creating collab brands', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES
      (1, 'sacai', 'sacai', '[]'), (2, 'Carhartt WIP', 'carhartt-wip', '[]'), (3, 'Clarks', 'clarks', '[]'),
      (4, 'MM6 Maison Margiela', 'mm6-maison-margiela', '[]')`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, website_url) VALUES (10, '10 Corso Como', '10-corso-como', 'https://10corsocomo.example')`).run();
    // Clarks is already stocked as a main line from an earlier scrape
    await db.prepare(`INSERT INTO brand_stores (brand_id, store_id, confirmed, source) VALUES (3, 10, 1, 'manual')`).run();

    stubFetch([['/products.json', (url) => url.includes('page=1')
      ? json({ products: [
          { vendor: 'SACAI X CARHARTT WIP' }, { vendor: "SACAI X LEVI'S" }, { vendor: 'SACAI X 10 CORSO COMO' },
          { vendor: 'CLARKS X 10 CORSO COMO' }, { vendor: 'MM6 X SALOMON' }, { vendor: 'ROSSIGNOLI X 10 CORSO COMO' },
        ] })
      : json({ products: [] })]]);

    const r = await scrapeStoreBrands({ id: 10, name: '10 Corso Como', website_url: 'https://10corsocomo.example' }, env);
    expect(r).toMatchObject({ found: 6, linked: 3, newBrands: 1, collabs: 6 }); // sacai, MM6, new pending Rossignoli

    const brands = await db.prepare(`SELECT name FROM brands ORDER BY id`).all<any>();
    expect(brands.results.map((b: any) => b.name)).toEqual(['sacai', 'Carhartt WIP', 'Clarks', 'MM6 Maison Margiela', 'ROSSIGNOLI']);
    // A brand first seen in a collab waits in review like any other discovered brand
    const rossignoli = await db.prepare(`SELECT active, review_status FROM brands WHERE id = 5`).first<any>();
    expect(rossignoli).toEqual({ active: 0, review_status: 'pending' });

    const links = await db.prepare(`SELECT brand_id, mainline FROM brand_stores ORDER BY brand_id`).all<any>();
    expect(links.results).toEqual([
      { brand_id: 1, mainline: 0 }, { brand_id: 3, mainline: 1 }, { brand_id: 4, mainline: 0 }, { brand_id: 5, mainline: 0 },
    ]);

    const collabs = await db.prepare(`
      SELECT bs.brand_id, c.partner_name, c.partner_brand_id, c.store_exclusive, c.source_label
      FROM brand_store_collabs c JOIN brand_stores bs ON bs.id = c.brand_store_id
      ORDER BY bs.brand_id, c.partner_name`).all<any>();
    expect(collabs.results).toEqual([
      { brand_id: 1, partner_name: '10 Corso Como', partner_brand_id: null, store_exclusive: 1, source_label: 'SACAI X 10 CORSO COMO' },
      { brand_id: 1, partner_name: 'Carhartt WIP', partner_brand_id: 2, store_exclusive: 0, source_label: 'SACAI X CARHARTT WIP' },
      { brand_id: 1, partner_name: "LEVI'S", partner_brand_id: null, store_exclusive: 0, source_label: "SACAI X LEVI'S" },
      { brand_id: 3, partner_name: '10 Corso Como', partner_brand_id: null, store_exclusive: 1, source_label: 'CLARKS X 10 CORSO COMO' },
      { brand_id: 4, partner_name: 'SALOMON', partner_brand_id: null, store_exclusive: 0, source_label: 'MM6 X SALOMON' },
      { brand_id: 5, partner_name: '10 Corso Como', partner_brand_id: null, store_exclusive: 1, source_label: 'ROSSIGNOLI X 10 CORSO COMO' },
    ]);

    // Listing sacai on its own later upgrades the link to main line; nothing is duplicated
    stubFetch([['/products.json', (url) => url.includes('page=1')
      ? json({ products: [{ vendor: 'sacai' }, { vendor: 'SACAI X CARHARTT WIP' }] })
      : json({ products: [] })]]);
    const again = await scrapeStoreBrands({ id: 10, name: '10 Corso Como', website_url: 'https://10corsocomo.example' }, env);
    expect(again).toMatchObject({ linked: 0, newBrands: 0 });
    const log = await db.prepare(`SELECT message FROM scrape_logs ORDER BY id LIMIT 1`).first<any>();
    expect(log.message).toContain('6 collabs parsed');
    const sacai = await db.prepare(`SELECT mainline FROM brand_stores WHERE brand_id = 1`).first<any>();
    expect(sacai.mainline).toBe(1);
    const n = await db.prepare(`SELECT COUNT(*) AS n FROM brand_store_collabs`).first<any>();
    expect(n.n).toBe(6);
  });
});

describe('scrapeStoreBrands — HTML fallback', () => {
  it('follows the brands link and asks Claude for names', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO stores (id, name, slug, website_url) VALUES (10, 'Shop', 'shop', 'https://shop.example')`).run();

    const fetchMock = stubFetch([
      ['/products.json', () => html('not found', 404)],
      ['api.anthropic.com', () => claudeText('```json\n["Yuketen", "orSlow"]\n```')],
      ['/designers', () => html('<h1>Designers</h1><p>Yuketen orSlow</p>')],
      ['shop.example', () => html('<nav><a href="/designers">Designers</a></nav>')],
    ]);

    const r = await scrapeStoreBrands({ id: 10, name: 'Shop', website_url: 'https://shop.example' }, env);
    expect(r).toMatchObject({ method: 'html', found: 2, newBrands: 2 });
    const claudeCall = fetchMock.mock.calls.find(([u]) => u.includes('anthropic'))!;
    expect(JSON.parse(claudeCall[1].body).messages[0].content).toContain('Yuketen orSlow');
  });

  it('logs errors and marks the store as attempted', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO stores (id, name, slug, website_url) VALUES (10, 'Shop', 'shop', 'https://shop.example')`).run();
    stubFetch([['shop.example', () => html('down', 500)]]);

    await expect(scrapeStoreBrands({ id: 10, name: 'Shop', website_url: 'https://shop.example' }, env)).rejects.toThrow();
    const log = await db.prepare(`SELECT status FROM scrape_logs`).first<any>();
    expect(log.status).toBe('error');
    expect(await countPending(env, 'store_brands')).toBe(0);
  });
});

// ─── website finder ───────────────────────────────────────────

describe('parseWebsiteAnswer', () => {
  it('accepts a confident store URL', () => {
    expect(parseWebsiteAnswer('Found it.\n{"url": "https://sonofastag.com", "confidence": "high"}')).toBe('https://sonofastag.com');
  });
  it('rejects low confidence, social profiles, and non-http URLs', () => {
    expect(parseWebsiteAnswer('{"url": "https://a.com", "confidence": "low"}')).toBeNull();
    expect(parseWebsiteAnswer('{"url": "https://www.instagram.com/shop", "confidence": "high"}')).toBeNull();
    expect(parseWebsiteAnswer('{"url": "javascript:alert(1)", "confidence": "high"}')).toBeNull();
    expect(parseWebsiteAnswer('{"url": null, "confidence": "low"}')).toBeNull();
    expect(parseWebsiteAnswer('no json here')).toBeNull();
  });
});

describe('findStoreWebsite', () => {
  const insert = (db: D1Database) =>
    db.prepare(`INSERT INTO stores (id, name, slug, city, country) VALUES (1, 'Son of a Stag', 'sos', 'London', 'GB')`).run();
  const saved = (db: D1Database) =>
    db.prepare(`SELECT website_url, suggested_website_url, website_searched_at FROM stores`).first<any>();
  const osmHit = (over: object = {}) => ({
    lat: '51.5', lon: '-0.1', name: 'Son of a Stag', category: 'shop', type: 'clothes',
    extratags: { website: 'https://sonofastag.com/' }, ...over,
  });

  it('takes the website OpenStreetMap lists, without an AI call', async () => {
    const { db, env } = freshEnv();
    await insert(db);
    const fetchMock = stubFetch([['nominatim', () => Response.json([osmHit()])]]);
    const sleep = vi.fn(noSleep);

    expect(await findStoreWebsite(await getStoreById(makeContext(db), 1) as any, env, sleep))
      .toEqual({ url: 'https://sonofastag.com/', source: 'osm' });

    const url = new URL(fetchMock.mock.calls[0][0]);
    expect(url.searchParams.get('q')).toBe('Son of a Stag, London');
    expect(url.searchParams.get('extratags')).toBe('1');
    expect(url.searchParams.get('countrycodes')).toBe('gb');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(1100); // Nominatim's one request a second
    const s = await saved(db);
    expect(s).toMatchObject({ website_url: null, suggested_website_url: 'https://sonofastag.com/' });
    expect(s.website_searched_at).toBeTruthy();
  });

  it('accepts a bare contact:website, but not another shop, a street, or a social profile', async () => {
    const { db, env } = freshEnv();
    await insert(db);
    stubFetch([['nominatim', () => Response.json([
      osmHit({ name: 'Stag Hardware' }),
      osmHit({ category: 'highway', type: 'residential' }),
      osmHit({ extratags: { website: 'https://www.instagram.com/sonofastag' } }),
    ])], ['api.anthropic.com', () => claudeText('{"url": null, "confidence": "low"}')]]);
    expect(await findStoreWebsite(await getStoreById(makeContext(db), 1) as any, env, noSleep)).toEqual({ url: null, source: 'ai' });

    stubFetch([['nominatim', () => Response.json([osmHit({ name: 'The Son of a Stag', extratags: { 'contact:website': 'sonofastag.com' } })])]]);
    expect((await findStoreWebsite(await getStoreById(makeContext(db), 1) as any, env, noSleep)).url).toBe('https://sonofastag.com');
  });

  it("saves the shop's OpenStreetMap id, with a site or without one", async () => {
    const { db, env } = freshEnv();
    await insert(db);
    stubFetch([['nominatim', () => Response.json([osmHit({ osm_type: 'node', osm_id: 31 })])]]);
    await findStoreWebsite(await getStoreById(makeContext(db), 1) as any, env, noSleep);
    expect(await db.prepare(`SELECT osm_id FROM stores WHERE id = 1`).first('osm_id')).toBe('node/31');

    const second = freshEnv();
    await insert(second.db);
    stubFetch([
      ['nominatim', () => Response.json([osmHit({ name: 'Stag Hardware', osm_type: 'node', osm_id: 5 }), osmHit({ extratags: {}, osm_type: 'way', osm_id: 32 })])],
      ['api.anthropic.com', () => claudeText('{"url": null, "confidence": "low"}')],
    ]);
    await findStoreWebsite(await getStoreById(makeContext(second.db), 1) as any, second.env, noSleep);
    expect(await second.db.prepare(`SELECT osm_id FROM stores WHERE id = 1`).first('osm_id')).toBe('way/32');
  });

  it('searches with AI when OpenStreetMap has no site or fails', async () => {
    for (const nominatim of [() => Response.json([osmHit({ extratags: {} })]), () => new Response('busy', { status: 503 })]) {
      const { db, env } = freshEnv();
      await insert(db);
      const fetchMock = stubFetch([
        ['nominatim', nominatim],
        ['api.anthropic.com', () => claudeText('{"url": "https://sonofastag.com", "confidence": "high"}')],
      ]);

      expect(await findStoreWebsite(await getStoreById(makeContext(db), 1) as any, env, noSleep))
        .toEqual({ url: 'https://sonofastag.com', source: 'ai' });

      const claude = fetchMock.mock.calls.find(([u]) => String(u).includes('anthropic'))!;
      expect(JSON.parse(claude[1].body).tools[0].type).toMatch(/^web_search/);
      expect((await saved(db)).suggested_website_url).toBe('https://sonofastag.com');
    }
  });

  it('skips OpenStreetMap for a store with no city', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO stores (id, name, slug) VALUES (1, 'Son of a Stag', 'sos')`).run();
    const fetchMock = stubFetch([['api.anthropic.com', () => claudeText('{"url": null, "confidence": "low"}')]]);
    await findStoreWebsite(await getStoreById(makeContext(db), 1) as any, env, noSleep);
    expect(fetchMock.mock.calls.map(([u]) => new URL(u).hostname)).toEqual(['api.anthropic.com']);
  });
});

describe('sameName', () => {
  it('matches the same name written differently, not a different shop', () => {
    expect(sameName('Son Of A Stag Ltd', 'Son of a Stag')).toBe(true);
    expect(sameName('The Son of a Stag', 'Son of a Stag')).toBe(true);
    expect(sameName('Café Kitsuné', 'Cafe Kitsune')).toBe(true);
    expect(sameName('Stag Hardware', 'Son of a Stag')).toBe(false);
    expect(sameName(undefined, 'Son of a Stag')).toBe(false);
    expect(sameName('A', 'A')).toBe(false); // too short to tell
  });
});

// ─── review queue + db ────────────────────────────────────────

describe('review queue', () => {
  it('lists auto-rejected brands and publishes one on override', async () => {
    const { db } = freshEnv();
    const ctx = makeContext(db);
    await db.prepare(`INSERT INTO stores (id, name, slug) VALUES (1, 'S', 's')`).run();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags, active, review_status, review_note) VALUES
      (1, 'A', 'a', '[]', 0, 'rejected', 'Doesn''t fit: fast fashion'), (2, 'B', 'b', '[]', 0, 'rejected', 'Not a brand')`).run();
    await db.prepare(`INSERT INTO brand_stores (brand_id, store_id, confirmed, source) VALUES (1, 1, 0, 'store_site')`).run();

    const rejected = await getRejectedBrands(ctx);
    expect(rejected.map((b) => [b.name, b.review_note, b.store_count, b.store_names]))
      .toEqual([['A', "Doesn't fit: fast fashion", 1, 'S'], ['B', 'Not a brand', 0, null]]);

    await publishRejectedBrand(ctx, 1);
    await setBrandActive(ctx, 2, true);
    const brands = await db.prepare(`SELECT id, active, review_status FROM brands ORDER BY id`).all<any>();
    expect(brands.results).toEqual([
      { id: 1, active: 1, review_status: null },
      { id: 2, active: 1, review_status: null },
    ]);
  });

  it('accepting a website suggestion queues the store for a brand scrape', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO stores (id, name, slug, suggested_website_url) VALUES (1, 'S', 's', 'https://s.example')`).run();
    await acceptSuggestedWebsite(makeContext(db), 1);
    const s = await db.prepare(`SELECT website_url, suggested_website_url FROM stores`).first<any>();
    expect(s).toEqual({ website_url: 'https://s.example', suggested_website_url: null });
    expect(await countPending(env, 'store_brands')).toBe(1);
  });
});

describe('updateStore geocode_status', () => {
  it('marks edited coordinates manual and re-queues cleared ones', async () => {
    const { db } = freshEnv();
    const ctx = makeContext(db);
    const id = await createStore(ctx, { name: 'S', slug: 's' });
    await db.prepare(`UPDATE stores SET lat = 1, lng = 2, geocode_status = 'approx' WHERE id = ?`).bind(id).run();
    const status = async () => (await getStoreById(ctx, id))?.geocode_status;

    await updateStore(ctx, id, { name: 'S', lat: 1, lng: 2 });
    expect(await status()).toBe('approx');

    await updateStore(ctx, id, { name: 'S', lat: 1.5, lng: 2 });
    expect(await status()).toBe('manual');

    await updateStore(ctx, id, { name: 'S', lat: null, lng: null });
    expect(await status()).toBeNull();
  });
});

// ─── brand enrichment ─────────────────────────────────────────

describe('enrichment', () => {
  async function setup() {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO stores (id, name, slug, website_url) VALUES (1, 'FERA', 'fera', 'https://www.fera.co')`).run();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags, sustainability_notes) VALUES
      (1, 'Matias', 'matias', '["denim","japanese"]', 'Curated notes')`).run();
    await db.prepare(`UPDATE brands SET website_url = 'https://matias.com' WHERE id = 1`).run();
    return { db, env };
  }
  const discovered = (db: D1Database, id: number, name: string) => db.prepare(`
    INSERT INTO brands (id, name, slug, tags, active, include_in_global, review_status)
    VALUES (?, ?, ?, '[]', 0, 0, 'pending')`).bind(id, name, name.toLowerCase().replace(/[^a-z0-9]+/g, '-')).run()
    .then(() => db.prepare(`INSERT INTO brand_stores (brand_id, store_id, confirmed, source) VALUES (?, 1, 0, 'store_site')`).bind(id).run());
  const row = (db: D1Database, id: number) => db.prepare(`SELECT * FROM brands WHERE id = ?`).bind(id).first<any>();

  it('publishes a discovered brand that fits, with its own spelling and details', async () => {
    const { db, env } = await setup();
    await discovered(db, 2, 'PURE BLUE JAPAN');
    const fetchMock = stubFetch([['api.anthropic.com', () => claudeText(JSON.stringify({
      is_brand: true, fits: true, fit_reason: 'Okayama denim on shuttle looms',
      name: 'Pure Blue Japan', website_url: 'https://purebluejapan.jp',
      instagram_url: 'https://www.instagram.com/purebluejapan', store_locator_url: 'https://purebluejapan.jp/stockists',
      description: 'Okayama denim maker.', tags: ['Denim', 'japanese', 'selvedge denim'],
    }))]]);

    const r = await enrichBrand((await row(db, 2))!, env);
    expect(r.outcome).toBe('published');
    const b = await row(db, 2);
    expect(b).toMatchObject({
      name: 'Pure Blue Japan', active: 1, include_in_global: 1, review_status: null,
      website_url: 'https://purebluejapan.jp', store_locator_url: 'https://purebluejapan.jp/stockists',
      sustainability_notes: 'Okayama denim maker.', tags: '["denim","japanese","selvedge-denim"]',
      review_note: 'Okayama denim on shuttle looms', scrape_strategy: 'manual',
    });
    expect(b.enriched_at).toBeTruthy();

    const body = JSON.parse(fetchMock.mock.calls.find(([u]) => u.includes('anthropic'))![1].body);
    expect(body.model).toBe('claude-haiku-5-5');
    expect(body.messages[0].content).toContain('FERA (https://www.fera.co)');
    expect(body.messages[0].content).toContain('denim, japanese'); // existing tag vocabulary
  });

  it('reads the tag vocabulary once an hour, not for every brand', async () => {
    const { db, env } = await setup();
    await discovered(db, 2, 'IRON HEART');
    await discovered(db, 3, 'FLAT HEAD');
    stubFetch([['wikidata.org', () => json({ search: [] })], ['api.anthropic.com', () => claudeText('{"is_brand": true, "fits": false}')]]);
    const prepare = vi.spyOn(db, 'prepare');
    const tagReads = () => prepare.mock.calls.filter(([sql]) => String(sql).includes('SELECT tags FROM brands')).length;
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);

    await enrichBrand((await row(db, 2))!, env);
    await enrichBrand((await row(db, 3))!, env);
    expect(tagReads()).toBe(1);

    clock.mockReturnValue(now + 61 * 60_000);
    await enrichBrand((await row(db, 2))!, env);
    expect(tagReads()).toBe(2);
    clock.mockRestore();
  });

  it('puts what Wikidata lists in the prompt and searches less', async () => {
    const { db, env } = await setup();
    await discovered(db, 2, 'IRON HEART');
    const wikidata = (url: string) => {
      const p = new URL(url).searchParams;
      if (p.get('action') === 'wbsearchentities') return json({ search: [
        { id: 'Q1', label: 'Iron Heart', description: '2008 film' },
        { id: 'Q2', label: 'Iron Heart', description: 'Japanese denim and clothing brand' },
        { id: 'Q3', label: 'Iron Heart Records', description: 'record label' },
      ] });
      expect(p.get('ids')).toBe('Q2');
      return json({ entities: { Q2: { claims: {
        P856: [{ mainsnak: { datavalue: { value: 'https://www.ironheart.co.uk' } } }],
        P2003: [{ mainsnak: { datavalue: { value: 'ironheartuk' } } }],
      } } } });
    };
    const fetchMock = stubFetch([['wikidata.org', wikidata], ['api.anthropic.com', () => claudeText('{"is_brand": true, "fits": true}')]]);

    await enrichBrand((await row(db, 2))!, env);

    const wiki = fetchMock.mock.calls.filter(([u]) => new URL(u).hostname === 'www.wikidata.org');
    expect(new URL(wiki[0][0]).searchParams.get('search')).toBe('IRON HEART');
    expect(wiki[0][1].headers['User-Agent']).toMatch(/^Brandmap\//);
    const body = JSON.parse(fetchMock.mock.calls.find(([u]) => u.includes('anthropic'))![1].body);
    expect(body.messages[0].content).toContain(
      'Wikidata (Q2, "Japanese denim and clothing brand") lists:\n- official website: https://www.ironheart.co.uk\n- Instagram: https://www.instagram.com/ironheartuk');
    expect(body.tools[0].max_uses).toBe(2);
  });

  it('searches as before when Wikidata has no matching brand or fails', async () => {
    for (const wikidata of [() => json({ search: [{ id: 'Q1', label: 'Kapital', description: 'work by Karl Marx' }] }), () => new Response('', { status: 503 })]) {
      const { db, env } = await setup();
      await discovered(db, 2, 'Kapital');
      const fetchMock = stubFetch([['wikidata.org', wikidata], ['api.anthropic.com', () => claudeText('{"is_brand": true, "fits": true}')]]);

      await enrichBrand((await row(db, 2))!, env);

      const body = JSON.parse(fetchMock.mock.calls.find(([u]) => u.includes('anthropic'))![1].body);
      expect(body.messages[0].content).not.toContain('Wikidata');
      expect(body.tools[0].max_uses).toBe(4);
      expect(fetchMock.mock.calls.filter(([u]) => new URL(u).hostname === 'www.wikidata.org')).toHaveLength(1);
    }
  });

  it('rejects a discovered brand that does not fit, keeping its links hidden', async () => {
    const { db } = await setup();
    await discovered(db, 2, 'ZARA');
    const r = await applyEnrichment(env0(db), (await row(db, 2))!, {
      is_brand: true, fits: false, fit_reason: 'Fast-fashion volume retailer', website_url: 'https://zara.com',
    });
    expect(r).toEqual({ outcome: 'rejected', detail: "Doesn't fit: Fast-fashion volume retailer" });
    expect(await row(db, 2)).toMatchObject({ active: 0, review_status: 'rejected', website_url: 'https://zara.com' });
    const links = await db.prepare(`SELECT COUNT(*) AS n FROM brand_stores WHERE brand_id = 2`).first<any>();
    expect(links.n).toBe(1);
  });

  it('rejects non-brands like the store itself', async () => {
    const { db } = await setup();
    await discovered(db, 2, 'F E R A');
    const r = await applyEnrichment(env0(db), (await row(db, 2))!, { is_brand: false });
    expect(r.outcome).toBe('rejected');
    expect((await row(db, 2)).review_note).toBe('Not a brand');
  });

  it('merges a discovered brand into the existing brand with the same website', async () => {
    const { db } = await setup();
    await discovered(db, 2, 'MATiAS 2');
    const r = await applyEnrichment(env0(db), (await row(db, 2))!, {
      is_brand: true, fits: true, website_url: 'https://www.matias.com/', name: 'Matias',
    });
    expect(r).toEqual({ outcome: 'merged', detail: 'merged into Matias' });
    // Kept, inactive and pointing at Matias, so its URL can redirect; the merge is logged
    expect(await row(db, 2)).toMatchObject({ active: 0, review_status: 'merged', merged_into_id: 1 });
    const merge = await db.prepare(`SELECT kind, loser_id, survivor_id, tier, method, snapshot FROM merges`).first<any>();
    expect(merge).toMatchObject({ kind: 'brand', loser_id: 2, survivor_id: 1, tier: 'website', method: 'enrich' });
    expect(JSON.parse(merge.snapshot)).toMatchObject({ brand: { name: 'MATiAS 2', review_status: 'pending' }, links: [{ store_id: 1 }] });
    const links = await db.prepare(`SELECT brand_id FROM brand_stores`).all<any>();
    expect(links.results).toEqual([{ brand_id: 1 }]);
  });

  it('works out website_host in SQL as hostOf does', async () => {
    const { db } = await setup();
    const urls = [
      'https://www.Foo.com/x', 'http://foo.com', 'https://foo.com:8080/a', 'https://shop.foo.co.uk?x=1', 'HTTPS://WWW.BAR.JP#top',
      ' https://baz.com/ ', 'https://foo.com\n', '\thttps://fo\no.com/', 'https://user:pw@www.foo.com:81/x', 'https:/foo.com',
      'https:\\\\foo.com\\x', 'http:foo.com', 'https://foo.com?a=b/c', 'https://foo.com#x/y', 'http://www.www.foo.com',
      'ftp://foo.com', 'foo.com', 'https://', 'https://a@b@foo.com/', 'https://a:b@c@www.foo.com:9/x', 'https://@foo.com',
    ];
    for (const [i, url] of urls.entries()) {
      await db.prepare(`INSERT INTO brands (id, name, slug, tags, website_url) VALUES (?, ?, ?, '[]', ?)`).bind(100 + i, `B${i}`, `b${i}`, url).run();
    }
    const { results } = await db.prepare(`SELECT website_url, website_host FROM brands WHERE id >= 100 ORDER BY id`).all<any>();
    expect(results.map((r: any) => r.website_host)).toEqual(urls.map((u) => (/^\s*https?:/i.test(u) ? hostOf(u) || null : null)));
  });

  it('looks up a website\'s brands through the indexed host', async () => {
    const { db } = await setup();
    await db.prepare(`UPDATE brands SET website_url = ' HTTPS://WWW.Matias.com:443/shop?x=1' WHERE id = 1`).run();
    expect(await db.prepare(`SELECT website_host FROM brands WHERE id = 1`).first('website_host')).toBe('matias.com');
    const plan = await db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM brands WHERE website_host = ? AND id != ?`).bind('matias.com', 2).all<any>();
    expect(plan.results.map((r: any) => r.detail).join(' ')).toContain('idx_brands_website_host');
    await discovered(db, 2, 'MATiAS 2');
    const r = await applyEnrichment(env0(db), (await row(db, 2))!, { is_brand: true, fits: true, website_url: 'http://matias.com' });
    expect(r.outcome).toBe('merged');
  });

  it('keeps collabs, mainline and partner links when merging', async () => {
    const { db } = await setup();
    await discovered(db, 2, 'MATiAS 2');
    await db.prepare(`INSERT INTO stores (id, name, slug) VALUES (2, 'Other', 'other')`).run();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (3, 'Partner Co', 'partner-co', '[]')`).run();
    // Only the duplicate is at store 1 (collabs only); store 2 has a link from each
    await db.prepare(`UPDATE brand_stores SET mainline = 0 WHERE brand_id = 2`).run();
    await db.prepare(`INSERT INTO brand_stores (brand_id, store_id, mainline) VALUES (1, 2, 0), (2, 2, 1), (3, 1, 1)`).run();
    const linkId = (b: number, s: number) => db.prepare(`SELECT id FROM brand_stores WHERE brand_id = ? AND store_id = ?`)
      .bind(b, s).first<any>().then((r: any) => r.id);
    await db.prepare(`INSERT INTO brand_store_collabs (brand_store_id, partner_name, partner_brand_id) VALUES (?, 'Partner Co', 3), (?, 'MATiAS 2', 2)`)
      .bind(await linkId(2, 1), await linkId(3, 1)).run();

    const r = await applyEnrichment(env0(db), (await row(db, 2))!, { is_brand: true, fits: true, website_url: 'https://matias.com' });
    expect(r.outcome).toBe('merged');

    const links = await db.prepare(`SELECT brand_id, store_id, mainline FROM brand_stores ORDER BY brand_id, store_id`).all<any>();
    expect(links.results).toEqual([
      { brand_id: 1, store_id: 1, mainline: 0 }, { brand_id: 1, store_id: 2, mainline: 1 }, { brand_id: 3, store_id: 1, mainline: 1 },
    ]);
    const collabs = await db.prepare(`
      SELECT bs.brand_id, c.partner_name, c.partner_brand_id FROM brand_store_collabs c
      JOIN brand_stores bs ON bs.id = c.brand_store_id ORDER BY c.id`).all<any>();
    expect(collabs.results).toEqual([
      { brand_id: 1, partner_name: 'Partner Co', partner_brand_id: 3 },
      { brand_id: 3, partner_name: 'MATiAS 2', partner_brand_id: 1 },
    ]);
  });

  it('only fills blanks on curated brands and never rejects them', async () => {
    const { db } = await setup();
    const r = await applyEnrichment(env0(db), (await row(db, 1))!, {
      is_brand: true, fits: false, fit_reason: 'whatever', name: 'MATIAS',
      website_url: 'https://other.example', instagram_url: 'https://instagram.com/matias',
      description: 'New text', tags: ['other'],
    });
    expect(r.outcome).toBe('updated');
    expect(await row(db, 1)).toMatchObject({
      name: 'Matias', active: 1, review_status: null, website_url: 'https://matias.com',
      instagram_url: 'https://instagram.com/matias', sustainability_notes: 'Curated notes', tags: '["denim","japanese"]',
    });
  });

  it('queues only curated brands with blank fields, once; discovered ones wait to be picked', async () => {
    const { db, env } = await setup();
    await discovered(db, 2, 'Kapital');
    await db.prepare(`INSERT INTO brands (id, name, slug, tags, active) VALUES (3, 'Hidden', 'hidden', '[]', 0)`).run();
    expect(await countPending(env, 'enrich_brands')).toBe(1); // Matias (no instagram/locator)
    await db.prepare(`UPDATE brands SET enriched_at = datetime('now') WHERE id = 1`).run();
    expect(await countPending(env, 'enrich_brands')).toBe(0);
  });

  it('lists discovered brands for review, the most widely stocked first', async () => {
    const { db } = await setup();
    await db.prepare(`INSERT INTO stores (id, name, slug) VALUES (2, 'Clutch Cafe', 'clutch-cafe')`).run();
    await discovered(db, 2, 'Kapital');
    await discovered(db, 3, 'Anatomica');
    await db.prepare(`INSERT INTO brand_stores (brand_id, store_id, confirmed, source) VALUES (3, 2, 0, 'store_site')`).run();

    expect(await getDiscoveredBrands(makeContext(db))).toEqual([
      { id: 3, name: 'Anatomica', store_count: 2, store_names: 'Clutch Cafe, FERA' },
      { id: 2, name: 'Kapital', store_count: 1, store_names: 'FERA' },
    ]);
  });

  it('normalizes and dedupes tags', () => {
    expect(cleanTags(['Made in USA', 'made-in-usa', 7, ''])).toEqual(['made-in-usa']);
  });
});

function env0(db: D1Database) {
  return { DB: db } as any;
}

describe('parseNameArray', () => {
  it('parses a clean array, with or without code fences', () => {
    expect(parseNameArray('["orSlow","Gitman Vintage"]')).toEqual(['orSlow', 'Gitman Vintage']);
    expect(parseNameArray('```json\n["Kapital"]\n```')).toEqual(['Kapital']);
    expect(parseNameArray('[]')).toEqual([]);
  });

  it('ignores brackets in text after the array', () => {
    expect(parseNameArray('["A.P.C.", "Kapital"]\n\nNote: I skipped [Sale] and [New].')).toEqual(['A.P.C.', 'Kapital']);
  });

  it('keeps brackets inside names', () => {
    expect(parseNameArray('["Brand [Japan]", "Other"] trailing ]')).toEqual(['Brand [Japan]', 'Other']);
  });

  it('accepts raw tabs and newlines inside names', () => {
    expect(parseNameArray('["Our\tLegacy", "Story\nmfg."]')).toEqual(['Our Legacy', 'Story mfg.']);
  });

  it('recovers names one per line when a quote is unescaped', () => {
    expect(parseNameArray('[\n  "Kapital",\n  "Levi"s Vintage Clothing",\n  "orSlow"\n]'))
      .toEqual(['Kapital', 'Levi"s Vintage Clothing', 'orSlow']);
  });

  it('recovers names on one line when a comma is missing', () => {
    expect(parseNameArray('["Kapital" "orSlow", "Merz b. Schwanen"]')).toEqual(['Kapital', 'orSlow', 'Merz b. Schwanen']);
  });

  it('still fails when there is no array at all', () => {
    expect(() => parseNameArray('I could not find any brands.')).toThrow(/Failed to parse/);
  });
});

// ─── match keys ───────────────────────────────────────────────

describe('match keys', () => {
  it('brandKey ignores apostrophes and dots', () => {
    expect(brandKey("Drake's")).toBe(brandKey('DRAKES'));
    expect(brandKey('NN.07')).toBe(brandKey('NN07'));
    expect(brandKey('Dolce & Gabbana')).toBe('dolce-and-gabbana');
  });

  it('backfills keys for rows written before they existed, in chunks up to the limit', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country) VALUES
      (1, 'Denimheads', 'denimheads-praha', 'Praha', 'CZ'), (2, '...', 'x', NULL, 'US'), (3, 'Biotop Tokyo', 'biotop-tokyo', 'Tokyo', 'JP')`).run();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Full Count', 'full-count', '[]'), (2, 'Fullcount', 'fullcount', '[]')`).run();

    expect(await backfillMatchKeys(env, 2)).toEqual({ stores: 2, brands: 2 });
    expect(await backfillMatchKeys(env, 2)).toEqual({ stores: 1, brands: 0 });
    expect(await backfillMatchKeys(env, 2)).toEqual({ stores: 0, brands: 0 });

    const stores = await db.prepare(`SELECT id, match_key, city_key FROM stores ORDER BY id`).all();
    expect(stores.results).toEqual([
      { id: 1, match_key: 'denimheads', city_key: 'prague' },
      { id: 2, match_key: '', city_key: null },
      { id: 3, match_key: 'biotop', city_key: 'tokyo' },
    ]);
    const brands = await db.prepare(`SELECT match_key FROM brands ORDER BY id`).all<{ match_key: string }>();
    expect(brands.results.map((b) => b.match_key)).toEqual(['fullcount', 'fullcount']);
  });

  it('admin store edits keep the keys current', async () => {
    const { db, env } = freshEnv();
    const context = makeContext(db);
    const id = await createStore(context, { name: 'The Foxhole Shop', slug: 'foxhole', city: 'Ottawa', country: 'CA' });
    let row = await db.prepare(`SELECT match_key, city_key FROM stores WHERE id = ?`).bind(id).first();
    expect(row).toEqual({ match_key: 'foxhole', city_key: 'ottawa' });
    await updateStore(context, id, { name: 'Foxhole', city: 'St. Louis', country: 'US' });
    row = await db.prepare(`SELECT match_key, city_key FROM stores WHERE id = ?`).bind(id).first();
    expect(row).toEqual({ match_key: 'foxhole', city_key: 'saintlouis' });
    void env;
  });
});

// ─── brand lookup (match keys, near misses, garbled names) ───

describe('brand lookup', () => {
  const brand = (id: number, name: string, review_status: string | null = null) =>
    ({ id, name, slug: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'), review_status });

  it('finds brands without word breaks and prefers the curated one', () => {
    const lookup = buildBrandLookup([brand(457, 'Fullcount', 'pending'), brand(18, 'Full Count')]);
    expect(findKnownBrand('FULLCOUNT', lookup)?.id).toBe(18);
    expect(findKnownBrand('Full-Count', lookup)?.id).toBe(18);
    expect(findKnownBrand('Merz b. Schwanen', buildBrandLookup([brand(6, 'MerzbSchwanen')]))?.id).toBe(6);
  });

  it('matches one typo only against a single curated or pending brand of eight letters or more', () => {
    const lookup = buildBrandLookup([brand(1, 'Full Count'), brand(2, 'Kapitalism', 'pending'), brand(3, 'Salomon'), brand(4, "Buzz Rickson's"),
      brand(5, 'Hopeless', 'rejected'), brand(6, 'Maker 100', 'pending')]);
    expect(findKnownBrand('Fullcont', lookup, { nearMiss: true })?.id).toBe(1);
    expect(findKnownBrand('Buzz Rickson', lookup, { nearMiss: true })?.id).toBe(4);
    expect(findKnownBrand('Fullcont', lookup)).toBeUndefined();
    expect(findKnownBrand('Kapitalisn', lookup, { nearMiss: true })?.id).toBe(2);
    expect(findKnownBrand('Hopelesss', lookup, { nearMiss: true })).toBeUndefined(); // not near a rejected brand
    expect(findKnownBrand('Maker 101', lookup, { nearMiss: true })).toBeUndefined(); // digits are lines, not typos
    expect(findKnownBrand('Salmon', lookup, { nearMiss: true })).toBeUndefined();     // too short
    const twoNear = buildBrandLookup([brand(1, 'Stevenson'), brand(2, 'Stevensen')]);
    expect(findKnownBrand('Stevensan', twoNear, { nearMiss: true })).toBeUndefined();
  });

  it("finds a brand without a line's words, by digits read as letters, and by learned words", () => {
    const lookup = buildBrandLookup([brand(1, 'CFCL'), brand(2, 'Shwood Eyewear', 'pending'), brand(3, 'Sugar Cane'), brand(4, 'Clarks'),
      brand(5, 'Finamore'), brand(6, 'Lefije', 'pending'), brand(7, 'Junya Watanabe'), brand(8, 'Junya Watanabe Man'), brand(9, 'Alden')]);
    expect(findKnownBrand('CFCL Womens', lookup)?.id).toBe(1);
    expect(findKnownBrand('Shwood', lookup)?.id).toBe(2);                 // the pending brand's own line key
    expect(findKnownBrand('Sugar Cane & Co.', lookup)?.id).toBe(3);
    expect(findKnownBrand('C Clarks', lookup)?.id).toBe(4);
    expect(findKnownBrand('Finamore 1925', lookup)?.id).toBe(5);
    expect(findKnownBrand('Alden for The Bureau', lookup)?.id).toBe(9);
    expect(findKnownBrand('LEf1JE', lookup)?.id).toBe(6);
    expect(findKnownBrand('Junya Watanabe Man', lookup)?.id).toBe(8);     // an exact match comes first
    expect(findKnownBrand('CFCL Kintsugi', lookup)).toBeUndefined();
    const learned = buildBrandLookup([brand(1, 'CFCL')], new Set(['kintsugi']));
    expect(findKnownBrand('CFCL Kintsugi', learned)?.id).toBe(1);
  });

  it('measures one edit', () => {
    expect(withinOneEdit('fullcount', 'fullcount')).toBe(true);
    expect(withinOneEdit('fullcount', 'fullcont')).toBe(true);
    expect(withinOneEdit('fullcount', 'fullcounts')).toBe(true);
    expect(withinOneEdit('fullcount', 'fulkcount')).toBe(true);
    expect(withinOneEdit('fullcount', 'fulcont')).toBe(false);
    expect(withinOneEdit('abcdef', 'abcfed')).toBe(false);
  });

  it('spots names garbled by a styled first letter', () => {
    for (const n of ['o.rslow', 'd.antOn', 'l.avEnham', 'r.hodolirioN']) expect(looksGarbled(n)).toBe(true);
    for (const n of ['A.P.C.', 'C.O.F. Studio', 'e.u.n.o.i.a', 'NN.07', 'orSlow']) expect(looksGarbled(n)).toBe(false);
    expect(looksGarbled('n.New balance')).toBe(true);
    expect(ungarble('o.orSlow')).toBe('orSlow');
    expect(ungarble('g.goldwin')).toBe('goldwin');
    expect(ungarble('o.rslow')).toBeNull();
  });

  it('a store scrape links spelling variants and skips unknown garbled names', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (2, 'orSlow', 'orslow', '[]'), (18, 'Full Count', 'full-count', '[]')`).run();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags, active, review_status) VALUES (457, 'Fullcount', 'fullcount', '[]', 0, 'pending')`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, website_url) VALUES (10, 'BSHOP KOBE', 'bshop-kobe', 'https://bshop.example')`).run();

    stubFetch([['/products.json', (url) => url.includes('page=1')
      ? json({ products: [{ vendor: 'o.rslow' }, { vendor: 'o.orSlow' }, { vendor: 'FULLCOUNT' }, { vendor: 'd.antOn' }, { vendor: "Drake's" }] })
      : json({ products: [] })]]);

    const r = await scrapeStoreBrands({ id: 10, name: 'BSHOP KOBE', website_url: 'https://bshop.example' }, env);
    expect(r).toMatchObject({ linked: 3, newBrands: 1 });
    const links = await db.prepare(`SELECT b.name FROM brand_stores bs JOIN brands b ON b.id = bs.brand_id ORDER BY b.id`).all<{ name: string }>();
    expect(links.results.map((l) => l.name)).toEqual(['orSlow', 'Full Count', "Drake's"]);
    const drakes = await db.prepare(`SELECT match_key FROM brands WHERE name = ?`).bind("Drake's").first<{ match_key: string }>();
    expect(drakes?.match_key).toBe('drakes');
  });
});

// ─── enrichment twin by match key ─────────────────────────────

describe('enrichment: discovered brand spelled like one we have', () => {
  it('merges into the curated brand before any AI or web call', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO stores (id, name, slug) VALUES (1, 'Shop', 'shop'), (2, 'Other', 'other')`).run();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags, match_key) VALUES (18, 'Full Count', 'full-count', '[]', 'fullcount')`).run();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags, active, review_status, match_key)
      VALUES (457, 'Fullcount', 'fullcount', '[]', 0, 'pending', 'fullcount')`).run();
    await db.prepare(`INSERT INTO brand_stores (brand_id, store_id, mainline) VALUES (18, 1, 0), (457, 1, 1), (457, 2, 1)`).run();
    const fetchMock = stubFetch([]);

    const brand = await db.prepare(`SELECT * FROM brands WHERE id = 457`).first<any>();
    expect(await enrichBrand(brand, env)).toEqual({ outcome: 'merged', detail: 'merged into Full Count (same name)' });
    expect(fetchMock).not.toHaveBeenCalled();

    expect(await db.prepare(`SELECT merged_into_id, review_status FROM brands WHERE id = 457`).first())
      .toEqual({ merged_into_id: 18, review_status: 'merged' });
    const links = await db.prepare(`SELECT store_id, mainline FROM brand_stores WHERE brand_id = 18 ORDER BY store_id`).all();
    expect(links.results).toEqual([{ store_id: 1, mainline: 1 }, { store_id: 2, mainline: 1 }]);
  });

  it('researches a twin matched only by a suffix run into the name instead of merging it', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags, active, review_status, match_key)
      VALUES (1, 'MINE', 'mine', '[]', 0, 'pending', 'mine'), (2, 'MINEDENIM', 'minedenim', '[]', 0, 'pending', 'mine')`).run();
    const { findBrandTwinByKey } = await import('../../worker/merge');
    expect(await findBrandTwinByKey(env, 'MINEDENIM', 2)).toEqual({ id: 1, name: 'MINE' });
    stubFetch([]);

    const brand = await db.prepare(`SELECT * FROM brands WHERE id = 2`).first<any>();
    expect((await enrichBrand(brand, env).catch(() => ({ outcome: 'error' }))).outcome).not.toBe('merged');
    expect(await db.prepare(`SELECT merged_into_id FROM brands WHERE id = 2`).first()).toEqual({ merged_into_id: null });
  });

  it('leaves curated brands and rejected twins alone', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags, active, review_status, match_key)
      VALUES (1, 'Fullcount', 'fullcount', '[]', 0, 'rejected', 'fullcount'), (2, 'Full Count', 'full-count', '[]', 0, 'pending', 'fullcount')`).run();
    const { findBrandTwinByKey, mergeBrandInto } = await import('../../worker/merge');
    expect(await findBrandTwinByKey(env, 'Full Count', 2)).toBeNull();
    expect(await findBrandTwinByKey(env, '!!!', 2)).toBeNull();
    await expect(mergeBrandInto(env, 2, 2)).rejects.toThrow();
  });
});

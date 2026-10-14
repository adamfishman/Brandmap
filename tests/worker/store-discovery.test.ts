import { describe, it, expect, vi, afterEach } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { makeContext } from '../mocks/context';
import { geocodeStore } from '../../worker/geocode';
import { brandKey, cleanBrandNames, findBrandPageUrl, scrapeStoreBrands } from '../../worker/store-brands';
import { findStoreWebsite, parseWebsiteAnswer } from '../../worker/website-finder';
import { countPending, runMaintenanceBatch } from '../../worker/maintenance';
import { applyEnrichment, cleanTags, displayName, enrichBrand, stockistUrl } from '../../worker/brand-enrich';
import {
  acceptSuggestedWebsite, getRejectedBrands, getStoreById, publishRejectedBrand, setBrandActive, updateStore, createStore,
} from '~/lib/db.server';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA = path.resolve(__dirname, '../../schema.sql');

function freshEnv() {
  const db = makeD1(SCHEMA);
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
    expect(r).toEqual({ status: 'exact', lat: 51.5, lng: -0.07 });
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

  it('falls back to the city centre as approximate', async () => {
    let call = 0;
    stubFetch([['nominatim', () => (++call === 1
      ? json([{ lat: '1', lon: '1', category: 'highway', type: 'residential' }])
      : json([{ lat: '51.50', lon: '-0.12', category: 'boundary', type: 'administrative' }]))]]);
    const r = await geocodeStore(base, noSleep);
    expect(r).toEqual({ status: 'approx', lat: 51.5, lng: -0.12 });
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
    expect(r).toEqual({ method: 'shopify', found: 3, linked: 3, newBrands: 1 });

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
  it('saves the suggestion with web search enabled', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country) VALUES (1, 'Son of a Stag', 'sos', 'London', 'GB')`).run();
    const fetchMock = stubFetch([['api.anthropic.com', () => claudeText('{"url": "https://sonofastag.com", "confidence": "high"}')]]);

    expect(await findStoreWebsite(await getStoreById(makeContext(db), 1) as any, env)).toBe('https://sonofastag.com');

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.tools[0].type).toMatch(/^web_search/);
    const s = await db.prepare(`SELECT website_url, suggested_website_url, website_searched_at FROM stores`).first<any>();
    expect(s.website_url).toBeNull();
    expect(s.suggested_website_url).toBe('https://sonofastag.com');
    expect(s.website_searched_at).toBeTruthy();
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

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.model).toBe('claude-haiku-5-5');
    expect(body.messages[0].content).toContain('FERA (https://www.fera.co)');
    expect(body.messages[0].content).toContain('denim, japanese'); // existing tag vocabulary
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
    expect(await row(db, 2)).toBeNull();
    const links = await db.prepare(`SELECT brand_id FROM brand_stores`).all<any>();
    expect(links.results).toEqual([{ brand_id: 1 }]);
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

  it('queues discovered brands and curated brands with blank fields, once', async () => {
    const { db, env } = await setup();
    await discovered(db, 2, 'Kapital');
    await db.prepare(`INSERT INTO brands (id, name, slug, tags, active) VALUES (3, 'Hidden', 'hidden', '[]', 0)`).run();
    expect(await countPending(env, 'enrich_brands')).toBe(2); // Kapital + Matias (no instagram/locator)
    await db.prepare(`UPDATE brands SET enriched_at = datetime('now') WHERE id = 1`).run();
    expect(await countPending(env, 'enrich_brands')).toBe(1);
  });

  it('normalizes and dedupes tags', () => {
    expect(cleanTags(['Made in USA', 'made-in-usa', 7, ''])).toEqual(['made-in-usa']);
  });
});

function env0(db: D1Database) {
  return { DB: db } as any;
}

describe('enrichment cleanup rules', () => {
  it('fixes all-caps retailer names but keeps acronyms and stylized names', () => {
    expect(displayName('JAPAN BLUE')).toBe('Japan Blue');
    expect(displayName('NICHOLSON AND NICHOLSON')).toBe('Nicholson and Nicholson');
    expect(displayName('RE/DONE')).toBe('Re/Done');
    expect(displayName("HOWLIN'")).toBe("Howlin'");
    expect(displayName('3SIXTEEN')).toBe('3sixteen');
    expect(displayName('GRP')).toBe('GRP');
    expect(displayName("KATO'")).toBe("Kato'");
    expect(displayName('orSlow')).toBe('orSlow');
    expect(displayName('INDI + ASH')).toBe('Indi + Ash');
  });

  it('keeps only stockist-looking locator pages', () => {
    expect(stockistUrl('https://a.com/pages/stockists')).toBe('https://a.com/pages/stockists');
    expect(stockistUrl('https://a.com/en/store-locator.html')).toBe('https://a.com/en/store-locator.html');
    expect(stockistUrl('https://a.com/retailers/')).toBe('https://a.com/retailers/');
    expect(stockistUrl('https://a.com/en/pages/about')).toBeNull();
    expect(stockistUrl('https://a.com/en/pages/aboutus')).toBeNull();
    expect(stockistUrl('https://a.com/')).toBeNull();
  });

  it('merges a discovered brand into a curated brand with the same name regardless of spacing', async () => {
    const { db } = freshEnv();
    await db.prepare(`INSERT INTO stores (id, name, slug) VALUES (1, 'S', 's')`).run();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (18, 'Full Count', 'full-count', '[]')`).run();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags, active, review_status) VALUES (66, 'FULLCOUNT', 'fullcount', '[]', 0, 'pending')`).run();
    await db.prepare(`INSERT INTO brand_stores (brand_id, store_id, confirmed, source) VALUES (66, 1, 0, 'store_site')`).run();

    const brand = await db.prepare(`SELECT * FROM brands WHERE id = 66`).first<any>();
    const r = await applyEnrichment({ DB: db } as any, brand, { is_brand: true, fits: true, name: 'FULLCOUNT' });
    expect(r).toEqual({ outcome: 'merged', detail: 'merged into Full Count' });
    const links = await db.prepare(`SELECT brand_id FROM brand_stores`).all<any>();
    expect(links.results).toEqual([{ brand_id: 18 }]);
  });

  it('links store-site vendors to brands regardless of spacing', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (18, 'Full Count', 'full-count', '[]')`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, website_url) VALUES (10, 'Shop', 'shop', 'https://shop.example')`).run();
    stubFetch([['/products.json', () => json({ products: [{ vendor: 'FULLCOUNT' }] })]]);
    const r = await scrapeStoreBrands({ id: 10, name: 'Shop', website_url: 'https://shop.example' }, env);
    expect(r).toMatchObject({ linked: 1, newBrands: 0 });
  });

  it('asks the model to reject non-apparel, non-independent and unverifiable brands', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags, active, review_status) VALUES (1, 'X', 'x', '[]', 0, 'pending')`).run();
    const fetchMock = stubFetch([['api.anthropic.com', () => claudeText('{"is_brand": true, "fits": false, "fit_reason": "Candles"}')]]);
    const r = await enrichBrand((await db.prepare(`SELECT * FROM brands WHERE id = 1`).first<any>())!, env);
    expect(r).toEqual({ outcome: 'rejected', detail: "Doesn't fit: Candles" });
    const prompt = JSON.parse(fetchMock.mock.calls[0][1].body).messages[0].content;
    expect(prompt).toMatch(/Candles, incense, home goods/);
    expect(prompt).toMatch(/not owned by a larger group/);
    expect(prompt).toMatch(/couldn't find enough about it/);
  });
});

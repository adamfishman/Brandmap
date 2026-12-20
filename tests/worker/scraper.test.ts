import { describe, it, expect, vi, afterEach } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import {
  scrapeBrand, upsertStore, upsertStores, matchGuessedPlace, matchBySite, slugify, storeSlug, parseStoreArray, parseStockistsList, stripTags, splitPageText, dedupeStores, PAGE_PART_CHARS, MAX_PAGE_PARTS,
} from '../../worker/scraper';
import type { StoreCandidate } from '../../worker/scraper';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(__dirname, '../../migrations');

function freshEnv() {
  const db = makeD1(MIGRATIONS);
  return { db, env: { DB: db, ANTHROPIC_API_KEY: 'test-key', ADMIN_SECRET: 'test', ENVIRONMENT: 'test' } as any };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// ─── slugify ──────────────────────────────────────────────────

describe('slugify', () => {
  it('lowercases and replaces spaces', () => {
    expect(slugify('Hello World')).toBe('hello-world');
  });

  it('collapses consecutive special chars into one hyphen', () => {
    expect(slugify('foo  &  bar')).toBe('foo-bar');
  });

  it('strips leading and trailing hyphens', () => {
    expect(slugify('  hello  ')).toBe('hello');
  });

  it('truncates to 80 characters', () => {
    const long = 'a'.repeat(100);
    expect(slugify(long)).toHaveLength(80);
  });

  it('removes non-ascii characters', () => {
    expect(slugify('Café Store')).toBe('caf-store');
  });
});

describe('storeSlug', () => {
  it('is the name and city for Latin text, accents included', () => {
    expect(storeSlug('Son of a Stag', 'London')).toBe('son-of-a-stag-london');
    expect(storeSlug('Café Store', null)).toBe('caf-store');
  });

  it('tells apart names slugify() would empty, the same way every time', () => {
    const a = storeSlug('粋屋', 'Sapporo');
    const b = storeSlug('ビームス 札幌', 'Sapporo');
    expect(a).toMatch(/^sapporo-[a-z0-9]+$/);
    expect(b).toMatch(/^sapporo-[a-z0-9]+$/);
    expect(a).not.toBe(b);
    expect(storeSlug('粋屋', 'Sapporo')).toBe(a);
    expect(storeSlug('粋屋', '札幌市')).toMatch(/^[a-z0-9]+$/);
  });
});

describe('stripTags', () => {
  it('drops script and style blocks with their contents', () => {
    expect(stripTags('<p>Shop</p><script>var x = 1;</script ><style>p{}</style>Paris').trim())
      .toBe('Shop Paris');
  });

  it('removes blocks spliced together by an earlier removal', () => {
    expect(stripTags('a<scr<script></script>ipt>evil()</script>b')).toBe('ab');
  });
});

// ─── scrapeBrand ─────────────────────────────────────────────

describe('scrapeBrand — skipped', () => {
  it('logs skipped when store_locator_url is null', async () => {
    const { db, env } = freshEnv();
    const brand = { id: 1, name: 'Manual Co', slug: 'manual-co', store_locator_url: null, scrape_strategy: 'manual' as const };
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, tags) VALUES (1, 'Manual Co', 'manual-co', 'manual', '[]')`).run();

    await scrapeBrand(brand, env);

    const log = await db.prepare(`SELECT status, message FROM scrape_logs LIMIT 1`).first<{ status: string; message: string }>();
    expect(log?.status).toBe('skipped');
  });
});

describe('scrapeBrand — stockist_api', () => {
  it('fetches stores, upserts them, logs success', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags) VALUES (1, 'Naked & Famous', 'naked-and-famous', 'stockist_api', 'https://stockist.co', '[]')`).run();

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => [
        { name: 'Test Shop', city: 'Portland', state: 'OR', country: 'US', address_1: '123 Main St', zip: '97201' },
      ],
    }));

    const brand = { id: 1, name: 'Naked & Famous', slug: 'naked-and-famous', store_locator_url: 'https://stockist.co', scrape_strategy: 'stockist_api' as const };
    await scrapeBrand(brand, env);

    const log = await db.prepare(`SELECT status FROM scrape_logs LIMIT 1`).first<{ status: string }>();
    expect(log?.status).toBe('success');

    const store = await db.prepare(`SELECT slug FROM stores LIMIT 1`).first<{ slug: string }>();
    expect(store).not.toBeNull();
  });

  it('logs error when no Stockist key configured', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags) VALUES (1, 'Unknown Brand', 'unknown-brand', 'stockist_api', 'https://example.com', '[]')`).run();

    const brand = { id: 1, name: 'Unknown Brand', slug: 'unknown-brand', store_locator_url: 'https://example.com', scrape_strategy: 'stockist_api' as const };
    await scrapeBrand(brand, env);

    const log = await db.prepare(`SELECT status, message FROM scrape_logs LIMIT 1`).first<{ status: string; message: string }>();
    expect(log?.status).toBe('error');
    expect(log?.message).toContain('No Stockist.app key');
  });
});

describe('scrapeBrand — html_static', () => {
  it('finds a shop the model gave a new city by its name, when the page lists it once', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags) VALUES (1, 'TCB', 'tcb', 'html_static', 'https://tcb.example.com/shop', '[]')`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, state_region, country, match_key, city_key)
      VALUES (40, 'SADDLEMEN', 'saddlemen-sosa', 'Sosa', '12', 'JP', 'saddlemen', 'sosa')`).run();
    await db.prepare(`INSERT INTO brand_stores (brand_id, store_id, confirmed, source) VALUES (1, 40, 0, 'scraped')`).run();

    const modelAnswer = JSON.stringify([{ name: 'SADDLEMEN', city: 'Asahoshi', state_region: 'Chiba', country: 'JP' }]);
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, text: async () => '<html><body>SADDLEMEN 千葉県</body></html>' })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text: modelAnswer }] }) }),
    );
    const brand = { id: 1, name: 'TCB', slug: 'tcb', store_locator_url: 'https://tcb.example.com/shop', scrape_strategy: 'html_static' as const };
    const result = await scrapeBrand(brand, env);

    expect(result.stores_added).toBe(0);
    expect((await db.prepare(`SELECT COUNT(*) AS n FROM stores`).first<{ n: number }>())?.n).toBe(1);
  });

  it('fetches HTML, sends to Claude, upserts returned stores', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags) VALUES (1, 'Eco Brand', 'eco-brand', 'html_static', 'https://eco.example.com/stockists', '[]')`).run();

    const claudeResponse = JSON.stringify([
      { name: 'Green Shop', city: 'Seattle', state_region: 'WA', country: 'US' },
    ]);

    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => '<html><body>Green Shop Seattle WA</body></html>',
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ content: [{ type: 'text', text: claudeResponse }] }),
      }),
    );

    const brand = { id: 1, name: 'Eco Brand', slug: 'eco-brand', store_locator_url: 'https://eco.example.com/stockists', scrape_strategy: 'html_static' as const };
    await scrapeBrand(brand, env);

    const log = await db.prepare(`SELECT status FROM scrape_logs LIMIT 1`).first<{ status: string }>();
    expect(log?.status).toBe('success');

    const stores = await db.prepare(`SELECT * FROM stores`).all<{ slug: string }>();
    expect(stores.results.length).toBeGreaterThan(0);
  });
});

describe('long stockist pages', () => {
  // "Store 1 Portland. Store 2 Portland. …", about 20 characters per store
  const listing = (n: number) => Array.from({ length: n }, (_, i) => `Store ${i + 1} Portland.`).join(' ');

  it('keeps a page that fits in one part whole', () => {
    expect(splitPageText('Green Shop Seattle WA')).toEqual({ parts: ['Green Shop Seattle WA'], cutOffAt: null });
  });

  it('splits a long page at spaces into overlapping parts that cover all of it', () => {
    const text = listing(1500); // ~31k characters
    const { parts, cutOffAt } = splitPageText(text);
    expect(parts).toHaveLength(3);
    expect(cutOffAt).toBeNull();
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(PAGE_PART_CHARS);
    // Every store appears whole in some part, and neighbouring parts share text
    for (let i = 1; i <= 1500; i++) expect(parts.some((p) => p.includes(`Store ${i} Portland.`))).toBe(true);
    expect(parts[0].slice(-500)).toContain(parts[1].slice(0, 50));
  });

  it('stops after MAX_PAGE_PARTS and says where', () => {
    const text = listing(5000); // ~105k characters
    const { parts, cutOffAt } = splitPageText(text);
    expect(parts).toHaveLength(MAX_PAGE_PARTS);
    expect(cutOffAt).toBeGreaterThan(MAX_PAGE_PARTS * (PAGE_PART_CHARS - 1000));
    expect(cutOffAt).toBeLessThan(text.length);
  });

  it('drops repeats of the same store in the same city', () => {
    expect(dedupeStores([
      { name: 'Clutch Cafe', city: 'London' }, { name: 'CLUTCH CAFE ', city: 'london' }, { name: 'Clutch Cafe', city: 'Tokyo' },
    ])).toEqual([{ name: 'Clutch Cafe', city: 'London' }, { name: 'Clutch Cafe', city: 'Tokyo' }]);
  });

  async function longPageBrand(answers: (() => any)[]) {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags) VALUES (1, 'Full Count', 'full-count', 'html_static', 'https://fullcount.example/stockists', '[]')`).run();
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('fullcount.example')) return { ok: true, status: 200, text: async () => `<html><body>${listing(1000)}</body></html>` };
      const next = answers.shift();
      if (!next) throw new Error('unexpected AI call');
      return next();
    });
    vi.stubGlobal('fetch', fetchMock);
    const brand = { id: 1, name: 'Full Count', slug: 'full-count', store_locator_url: 'https://fullcount.example/stockists', scrape_strategy: 'html_static' as const };
    return { db, env, brand, fetchMock };
  }
  const claude = (stores: object[]) => () => ({ ok: true, status: 200, json: async () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(stores) }] }) });
  const storeNames = (db: D1Database) => db.prepare(`SELECT name FROM stores ORDER BY name`).all<{ name: string }>().then((r) => r.results.map((s) => s.name));

  it('reads each part with its own AI call and saves the stores from all of them once', async () => {
    const { db, env, brand, fetchMock } = await longPageBrand([
      claude([{ name: 'Store 1', city: 'Portland' }, { name: 'Store 590', city: 'Portland' }]),
      claude([{ name: 'Store 590', city: 'Portland' }, { name: 'Store 1000', city: 'Portland' }]), // 590 is in the overlap
    ]);

    expect(await scrapeBrand(brand, env)).toMatchObject({ status: 'success', stores_found: 3 });
    expect(await storeNames(db)).toEqual(['Store 1', 'Store 1000', 'Store 590']);

    const prompts = fetchMock.mock.calls.slice(1).map(([, init]: any) => JSON.parse(init.body).messages[0].content);
    expect(prompts[0]).toContain('This is part 1 of 2 of the page');
    expect(prompts[0]).toContain('Store 1 Portland.');
    expect(prompts[1]).toContain('Store 1000 Portland.');
  });

  it('saves the parts that worked and logs the scrape as an error when one fails', async () => {
    const { db, env, brand } = await longPageBrand([
      claude([{ name: 'Store 1', city: 'Portland' }]),
      () => { throw new Error('socket hang up'); },
    ]);

    const result = await scrapeBrand(brand, env);
    expect(result).toMatchObject({ status: 'error', stores_found: 1, message: expect.stringContaining('Read 1 of 2 parts of the page; part 2 failed: socket hang up') });
    expect(await storeNames(db)).toEqual(['Store 1']);
  });

  it('stops at the first part when the AI account is out of credits', async () => {
    const { db, env, brand, fetchMock } = await longPageBrand([
      () => ({ ok: false, status: 400, text: async () => JSON.stringify({ error: { message: 'Your credit balance is too low to access the Anthropic API.' } }) }),
    ]);

    expect(await scrapeBrand(brand, env)).toMatchObject({ status: 'error', message: expect.stringContaining('credit balance is too low') });
    expect(fetchMock).toHaveBeenCalledTimes(2); // the page, then one AI call
    expect(await storeNames(db)).toEqual([]);
  });
});

// ─── parseStockistsList ───────────────────────────────────────

// Trimmed from merzbschwanen.com/pages/store-locator
const STOCKISTS_HTML = `
<section class="stockists__country" id="stockists-germany" data-country="Germany">
  <h4 class="stockists__group-title">Aachen</h4><svg></svg></summary>
  <ul class="stockists__list" role="list">
    <li class="stockists__item" data-search="dreist wirichsbongardstr. 12, 52062 aachen germany">
      <span class="stockists__name">Dreist</span>
      <span class="stockists__address">Wirichsbongardstr. 12, 52062 Aachen</span>
    </li>
  </ul>
</section>
<section class="stockists__country" id="stockists-united-states" data-country="United States">
  <h4 class="stockists__group-title">Colorado</h4><svg></svg></summary>
  <ul class="stockists__list" role="list">
    <li class="stockists__item" data-search="berkeley supply store 4040 tennyson street, denver, co united states">
      <span class="stockists__name">Berkeley Supply Store</span>
      <span class="stockists__address">4040 Tennyson Street, Denver, CO</span>
    </li>
    <li class="stockists__item" data-search="cave &amp; post 509 w. mcdowell rd., phoenix, az 85003 united states">
      <span class="stockists__name">Cave &amp; Post Trading Co.</span>
      <span class="stockists__address">509 W. McDowell Rd., Phoenix, AZ 85003</span>
    </li>
  </ul>
</section>
<section class="stockists__country" id="stockists-japan" data-country="Japan">
  <h4 class="stockists__group-title">Chuo-ku, Tokyo</h4><svg></svg></summary>
  <ul class="stockists__list" role="list">
    <li class="stockists__item" data-search="arch tokyo s building 3f, chuo-ku, tokyo 103-000 japan">
      <span class="stockists__name">ARCH TOKYO</span>
      <span class="stockists__address">S Building 3F, Chuo-ku, Tokyo 103-000</span>
    </li>
  </ul>
</section>
<section class="stockists__country" id="stockists-online" data-country="Online">
  <ul class="stockists__list" role="list">
    <li class="stockists__item" data-search="ssense">
      <span class="stockists__name">SSENSE</span>
    </li>
  </ul>
</section>
<section class="stockists__country" id="stockists-flagship-stores" data-country="Flagship Stores">
  <ul class="stockists__list" role="list">
    <li class="stockists__item" data-search="merz b. schwanen berlin (mitte) store gormannstraße 25, 10119 berlin germany">
      <span class="stockists__name">Merz b. Schwanen Berlin (Mitte) Store</span>
      <span class="stockists__address">Gormannstraße 25, 10119 Berlin</span>
    </li>
  </ul>
</section>`;

describe('parseStockistsList', () => {
  it('returns [] for pages without the stockists list', () => {
    expect(parseStockistsList('<html><body>Green Shop Seattle WA</body></html>')).toEqual([]);
  });

  it('parses stores by country, taking city and region from the address or group', () => {
    expect(parseStockistsList(STOCKISTS_HTML)).toEqual([
      { name: 'Dreist', address: 'Wirichsbongardstr. 12, 52062 Aachen', country: 'DE', city: 'Aachen' },
      { name: 'Berkeley Supply Store', address: '4040 Tennyson Street, Denver, CO', country: 'US', city: 'Denver', state_region: 'Colorado' },
      { name: 'Cave & Post Trading Co.', address: '509 W. McDowell Rd., Phoenix, AZ 85003', country: 'US', city: 'Phoenix', state_region: 'AZ' },
      { name: 'ARCH TOKYO', address: 'S Building 3F, Chuo-ku, Tokyo 103-000', country: 'JP', city: 'Tokyo' },
      { name: 'Merz b. Schwanen Berlin (Mitte) Store', address: 'Gormannstraße 25, 10119 Berlin', country: 'DE', city: 'Berlin' },
    ]);
  });

  it('html_static uses the parsed list without calling Claude', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags) VALUES (1, 'Merz b. Schwanen', 'merz-b-schwanen', 'html_static', 'https://www.merzbschwanen.com/pages/store-locator', '[]')`).run();

    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, status: 200, text: async () => STOCKISTS_HTML });
    vi.stubGlobal('fetch', fetchMock);

    const brand = { id: 1, name: 'Merz b. Schwanen', slug: 'merz-b-schwanen', store_locator_url: 'https://www.merzbschwanen.com/pages/store-locator', scrape_strategy: 'html_static' as const };
    await scrapeBrand(brand, env);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const log = await db.prepare(`SELECT status, stores_found FROM scrape_logs LIMIT 1`).first<{ status: string; stores_found: number }>();
    expect(log).toEqual({ status: 'success', stores_found: 5 });
    const denver = await db.prepare(`SELECT state_region FROM stores WHERE name = 'Berkeley Supply Store'`).first<{ state_region: string }>();
    expect(denver?.state_region).toBe('CO');
  });
});

describe('scrapeBrand — error handling', () => {
  it('logs error and does not rethrow when fetch throws', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags) VALUES (1, 'Fail Brand', 'fail-brand', 'html_static', 'https://fail.example.com', '[]')`).run();

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Network error')));

    const brand = { id: 1, name: 'Fail Brand', slug: 'fail-brand', store_locator_url: 'https://fail.example.com', scrape_strategy: 'html_static' as const };
    await expect(scrapeBrand(brand, env)).resolves.toMatchObject({ status: 'error', message: expect.stringContaining('Network error') });

    const log = await db.prepare(`SELECT status, message FROM scrape_logs LIMIT 1`).first<{ status: string; message: string }>();
    expect(log?.status).toBe('error');
    expect(log?.message).toContain('Network error');
  });
});

// ─── upsertStore ─────────────────────────────────────────────

describe('upsertStore', () => {
  it('new store: inserts store + brand_stores link, returns true', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Test Brand', 'test-brand', '[]')`).run();

    const added = await upsertStore(env, 1, { name: 'Green Shop', city: 'Portland', state_region: 'OR', country: 'US' });
    expect(added).toBe(true);

    const store = await db.prepare(`SELECT * FROM stores WHERE slug LIKE 'green-shop%'`).first<{ id: number }>();
    expect(store).not.toBeNull();

    const link = await db.prepare(`SELECT * FROM brand_stores WHERE brand_id = 1 AND store_id = ?`).bind(store!.id).first();
    expect(link).not.toBeNull();
  });

  it('existing store (same slug): reuses store id, inserts link, returns true', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Brand A', 'brand-a', '[]')`).run();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (2, 'Brand B', 'brand-b', '[]')`).run();

    const store = { name: 'Green Shop', city: 'Portland', state_region: 'OR', country: 'US' };
    await upsertStore(env, 1, store);
    const added = await upsertStore(env, 2, store); // different brand, same store
    expect(added).toBe(true);

    const count = await db.prepare(`SELECT COUNT(*) as cnt FROM stores WHERE slug LIKE 'green-shop%'`).first<{ cnt: number }>();
    expect(count?.cnt).toBe(1); // only 1 store record
  });

  it('duplicate link: INSERT OR IGNORE fires, returns false', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Brand', 'brand', '[]')`).run();

    const store = { name: 'Repeat Shop', city: 'Austin', state_region: 'TX', country: 'US' };
    await upsertStore(env, 1, store); // first time
    const added = await upsertStore(env, 1, store); // duplicate
    expect(added).toBe(false);
  });

  it('city-less scrape reuses the existing same-name store in that country', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Brand A', 'brand-a', '[]')`).run();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (2, 'Brand B', 'brand-b', '[]')`).run();

    await upsertStore(env, 1, { name: 'SON OF A STAG', city: 'London', country: 'GB' });
    const added = await upsertStore(env, 2, { name: 'Son of a Stag', city: '', country: 'GB' });
    expect(added).toBe(true);

    const count = await db.prepare(`SELECT COUNT(*) as cnt FROM stores WHERE slug LIKE 'son-of-a-stag%'`).first<{ cnt: number }>();
    expect(count?.cnt).toBe(1);
  });

  it('skips deactivated duplicates and links the active store', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Brand', 'brand', '[]')`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country) VALUES (10, 'SON OF A STAG', 'son-of-a-stag-london', 'London', 'GB')`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country, active) VALUES (11, 'SON OF A STAG', 'son-of-a-stag', '', 'GB', 0)`).run();

    await upsertStore(env, 1, { name: 'SON OF A STAG', city: '', country: 'GB' });

    const link = await db.prepare(`SELECT store_id FROM brand_stores WHERE brand_id = 1`).first<{ store_id: number }>();
    expect(link?.store_id).toBe(10);
  });

  it('does not merge same-name stores in different cities', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Brand', 'brand', '[]')`).run();

    await upsertStore(env, 1, { name: 'Rivet & Hide', city: 'London', country: 'GB' });
    await upsertStore(env, 1, { name: 'Rivet & Hide', city: 'Manchester', country: 'GB' });

    const count = await db.prepare(`SELECT COUNT(*) as cnt FROM stores WHERE slug LIKE 'rivet-hide%'`).first<{ cnt: number }>();
    expect(count?.cnt).toBe(2);
  });

  it('city-less scrape does not guess between same-name stores in several cities', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Brand', 'brand', '[]')`).run();

    await upsertStore(env, 1, { name: 'Rivet & Hide', city: 'London', country: 'GB' });
    await upsertStore(env, 1, { name: 'Rivet & Hide', city: 'Manchester', country: 'GB' });
    await upsertStore(env, 1, { name: 'Rivet & Hide', country: 'GB' });

    const linked = await db.prepare(`SELECT s.slug FROM brand_stores bs JOIN stores s ON s.id = bs.store_id WHERE bs.brand_id = 1 ORDER BY s.slug`).all<{ slug: string }>();
    expect(linked.results.map((r) => r.slug)).toEqual(['rivet-hide', 'rivet-hide-london', 'rivet-hide-manchester']);
  });

  it('stores ISO country and region codes', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Brand', 'brand', '[]')`).run();

    await upsertStore(env, 1, { name: 'Shop A', city: 'Pittsburgh', state_region: 'Pennsylvania', country: 'United States' });
    await upsertStore(env, 1, { name: 'Shop B', city: 'Nagoya', state_region: 'Aichi', country: 'Japan' });
    await upsertStore(env, 1, { name: 'Shop C', city: 'Berlin', state_region: '', country: 'DE' });

    const rows = await db.prepare(`SELECT name, country, state_region FROM stores ORDER BY name`).all();
    expect(rows.results).toEqual([
      { name: 'Shop A', country: 'US', state_region: 'PA' },
      { name: 'Shop B', country: 'JP', state_region: '23' },
      { name: 'Shop C', country: 'DE', state_region: null },
    ]);
  });

  it('matches an existing store whose country was stored as a name', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Brand', 'brand', '[]')`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, state_region, country) VALUES (10, 'Dant', 'dant-indianapolis', 'Indianapolis', 'IN', 'United States')`).run();

    await upsertStore(env, 1, { name: 'Dant', state_region: 'IN', country: 'US' });

    const link = await db.prepare(`SELECT store_id FROM brand_stores WHERE brand_id = 1`).first<{ store_id: number }>();
    expect(link?.store_id).toBe(10);
  });
});

// ─── upsertStores ────────────────────────────────────────────

describe('upsertStores', () => {
  it('matches repeats within one scrape like separate upserts', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Brand', 'brand', '[]')`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country) VALUES (10, 'Old Shop', 'old-shop-leeds', 'Leeds', 'GB')`).run();

    const added = await upsertStores(env, 1, [
      { name: 'Son of a Stag', city: 'London', country: 'GB' },
      { name: 'SON OF A STAG', country: 'GB' }, // same shop, no city
      { name: 'Old Shop', city: 'Leeds', country: 'GB' },
      { name: 'Rivet & Hide', city: 'London', country: 'GB' },
      { name: 'Rivet & Hide', city: 'London', country: 'GB' }, // exact repeat
    ]);
    expect(added).toBe(3);

    const linked = await db.prepare(`SELECT s.slug FROM brand_stores bs JOIN stores s ON s.id = bs.store_id WHERE bs.brand_id = 1 ORDER BY s.slug`).all<{ slug: string }>();
    expect(linked.results.map((r) => r.slug)).toEqual(['old-shop-leeds', 'rivet-hide-london', 'son-of-a-stag-london']);
  });

  it('uses the same few D1 calls however many stores there are', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Brand', 'brand', '[]')`).run();
    const prepare = vi.spyOn(db, 'prepare');
    const batch = vi.spyOn(db, 'batch');

    const stores = Array.from({ length: 150 }, (_, i) => ({ name: `Shop ${i}`, city: 'Paris', country: 'FR' }));
    expect(await upsertStores(env, 1, stores)).toBe(150);

    // 150 stores and 300 slugs: two candidate lookups, then two insert and two link batches
    expect(batch).toHaveBeenCalledTimes(4);
    expect(prepare.mock.calls.filter(([sql]) => String(sql).includes('json_each'))).toHaveLength(2);
  });
});

describe('upsertStores matching by website', () => {
  async function setup() {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Kardo', 'kardo', '[]')`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, state_region, country, match_key, city_key, website_url)
      VALUES (35, 'City Workshop Men''s Supply Co', 'city-workshop-men-s-supply-co-maplewood', 'Maplewood', 'NJ', 'US', 'cityworkshopmenssupply', 'maplewood', 'https://cityworkshopmsc.com/'),
             (60, 'Wittmore Silver Lake', 'wittmore-silver-lake-los-angeles', 'Los Angeles', 'CA', 'US', 'wittmoresilverlake', 'losangeles', 'https://wittmore.com'),
             (61, 'Wittmore Larchmont', 'wittmore-larchmont-los-angeles', 'Los Angeles', 'CA', 'US', 'wittmorelarchmont', 'losangeles', 'https://wittmore.com'),
             (70, 'Mildblend', 'mildblend-chicago', 'Chicago', 'IL', 'US', 'mildblend', 'chicago', 'https://mildblend.com')`).run();
    return { db, env };
  }
  const count = async (db: D1Database) => (await db.prepare(`SELECT COUNT(*) AS n FROM stores`).first<{ n: number }>())!.n;

  it('links a shorter name with the same website and city to the shop\'s row', async () => {
    const { db, env } = await setup();
    expect(await upsertStores(env, 1, [{ name: 'City Workshop', city: 'Maplewood', state_region: 'NJ', country: 'US', website_url: 'https://www.cityworkshopmsc.com' }])).toBe(1);
    expect(await count(db)).toBe(4);
    expect(await db.prepare(`SELECT store_id FROM brand_stores WHERE brand_id = 1`).first('store_id')).toBe(35);
  });

  it('links a longer name, with its street address split off, to the shop\'s row', async () => {
    const { db, env } = await setup();
    await upsertStores(env, 1, [{ name: 'Mildblend Supply Co. 1342 N Milwaukee Ave', city: 'Chicago', country: 'US', website_url: 'https://mildblend.com/' }]);
    expect(await count(db)).toBe(4);
    expect(await db.prepare(`SELECT store_id FROM brand_stores WHERE brand_id = 1`).first('store_id')).toBe(70);
  });

  it('keeps a new row, logged for review, when several branches share the site', async () => {
    const { db, env } = await setup();
    await upsertStores(env, 1, [{ name: 'Wittmore', city: 'Los Angeles', country: 'US', website_url: 'https://wittmore.com' }]);
    expect(await count(db)).toBe(5);
    const logged = await db.prepare(`SELECT candidate_id, reason FROM store_match_candidates ORDER BY candidate_id`).all();
    expect(logged.results).toEqual([{ candidate_id: 60, reason: 'same website and city' }, { candidate_id: 61, reason: 'same website and city' }]);
  });

  it('needs the same website and the same city', () => {
    const row: StoreCandidate = { id: 35, name: 'City Workshop Men\'s Supply Co', slug: 'x', city: 'Maplewood', country: 'US', active: 1,
      match_key: 'cityworkshopmenssupply', city_key: 'maplewood', lat: null, lng: null, website_url: 'https://cityworkshopmsc.com/' };
    const store = { name: 'City Workshop', city: 'Maplewood', country: 'US', website_url: 'https://cityworkshopmsc.com' };
    expect(matchBySite([row], store).match?.id).toBe(35);
    expect(matchBySite([row], { ...store, website_url: 'https://other.com' }).match).toBeNull();
    expect(matchBySite([row], { ...store, website_url: undefined }).match).toBeNull();
    expect(matchBySite([row], { ...store, city: 'Newark' }).match).toBeNull();
    expect(matchBySite([{ ...row, active: 0 }], store).match).toBeNull();
    // Not a name inside the other: two different shops on one host
    expect(matchBySite([row], { ...store, name: 'Workshop City' }).match).toBeNull();
  });

  it('logs a branch name against one shorter row instead of linking it', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Brand', 'brand', '[]')`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, state_region, country, match_key, city_key, website_url)
      VALUES (59, 'Wittmore', 'wittmore-los-angeles', 'Los Angeles', 'CA', 'US', 'wittmore', 'losangeles', 'https://wittmore.com')`).run();
    await upsertStores(env, 1, [
      { name: 'Wittmore Silver Lake', city: 'Los Angeles', country: 'US', website_url: 'https://wittmore.com' },
      { name: 'Wittmore Larchmont', city: 'Los Angeles', country: 'US', website_url: 'https://wittmore.com' },
    ]);
    expect((await db.prepare(`SELECT COUNT(*) AS n FROM stores`).first<{ n: number }>())!.n).toBe(3);
    const logged = await db.prepare(`SELECT DISTINCT candidate_id FROM store_match_candidates`).all();
    expect(logged.results).toEqual([{ candidate_id: 59 }]);
  });

  it('links only when the longer name adds words like "supply" or "co"', () => {
    const row = (id: number, name: string, key: string, url = 'https://wittmore.com'): StoreCandidate => ({ id, name, slug: `s${id}`, city: 'Los Angeles',
      country: 'US', active: 1, match_key: key, city_key: 'losangeles', lat: null, lng: null, website_url: url });
    const store = { name: 'Wittmore', city: 'Los Angeles', country: 'US', website_url: 'https://wittmore.com' };
    // A branch, whichever side was scraped
    expect(matchBySite([row(1, 'Wittmore Silver Lake', 'wittmoresilverlake')], store)).toMatchObject({ match: null, reason: 'same website and city' });
    expect(matchBySite([row(1, 'Wittmore', 'wittmore')], { ...store, name: 'Wittmore Silver Lake' })).toMatchObject({ match: null, ambiguous: [{ id: 1 }] });
    // The same shop with a descriptor tail, either side
    expect(matchBySite([row(1, 'Wittmore Men\'s Supply Co', 'wittmoremenssupply')], store).match?.id).toBe(1);
    expect(matchBySite([row(1, 'Wittmore', 'wittmore')], { ...store, name: 'Wittmore Goods & Apparel' }).match?.id).toBe(1);
    // A tail that only starts like one
    expect(matchBySite([row(1, 'Wittmore Shopping Center', 'wittmoreshoppingcenter')], store).match).toBeNull();
  });

  it('ignores social and listing hosts', () => {
    const row: StoreCandidate = { id: 1, name: 'Blue Owl Kids', slug: 'x', city: 'Portland', country: 'US', active: 1,
      match_key: 'blueowlkids', city_key: 'portland', lat: null, lng: null, website_url: 'https://www.instagram.com/blueowlkids' };
    const store = { name: 'Blue Owl', city: 'Portland', country: 'US', website_url: 'https://instagram.com/blueowl' };
    expect(matchBySite([row], store)).toEqual({ match: null });
    expect(matchBySite([{ ...row, name: 'Blue Owl Supply', match_key: 'blueowlsupply' }], store)).toEqual({ match: null });
  });
});

// ─── shops whose places a model named ────────────────────────

describe('upsertStores with places a model guessed', () => {
  async function setup() {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Brand', 'brand', '[]'), (2, 'Other', 'other', '[]')`).run();
    // TCB's SADDLEMEN, saved under the first city the model gave it
    await db.prepare(`INSERT INTO stores (id, name, slug, city, state_region, country, match_key, city_key, phone)
      VALUES (40, 'SADDLEMEN', 'saddlemen-sosa', 'Sosa', '12', 'JP', 'saddlemen', 'sosa', NULL),
             (50, 'Clutch Cafe', 'clutch-cafe-london', 'London', NULL, 'GB', 'clutchcafe', 'london', '+44 20 7580 6444')`).run();
    await db.prepare(`INSERT INTO brand_stores (brand_id, store_id, confirmed, source) VALUES (1, 40, 0, 'scraped'), (1, 50, 0, 'scraped')`).run();
    return { db, env };
  }
  const count = async (db: D1Database) => (await db.prepare(`SELECT COUNT(*) AS n FROM stores`).first<{ n: number }>())!.n;
  const linked = async (db: D1Database, brandId = 1) =>
    (await db.prepare(`SELECT store_id FROM brand_stores WHERE brand_id = ? ORDER BY store_id`).bind(brandId).all<{ store_id: number }>())
      .results.map((r) => r.store_id);

  it('takes the brand\'s row with that name when the city is new and the page lists the name once', async () => {
    const { db, env } = await setup();
    for (const city of ['Asahi', 'Asashi', 'Saori']) {
      expect(await upsertStores(env, 1, [{ name: 'SADDLEMEN', city, state_region: 'Chiba', country: 'JP' }], { placesGuessed: true })).toBe(0);
    }
    expect(await count(db)).toBe(2);
  });

  it('still keeps a new city apart when the places came from the page itself', async () => {
    const { db, env } = await setup();
    await upsertStores(env, 1, [{ name: 'SADDLEMEN', city: 'Asahi', state_region: 'Chiba', country: 'JP' }]);
    expect(await count(db)).toBe(3);
  });

  it('keeps branches apart when the page lists the name more than once', async () => {
    const { db, env } = await setup();
    await upsertStores(env, 1, [
      { name: 'SADDLEMEN', city: 'Asahi', state_region: 'Chiba', country: 'JP' },
      { name: 'SADDLEMEN', city: 'Chiba', state_region: 'Chiba', country: 'JP' },
    ], { placesGuessed: true });
    expect(await count(db)).toBe(4);
  });

  it('does not take a row in another prefecture, with another phone, or that only another brand lists', async () => {
    const { db, env } = await setup();
    await upsertStores(env, 1, [{ name: 'SADDLEMEN', city: 'Osaka', state_region: 'Osaka', country: 'JP' }], { placesGuessed: true });
    await upsertStores(env, 1, [{ name: 'Clutch Cafe', city: 'Manchester', country: 'GB', phone: '0161 211 5622' }], { placesGuessed: true });
    expect(await count(db)).toBe(4);
    await upsertStores(env, 2, [{ name: 'SADDLEMEN', city: 'Asahi', state_region: 'Chiba', country: 'JP' }], { placesGuessed: true });
    expect(await count(db)).toBe(5);
    expect(await linked(db, 2)).not.toContain(40);
  });

  it('takes the brand\'s row whose name had its old city on the end, when the model names a new city', async () => {
    // Kapital, Dec 13: "SOHO Roppongi" in Roppongi keys as soho; the model's "Soho Roppongi" in
    // Minato keys as sohoroppongi, and its slug soho-roppongi-minato missed soho-roppongi-roppongi
    const { db, env } = await setup();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, state_region, country, match_key, city_key)
      VALUES (60, 'SOHO Roppongi', 'soho-roppongi-roppongi', 'Roppongi', '13', 'JP', 'soho', 'roppongi'),
             (61, 'SOHO', 'soho-kurashiki', 'Kurashiki', '33', 'JP', 'soho', 'kurashiki')`).run();
    await db.prepare(`INSERT INTO brand_stores (brand_id, store_id, confirmed, source) VALUES (1, 60, 0, 'scraped'), (1, 61, 0, 'scraped')`).run();
    expect(await upsertStores(env, 1, [{ name: 'Soho Roppongi', city: 'Minato', state_region: 'Tokyo', country: 'JP' }], { placesGuessed: true })).toBe(0);
    expect(await count(db)).toBe(4);
    expect(await linked(db)).toEqual([40, 50, 60, 61]);
  });

  it('takes the row in the same region, then the oldest, when the brand already has copies', async () => {
    const { db, env } = await setup();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, state_region, country, match_key, city_key)
      VALUES (41, 'SADDLEMEN', 'saddlemen-asahi', 'Asahi', '12', 'JP', 'saddlemen', 'asahi'),
             (42, 'SADDLEMEN', 'saddlemen-x', 'Nowhere', NULL, 'JP', 'saddlemen', 'nowhere')`).run();
    await db.prepare(`INSERT INTO brand_stores (brand_id, store_id, confirmed, source) VALUES (1, 41, 0, 'scraped'), (1, 42, 0, 'scraped')`).run();
    await db.prepare(`UPDATE stores SET state_region = NULL WHERE id = 40`).run();
    await upsertStores(env, 1, [{ name: 'SADDLEMEN', city: 'Saori', state_region: 'Chiba', country: 'JP' }], { placesGuessed: true });
    expect(await count(db)).toBe(4);
    await upsertStores(env, 1, [{ name: 'SADDLEMEN', city: 'Saori', country: 'JP' }], { placesGuessed: true });
    expect(await count(db)).toBe(4);
  });
});

describe('matchGuessedPlace', () => {
  const row = (id: number, state_region: string | null, extra: Partial<StoreCandidate> = {}): StoreCandidate => ({
    id, name: 'SADDLEMEN', slug: `s-${id}`, city: 'Sosa', country: 'JP', active: 1, match_key: 'saddlemen', city_key: 'sosa',
    lat: null, lng: null, state_region, ...extra,
  });
  const store = { name: 'SADDLEMEN', city: 'Saori', state_region: 'Chiba', country: 'JP' };

  it('prefers the row in the same prefecture, then the oldest', () => {
    expect(matchGuessedPlace([row(1, null), row(2, '12'), row(3, '12')], store, new Set([1, 2, 3]))?.id).toBe(2);
    expect(matchGuessedPlace([row(1, null), row(2, null)], store, new Set([1, 2]))?.id).toBe(1);
  });

  it('skips rows the brand does not list, inactive rows and rows far away', () => {
    const far = row(4, '12', { lat: 43.06, lng: 141.35 });
    expect(matchGuessedPlace([row(1, '12', { active: 0 }), row(2, '12'), far], { ...store, lat: 35.72, lng: 140.65 }, new Set([1, 4]))).toBeNull();
  });
});

// ─── store matching (match keys) ─────────────────────────────

describe('upsertStores matching by match key', () => {
  async function setup() {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Brand', 'brand', '[]')`).run();
    return { db, env };
  }
  const storeIds = async (db: D1Database) =>
    (await db.prepare(`SELECT store_id FROM brand_stores WHERE brand_id = 1 ORDER BY store_id`).all<{ store_id: number }>())
      .results.map((r) => r.store_id);

  it('finds a seeded row whose slug has another format, and rows without keys yet', async () => {
    const { db, env } = await setup();
    // Seed slug "standard-and-strange" never matched the scraped "standard-strange-berkeley"
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country, match_key, city_key)
      VALUES (1, 'Standard & Strange', 'standard-and-strange', 'Berkeley', 'US', 'standardandstrange', 'berkeley')`).run();
    await upsertStores(env, 1, [{ name: 'STANDARD & STRANGE', city: 'Berkeley', state_region: 'CA', country: 'US' }]);
    expect(await storeIds(db)).toEqual([1]);
  });

  it('finds a row without a key by its slug, and skips that lookup when every row has a key', async () => {
    const { db, env } = await setup();
    const prefixLookups = (prepare: { mock: { calls: unknown[][] } }) =>
      prepare.mock.calls.filter(([sql]) => String(sql).includes("j.value || '-'")).length;
    const prepare = vi.spyOn(db, 'prepare');

    await db.prepare(`INSERT INTO stores (id, name, slug, city, country, match_key) VALUES (1, 'Keyed', 'keyed', 'Oslo', 'NO', 'keyed')`).run();
    await upsertStores(env, 1, [{ name: 'Elsewhere', city: 'Oslo', country: 'NO' }]);
    expect(prefixLookups(prepare)).toBe(0);

    // Written by hand, so no key until the nightly backfill: found by its slug's prefix
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country) VALUES (5, 'Frog Shop', 'frog-shop-bergen', 'Bergen', 'NO')`).run();
    await upsertStores(env, 1, [{ name: 'Frog Shop', city: 'Bergen', country: 'NO' }]);
    expect(prefixLookups(prepare)).toBe(1);
    expect(await storeIds(db)).toContain(5);
  });

  it('matches across city spellings, suffixes and postal districts', async () => {
    const { db, env } = await setup();
    await upsertStores(env, 1, [{ name: 'Denimheads', city: 'Praha', country: 'CZ' }]);
    await upsertStores(env, 1, [
      { name: 'Denim Heads', city: 'Prague 1', country: 'CZ' },
      { name: 'Denim Heads', city: 'Praha 1-Staré Město', country: 'CZ' },
      { name: 'Dover St Market London', city: 'London', country: 'GB' },
      { name: 'Dover St Market', city: 'London', country: 'GB' },
    ]);
    const { results } = await db.prepare(`SELECT name, match_key, city_key FROM stores ORDER BY id`).all();
    expect(results).toEqual([
      { name: 'Denimheads', match_key: 'denimheads', city_key: 'prague' },
      { name: 'Dover St Market London', match_key: 'doverstmarket', city_key: 'london' },
    ]);
  });

  it('keeps a chain\'s branches apart', async () => {
    const { db, env } = await setup();
    await upsertStores(env, 1, [
      { name: 'REI', city: 'Denver', state_region: 'CO', country: 'US' },
      { name: 'REI', city: 'Boulder', state_region: 'CO', country: 'US' },
      { name: 'REI', city: 'Boulder', state_region: 'CO', country: 'US' },
    ]);
    expect(await storeIds(db)).toHaveLength(2);
    const { n } = (await db.prepare(`SELECT COUNT(*) AS n FROM store_match_candidates`).first<{ n: number }>())!;
    expect(n).toBe(0);
  });

  it('keeps numbered branches in one city apart', async () => {
    const { db, env } = await setup();
    await upsertStores(env, 1, [
      { name: 'Biotop Tokyo 1', city: 'Tokyo', country: 'JP' },
      { name: 'Biotop Tokyo 2', city: 'Tokyo', country: 'JP' },
    ]);
    expect(await storeIds(db)).toHaveLength(2);
  });

  it('matches a row with no usable city when it is the only one', async () => {
    const { db, env } = await setup();
    await upsertStores(env, 1, [{ name: 'Amboy', city: 'Nara', country: 'JP' }]);
    await upsertStores(env, 1, [{ name: 'AMBOY', city: '奈良市', country: 'JP' }, { name: 'Amboy', country: 'JP' }]);
    expect(await storeIds(db)).toHaveLength(1);
  });

  it('matches by coordinates when the city names disagree', async () => {
    const { db, env } = await setup();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country, match_key, city_key, lat, lng)
      VALUES (5, 'Hansen Garments', 'hansen-garments-kobenhavn', 'København', 'DK', 'hansengarments', 'copenhagen', 55.6800, 12.5800)`).run();
    await upsertStores(env, 1, [{ name: 'HANSEN GARMENTS', city: 'Kbh', country: 'DK', lat: 55.6810, lng: 12.5805 }]);
    expect(await storeIds(db)).toEqual([5]);
  });

  it('saves an ambiguous store as new and logs the possible twins', async () => {
    const { db, env } = await setup();
    await upsertStores(env, 1, [
      { name: 'Stag', city: 'Austin', state_region: 'TX', country: 'US' },
      { name: 'Stag', city: 'Nashville', state_region: 'TN', country: 'US' },
    ]);
    await upsertStores(env, 1, [{ name: 'STAG', country: 'US' }]);
    const ids = await storeIds(db);
    expect(ids).toHaveLength(3);
    const { results } = await db.prepare(`SELECT store_id, candidate_id, reason FROM store_match_candidates ORDER BY candidate_id`).all();
    expect(results).toEqual([
      { store_id: ids[2], candidate_id: ids[0], reason: 'no city to compare' },
      { store_id: ids[2], candidate_id: ids[1], reason: 'no city to compare' },
    ]);
  });

  it('picks the branch in the same state when the store has no city', async () => {
    const { db, env } = await setup();
    await upsertStores(env, 1, [
      { name: 'Stag', city: 'Austin', state_region: 'TX', country: 'US' },
      { name: 'Stag', city: 'Nashville', state_region: 'TN', country: 'US' },
    ]);
    await upsertStores(env, 1, [{ name: 'STAG', state_region: 'Tennessee', country: 'US' }]);
    expect(await storeIds(db)).toHaveLength(2);
    // A state with no branch is still ambiguous
    await upsertStores(env, 1, [{ name: 'STAG', state_region: 'OR', country: 'US' }]);
    expect(await storeIds(db)).toHaveLength(3);
  });

  it('does not take a branch in another state for a store with no city', async () => {
    const { db, env } = await setup();
    await upsertStores(env, 1, [{ name: 'WOODY HOUSE', city: 'Maizuru', state_region: 'Kyoto', country: 'JP' }]);
    await upsertStores(env, 1, [{ name: 'WOODY HOUSE', state_region: 'Osaka', country: 'JP' }]);
    expect(await storeIds(db)).toHaveLength(2);
    // A region that isn't one ("Minesota") doesn't rule a row out
    await upsertStores(env, 1, [{ name: 'Glasswing', city: 'Seattle', state_region: 'WA', country: 'US' }]);
    await upsertStores(env, 1, [{ name: 'GLASSWING', state_region: 'Washingtn', country: 'US' }]);
    expect(await storeIds(db)).toHaveLength(3);
  });

  it('matches a store with no city to a row whose name ends in its city', async () => {
    const { db, env } = await setup();
    await upsertStores(env, 1, [
      { name: 'ROOP TOKYO', city: 'Tokyo', state_region: 'Tokyo', country: 'JP' },
      { name: 'STANDARD & STRANGE NYC', city: 'New York', state_region: 'NY', country: 'US' },
      { name: 'STANDARD & STRANGE SANTA FE', city: 'Santa Fe', state_region: 'NM', country: 'US' },
    ]);
    await upsertStores(env, 1, [
      { name: 'ROOP TOKYO', state_region: '13', country: 'JP' },
      { name: 'STANDARD & STRANGE NYC', state_region: 'NY', country: 'US' },
      { name: 'STANDARD & STRANGE SANTA FE', state_region: 'NM', country: 'US' },
    ]);
    expect(await storeIds(db)).toHaveLength(3);
  });

  it('matches by phone number when the city names disagree', async () => {
    const { db, env } = await setup();
    await db.prepare(`INSERT INTO stores (id, name, slug, match_key, city_key, city, country, phone) VALUES (30, 'CLUTCH CAFE', 'clutch-cafe-london', 'clutchcafe', 'london', 'London', 'GB', '+44 20 7580 6444')`).run();
    await upsertStores(env, 1, [{ name: 'Clutch Cafe', city: 'Fitzrovia', country: 'GB', phone: '020 7580 6444' }]);
    expect((await db.prepare(`SELECT COUNT(*) AS n FROM stores`).first<{ n: number }>())?.n).toBe(1);
    // A different number in another city is still a branch
    await upsertStores(env, 1, [{ name: 'Clutch Cafe', city: 'Manchester', country: 'GB', phone: '0161 211 5622' }]);
    expect((await db.prepare(`SELECT COUNT(*) AS n FROM stores`).first<{ n: number }>())?.n).toBe(2);
  });

  it('fills in an existing row\'s missing address, postal code and phone without overwriting', async () => {
    const { db, env } = await setup();
    await db.prepare(`INSERT INTO stores (id, name, slug, match_key, city_key, city, country, address) VALUES (31, 'Hinoya', 'hinoya-tokyo', 'hinoya', 'tokyo', 'Tokyo', 'JP', 'Ueno 6-10-14')`).run();
    await upsertStores(env, 1, [{ name: 'HINOYA', city: 'Tokyo', country: 'JP', address: '東京都台東区上野6-10-14', postal_code: '110-0005', phone: '03-3833-6700' }]);
    expect(await db.prepare(`SELECT address, postal_code, phone FROM stores WHERE id = 31`).first())
      .toEqual({ address: 'Ueno 6-10-14', postal_code: '110-0005', phone: '03-3833-6700' });
  });

  it('does not match across countries or inactive rows', async () => {
    const { db, env } = await setup();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country, match_key, active)
      VALUES (7, 'Trunk', 'trunk', NULL, 'CH', 'trunk', 1), (8, 'Old', 'old-paris', 'Paris', 'FR', 'old', 0)`).run();
    await upsertStores(env, 1, [{ name: 'Trunk', city: 'London', country: 'GB' }, { name: 'Old', city: 'Lyon', country: 'FR' }]);
    const linked = await storeIds(db);
    expect(linked).not.toContain(7);
    expect(linked).not.toContain(8);
  });
});

describe('parseStoreArray text cleanup', () => {
  it('decodes entities and repairs mojibake in names and cities', () => {
    expect(parseStoreArray(JSON.stringify([
      { name: 'Circle of Friends', city: 'Malm&ouml;', state_region: 'Sk&aring;ne', country: 'SE' },
      { name: 'DRINKWATERâ€™S ', city: 'Cambridge', country: 'GB', lat: 52.2 },
    ]))).toEqual([
      { name: 'Circle of Friends', city: 'Malmö', state_region: 'Skåne', country: 'SE' },
      { name: "DRINKWATER'S", city: 'Cambridge', country: 'GB', lat: 52.2 },
    ]);
  });
});

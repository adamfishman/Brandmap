import { describe, it, expect, vi, afterEach } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { parseCountryLists } from '../../worker/country-lists';
import { scrapeBrand } from '../../worker/scraper';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(__dirname, '../../migrations');

afterEach(() => {
  vi.unstubAllGlobals();
});

// The layout of https://orslow.jp/store/, cut down
const PAGE = `<html><body>
<h2>店舗一覧</h2>
<h5>Store List</h5>
<div class="store"><h3 class="acc">JAPAN</h3>
<dl class="list">
<dt>Hokkaido</dt>
<dd><a href="https://www.beams.co.jp/" target="_blank">BEAMS</a><br>
<a href="https://bshop-inc.com/" target="_blank">Bshop</a></dd>
<dt>Ibaraki</dt>
<dd><a href="https://www.freaksstore.com/area/">FREAK'S STORE</a><br>
MONKEY NUTS<br>
<a href="https://9liff.com/">CLIFF</a></dd>
<dt>Saitama</dt>
<dd><a href="https://www.arknets.co.jp/">Pier Lounge by ARK</a><br><a href="http://birdmountain.jp/">BIRD MOUNTAIN</a></dd>
<dt>Tottori</dt>
<dd>syati</dd>
<dt>Online</dt>
<dd><a href="https://www.kumadoristore.com/">KUMADORI STORE / クマドリストア</a></dd>
</dl></div>
<div class="store"><h3 class="acc">USA</h3>
<dl class="list">
<dt>- California</dt>
<dd><a href="https://snakeoilprovisions.com/">Snake Oil Provisions</a></dd>
<dt>Connetcicut</dt>
<dd><a href="https://example.com/ct">Shop CT</a></dd>
</dl></div>
<div class="store"><h3 class="acc">UK</h3>
<dl class="list">
<dt>ENGLAND / London</dt>
<dd><a href="https://www.article-london.com/">ARTICLE</a></dd>
<dt>ENGLAND / Other</dt>
<dd><a href="https://www.peggsandson.com/">PEGGS &amp; SON</a></dd>
<dt>SCOTLAND</dt>
<dd><a href="https://dicks-edinburgh.co.uk/">DICK'S EDINBURGH</a></dd>
</dl></div>
<div class="store"><h3 class="acc">CHINA</h3>
<dl class="list"><dt>Shanghai</dt><dd><a href="https://example.cn/">SHOP SH</a></dd>
<dt>Hong Kong</dt><dd><a href="https://example.hk/">SHOP HK</a></dd></dl></div>
<div class="store"><h3 class="acc">NETHERLAND</h3>
<dl class="list"><dt>Amsterdam</dt><dd><a href="https://example.nl/">SHOP NL</a></dd></dl></div>
</body></html>`;

describe('parseCountryLists', () => {
  it('reads each shop under its country and place, links and bare names alike', () => {
    expect(parseCountryLists(PAGE)).toEqual([
      { name: 'BEAMS', website_url: 'https://www.beams.co.jp/', country: 'JP', state_region: '01' },
      { name: 'Bshop', website_url: 'https://bshop-inc.com/', country: 'JP', state_region: '01' },
      { name: "FREAK'S STORE", website_url: 'https://www.freaksstore.com/area/', country: 'JP', state_region: '08' },
      { name: 'MONKEY NUTS', website_url: undefined, country: 'JP', state_region: '08' },
      { name: 'CLIFF', website_url: 'https://9liff.com/', country: 'JP', state_region: '08' },
      { name: 'Pier Lounge by ARK', website_url: 'https://www.arknets.co.jp/', country: 'JP', state_region: '11' },
      { name: 'BIRD MOUNTAIN', website_url: 'http://birdmountain.jp/', country: 'JP', state_region: '11' },
      { name: 'syati', website_url: undefined, country: 'JP', state_region: '31' },
      { name: 'Snake Oil Provisions', website_url: 'https://snakeoilprovisions.com/', country: 'US', state_region: 'CA' },
      { name: 'Shop CT', website_url: 'https://example.com/ct', country: 'US', state_region: 'Connetcicut' },
      { name: 'ARTICLE', website_url: 'https://www.article-london.com/', country: 'GB', state_region: 'ENG', city: 'London' },
      { name: 'PEGGS & SON', website_url: 'https://www.peggsandson.com/', country: 'GB', state_region: 'ENG', city: undefined },
      { name: "DICK'S EDINBURGH", website_url: 'https://dicks-edinburgh.co.uk/', country: 'GB', state_region: 'SCT', city: undefined },
      { name: 'SHOP SH', website_url: 'https://example.cn/', country: 'CN', city: 'Shanghai' },
      { name: 'SHOP HK', website_url: 'https://example.hk/', country: 'HK', city: 'Hong Kong' },
      { name: 'SHOP NL', website_url: 'https://example.nl/', country: 'NL', city: 'Amsterdam' },
    ]);
  });

  it('ignores pages without the layout, and short lists that are not stockists', () => {
    expect(parseCountryLists('<html><body><h3>Stockists</h3><p>BEAMS, Bshop</p></body></html>')).toEqual([]);
    expect(parseCountryLists('<h2>Japan</h2><dl><dt>Founded</dt><dd>2005</dd></dl>')).toEqual([]);
  });
});

describe('scrapeBrand — country lists', () => {
  const brand = { id: 2, name: 'orSlow', slug: 'orslow', store_locator_url: 'https://orslow.example.com/store/', scrape_strategy: 'html_static' as const };

  async function setup() {
    const db = makeD1(MIGRATIONS);
    const env = { DB: db, ANTHROPIC_API_KEY: 'test-key', ADMIN_SECRET: 'test', ENVIRONMENT: 'test' } as any;
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags) VALUES (2, 'orSlow', 'orslow', 'html_static', ?, '[]')`).bind(brand.store_locator_url).run();
    const fetch = vi.fn(async () => ({ ok: true, status: 200, headers: new Headers(), text: async () => PAGE }));
    vi.stubGlobal('fetch', fetch);
    return { db, env, fetch };
  }

  it('saves the shops without asking a model, and adds nothing on the next scrape', async () => {
    const { db, env, fetch } = await setup();
    const first = await scrapeBrand(brand, env);
    expect(first).toMatchObject({ status: 'success', stores_found: 16 });
    // Only the page was fetched
    expect(fetch).toHaveBeenCalledTimes(1);
    const names = (await db.prepare(`SELECT name FROM stores ORDER BY id`).all<{ name: string }>()).results.map((r) => r.name);
    expect(names).toContain('Pier Lounge by ARK');
    expect(names).not.toContain('Hokkaido');
    expect(names).not.toContain('KUMADORI STORE / クマドリストア');
    const count = async () => (await db.prepare(`SELECT COUNT(*) AS n FROM stores`).first<{ n: number }>())!.n;
    const before = await count();

    const again = await scrapeBrand(brand, env);
    expect(again).toMatchObject({ status: 'success', stores_found: 16, stores_added: 0 });
    expect(await count()).toBe(before);
  });
});

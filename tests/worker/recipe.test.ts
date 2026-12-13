import { describe, it, expect, vi, afterEach } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import {
  describeBlocks, judgeRecipe, pageBlocks, parseRecipe, recipeDrift, recipeStoreToScraped, runRecipe, type Recipe,
} from '../../worker/recipe';
import { scrapeBrand, getScrapeBrand, RECIPE_RETRY_DAYS } from '../../worker/scraper';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(__dirname, '../../migrations');

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// Laid out like kapital.jp/shop/search: a prefecture heading, then each shop as a link around
// its name and address
const KAPITAL = `<html><head><title>Shop List</title></head><body>
<header><h1><a href="https://www.kapital.jp"><img alt="KAPITAL"></a></h1></header>
<nav><ul><li><a href="/collection">COLLECTION</a></li></ul></nav>
<div class="main"><h1>Shop List</h1>
<div class="shop_area"><div class="area_name">HOKKAIDO</div><ul class="shop_list">
  <li><a href="https://www.kapital.jp/shop/detail/1"><h2>SAPPORO</h2><p>〒060-0062　北海道札幌市中央区南二条西1-7-2　壱丁目ビル</p></a></li>
</ul></div>
<div class="shop_area"><div class="area_name">TOKYO</div><ul class="shop_list">
  <li><a href="https://www.kapital.jp/shop/detail/2"><h2>TOKYO NAKED STORE</h2><p>〒150-0022　東京都渋谷区恵比寿南2-20-2ガイヤエビスビル１F</p></a></li>
  <li><a href="https://www.kapital.jp/shop/detail/4"><h2>Legs Craftsman Store</h2><p>〒150-0022　東京都渋谷区恵比寿南2-23-12エビスサニービル 1F</p></a></li>
</ul></div>
<div class="shop_area"><div class="area_name">OKAYAMA</div><ul class="shop_list">
  <li><a href="https://www.kapital.jp/shop/detail/13"><h2>SOHO</h2><p>〒711-0912　岡山県倉敷市児島小川町3672-10</p></a></li>
</ul></div></div>
<div class="online"><h2>Online Shopping</h2><a href="https://www.kapital-webshop.jp/">WEB SHOP</a></div>
<footer><dl><dt>KAPITAL</dt><dd><a href="/">HOME</a></dd></dl></footer>
<script>var shops = "<h2>FAKE</h2>";</script>
</body></html>`;

const KAPITAL_RECIPE: Recipe = {
  start: 'Shop List',
  stop: 'Online Shopping',
  rules: [
    { role: 'region', class: 'area_name' },
    { role: 'store', tag: 'h2', linked: true },
    { role: 'address', tag: 'p', linked: true },
  ],
  country: 'JP',
};

// Laid out like fullcount.co/pages/stores-stockists: the brand's own shops in table cells, then
// the stockists as paragraphs: a country line, then each shop's linked name and its address
const FULL_COUNT = `<html><body><main>
<h2>Stores &amp; Stockists</h2>
<table><tr>
  <td><h2><a href="https://www.instagram.com/fullcount_111/">Flagship Store 111 (Osaka Store)</a></h2>
    <p>1-1-1 Kyutaromachi, Chuo-ku, Osaka, Osaka 541-0056, Japan</p><p>TEL:06-4705-1108</p>
    <p>Business Hours <span>AM11:00～PM6:00</span></p><p>Closed: Saturdays, Sundays &amp; Public Holidays</p></td>
  <td><h2><a href="https://www.instagram.com/fullcount_tokyoshop/">Tokyo Store</a></h2>
    <p>1F Sunriver Seki, 3-20-7 Jingumae, Shibuya-ku, Tokyo 150-0001, Japan</p><p>TEL:03-6804-6541</p></td>
</tr></table>
<div class="rte">
<p><a href="#usa">USA</a>｜<a href="#uk">UK</a></p>
<p>U.S.A.</p>
<p><a href="http://blueingreensoho.com/">BLUE IN GREEN</a></p>
<p>8 GREENE STREET NY, USA 10013 Tel:212-680-0555</p>
<p><a href="https://standardandstrange.com/">Standard &amp; Strange OAKLAND</a></p>
<p>484C 49th St, Oakland, CA 94609</p>
<p><a href="https://berkeleysupply.com">Berkeley Supply</a></p>
<p>4317 Tennyson Street, Denver, CO 80212</p>
<p>U.K.</p>
<p><a href="https://www.clutchcafe.com/">Clutch Cafe</a></p>
<p>78 Great Titchfield St<br>London W1W 7QT</p>
<p>Online Store</p>
<p><a href="https://example-online.com/">Some Web Shop</a></p>
</div></main></body></html>`;

const FULL_COUNT_RECIPE: Recipe = {
  start: 'Stores & Stockists',
  stop: 'Online Store',
  rules: [
    { role: 'skip', text: '^(business hours|closed)' },
    { role: 'phone', text: '^tel' },
    { role: 'country', tag: 'p', linked: false, text: '^(U\\.S\\.A\\.|U\\.K\\.)$' },
    { role: 'store', tag: 'h2 p', linked: true },
    { role: 'address', tag: 'p', linked: false },
  ],
  countries: { 'U.K.': 'GB' },
};

describe('pageBlocks', () => {
  it('gives each element its own block with its tag, classes and link, leaving out menus, footers and scripts', () => {
    const blocks = pageBlocks(KAPITAL);
    const texts = blocks.map((b) => b.text);
    expect(texts).not.toContain('COLLECTION');
    expect(texts).not.toContain('HOME');
    expect(texts.join(' ')).not.toContain('FAKE');
    expect(blocks.find((b) => b.text === 'HOKKAIDO')).toMatchObject({ tag: 'div', linked: false });
    expect(blocks.find((b) => b.text === 'HOKKAIDO')!.cls).toContain('area_name');
    expect(blocks.find((b) => b.text === 'SAPPORO')).toMatchObject({ tag: 'h2', linked: true, href: 'https://www.kapital.jp/shop/detail/1' });
    expect(blocks.find((b) => b.text.startsWith('〒060'))).toMatchObject({ tag: 'p', linked: true, text: '〒060-0062 北海道札幌市中央区南二条西1-7-2 壱丁目ビル' });
  });

  it('splits lines at <br>, decodes entities and keeps spans apart', () => {
    const texts = pageBlocks(FULL_COUNT).map((b) => b.text);
    expect(texts).toContain('Stores & Stockists');
    expect(texts).toContain('78 Great Titchfield St');
    expect(texts).toContain('London W1W 7QT');
    expect(texts).toContain('Business Hours AM11:00～PM6:00');
    expect(pageBlocks('<p>Cl<b>u</b>tch</p>')[0].text).toBe('Clutch');
  });

  it('lists blocks for the model, one per line, up to a length', () => {
    const { listing, shown } = describeBlocks(pageBlocks(KAPITAL), 10_000);
    expect(listing).toContain('h2 [link]: SAPPORO');
    expect(listing).toMatch(/div\.area_name\.shop_area: HOKKAIDO/);
    expect(describeBlocks(pageBlocks(KAPITAL), 60).shown).toBeLessThan(shown);
  });
});

describe('runRecipe', () => {
  it('reads every shop on a Kapital-style page, with its prefecture, and stops before the web shop', () => {
    const stores = runRecipe(KAPITAL_RECIPE, pageBlocks(KAPITAL), 'https://www.kapital.jp/shop/search.html');
    expect(stores.map((s) => s.name)).toEqual(['SAPPORO', 'TOKYO NAKED STORE', 'Legs Craftsman Store', 'SOHO']);
    // Links to the brand's own detail pages aren't the shop's website
    expect(stores[0]).toEqual({ name: 'SAPPORO', region: 'HOKKAIDO', address: '〒060-0062 北海道札幌市中央区南二条西1-7-2 壱丁目ビル' });
    const placed = stores.map((s) => recipeStoreToScraped(s, KAPITAL_RECIPE.country));
    expect(placed[0]).toMatchObject({ name: 'SAPPORO', city: 'Sapporo', state_region: '01', country: 'JP', postal_code: '060-0062' });
    expect(placed[3]).toMatchObject({ city: 'Kurashiki', state_region: '33' });
  });

  it('reads a Full Count-style page: own shops, country lines, linked names, phones, websites', () => {
    const stores = runRecipe(FULL_COUNT_RECIPE, pageBlocks(FULL_COUNT), 'https://fullcount.co/pages/stores-stockists');
    expect(stores.map((s) => s.name)).toEqual([
      'Flagship Store 111 (Osaka Store)', 'Tokyo Store', 'BLUE IN GREEN', 'Standard & Strange OAKLAND', 'Berkeley Supply', 'Clutch Cafe',
    ]);
    expect(stores[0]).toEqual({
      name: 'Flagship Store 111 (Osaka Store)', country: undefined, region: undefined,
      address: '1-1-1 Kyutaromachi, Chuo-ku, Osaka, Osaka 541-0056, Japan', phone: '06-4705-1108',
    });
    expect(stores[2]).toMatchObject({ country: 'US', address: '8 GREENE STREET NY, USA 10013', phone: '212-680-0555', website_url: 'http://blueingreensoho.com/' });
    expect(stores[5]).toMatchObject({ country: 'GB', address: '78 Great Titchfield St, London W1W 7QT' });

    const placed = stores.map((s) => recipeStoreToScraped(s));
    expect(placed[0]).toMatchObject({ country: 'JP' });
    expect(placed[0].city).toBeUndefined();
    expect(placed[3]).toMatchObject({ country: 'US', city: 'Oakland', state_region: 'CA' });
    // "CO" there is Colorado, not Colombia
    expect(placed[4]).toMatchObject({ country: 'US', city: 'Denver', state_region: 'CO' });
    expect(placed[2].city).toBeUndefined();
  });

  it('reads from the start without a start, and keeps addresses to a few lines', () => {
    const html = `<h3>Shop A</h3>${'<p>line</p>'.repeat(8)}<h3>Shop B</h3><p>x</p>`;
    const stores = runRecipe({ rules: [{ role: 'store', tag: 'h3' }, { role: 'address', tag: 'p' }] }, pageBlocks(html));
    expect(stores).toHaveLength(2);
    expect(stores[0].address!.split(', ')).toHaveLength(4);
    expect(runRecipe({ start: 'nowhere', rules: [{ role: 'store', tag: 'h3' }] }, pageBlocks(html))).toEqual([]);
  });

  it('skips names that are paragraphs rather than names', () => {
    const html = `<h3>${'word '.repeat(40)}</h3><h3>Real Shop</h3>`;
    expect(runRecipe({ rules: [{ role: 'store', tag: 'h3' }] }, pageBlocks(html)).map((s) => s.name)).toEqual(['Real Shop']);
  });
});

describe('parseRecipe', () => {
  it('reads the model\'s JSON, fenced or not, and normalizes countries', () => {
    const recipe = parseRecipe('```json\n{"start":"Shop List","rules":[{"role":"store","tag":"H2","linked":true}],"countries":{"U.S.A.":"United States","Nowhere":"Atlantis"},"country":"japan"}\n```');
    expect(recipe).toEqual({ start: 'Shop List', rules: [{ role: 'store', tag: 'h2', linked: true }], countries: { 'u.s.a.': 'US' }, country: 'JP' });
  });

  it('turns down recipes that can\'t work', () => {
    expect(parseRecipe('no json here')).toMatch(/not JSON/);
    expect(parseRecipe({ rules: [] })).toMatch(/0 rules/);
    expect(parseRecipe({ rules: [{ role: 'address' }] })).toBe('no store rule');
    expect(parseRecipe({ rules: [{ role: 'shop' }] })).toMatch(/unknown role/);
    expect(parseRecipe({ rules: [{ role: 'store', text: '([' }] })).toMatch(/bad pattern/);
    expect(parseRecipe({ rules: [{ role: 'store', text: 'a'.repeat(201) }] })).toBe('pattern too long');
  });
});

describe('judgeRecipe and recipeDrift', () => {
  const model = [
    { name: 'Standard & Strange', city: 'Oakland' }, { name: 'Blue in Green', city: 'New York' },
    { name: 'Berkeley Supply', city: 'Denver' }, { name: 'Clutch Cafe', city: 'London' },
  ];

  it('passes a recipe that finds the shops the model found, a city on the end of a name included', () => {
    const found = ['Standard & Strange OAKLAND', 'BLUE IN GREEN', 'Berkeley Supply', 'Clutch Cafe'].map((name) => ({ name }));
    const verdict = judgeRecipe(found, model);
    expect(verdict.pass).toBe(true);
    expect(verdict.summary).toContain('100% of the model');
  });

  it('lets the brand\'s listed shops settle where the model misread the page', () => {
    // Kapital, Dec 13: the recipe read the page right, the model took a heading and the web shop
    // for shops and cut two names short, so the two agreed on only two thirds
    const page = ['TOKYO NAKED STORE', 'Duffle with KAPITAL', 'SOHO Roppongi', 'SHIROKANEDAI KOB WEB HOUSE',
      'BAZAAR KAPITAL GOLD GATE STORE', 'OSAKA ABCD STORE', 'NAGOYA'].map((name) => ({ name }));
    const misread = [
      { name: 'SHOP LIST', city: 'Sapporo' }, { name: 'TOKYO NAKED STORE', city: 'Shibuya' },
      { name: 'Duffle with KAPITAL', city: 'Shibuya' }, { name: 'Soho Roppongi', city: 'Minato' },
      { name: 'WEB HOUSE', city: 'Minato' }, { name: 'GOLD GATE STORE', city: 'Kita' },
      { name: 'OSAKA ABCD STORE', city: 'Osaka' }, { name: 'WEB SHOP KAPITAL' },
    ];
    const known = [
      { name: 'TOKYO NAKED STORE', city: 'Shibuya' }, { name: 'Duffle with KAPITAL', city: 'Shibuya' },
      { name: 'SOHO Roppongi', city: 'Roppongi' }, { name: 'SHIROKANEDAI KOB WEB HOUSE', city: 'Shirokanedai' },
      { name: 'BAZAAR KAPITAL GOLD GATE STORE', city: 'Osaka' }, { name: 'OSAKA ABCD STORE', city: 'Osaka' },
    ];
    expect(judgeRecipe(page, misread).pass).toBe(false);
    const verdict = judgeRecipe(page, misread, known);
    expect(verdict.pass).toBe(true);
    expect(verdict.summary).toContain("counting the brand's 6 listed shops");
    // A shop the brand lists that the recipe misses still counts against it, and so does junk
    expect(judgeRecipe(page.slice(1), [...misread, { name: 'NAGOYA', city: 'Nagoya' }], known).pass).toBe(false);
    expect(judgeRecipe([...page, { name: 'Newsletter' }, { name: 'Privacy Policy' }], misread, known).pass).toBe(false);
    // A recipe that reads only the part of the page the brand already lists misses the new shops
    const newShops = Array.from({ length: 20 }, (_, i) => ({ name: `New Shop ${i + 1}`, city: 'Nagoya' }));
    expect(judgeRecipe(page.slice(0, 6), [...known, ...newShops], known).pass).toBe(false);
    // Too few known shops to settle anything: the model's reading alone decides
    expect(judgeRecipe(page, misread, known.slice(0, 2)).pass).toBe(false);
  });

  it('fails a recipe that misses shops, catches other text, or finds too few', () => {
    expect(judgeRecipe([{ name: 'Clutch Cafe' }, { name: 'Berkeley Supply' }, { name: 'Blue in Green' }], model).pass).toBe(false);
    expect(judgeRecipe([...model, { name: 'Newsletter' }, { name: 'About us' }], model).pass).toBe(false);
    expect(judgeRecipe([{ name: 'Clutch Cafe' }], model).pass).toBe(false);
    expect(judgeRecipe(model, model.slice(0, 2)).summary).toMatch(/only 2/);
  });

  it('notices a page that suddenly lists far fewer or far more shops', () => {
    expect(recipeDrift(250, 254)).toBeNull();
    expect(recipeDrift(250, null)).toBeNull();
    expect(recipeDrift(2, 254)).toMatch(/found 2/);
    expect(recipeDrift(120, 254)).toMatch(/254 last time/);
    expect(recipeDrift(500, 254)).toMatch(/254 last time/);
  });
});

// ─── scrapes with recipes ────────────────────────────────────

const STOCKISTS = `<html><body><h2>Stockists</h2>
<p>U.S.A.</p>
<p><a href="https://standardandstrange.com/">Standard &amp; Strange OAKLAND</a></p><p>484C 49th St, Oakland, CA 94609</p>
<p><a href="http://blueingreensoho.com/">BLUE IN GREEN</a></p><p>8 GREENE STREET NY, USA 10013</p>
<p><a href="https://berkeleysupply.com">Berkeley Supply</a></p><p>4317 Tennyson Street, Denver, CO 80212</p>
<p>U.K.</p>
<p><a href="https://www.clutchcafe.com/">Clutch Cafe</a></p><p>78 Great Titchfield St, London W1W 7QT</p>
</body></html>`;

const STOCKISTS_RECIPE = {
  start: 'Stockists',
  rules: [
    { role: 'country', tag: 'p', linked: false, text: '^U\\.(S\\.A|K)\\.$' },
    { role: 'store', tag: 'p', linked: true },
    { role: 'address', tag: 'p', linked: false },
  ],
  countries: { 'U.K.': 'GB' },
};

const MODEL_READ = [
  { name: 'Standard & Strange', city: 'Oakland', state_region: 'CA', country: 'US' },
  { name: 'Blue in Green', city: 'New York', state_region: 'NY', country: 'US' },
  { name: 'Berkeley Supply', city: 'Denver', state_region: 'CO', country: 'US' },
  { name: 'Clutch Cafe', city: 'London', country: 'GB' },
];

async function recipeBrand(extra = '') {
  const db = makeD1(MIGRATIONS);
  const env = { DB: db, ANTHROPIC_API_KEY: 'test-key', ADMIN_SECRET: 'test', ENVIRONMENT: 'test' } as any;
  await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags, use_recipe${extra ? ', ' + extra.split('=')[0] : ''})
    VALUES (1, 'Full Count', 'full-count', 'html_static', 'https://fullcount.example/stockists', '[]', 1${extra ? ', ' + extra.split('=').slice(1).join('=') : ''})`).run();
  return { db, env };
}

// The page, then the model's answers by what its prompt asks for
function stubSite(page: () => string, answers: { read?: unknown; recipe?: unknown; place?: (prompt: string) => unknown }) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit): Promise<any> => {
    if (!String(url).includes('anthropic')) return { ok: true, status: 200, text: async () => page() };
    const prompt: string = JSON.parse(String(init?.body)).messages[0].content;
    const kind = prompt.includes('writing a recipe') ? 'recipe' : prompt.includes('Each line below is a shop') ? 'place' : 'read';
    calls.push(kind);
    const answer = kind === 'recipe' ? answers.recipe : kind === 'place' ? answers.place?.(prompt) : answers.read;
    return { ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text: typeof answer === 'string' ? answer : JSON.stringify(answer ?? []) }] }) };
  }));
  return calls;
}

describe('scrapeBrand with a recipe', () => {
  it('writes a recipe on the first scrape, then reads the page without the model', async () => {
    const { db, env } = await recipeBrand();
    const calls = stubSite(() => STOCKISTS, { read: MODEL_READ, recipe: STOCKISTS_RECIPE });

    const first = await scrapeBrand((await getScrapeBrand(env, 1))!, env);
    expect(first.status).toBe('success');
    expect(first.message).toContain('wrote a recipe');
    expect(calls).toEqual(['read', 'recipe']);
    const brand = await db.prepare(`SELECT scrape_recipe_status, scrape_recipe_stores, scrape_recipe_note, scrape_recipe FROM brands WHERE id = 1`).first<any>();
    expect(brand).toMatchObject({ scrape_recipe_status: 'ok', scrape_recipe_stores: 4 });
    expect(brand.scrape_recipe_note).toMatch(/^Passed its check/);
    expect(JSON.parse(brand.scrape_recipe).rules).toHaveLength(3);

    const stores = await db.prepare(`SELECT name, city, state_region, country, website_url FROM stores ORDER BY name`).all<any>();
    expect(stores.results).toEqual([
      { name: 'BLUE IN GREEN', city: 'New York', state_region: 'NY', country: 'US', website_url: 'http://blueingreensoho.com/' },
      { name: 'Berkeley Supply', city: 'Denver', state_region: 'CO', country: 'US', website_url: 'https://berkeleysupply.com/' },
      { name: 'Clutch Cafe', city: 'London', state_region: null, country: 'GB', website_url: 'https://www.clutchcafe.com/' },
      { name: 'Standard & Strange OAKLAND', city: 'Oakland', state_region: 'CA', country: 'US', website_url: 'https://standardandstrange.com/' },
    ]);

    // Next week: no model calls, and the same four shops
    calls.length = 0;
    const second = await scrapeBrand((await getScrapeBrand(env, 1))!, env);
    expect(second.message).toContain('read with its recipe');
    expect(calls).toEqual([]);
    expect(second.stores_added).toBe(0);
    expect((await db.prepare(`SELECT COUNT(*) AS n FROM stores`).first<{ n: number }>())!.n).toBe(4);
  });

  it('asks the model only where a new shop is, and takes known shops\' cities from their rows', async () => {
    const { db, env } = await recipeBrand(`scrape_recipe_status='ok'`);
    await db.prepare(`UPDATE brands SET scrape_recipe = ?, scrape_recipe_stores = 4 WHERE id = 1`).bind(JSON.stringify(STOCKISTS_RECIPE)).run();
    // Blue in Green is known (as the model named it); the others are new
    await db.prepare(`INSERT INTO stores (id, name, slug, city, state_region, country, match_key, city_key)
      VALUES (7, 'Blue in Green', 'blue-in-green-new-york', 'New York', 'NY', 'US', 'blueingreen', 'newyork')`).run();
    await db.prepare(`INSERT INTO brand_stores (brand_id, store_id, confirmed, source) VALUES (1, 7, 1, 'scraped')`).run();
    let asked = '';
    const calls = stubSite(() => STOCKISTS, { place: (prompt) => { asked = prompt; return [{ i: 1, city: 'London', country: 'GB' }]; } });

    const result = await scrapeBrand((await getScrapeBrand(env, 1))!, env);
    expect(calls).toEqual(['place']);
    expect(asked).toContain('1. Clutch Cafe | 78 Great Titchfield St, London W1W 7QT');
    expect(asked).not.toContain('BLUE IN GREEN');
    expect(result.message).toContain('asked where 1 new shops are');
    expect(result.stores_found).toBe(4);
    // BLUE IN GREEN went to the known row
    const links = await db.prepare(`SELECT store_id FROM brand_stores WHERE brand_id = 1`).all<{ store_id: number }>();
    expect(links.results).toHaveLength(4);
    expect((await db.prepare(`SELECT COUNT(*) AS n FROM stores`).first<{ n: number }>())!.n).toBe(4);
  });

  it('falls back to the model and writes a new recipe when the page stops fitting the old one', async () => {
    const { db, env } = await recipeBrand(`scrape_recipe_status='ok'`);
    const stale = { rules: [{ role: 'store', class: 'old-layout' }] };
    await db.prepare(`UPDATE brands SET scrape_recipe = ?, scrape_recipe_stores = 4 WHERE id = 1`).bind(JSON.stringify(stale)).run();
    const calls = stubSite(() => STOCKISTS, { read: MODEL_READ, recipe: STOCKISTS_RECIPE });

    const result = await scrapeBrand((await getScrapeBrand(env, 1))!, env);
    expect(calls).toEqual(['read', 'recipe']);
    expect(result.message).toContain('wrote a recipe');
    const brand = await db.prepare(`SELECT scrape_recipe_status, scrape_recipe FROM brands WHERE id = 1`).first<any>();
    expect(brand.scrape_recipe_status).toBe('ok');
    expect(brand.scrape_recipe).toContain('Stockists');
  });

  it('keeps the model\'s reading when a recipe fails its check, and doesn\'t try again for a while', async () => {
    const { db, env } = await recipeBrand();
    const calls = stubSite(() => STOCKISTS, { read: MODEL_READ, recipe: { rules: [{ role: 'store', tag: 'p', linked: false }] } });

    const result = await scrapeBrand((await getScrapeBrand(env, 1))!, env);
    expect(result.message).toContain('the new recipe failed its check');
    expect(result.stores_found).toBe(4);
    const brand = await db.prepare(`SELECT scrape_recipe_status, scrape_recipe_note FROM brands WHERE id = 1`).first<any>();
    expect(brand.scrape_recipe_status).toBe('failed');
    expect(brand.scrape_recipe_note).toMatch(/^Failed its check/);
    expect((await db.prepare(`SELECT name FROM stores WHERE name = 'Standard & Strange'`).first())).not.toBeNull();

    calls.length = 0;
    const again = await scrapeBrand((await getScrapeBrand(env, 1))!, env);
    expect(calls).toEqual(['read']);
    expect(again.message).toContain('recipe failed its check earlier');

    // After RECIPE_RETRY_DAYS it tries again
    await db.prepare(`UPDATE brands SET scrape_recipe_at = datetime('now', ?) WHERE id = 1`).bind(`-${RECIPE_RETRY_DAYS + 1} days`).run();
    calls.length = 0;
    await scrapeBrand((await getScrapeBrand(env, 1))!, env);
    expect(calls).toEqual(['read', 'recipe']);
  });

  it('gives shops the recipe\'s default country, so a US page with no country heading needs no model', async () => {
    const { db, env } = await recipeBrand(`scrape_recipe_status='ok'`);
    const usRecipe = { rules: [{ role: 'store', tag: 'h3' }, { role: 'address', tag: 'p' }], country: 'USA' };
    await db.prepare(`UPDATE brands SET scrape_recipe = ?, scrape_recipe_stores = 3 WHERE id = 1`).bind(JSON.stringify(usRecipe)).run();
    const page = `<main><h3>Standard &amp; Strange</h3><p>5843 College Ave, Oakland, CA 94618</p>
      <h3>Blue in Green</h3><p>8 Greene St, New York, NY 10013</p>
      <h3>Berkeley Supply</h3><p>2300 E 6th Ave, Denver, CO 80206</p></main>`;
    const calls = stubSite(() => page, {});

    const result = await scrapeBrand((await getScrapeBrand(env, 1))!, env);
    expect(calls).toEqual([]);
    expect(result.stores_found).toBe(3);
    const oakland = await db.prepare(`SELECT city, state_region, country FROM stores WHERE name = 'Standard & Strange'`).first<any>();
    expect(oakland).toMatchObject({ city: 'Oakland', state_region: 'CA', country: 'US' });
  });

  it('notes an unusable recipe without failing the scrape', async () => {
    const { db, env } = await recipeBrand();
    stubSite(() => STOCKISTS, { read: MODEL_READ, recipe: 'Sorry, I cannot help with that.' });
    const result = await scrapeBrand((await getScrapeBrand(env, 1))!, env);
    expect(result.status).toBe('success');
    expect(result.message).toContain('unusable');
    expect((await db.prepare(`SELECT scrape_recipe_note FROM brands WHERE id = 1`).first<any>()).scrape_recipe_note).toMatch(/^Unusable recipe: not JSON/);

    // No recipe was kept, but it still waits before asking for another
    const calls = stubSite(() => STOCKISTS, { read: MODEL_READ, recipe: 'Sorry, I cannot help with that.' });
    await scrapeBrand((await getScrapeBrand(env, 1))!, env);
    expect(calls).toEqual(['read']);
  });

  it('notes a recipe call that errors, and still saves the model\'s reading', async () => {
    const { db, env } = await recipeBrand();
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit): Promise<any> => {
      if (!String(url).includes('anthropic')) return { ok: true, status: 200, text: async () => STOCKISTS };
      const prompt: string = JSON.parse(String(init?.body)).messages[0].content;
      if (prompt.includes('writing a recipe')) return { ok: false, status: 400, text: async () => 'bad request', json: async () => ({ error: { message: 'bad request' } }) };
      return { ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text: JSON.stringify(MODEL_READ) }] }) };
    }));
    const result = await scrapeBrand((await getScrapeBrand(env, 1))!, env);
    expect(result.status).toBe('success');
    expect(result.message).toContain('writing a recipe failed');
    expect(result.stores_found).toBe(4);
    expect((await db.prepare(`SELECT scrape_recipe_status FROM brands WHERE id = 1`).first<any>()).scrape_recipe_status).toBe('failed');
  });
});

import { describe, it, expect, vi, afterEach } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { parseAreaTables, dropReading, japaneseCity } from '../../worker/area-tables';
import { scrapeBrand } from '../../worker/scraper';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(__dirname, '../../migrations');

afterEach(() => {
  vi.unstubAllGlobals();
});

// The markup of https://www.toyo-enterprise.co.jp/shoplist/, cut down
const PAGE = `<html><body>
<div class="add_index_wrap"><table><tbody>
<tr><td class="add_index_title"><a href="#hokkaido_tohoku">北海道/東北エリア</a></td><td><a href="#hokkaido">北海道</a></td></tr>
</tbody></table></div>
<div class="add_area_wrap">
<div class="add_area">北海道/東北エリア</div>
<table border="0"><tbody>
<tr class="add_area_title">
<td>北海道</td>
<td></td>
</tr>
<tr>
<td>粋屋</td>
<td>〒004-0873　北海道札幌市清田区平岡3条5丁目3-1 イオンモール平岡店 2F<br />
TEL：011-376-0309</td>
</tr>
<tr>
<td>LAND USA（ランドユーエスエー） 室蘭店</td>
<td>〒050-0074　北海道室蘭市中島町1丁目23-18<br />
TEL：0143-46-2343</td>
</tr>
<tr class="add_area_title">
<td><a id="miyagi" name="miyagi"></a>宮城県</td>
<td></td>
</tr>
<tr>
<td>Samurai Craft（サムライクラフト） 本店</td>
<td>〒981-3621　宮城県大和町吉岡南2丁目1-1<br />
TEL：022-345-0000</td>
</tr>
<tr class="add_area_title">
<td><a id="okinawa" name="okinawa"></a>沖縄県</td>
<td></td>
</tr>
<tr>
<td>STEP1（ステップワン）</td>
<td>〒906-0012　沖縄県平良市西里1001-1 2F<br />
TEL：0980-73-7199</td>
</tr>
</tbody></table>
</div>
<div class="add_area_wrap">
<div class="add_area">Overseas</div>
<table border="0"><tbody>
<tr class="add_area_title">
<td colspan="2"><a id="northamerica" name="northamerica"></a>NORTH AMERICA</td>
</tr>
<tr>
<td>SELF EDGE NY</td>
<td>157 Orchard st. @ Rivington st. (Lower East Side)<br />
New York, NY 10002 USA<br />
PHONE:+1 212 388 0079</td>
</tr>
<tr>
<td>HEAVY MARKET</td>
<td>3054 Bolling Way Buckhead Village Atlanta GA 30305</td>
</tr>
</tbody></table>
<table border="0"><tbody>
<tr class="add_area_title">
<td><a id="europe" name="europe"></a>EUROPE</td>
<td></td>
</tr>
<tr>
<td>CLUTCH CAFE</td>
<td>78-80 Great Portland street Fizrovia London W1W 7NT UK<br />
PHONE:+44 20 7580 6444</td>
</tr>
<tr>
<td>RIVET &amp; HIDE LONDON</td>
<td>11-12 Old Burlington Street, London. W1S 3AG UK<br />
PHONE:+44 207 6369071</td>
</tr>
</tbody></table>
</div>
</body></html>`;

describe('parseAreaTables', () => {
  it('returns null for pages without the tables', () => {
    expect(parseAreaTables('<html><body><table><tr><td>Shop</td><td>Paris</td></tr></table></body></html>')).toBeNull();
  });

  it('reads Japanese shops whole: name without its reading, city in English, prefecture code, postal code, phone', () => {
    expect(parseAreaTables(PAGE)!.stores).toEqual([
      {
        name: '粋屋', address: '北海道札幌市清田区平岡3条5丁目3-1 イオンモール平岡店 2F', city: 'Sapporo',
        state_region: '01', country: 'JP', postal_code: '004-0873', phone: '011-376-0309',
      },
      {
        name: 'LAND USA 室蘭店', address: '北海道室蘭市中島町1丁目23-18', city: 'Muroran',
        state_region: '01', country: 'JP', postal_code: '050-0074', phone: '0143-46-2343',
      },
      {
        name: 'Samurai Craft 本店', address: '宮城県大和町吉岡南2丁目1-1', city: 'Taiwa',
        state_region: '04', country: 'JP', postal_code: '981-3621', phone: '022-345-0000',
      },
      {
        name: 'STEP1', address: '沖縄県平良市西里1001-1 2F', city: '平良市',
        state_region: '47', country: 'JP', postal_code: '906-0012', phone: '0980-73-7199',
      },
    ]);
  });

  it('leaves shops outside Japan to be placed, with the name, address and phone as printed', () => {
    expect(parseAreaTables(PAGE)!.unplaced).toEqual([
      { name: 'SELF EDGE NY', address: '157 Orchard st. @ Rivington st. (Lower East Side) New York, NY 10002 USA', phone: '+1 212 388 0079' },
      { name: 'HEAVY MARKET', address: '3054 Bolling Way Buckhead Village Atlanta GA 30305', phone: undefined },
      { name: 'CLUTCH CAFE', address: '78-80 Great Portland street Fizrovia London W1W 7NT UK', phone: '+44 20 7580 6444' },
      { name: 'RIVET & HIDE LONDON', address: '11-12 Old Burlington Street, London. W1S 3AG UK', phone: '+44 207 6369071' },
    ]);
  });
});

describe('dropReading', () => {
  it('drops a kana reading in brackets, wherever it sits', () => {
    expect(dropReading('G･M geronimo（ジー･エム ジェロニモ）')).toBe('G･M geronimo');
    expect(dropReading('SORA（ソラ） 札幌ステラプレイス店')).toBe('SORA 札幌ステラプレイス店');
    expect(dropReading('JOB314（ジョブ314）')).toBe('JOB314');
  });

  it('keeps brackets that are part of the name', () => {
    expect(dropReading('Shop (Annex)')).toBe('Shop (Annex)');
    expect(dropReading('ビームス（本店）')).toBe('ビームス（本店）');
    expect(dropReading('（ソラ）')).toBe('（ソラ）');
  });
});

describe('japaneseCity', () => {
  it('gives a designated city for its wards, and Tokyo for the special wards', () => {
    expect(japaneseCity('01', '札幌市中央区南3条東1丁目1')).toBe('Sapporo');
    expect(japaneseCity('13', '世田谷区北沢2-9-3')).toBe('Tokyo');
    expect(japaneseCity('13', '町田市原町田4-1')).toBe('Machida');
  });

  it('takes the longest municipality that fits and the town of a county', () => {
    expect(japaneseCity('29', '大和郡山市南郡山町1')).toBe('Yamatokoriyama');
    expect(japaneseCity('04', '黒川郡大和町吉岡')).toBe('Taiwa');
    expect(japaneseCity('04', '大和町吉岡')).toBe('Taiwa');
  });

  it('keeps the Japanese name of a municipality it does not know, or nothing', () => {
    expect(japaneseCity('47', '平良市西里1001-1')).toBe('平良市');
    expect(japaneseCity('44', '上宗方世利越638-1')).toBeUndefined();
  });
});

// ─── scrapeBrand on such a page ──────────────────────────────

describe('scrapeBrand — add_area tables', () => {
  const brand = { id: 1, name: 'Sugar Cane', slug: 'sugar-cane', store_locator_url: 'https://toyo.example.com/shoplist/', scrape_strategy: 'html_static' as const };

  function freshEnv() {
    const db = makeD1(MIGRATIONS);
    return { db, env: { DB: db, ANTHROPIC_API_KEY: 'test-key', ADMIN_SECRET: 'test', ENVIRONMENT: 'test' } as any };
  }

  // The page, then the model's answer to where the overseas shops are
  function stubFetch(placed: unknown) {
    const answer = placed instanceof Error
      ? { ok: false, status: 500, headers: new Headers(), text: async () => placed.message, json: async () => ({ error: { message: placed.message } }) }
      : { ok: true, status: 200, headers: new Headers(), json: async () => ({ content: [{ type: 'text', text: JSON.stringify(placed) }] }) };
    const page = { ok: true, status: 200, headers: new Headers(), text: async () => PAGE };
    const fetch = vi.fn(async (url: unknown, _init?: { body?: string }): Promise<unknown> =>
      (new URL(String(url)).hostname === 'toyo.example.com' ? page : answer));
    vi.stubGlobal('fetch', fetch);
    return fetch;
  }

  const PLACED = [
    { i: 1, city: 'New York', state_region: 'NY', country: 'US' },
    { i: 2, city: 'Atlanta', state_region: 'GA', country: 'US' },
    { i: 3, city: 'London', country: 'GB' },
    { i: 4, city: 'London', country: 'GB' },
  ];

  async function setup() {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags) VALUES (1, 'Sugar Cane', 'sugar-cane', 'html_static', ?, '[]')`).bind(brand.store_locator_url).run();
    return { db, env };
  }

  it('saves every shop once, asking the model only where the overseas ones are', async () => {
    const { db, env } = await setup();
    const fetch = stubFetch(PLACED);
    const result = await scrapeBrand(brand, env);
    expect(result).toMatchObject({ status: 'success', stores_found: 8, stores_added: 8 });
    expect(fetch).toHaveBeenCalledTimes(2);
    const prompt = JSON.parse(fetch.mock.calls[1][1]!.body!).messages[0].content as string;
    expect(prompt).toContain('3. CLUTCH CAFE | 78-80 Great Portland street Fizrovia London W1W 7NT UK');
    expect(prompt).not.toContain('粋屋');

    const rows = await db.prepare(`SELECT name, city, state_region, country, phone FROM stores ORDER BY id`).all();
    expect(rows.results).toEqual([
      { name: '粋屋', city: 'Sapporo', state_region: '01', country: 'JP', phone: '011-376-0309' },
      { name: 'LAND USA 室蘭店', city: 'Muroran', state_region: '01', country: 'JP', phone: '0143-46-2343' },
      { name: 'Samurai Craft 本店', city: 'Taiwa', state_region: '04', country: 'JP', phone: '022-345-0000' },
      { name: 'STEP1', city: '平良市', state_region: '47', country: 'JP', phone: '0980-73-7199' },
      { name: 'SELF EDGE NY', city: 'New York', state_region: 'NY', country: 'US', phone: '+1 212 388 0079' },
      { name: 'HEAVY MARKET', city: 'Atlanta', state_region: 'GA', country: 'US', phone: null },
      { name: 'CLUTCH CAFE', city: 'London', state_region: null, country: 'GB', phone: '+44 20 7580 6444' },
      { name: 'RIVET & HIDE LONDON', city: 'London', state_region: null, country: 'GB', phone: '+44 207 6369071' },
    ]);
  });

  it('adds nothing on the next scrape, even when the model calls a city something else', async () => {
    const { db, env } = await setup();
    stubFetch(PLACED);
    await scrapeBrand(brand, env);

    stubFetch(PLACED.map((p) => (p.i === 3 ? { ...p, city: 'Fitzrovia' } : p)));
    const again = await scrapeBrand(brand, env);
    expect(again).toMatchObject({ status: 'success', stores_found: 8, stores_added: 0 });
    expect((await db.prepare(`SELECT COUNT(*) AS n FROM stores`).first<{ n: number }>())?.n).toBe(8);
  });

  it('leaves out a shop the model gives no country for, and logs it', async () => {
    const { db, env } = await setup();
    stubFetch([PLACED[0], { i: 2, city: 'Atlanta' }, PLACED[2], PLACED[3], { i: 9, city: 'Paris', country: 'FR' }]);
    const result = await scrapeBrand(brand, env);
    expect(result.status).toBe('error');
    expect(result.message).toContain('Could not place 1 of 4 stores outside Japan');
    expect(result.stores_added).toBe(7);
    expect((await db.prepare(`SELECT COUNT(*) AS n FROM stores WHERE country = 'US'`).first<{ n: number }>())?.n).toBe(1);
  });

  it('still saves the Japanese shops when the model call fails', async () => {
    const { db, env } = await setup();
    stubFetch(new Error('boom'));
    const result = await scrapeBrand(brand, env);
    expect(result.status).toBe('error');
    expect(result.message).toContain('Could not place 4 of 4 stores outside Japan');
    expect((await db.prepare(`SELECT COUNT(*) AS n FROM stores`).first<{ n: number }>())?.n).toBe(4);
  });
});

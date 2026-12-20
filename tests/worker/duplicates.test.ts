import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { makeContext, routeArgs } from '../mocks/context';
import { ACCESS_ENV, signAccessJwt, stubAccessCerts } from '../mocks/access';
import {
  applyAutoPlan, fixBrandText, fixStoreText, loadDuplicatePlan, pairKey, planBrands, planStores,
  pickStoreSurvivor, type BrandRow, type StoreRow,
} from '../../worker/duplicates';
import { mergeBrandInto, mergeStoreInto } from '../../worker/merge';
import { upsertStores } from '../../worker/scraper';
import { scrapeStoreBrands } from '../../worker/store-brands';
import { backfillMatchKeys } from '../../worker/maintenance';
import { learnLineWords } from '../../worker/line-words';

vi.mock('~/components/StoreMap', () => ({ default: () => null }));

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(__dirname, '../../migrations');

function freshEnv() {
  const db = makeD1(MIGRATIONS);
  return { db, env: { DB: db, ANTHROPIC_API_KEY: 'test-key', ENVIRONMENT: 'test' } as any };
}

afterEach(() => vi.unstubAllGlobals());

let nextId = 1;
const store = (o: Partial<StoreRow> & { name: string }): StoreRow => ({
  id: nextId++, city: null, state_region: null, address: null, country: 'US', match_key: null, city_key: null,
  lat: null, lng: null, geocode_status: null, website_url: null, links: 1, ...o,
});
const brand = (o: Partial<BrandRow> & { name: string }): BrandRow => ({
  id: nextId++, review_status: 'pending', match_key: null, website_url: null, links: 1, ...o,
});

// ─── planning ─────────────────────────────────────────────────

describe('planStores', () => {
  it('merges same name and city, keeping the exactly geocoded row', () => {
    const a = store({ name: 'Denimheads', city: 'Praha', country: 'CZ', match_key: 'denimheads', city_key: 'prague' });
    const b = store({ name: 'Denim Heads', city: 'Prague 1', country: 'CZ', match_key: 'denimheads', city_key: 'prague', lat: 50, lng: 14, geocode_status: 'exact' });
    const { auto, review } = planStores([a, b], new Set());
    expect(auto).toHaveLength(1);
    expect(auto[0]).toMatchObject({ tier: 'S1', survivor: { id: b.id }, loser: { id: a.id } });
    expect(review).toEqual([]);
  });

  it('merges a city-less row into the only branch, and leaves a chain\'s branches alone', () => {
    const dee = store({ name: 'Dee Cee Style', city: 'Zurich', country: 'CH', match_key: 'deeceestyle', city_key: 'zurich', links: 3 });
    const deeNoCity = store({ name: 'DEE CEE STYLE', country: 'CH', match_key: 'deeceestyle' });
    const rei1 = store({ name: 'REI', city: 'Denver', match_key: 'rei', city_key: 'denver' });
    const rei2 = store({ name: 'REI', city: 'Boulder', match_key: 'rei', city_key: 'boulder' });
    const { auto, review } = planStores([dee, deeNoCity, rei1, rei2], new Set());
    expect(auto).toEqual([expect.objectContaining({ tier: 'S3', survivor: expect.objectContaining({ id: dee.id }), loser: expect.objectContaining({ id: deeNoCity.id }) })]);
    expect(review).toEqual([]);
  });

  it('sends rows in different regions to review instead of merging them', () => {
    // Same city name in two states, and a city-less row in another prefecture
    const pdxOr = store({ name: 'Grain', city: 'Portland', state_region: 'OR', match_key: 'grain', city_key: 'portland' });
    const pdxMe = store({ name: 'Grain', city: 'Portland', state_region: 'ME', match_key: 'grain', city_key: 'portland' });
    const bird = store({ name: 'BIRD Ikebukuro Store', city: 'Ikebukuro', state_region: '13', country: 'JP', match_key: 'bird', city_key: 'ikebukuro' });
    const bird14 = store({ name: 'BIRD', state_region: '14', country: 'JP', match_key: 'bird' });
    // Messy regions ("Munich", kanji) aren't compared
    const st = store({ name: 'Statement', city: 'Munich', state_region: 'Munich', country: 'DE', match_key: 'statement', city_key: 'munich' });
    const st2 = store({ name: 'Statement Store', city: 'München', state_region: 'BY', country: 'DE', match_key: 'statement', city_key: 'munich' });
    const { auto, review } = planStores([pdxOr, pdxMe, bird, bird14, st, st2], new Set());
    expect(auto.map((p) => p.tier)).toEqual(['S1']);
    expect(auto[0].loser.id === st.id || auto[0].loser.id === st2.id).toBe(true);
    expect(review.map((p) => p.tier).sort()).toEqual(['R-region', 'R-region']);
  });

  it('reviews a city-less row whose coordinates put it far from the only branch', () => {
    const portland = store({ name: 'General Store', city: 'Portland', match_key: 'generalstore', city_key: 'portland', lat: 45.52, lng: -122.68, geocode_status: 'exact' });
    const maine = store({ name: 'General Store', match_key: 'generalstore', lat: 43.66, lng: -70.26, geocode_status: 'exact' });
    const near = store({ name: 'GENERAL STORE', match_key: 'generalstore', lat: 45.55, lng: -122.6 });
    const unplaced = store({ name: 'General Store.', match_key: 'generalstore' });
    const { auto, review } = planStores([portland, maine, near, unplaced], new Set());
    expect(auto.map((p) => [p.tier, p.loser.id])).toEqual([['S3', near.id], ['S3', unplaced.id]]);
    expect(review).toEqual([expect.objectContaining({ tier: 'R-nocity', survivor: expect.objectContaining({ id: portland.id }), loser: expect.objectContaining({ id: maine.id }) })]);
    expect(review[0].reason).toMatch(/\d+ km from the store of this name/);
  });

  it('sends a city-less row to review when several branches could be it', () => {
    const a = store({ name: 'Stag', city: 'Austin', match_key: 'stag', city_key: 'austin', links: 5 });
    const b = store({ name: 'Stag', city: 'Nashville', match_key: 'stag', city_key: 'nashville' });
    const c = store({ name: 'STAG', match_key: 'stag' });
    const { auto, review } = planStores([a, b, c], new Set());
    expect(auto).toEqual([]);
    expect(review).toEqual([expect.objectContaining({ tier: 'R-nocity', survivor: expect.objectContaining({ id: a.id }), loser: expect.objectContaining({ id: c.id }) })]);
  });

  it('merges city-less twins when none has a city', () => {
    const a = store({ name: 'Shopbop', match_key: 'shopbop', links: 2 });
    const b = store({ name: 'SHOP BOP', match_key: 'shopbop' });
    expect(planStores([a, b], new Set()).auto).toEqual([expect.objectContaining({ tier: 'S3', survivor: expect.objectContaining({ id: a.id }) })]);
  });

  it('reviews branches with different city names at the same exact spot', () => {
    const a = store({ name: 'Ostriv', city: 'Kyiv', country: 'UA', match_key: 'ostriv', city_key: 'kyivv', lat: 50.45, lng: 30.52, geocode_status: 'exact' });
    const b = store({ name: 'OSTRIV', city: 'Kyyiv', country: 'UA', match_key: 'ostriv', city_key: 'kyyiv', lat: 50.451, lng: 30.521, geocode_status: 'exact' });
    const far = store({ name: 'Ostriv', city: 'Lviv', country: 'UA', match_key: 'ostriv', city_key: 'lviv', lat: 49.84, lng: 24.03, geocode_status: 'exact' });
    const { review } = planStores([a, b, far], new Set());
    expect(review).toHaveLength(1);
    expect(review[0].tier).toBe('R-city');
    expect([review[0].survivor.id, review[0].loser.id].sort()).toEqual([a.id, b.id].sort());
  });

  it('reviews same website and city when one name contains the other, never chains with distinct names', () => {
    const owl = store({ name: 'Blue Owl', city: 'Seattle', match_key: 'blueowl', city_key: 'seattle', website_url: 'https://www.blueowl.us/' });
    const owl2 = store({ name: 'Blue Owl Workshop LLC', city: 'Seattle', match_key: 'blueowlworkshop', city_key: 'seattle', website_url: 'https://blueowl.us' });
    const b1 = store({ name: 'BSHOP MARUNOUCHI', city: 'Tokyo', country: 'JP', match_key: 'bshopmarunouchi', city_key: 'tokyo', website_url: 'https://www.bshop-inc.com' });
    const b2 = store({ name: 'BSHOP KICHIJOJI', city: 'Tokyo', country: 'JP', match_key: 'bshopkichijoji', city_key: 'tokyo', website_url: 'https://www.bshop-inc.com' });
    const { auto, review } = planStores([owl, owl2, b1, b2], new Set());
    expect(auto).toEqual([]);
    expect(review).toEqual([expect.objectContaining({ tier: 'R-site' })]);
  });

  it('skips dismissed pairs and offers pairs a scrape logged', () => {
    const a = store({ name: 'Shop', city: 'Paris', country: 'FR', match_key: 'shop', city_key: 'paris' });
    const b = store({ name: 'Shop', city: 'Paris', country: 'FR', match_key: 'shop', city_key: 'paris' });
    expect(planStores([a, b], new Set([pairKey('store', b.id, a.id)])).auto).toEqual([]);
    const c = store({ name: 'Alpha', city: 'Lyon', country: 'FR', match_key: 'alpha', city_key: 'lyon' });
    const d = store({ name: 'Beta', country: 'FR', match_key: 'beta' });
    expect(planStores([c, d], new Set(), [[d.id, c.id]]).review).toEqual([expect.objectContaining({ tier: 'R-scrape' })]);
  });

  it('reviews stores OpenStreetMap places at the same shop, without repeating name matches', () => {
    const a = store({ name: 'Blue Owl', city: 'Seattle', match_key: 'blueowl', city_key: 'seattle', osm_id: 'way/88' });
    const b = store({ name: 'The Blue Owl Workshop', city: 'Seatle', match_key: 'theblueowlworkshop', city_key: 'seatle', osm_id: 'way/88' });
    const c = store({ name: 'Blue Owl', city: 'Seattle', match_key: 'blueowl', city_key: 'seattle', osm_id: 'way/88' });
    const other = store({ name: 'Glasswing', city: 'Seattle', match_key: 'glasswing', city_key: 'seattle', osm_id: 'node/1' });
    const { auto, review } = planStores([a, b, c, other], new Set());
    expect(auto).toEqual([expect.objectContaining({ tier: 'S1' })]);
    expect(review).toEqual([expect.objectContaining({ tier: 'R-osm', reason: expect.stringContaining('way/88') })]);
    const loser = auto[0].loser.id;
    expect([review[0].survivor.id, review[0].loser.id]).not.toContain(loser);
    expect([review[0].survivor.id, review[0].loser.id]).toContain(b.id);
  });

  it('keeps a store whose merge was dismissed in the other checks', () => {
    // Dismissing the S1 pair must not leave the second Blue Owl treated as merged away
    const a = store({ name: 'Blue Owl', city: 'Seattle', match_key: 'blueowl', city_key: 'seattle', links: 5 });
    const b = store({ name: 'Blue Owl', city: 'Seattle', match_key: 'blueowl', city_key: 'seattle', website_url: 'https://blueowl.us' });
    const c = store({ name: 'Blue Owl Workshop', city: 'Seattle', match_key: 'blueowlworkshop', city_key: 'seattle', website_url: 'https://blueowl.us' });
    const { auto, review } = planStores([a, b, c], new Set([pairKey('store', a.id, b.id)]));
    expect(auto).toEqual([]);
    expect(review).toEqual([expect.objectContaining({ tier: 'R-site' })]);
  });

  it('picks survivors by exact coordinates, then links, then website, then age', () => {
    const old = store({ name: 'A', links: 2 });
    const busy = store({ name: 'A', links: 9 });
    const exact = store({ name: 'A', links: 1, lat: 1, lng: 1, geocode_status: 'exact' });
    expect(pickStoreSurvivor([old, busy]).id).toBe(busy.id);
    expect(pickStoreSurvivor([old, busy, exact]).id).toBe(exact.id);
    expect(pickStoreSurvivor([store({ name: 'A', id: 900 }), store({ name: 'A', id: 800 })]).id).toBe(800);
  });
});

describe('planBrands', () => {
  it('merges spelling twins into the curated brand and reviews different websites', () => {
    const full = brand({ name: 'Full Count', review_status: null, match_key: 'fullcount', links: 134 });
    const twin = brand({ name: 'Fullcount', match_key: 'fullcount', links: 20 });
    const red = brand({ name: 'RED WING', match_key: 'redwing', website_url: 'https://redwingheritage.com' });
    const red2 = brand({ name: 'Redwing', match_key: 'redwing', website_url: 'https://redwing.example', links: 0 });
    const { auto, review } = planBrands([full, twin, red, red2], new Set());
    expect(auto).toEqual([expect.objectContaining({ tier: 'B1', survivor: expect.objectContaining({ id: full.id }), loser: expect.objectContaining({ id: twin.id }) })]);
    expect(review).toEqual([expect.objectContaining({ tier: 'R-brand' })]);
  });

  it('offers line, digit, typo and rejected-name copies of a pending brand for review', () => {
    const cfcl = brand({ name: 'CFCL', review_status: null, match_key: 'cfcl' });
    const womens = brand({ name: 'CFCL Womens', match_key: 'cfclwomens' });
    const lefije = brand({ name: 'Lefije', match_key: 'lefije' });
    const garbled = brand({ name: 'LEf1JE', match_key: 'lef1je' });
    const kapital = brand({ name: 'Kapital', review_status: null, match_key: 'kapital' });
    const typo = brand({ name: 'Kapitol', match_key: 'kapitol' });
    const junya = brand({ name: 'Junya Watanabe', review_status: null, match_key: 'junyawatanabe' });
    const junyaMan = brand({ name: 'Junya Watanabe Man', review_status: null, match_key: 'junyawatanabeman' });
    const acg = brand({ name: 'Nike ACG', match_key: 'nikeacg' });
    const nike = brand({ name: 'Nike', review_status: 'rejected', match_key: 'nike' });
    const vintage = brand({ name: 'Vintage', review_status: 'rejected', match_key: 'vintage', review_note: 'Not a brand' });
    const vintageLevis = brand({ name: "Vintage Levi's", match_key: 'vintagelevis' });
    const { auto, review } = planBrands([cfcl, womens, lefije, garbled, kapital, typo, junya, junyaMan, acg, vintageLevis], new Set(),
      { rejected: [nike, vintage] });
    expect(auto).toEqual([]);
    const got = review.map((p) => [p.tier, p.loser.id, p.survivor.id]);
    expect(got).toEqual(expect.arrayContaining([
      ['R-line', womens.id, cfcl.id], ['R-digits', garbled.id, lefije.id], ['R-typo', typo.id, kapital.id], ['R-rejected', acg.id, nike.id],
    ]));
    expect(review).toHaveLength(4); // two curated Junyas and a "Not a brand" reject are left alone
    expect(review.find((p) => p.tier === 'R-line')?.reason).toContain('"womens"');

    const dismissed = new Set([pairKey('brand', womens.id, cfcl.id)]);
    expect(planBrands([cfcl, womens], dismissed).review).toEqual([]);
  });

  it('uses learned words for line copies', () => {
    const cfcl = brand({ name: 'CFCL', review_status: null, match_key: 'cfcl' });
    const k = brand({ name: 'CFCL Kintsugi', match_key: 'cfclkintsugi' });
    expect(planBrands([cfcl, k], new Set()).review).toEqual([]);
    expect(planBrands([cfcl, k], new Set(), { lineWords: new Set(['kintsugi']) }).review)
      .toEqual([expect.objectContaining({ tier: 'R-line' })]);
  });

  it('reviews twins matched only by a suffix run into the name', () => {
    const omoto = brand({ name: 'Omoto Denim', review_status: null, match_key: 'omoto', links: 26 });
    const fused = brand({ name: 'Omotodenim', match_key: 'omoto' });
    const { auto, review } = planBrands([omoto, fused], new Set());
    expect(auto).toEqual([]);
    expect(review).toEqual([expect.objectContaining({
      tier: 'R-brand', survivor: expect.objectContaining({ id: omoto.id }), loser: expect.objectContaining({ id: fused.id }),
    })]);
  });

  it('rejects garbled names with no twin, but not ones a merge or ungarbling fixes', () => {
    const orslow = brand({ name: 'orSlow', review_status: null, match_key: 'orslow' });
    const doubled = brand({ name: 'o.orSlow', match_key: 'oorslow' });
    const lone = brand({ name: 'g.gold', match_key: 'ggold' });
    const twin = brand({ name: 'o.rslow', match_key: 'orslow' });
    const { rejects } = planBrands([orslow, doubled, lone, twin], new Set());
    expect(rejects.map((r) => r.name)).toEqual(['g.gold']);
  });
});

describe('text fixes', () => {
  it('fixes entities and mojibake and recomputes keys', () => {
    const s = store({ name: 'Circle of Friends', city: 'Malm&ouml;', state_region: 'Sk&aring;ne', country: 'SE', match_key: 'circleoffriends', city_key: 'malmouml' });
    const ok = store({ name: 'Plain', city: 'Paris' });
    expect(fixStoreText([s, ok])).toEqual([{ kind: 'store', id: s.id, name: 'Circle of Friends',
      set: { city: 'Malmö', state_region: 'Skåne', match_key: 'circleoffriends', city_key: 'malmo' } }]);
    const b = brand({ name: 'Ebbet&#39;s Field', match_key: 'ebbet39sfield' });
    expect(fixBrandText([b])).toEqual([{ kind: 'brand', id: b.id, name: "Ebbet's Field", set: { name: "Ebbet's Field", match_key: 'ebbetsfield' } }]);
  });

  it('moves a street address run into a name to the address, so the name keys like its twin', () => {
    const glued = store({ name: 'Blue Owl Workshop 124 NW Canal St, Suite 1', city: 'Seattle', country: 'US', match_key: 'blueowlworkshop124nwcanalstsuite1', city_key: 'seattle' });
    const hasAddress = store({ name: 'Mildblend Supply Co. 1342 N Milwaukee Ave', city: 'Chicago', country: 'US', address: '1342 N. Milwaukee Avenue' });
    expect(fixStoreText([glued, hasAddress])).toEqual([
      { kind: 'store', id: glued.id, name: 'Blue Owl Workshop',
        set: { name: 'Blue Owl Workshop', address: '124 NW Canal St, Suite 1', match_key: 'blueowlworkshop', city_key: 'seattle' } },
      // An address already there is kept
      { kind: 'store', id: hasAddress.id, name: 'Mildblend Supply Co.',
        set: { name: 'Mildblend Supply Co.', match_key: 'mildblendsupply', city_key: 'chicago' } },
    ]);
    // A second run has nothing left to fix
    expect(fixStoreText([glued, hasAddress])).toEqual([]);
  });
});

// ─── merging ──────────────────────────────────────────────────

describe('mergeStoreInto', () => {
  async function setup() {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'A', 'a', '[]'), (2, 'B', 'b', '[]'), (3, 'C', 'c', '[]')`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country, lat, lng, geocode_status, website_url) VALUES
      (10, 'Denim Heads', 'denim-heads-prague', 'Prague', 'CZ', 50.1, 14.4, 'approx', NULL),
      (11, 'Denimheads', 'denimheads-praha', 'Praha', 'CZ', 50.087, 14.421, 'exact', 'https://denimheads.cz'),
      (12, 'Old', 'old', 'Prague', 'CZ', NULL, NULL, NULL, NULL)`).run();
    // Both have A; only the loser has B; the loser's A is the main line and confirmed
    await db.prepare(`INSERT INTO brand_stores (id, brand_id, store_id, mainline, confirmed, relationship) VALUES
      (100, 1, 10, 0, 0, 'stockist'), (101, 1, 11, 1, 1, 'own'), (102, 2, 11, 1, 0, 'stockist')`).run();
    await db.prepare(`INSERT INTO brand_store_collabs (brand_store_id, partner_name, partner_brand_id) VALUES (101, 'C', 3), (102, 'C', 3)`).run();
    await db.prepare(`UPDATE stores SET merged_into_id = 11, active = 0 WHERE id = 12`).run();
    await db.prepare(`INSERT INTO store_match_candidates (store_id, candidate_id, reason) VALUES (11, 10, 'x')`).run();
    return { db, env };
  }

  it('moves links and collabs, carries flags, fills blanks and logs a snapshot', async () => {
    const { db, env } = await setup();
    await db.prepare(`UPDATE stores SET osm_id = 'node/77' WHERE id = 11`).run();
    await mergeStoreInto(env, 11, 10, { tier: 'S1', reason: 'same name and city', method: 'auto' });

    const links = await db.prepare(`SELECT brand_id, store_id, mainline, confirmed, relationship FROM brand_stores ORDER BY brand_id`).all();
    expect(links.results).toEqual([
      { brand_id: 1, store_id: 10, mainline: 1, confirmed: 1, relationship: 'own' },
      { brand_id: 2, store_id: 10, mainline: 1, confirmed: 0, relationship: 'stockist' },
    ]);
    const collabs = await db.prepare(`SELECT bs.brand_id, bs.store_id FROM brand_store_collabs c JOIN brand_stores bs ON bs.id = c.brand_store_id ORDER BY bs.brand_id`).all();
    expect(collabs.results).toEqual([{ brand_id: 1, store_id: 10 }, { brand_id: 2, store_id: 10 }]);

    // The survivor takes the loser's website and its exact coordinates over its approximate ones
    const survivor = await db.prepare(`SELECT website_url, lat, geocode_status, osm_id FROM stores WHERE id = 10`).first();
    expect(survivor).toEqual({ website_url: 'https://denimheads.cz', lat: 50.087, geocode_status: 'exact', osm_id: 'node/77' });
    const loser = await db.prepare(`SELECT active, merged_into_id FROM stores WHERE id = 11`).first();
    expect(loser).toEqual({ active: 0, merged_into_id: 10 });
    // A row merged into the loser earlier now points at the final survivor
    expect(await db.prepare(`SELECT merged_into_id FROM stores WHERE id = 12`).first()).toEqual({ merged_into_id: 10 });
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM store_match_candidates`).first()).toEqual({ n: 0 });

    const merge = await db.prepare(`SELECT kind, loser_id, survivor_id, tier, method, snapshot FROM merges`).first<any>();
    expect(merge).toMatchObject({ kind: 'store', loser_id: 11, survivor_id: 10, tier: 'S1', method: 'auto' });
    const snap = JSON.parse(merge.snapshot);
    expect(snap.store).toMatchObject({ name: 'Denimheads', city: 'Praha', website_url: 'https://denimheads.cz', osm_id: 'node/77' });
    expect(snap.links).toHaveLength(2);
    expect(snap.collabs).toHaveLength(2);
    // The survivor as it was, before it took the loser's website and coordinates
    expect(snap.survivor).toMatchObject({ website_url: null, geocode_status: 'approx' });
    expect(snap.survivor.lat).not.toBe(50.087);
    expect(snap.survivor_links).toEqual([expect.objectContaining({ brand_id: 1 })]);
  });

  it('clears the survivor\'s keys when it takes the loser\'s city, so they are recomputed', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country, match_key, city_key) VALUES
      (1, 'Dover St Market London', 'dsm', NULL, 'GB', 'doverstmarketlondon', NULL),
      (2, 'Dover St Market', 'dsm-london', 'London', 'GB', 'doverstmarket', 'london'),
      (3, 'Kept', 'kept', 'Paris', 'FR', 'kept', 'paris'), (4, 'Kept', 'kept-2', 'Paris', 'FR', 'kept', 'paris')`).run();
    await mergeStoreInto(env, 2, 1);
    expect(await db.prepare(`SELECT city, match_key, city_key FROM stores WHERE id = 1`).first())
      .toEqual({ city: 'London', match_key: null, city_key: null });
    await backfillMatchKeys(env);
    expect(await db.prepare(`SELECT match_key, city_key FROM stores WHERE id = 1`).first())
      .toEqual({ match_key: 'doverstmarket', city_key: 'london' });
    // A survivor that had a city keeps its keys
    await mergeStoreInto(env, 4, 3);
    expect(await db.prepare(`SELECT match_key, city_key FROM stores WHERE id = 3`).first()).toEqual({ match_key: 'kept', city_key: 'paris' });
  });

  it('keeps the survivor\'s exact coordinates over the loser\'s approximate ones', async () => {
    const { db, env } = await setup();
    await mergeStoreInto(env, 10, 11);
    expect(await db.prepare(`SELECT lat, geocode_status FROM stores WHERE id = 11`).first()).toEqual({ lat: 50.087, geocode_status: 'exact' });
    expect(await db.prepare(`SELECT tier, method FROM merges`).first()).toEqual({ tier: 'manual', method: 'admin' });
  });

  it('refuses to merge a row into itself', async () => {
    const { env } = await setup();
    await expect(mergeStoreInto(env, 10, 10)).rejects.toThrow();
  });
});

describe('mergeBrandInto', () => {
  it('fills the survivor\'s blanks and keeps the loser as a redirect', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags, website_url, sustainability_notes) VALUES
      (1, 'Full Count', 'full-count', '[]', NULL, 'Osaka denim'), (2, 'Fullcount', 'fullcount', '["denim"]', 'https://fullcount.co.jp', NULL)`).run();
    await mergeBrandInto(env, 2, 1, { tier: 'B1', method: 'auto' });
    expect(await db.prepare(`SELECT website_url, tags, sustainability_notes FROM brands WHERE id = 1`).first())
      .toEqual({ website_url: 'https://fullcount.co.jp', tags: '["denim"]', sustainability_notes: 'Osaka denim' });
    expect(await db.prepare(`SELECT active, review_status, merged_into_id FROM brands WHERE id = 2`).first())
      .toEqual({ active: 0, review_status: 'merged', merged_into_id: 1 });
    await expect(mergeBrandInto(env, 1, 1)).rejects.toThrow();
  });

  it('carries confirmed, main line and own shop where both brands had the store', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Full Count', 'full-count', '[]'), (2, 'Fullcount', 'fullcount', '[]')`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country) VALUES (10, 'Stag', 'stag', 'Austin', 'US')`).run();
    await db.prepare(`INSERT INTO brand_stores (brand_id, store_id, confirmed, mainline, relationship) VALUES
      (1, 10, 0, 0, 'stockist'), (2, 10, 1, 1, 'own')`).run();
    await mergeBrandInto(env, 2, 1);
    expect(await db.prepare(`SELECT brand_id, confirmed, mainline, relationship FROM brand_stores WHERE store_id = 10`).all().then((r) => r.results))
      .toEqual([{ brand_id: 1, confirmed: 1, mainline: 1, relationship: 'own' }]);
  });

  it('keeps moved links\' dates and snapshots the survivor as it was', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags, active, review_status) VALUES
      (1, 'Fullcount', 'fullcount', '[]', 0, 'pending'), (2, 'Full Count', 'full-count', '["denim"]', 1, NULL)`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country) VALUES (10, 'Stag', 'stag', 'Austin', 'US'), (11, 'Lost & Found', 'lf', 'Austin', 'US')`).run();
    await db.prepare(`INSERT INTO brand_stores (brand_id, store_id, confirmed, created_at) VALUES
      (1, 10, 0, '2026-01-01 00:00:00'), (2, 10, 1, '2025-01-01 00:00:00'), (2, 11, 1, '2025-06-01 00:00:00')`).run();
    await mergeBrandInto(env, 2, 1);
    expect(await db.prepare(`SELECT store_id, created_at FROM brand_stores WHERE brand_id = 1 ORDER BY store_id`).all().then((r) => r.results))
      .toEqual([{ store_id: 10, created_at: '2026-01-01 00:00:00' }, { store_id: 11, created_at: '2025-06-01 00:00:00' }]);
    const snap = JSON.parse((await db.prepare(`SELECT snapshot FROM merges`).first<{ snapshot: string }>())!.snapshot);
    expect(snap.survivor).toMatchObject({ active: 0, review_status: 'pending', tags: '[]' });
    expect(snap.survivor_links).toEqual([{ store_id: 10, confirmed: 0, mainline: 1, relationship: 'stockist' }]);
    expect(snap.links).toEqual(expect.arrayContaining([expect.objectContaining({ store_id: 11, created_at: '2025-06-01 00:00:00' })]));
  });

  it('keeps a curated loser published when it is merged into a discovered brand', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags, active, include_in_global, review_status, scrape_strategy) VALUES
      (1, 'Fullcount', 'fullcount', '[]', 0, 0, 'pending', 'manual'),
      (2, 'Full Count', 'full-count', '[]', 1, 1, NULL, 'html_static')`).run();
    await mergeBrandInto(env, 2, 1);
    expect(await db.prepare(`SELECT active, include_in_global, review_status, scrape_strategy FROM brands WHERE id = 1`).first())
      .toEqual({ active: 1, include_in_global: 1, review_status: null, scrape_strategy: 'html_static' });
    // The old URL now redirects instead of 404ing
    const { getMergedSlug } = await import('~/lib/db.server');
    expect(await getMergedSlug(makeContext(db) as any, 'brands', 'full-count')).toBe('fullcount');
  });

  it('leaves a discovered survivor unpublished when the loser was discovered too', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags, active, include_in_global, review_status) VALUES
      (1, 'Fullcount', 'fullcount', '[]', 0, 0, 'pending'), (2, 'Full-Count', 'full-count', '[]', 0, 0, 'pending')`).run();
    await mergeBrandInto(env, 2, 1, { tier: 'B1', method: 'auto' });
    expect(await db.prepare(`SELECT active, include_in_global, review_status FROM brands WHERE id = 1`).first())
      .toEqual({ active: 0, include_in_global: 0, review_status: 'pending' });
  });
});

// ─── end to end ───────────────────────────────────────────────

describe('loadDuplicatePlan + applyAutoPlan', () => {
  it('fixes text, rejects garbled brands and merges, then finds nothing left', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country) VALUES
      (1, 'Denimheads', 'd1', 'Praha', 'CZ'), (2, 'Denim Heads', 'd2', 'Prague 1', 'CZ'),
      (3, 'Circle of Friends', 'c1', 'Malm&ouml;', 'SE'), (4, 'Circle of Friends', 'c2', 'Malmö', 'SE'),
      (5, 'REI', 'r1', 'Denver', 'US'), (6, 'REI', 'r2', 'Boulder', 'US')`).run();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags, review_status) VALUES
      (1, 'Full Count', 'full-count', '[]', NULL), (2, 'Fullcount', 'fullcount', '[]', 'pending'),
      (3, 'g.gold', 'g-gold', '[]', 'pending'), (4, 'Kapital', 'kapital', '[]', 'rejected'), (5, 'KAPITAL', 'kapital-2', '[]', 'pending')`).run();
    await db.prepare(`INSERT INTO brand_stores (brand_id, store_id) VALUES (2, 1), (1, 2)`).run();
    await backfillMatchKeys(env);

    const plan = await loadDuplicatePlan(env);
    expect(plan.textFixes.map((f) => f.id)).toEqual([3]);
    expect(plan.rejects.map((r) => r.name)).toEqual(['g.gold']);
    expect(plan.auto.map((p) => `${p.kind}:${p.tier}`).sort()).toEqual(['brand:B1', 'store:S1', 'store:S1']);

    const r = await applyAutoPlan(env, plan);
    expect(r).toEqual({ textFixes: 1, rejected: 1, merged: 3, remaining: 0 });
    expect(await db.prepare(`SELECT id FROM stores WHERE active = 1 ORDER BY id`).all().then((x) => x.results.length)).toBe(4);
    expect(await db.prepare(`SELECT city FROM stores WHERE id = 3`).first()).toEqual({ city: 'Malmö' });
    expect(await db.prepare(`SELECT review_status FROM brands WHERE id = 3`).first()).toEqual({ review_status: 'rejected' });
    // The rejected Kapital is left alone; its pending twin isn't merged into a rejected brand
    expect(await db.prepare(`SELECT review_status FROM brands WHERE id = 5`).first()).toEqual({ review_status: 'pending' });
    // Fullcount at one Denim Heads row and Full Count at the other are one brand at one store now
    const survivorStore = (await db.prepare(`SELECT id FROM stores WHERE id IN (1, 2) AND active = 1`).first<any>()).id;
    expect(await db.prepare(`SELECT brand_id, store_id FROM brand_stores`).all().then((x) => x.results)).toEqual([{ brand_id: 1, store_id: survivorStore }]);

    const again = await loadDuplicatePlan(env);
    expect([again.auto.length, again.rejects.length, again.textFixes.length]).toEqual([0, 0, 0]);
    expect(await applyAutoPlan(env, again)).toEqual({ textFixes: 0, rejected: 0, merged: 0, remaining: 0 });
  });

  it('plans rows the key backfill has not reached yet', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country) VALUES (1, 'Denimheads', 'd1', 'Praha', 'CZ'), (2, 'Denim Heads', 'd2', 'Prague', 'CZ')`).run();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Full Count', 'a', '[]'), (2, 'Fullcount', 'b', '[]')`).run();
    const plan = await loadDuplicatePlan(env);
    expect(plan.auto.map((p) => p.tier).sort()).toEqual(['B1', 'S1']);
  });

  it('caps merges per run and reports what is left', async () => {
    const { db, env } = freshEnv();
    for (let i = 0; i < 3; i++) {
      await db.prepare(`INSERT INTO stores (name, slug, city, country) VALUES ('Shop ${i}', 's${i}a', 'Paris', 'FR'), ('Shop ${i}', 's${i}b', 'Paris', 'FR')`).run();
    }
    await backfillMatchKeys(env);
    expect(await applyAutoPlan(env, await loadDuplicatePlan(env), 2)).toMatchObject({ merged: 2, remaining: 1 });
    expect(await applyAutoPlan(env, await loadDuplicatePlan(env), 2)).toMatchObject({ merged: 1, remaining: 0 });
  });
});

describe('scrapes after a merge', () => {
  it('link the survivor when a store is found by its merged-away slug', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Brand', 'brand', '[]')`).run();
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country, active, merged_into_id) VALUES
      (20, 'Survivor', 'survivor-paris', 'Paris', 'FR', 1, NULL), (21, 'Gone', 'gone-paris', 'Paris', 'FR', 0, 20)`).run();
    await upsertStores(env, 1, [{ name: 'Gone', city: 'Paris', country: 'FR' }]);
    const links = await db.prepare(`SELECT store_id FROM brand_stores`).all();
    expect(links.results).toEqual([{ store_id: 20 }]);
  });

  it('link the survivor when a store site lists a merged-away brand name', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO stores (id, name, slug, website_url) VALUES (10, 'Shop', 'shop', 'https://shop.example')`).run();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Full Count', 'full-count', '[]')`).run();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags, active, review_status, merged_into_id)
      VALUES (2, 'Fullcount Japan Mfg', 'fullcount-japan-mfg', '[]', 0, 'merged', 1)`).run();
    vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
      ok: true, status: 200, headers: new Headers(), text: async () => '',
      json: async () => (url.includes('page=1') ? { products: [{ vendor: 'FULLCOUNT JAPAN MFG' }] } : { products: [] }),
    })));
    const r = await scrapeStoreBrands({ id: 10, name: 'Shop', website_url: 'https://shop.example' }, env);
    expect(r).toMatchObject({ linked: 1, newBrands: 0 });
    expect(await db.prepare(`SELECT brand_id FROM brand_stores`).all().then((x) => x.results)).toEqual([{ brand_id: 1 }]);
  });
});

// ─── routes ───────────────────────────────────────────────────

describe('merged slugs redirect', () => {
  it('sends a merged store or brand URL to the survivor', async () => {
    const db = makeD1(MIGRATIONS);
    const ctx = makeContext(db);
    await db.prepare(`INSERT INTO stores (id, name, slug, country, active, merged_into_id) VALUES (1, 'A', 'a', 'US', 1, NULL), (2, 'A2', 'a-2', 'US', 0, 1)`).run();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags, active, merged_into_id) VALUES (1, 'B', 'b', '[]', 1, NULL), (2, 'B2', 'b-2', '[]', 0, 1)`).run();
    const stores = await import('~/routes/_public.stores.$slug');
    const brands = await import('~/routes/_public.brands.$slug');
    const call = (mod: any, url: string, slug: string) =>
      mod.loader(routeArgs({ request: new Request(url), context: ctx, params: { slug } })).catch((e: unknown) => e);

    const s = await call(stores, 'http://localhost/stores/a-2', 'a-2') as Response;
    expect([s.status, s.headers.get('Location')]).toEqual([301, '/stores/a']);
    const b = await call(brands, 'http://localhost/brands/b-2', 'b-2') as Response;
    expect([b.status, b.headers.get('Location')]).toEqual([301, '/brands/b']);
    const missing = await call(stores, 'http://localhost/stores/nope', 'nope') as Response;
    expect(missing.status).toBe(404);
  });
});

describe('admin duplicates page', () => {
  beforeEach(() => stubAccessCerts());

  async function setup() {
    const db = makeD1(MIGRATIONS);
    const ctx = makeContext(db, 'test', ACCESS_ENV);
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country) VALUES
      (1, 'Stag', 'stag-austin', 'Austin', 'US'), (2, 'Stag', 'stag-nashville', 'Nashville', 'US'),
      (3, 'STAG', 'stag', NULL, 'US'), (4, 'Shop', 'shop-a', 'Paris', 'FR'), (5, 'Shop', 'shop-b', 'Paris', 'FR')`).run();
    await backfillMatchKeys({ DB: db } as any);
    const mod = await import('~/routes/_admin.admin.duplicates');
    const req = async (form?: Record<string, string>) => new Request('http://localhost/admin/duplicates', {
      method: form ? 'POST' : 'GET',
      headers: { 'CF-Access-Jwt-Assertion': await signAccessJwt() },
      body: form ? new URLSearchParams(form) : undefined,
    });
    const load = async () => mod.loader(routeArgs({ request: await req(), context: ctx, params: {} })) as any;
    const act = async (form: Record<string, string>) => mod.action(routeArgs({ request: await req(form), context: ctx, params: {} })) as any;
    return { db, load, act };
  }

  it('lists automatic and review pairs, merges, dismisses and runs the auto tier', async () => {
    const { db, load, act } = await setup();
    let data = await load();
    expect(data.counts).toMatchObject({ auto: 1, review: 1 });
    expect(data.review[0]).toMatchObject({ tier: 'R-nocity', loser: { id: 3 } });

    // Not duplicates: never offered again
    expect(await act({ _action: 'dismiss', kind: 'store', survivor_id: '1', loser_id: '3' })).toMatchObject({ ok: true });
    data = await load();
    expect(data.counts.review).toBe(0);

    expect(await act({ _action: 'run_auto' })).toMatchObject({ ok: true, message: expect.stringContaining('merged 1 pair') });
    data = await load();
    expect(data.counts.auto).toBe(0);
    expect(data.recent).toEqual([expect.objectContaining({ kind: 'store', tier: 'S1', method: 'auto' })]);

    // A manual merge, then the same merge again is refused as stale
    expect(await act({ _action: 'merge', kind: 'store', survivor_id: '1', loser_id: '2', tier: 'manual' })).toMatchObject({ ok: true });
    expect(await db.prepare(`SELECT merged_into_id FROM stores WHERE id = 2`).first()).toEqual({ merged_into_id: 1 });
    expect(await act({ _action: 'merge', kind: 'store', survivor_id: '1', loser_id: '2' })).toMatchObject({ ok: false });
    await expect(act({ _action: 'merge', kind: 'store', survivor_id: '1', loser_id: '1' })).rejects.toBeInstanceOf(Response);
    await expect(act({ _action: 'nope' })).rejects.toBeInstanceOf(Response);
  });

  it('draws the page: auto pairs with only "Not duplicates", review pairs with both merges', async () => {
    const { load } = await setup();
    const data = await load();
    const { renderToString } = await import('react-dom/server');
    const { createElement } = await import('react');
    const { StaticRouterProvider, createStaticHandler, createStaticRouter } = await import('react-router');
    const { default: Page } = await import('~/routes/_admin.admin.duplicates');
    const handler = createStaticHandler([{ path: '/admin/duplicates', Component: Page, loader: () => data }]);
    const context = await handler.query(new Request('http://localhost/admin/duplicates')) as any;
    const html = renderToString(createElement(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context, hydrate: false }))
      .replace(/<!-- -->/g, '');
    expect(html).toContain('Automatic (1 merges');
    expect(html).toContain(`Each run merges up to ${data.perRun} pairs`);
    expect(html).toContain('Needs a look (1)');
    // One "Merge →left" and one "Merge →right" (the review pair), two "Not duplicates" (one per table)
    expect(html.match(/Merge →left/g)).toHaveLength(1);
    expect(html.match(/Merge →right/g)).toHaveLength(1);
    expect(html.match(/Not duplicates<\/button>/g)).toHaveLength(2);
    expect(html).toContain('None yet.');
  });

  it('skips reloading the plan after a merge or dismiss, but not after a refusal or a run', async () => {
    const { act } = await setup();
    const mod = await import('~/routes/_admin.admin.duplicates');
    const dismissed = await act({ _action: 'dismiss', kind: 'store', survivor_id: '1', loser_id: '3' });
    expect(dismissed.done).toEqual({ pair: 'store:1:3', gone: null });
    const merged = await act({ _action: 'merge', kind: 'store', survivor_id: '4', loser_id: '5' });
    expect(merged.done).toEqual({ pair: 'store:4:5', gone: 'store:5' });

    const revalidate = (action: string, actionResult: unknown) => mod.shouldRevalidate({
      formData: new URLSearchParams({ _action: action }) as any, actionResult, defaultShouldRevalidate: true,
    } as any);
    expect(revalidate('merge', merged)).toBe(false);
    expect(revalidate('dismiss', dismissed)).toBe(false);
    expect(revalidate('merge', { ok: false })).toBe(true);
    expect(revalidate('run_auto', { ok: true })).toBe(true);
  });

  it('lists every pair a run would merge, and keeps a dismissed one out of the run', async () => {
    const { db, load, act } = await setup();
    let data = await load();
    expect(data.auto).toEqual([expect.objectContaining({ tier: 'S1', loser: expect.objectContaining({ id: 5 }) })]);

    expect(await act({ _action: 'dismiss', kind: 'store', survivor_id: '5', loser_id: '4' })).toMatchObject({ ok: true });
    data = await load();
    expect(data.counts.auto).toBe(0);
    expect(await act({ _action: 'run_auto' })).toMatchObject({ ok: true, message: expect.stringContaining('merged 0 pairs') });
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM stores WHERE merged_into_id IS NOT NULL`).first()).toEqual({ n: 0 });
  });
});

describe('learnLineWords', () => {
  it("counts each merge's extra words once, reads only newer merges, and moves the brands version at two", async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'CFCL', 'cfcl', '[]'), (2, 'Shwood', 'shwood', '[]')`).run();
    const merge = (copy: string, survivor: number) => db.prepare(`INSERT INTO merges (kind, loser_id, survivor_id, tier, method, snapshot)
      VALUES ('brand', 99, ?, 'manual', 'admin', json_object('brand', json_object('name', ?)))`).bind(survivor, copy).run();
    const version = async () => (await db.prepare(`SELECT version FROM data_versions WHERE name = 'brands'`).first<any>()).version;
    await merge('CFCL Kintsugi', 1);
    await merge('CFCL Womens', 1);          // a known line word: not counted
    await merge('Shwood Kintsugi Kintsugi', 2);
    const before = await version();
    expect(await learnLineWords(env)).toEqual({ merges: 3, words: 1 });
    expect(await db.prepare(`SELECT word, merges FROM brand_line_words`).all<any>().then((r) => r.results))
      .toEqual([{ word: 'kintsugi', merges: 2 }]);
    expect(await version()).toBe(before + 1);

    expect(await learnLineWords(env)).toEqual({ merges: 0, words: 0 }); // nothing new
    await merge('Shwood Kintsugi', 2);
    await learnLineWords(env);
    expect(await db.prepare(`SELECT merges FROM brand_line_words WHERE word = 'kintsugi'`).first<any>()).toEqual({ merges: 3 });
    expect(await version()).toBe(before + 1); // already past two: matching is unchanged
  });
});

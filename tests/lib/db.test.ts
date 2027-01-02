import { describe, it, expect, vi } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { makeContext } from '../mocks/context';
import {
  getAllBrands,
  getBrandBySlug,
  getBrandById,
  setBrandActive,
  createBrand,
  updateBrand,
  deleteBrand,
  getAllStores,
  getStoreBySlug,
  getMapData,
  getUnconfirmedMapData,
  reviewLinks,
  getStoreById,
  getAllStoresAdmin,
  getBrandsAdminPage,
  getBrandStatusCounts,
  getBrandLetters,
  getStoreStatusCounts,
  setStoresActive,
  getStoreCountries,
  createStore,
  updateStore,
  deleteStore,
  linkBrandStore,
  getLinkedStoresForBrand,
  searchStoresToLink,
  unlinkBrandStore,
  setBrandStoreMainline,
  addBrandStoreCollab,
  removeBrandStoreCollab,
  getRecentScrapeLogs,
} from '~/lib/db.server';
import { mergeBrandInto, mergeStoreInto } from '../../worker/merge';
import { brandIndexLetter } from '~/lib/brand-letters';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(__dirname, '../../migrations');

function fresh() {
  const db = makeD1(MIGRATIONS);
  return { db, ctx: makeContext(db) };
}

async function insertBrand(db: D1Database, o: {
  id?: number; name?: string; slug?: string; tags?: string;
  active?: number; scrape_strategy?: string; store_locator_url?: string;
  include_in_global?: number;
} = {}) {
  const id = o.id ?? 1;
  await db.prepare(
    `INSERT INTO brands (id, name, slug, tags, active, scrape_strategy, store_locator_url, include_in_global)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    id,
    o.name ?? 'Test Brand',
    o.slug ?? `brand-${id}`,
    o.tags ?? '[]',
    o.active ?? 1,
    o.scrape_strategy ?? 'manual',
    o.store_locator_url ?? null,
    o.include_in_global ?? 1,
  ).run();
  return id;
}

async function insertStore(db: D1Database, o: {
  id?: number; name?: string; slug?: string; city?: string;
  state_region?: string; country?: string; active?: number;
} = {}) {
  const id = o.id ?? 1;
  await db.prepare(
    `INSERT INTO stores (id, name, slug, city, state_region, country, active)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    id,
    o.name ?? 'Test Store',
    o.slug ?? `store-${id}`,
    o.city ?? 'Portland',
    o.state_region ?? 'OR',
    o.country ?? 'US',
    o.active ?? 1,
  ).run();
  return id;
}

async function insertLink(db: D1Database, brandId: number, storeId: number) {
  await db.prepare(
    `INSERT INTO brand_stores (brand_id, store_id, confirmed, source) VALUES (?, ?, 1, 'manual')`
  ).bind(brandId, storeId).run();
}

// ─── Brands ───────────────────────────────────────────────────

describe('getAllBrands', () => {
  it('returns only active brands sorted by name', async () => {
    const { db, ctx } = fresh();
    await insertBrand(db, { id: 1, name: 'Zebra Brand', slug: 'zebra', active: 1 });
    await insertBrand(db, { id: 2, name: 'Alpha Brand', slug: 'alpha', active: 1 });
    await insertBrand(db, { id: 3, name: 'Inactive Brand', slug: 'inactive', active: 0 });

    const brands = await getAllBrands(ctx);
    expect(brands).toHaveLength(2);
    expect(brands[0].slug).toBe('alpha');
    expect(brands[1].slug).toBe('zebra');
  });

  it('populates parsedTags from JSON string', async () => {
    const { db, ctx } = fresh();
    await insertBrand(db, { tags: '["footwear","denim"]' });

    const brands = await getAllBrands(ctx);
    expect(brands[0].parsedTags).toEqual(['footwear', 'denim']);
  });
});

describe('getAllBrands snapshot', () => {
  const ageSnapshots = (db: D1Database) =>
    db.prepare(`UPDATE snapshots SET built_at = datetime('now', '-7 hours')`).run();

  it('sends only what the list shows, with store and country counts', async () => {
    const { db, ctx } = fresh();
    await insertBrand(db, { id: 1, slug: 'a', tags: '["denim"]' });
    await db.prepare(`UPDATE brands SET review_note = 'private' WHERE id = 1`).run();
    await insertStore(db, { id: 1, country: 'US' });
    await insertStore(db, { id: 2, slug: 's2', country: 'JP' });
    await insertLink(db, 1, 1);
    await insertLink(db, 1, 2);
    const [b] = await getAllBrands(ctx);
    expect(b).toMatchObject({ id: 1, store_count: 2, country_count: 2, parsedTags: ['denim'] });
    expect(Object.keys(b).sort()).toEqual([
      'country_count', 'id', 'name', 'parsedTags', 'scrape_strategy', 'slug', 'store_count', 'sustainability_notes', 'tags',
    ]);
  });

  it('reuses the saved list until it is too old', async () => {
    const { db, ctx } = fresh();
    await insertBrand(db, { id: 1, slug: 'a' });
    await insertStore(db, { id: 1 });
    await insertLink(db, 1, 1);
    expect((await getAllBrands(ctx))[0].store_count).toBe(1);
    // A store closing doesn't move the version, so its count shows once the snapshot ages out
    await db.prepare(`UPDATE stores SET active = 0 WHERE id = 1`).run();
    expect((await getAllBrands(ctx))[0].store_count).toBe(1);
    await ageSnapshots(db);
    expect((await getAllBrands(ctx))[0].store_count).toBe(0);
  });

  it('rebuilds when a live brand changes or one goes live, not for pending brands', async () => {
    const { db, ctx } = fresh();
    await insertBrand(db, { id: 1, name: 'Alpha', slug: 'a' });
    await getAllBrands(ctx);
    const version = () => db.prepare(`SELECT version FROM data_versions WHERE name = 'brands_public'`).first<number>('version');
    const before = await version();

    // A pending brand added by a scrape, or a change to an inactive one, leaves it alone
    await insertBrand(db, { id: 2, name: 'Beta', slug: 'b', active: 0 });
    await db.prepare(`UPDATE brands SET tags = '["x"]', review_status = 'pending' WHERE id = 2`).run();
    expect(await version()).toBe(before);

    await setBrandActive(ctx, 2, true);
    expect((await getAllBrands(ctx)).map((b) => b.slug)).toEqual(['a', 'b']);
    await db.prepare(`UPDATE brands SET tags = '["denim"]' WHERE id = 1`).run();
    expect((await getAllBrands(ctx))[0].parsedTags).toEqual(['denim']);
    await deleteBrand(ctx, 1);
    expect((await getAllBrands(ctx)).map((b) => b.slug)).toEqual(['b']);
  });

  it('works before the snapshots table exists', async () => {
    const { db, ctx } = fresh();
    await insertBrand(db, { id: 1, slug: 'a' });
    await db.prepare(`DROP TABLE snapshots`).run();
    expect(await getAllBrands(ctx)).toHaveLength(1);
  });
});

describe('getBrandBySlug', () => {
  it('returns brand with linked active stores', async () => {
    const { db, ctx } = fresh();
    await insertBrand(db, { id: 1, slug: 'my-brand' });
    await insertStore(db, { id: 1, slug: 'store-a' });
    await insertStore(db, { id: 2, slug: 'store-b', active: 0 });
    await insertLink(db, 1, 1);
    await insertLink(db, 1, 2);

    const brand = await getBrandBySlug(ctx, 'my-brand');
    expect(brand).not.toBeNull();
    expect(brand!.stores).toHaveLength(1); // inactive store excluded
    expect(brand!.stores[0].slug).toBe('store-a');
  });

  it('returns null for unknown slug', async () => {
    const { db, ctx } = fresh();
    expect(await getBrandBySlug(ctx, 'nope')).toBeNull();
  });

  it('returns null for inactive brand', async () => {
    const { db, ctx } = fresh();
    await insertBrand(db, { slug: 'inactive-brand', active: 0 });
    expect(await getBrandBySlug(ctx, 'inactive-brand')).toBeNull();
  });
  it('includes mainline and collabs where the brand is the partner', async () => {
    const { db, ctx } = fresh();
    await insertBrand(db, { id: 1, name: 'Cecilie Bahnsen', slug: 'cecilie-bahnsen' });
    await insertBrand(db, { id: 2, name: 'Alpha Industries', slug: 'alpha-industries' });
    await insertBrand(db, { id: 3, name: 'The North Face', slug: 'tnf', active: 0 });
    await insertStore(db, { id: 1, name: '10 Corso Como', slug: 'corso' });
    await insertStore(db, { id: 2, name: 'Gone', slug: 'gone', active: 0 });
    await insertLink(db, 1, 1);
    await insertLink(db, 2, 1); // id 2
    await insertLink(db, 3, 1); // id 3
    await insertLink(db, 2, 2); // id 4, inactive store
    await db.prepare(`UPDATE brand_stores SET mainline = 0 WHERE brand_id = 1`).run();
    await db.prepare(`INSERT INTO brand_store_collabs (brand_store_id, partner_name, partner_brand_id) VALUES
      (2, 'Cecilie Bahnsen', 1), (3, 'Cecilie Bahnsen', 1), (4, 'Cecilie Bahnsen', 1)`).run();

    const brand = await getBrandBySlug(ctx, 'cecilie-bahnsen');
    expect(brand!.stores[0].mainline).toBe(0);
    expect(brand!.partnerCollabs!.map(c => [c.owner_name, c.owner_slug, c.store_name])).toEqual([
      ['Alpha Industries', 'alpha-industries', '10 Corso Como'],
      ['The North Face', null, '10 Corso Como'], // hidden owner shown without a link
    ]);
  });
});

describe('getBrandById', () => {
  it('returns brand including inactive', async () => {
    const { db, ctx } = fresh();
    await insertBrand(db, { id: 5, slug: 'inactive', active: 0 });
    const brand = await getBrandById(ctx, 5);
    expect(brand).not.toBeNull();
    expect(brand!.active).toBe(0);
  });

  it('returns null for missing id', async () => {
    const { db, ctx } = fresh();
    expect(await getBrandById(ctx, 999)).toBeNull();
  });
});

describe('getBrandsAdminPage columns', () => {
  it('returns all brands including inactive, sorted by name', async () => {
    const { db, ctx } = fresh();
    await insertBrand(db, { id: 1, name: 'Beta', slug: 'beta', active: 0 });
    await insertBrand(db, { id: 2, name: 'Alpha', slug: 'alpha', active: 1 });

    const { brands } = await getBrandsAdminPage(ctx);
    expect(brands).toHaveLength(2);
    expect(brands[0].name).toBe('Alpha');
    expect(brands[1].name).toBe('Beta');
    // Only what the list shows, not notes, URLs or timestamps
    expect(Object.keys(brands[0]).sort()).toEqual(['active', 'id', 'name', 'review_status', 'scrape_strategy', 'slug', 'tags']);
  });
});

describe('createBrand', () => {
  it('inserts and returns the new id', async () => {
    const { db, ctx } = fresh();
    const id = await createBrand(ctx, { name: 'New Brand', slug: 'new-brand', scrape_strategy: 'manual' });
    expect(typeof id).toBe('number');
    expect(id).toBeGreaterThan(0);
    const brand = await getBrandById(ctx, id);
    expect(brand?.name).toBe('New Brand');
  });

  it('stores the match key and keeps it current on rename', async () => {
    const { db, ctx } = fresh();
    const id = await createBrand(ctx, { name: "Drake's", slug: 'drakes', scrape_strategy: 'manual' });
    const key = async () => (await db.prepare(`SELECT match_key FROM brands WHERE id = ?`).bind(id).first<{ match_key: string }>())?.match_key;
    expect(await key()).toBe('drakes');
    await updateBrand(ctx, id, { name: 'Full Count' });
    expect(await key()).toBe('fullcount');
  });

  it('enforces slug uniqueness', async () => {
    const { db, ctx } = fresh();
    await createBrand(ctx, { name: 'A', slug: 'same-slug', scrape_strategy: 'manual' });
    await expect(createBrand(ctx, { name: 'B', slug: 'same-slug', scrape_strategy: 'manual' })).rejects.toThrow();
  });

  it('defaults include_in_global to 1', async () => {
    const { db, ctx } = fresh();
    const id = await createBrand(ctx, { name: 'Global Brand', slug: 'global-brand', scrape_strategy: 'manual' });
    const brand = await getBrandById(ctx, id);
    expect(brand?.include_in_global).toBe(1);
  });
});

describe('updateBrand', () => {
  it('updates fields', async () => {
    const { db, ctx } = fresh();
    const id = await createBrand(ctx, { name: 'Original', slug: 'orig', scrape_strategy: 'manual' });
    await updateBrand(ctx, id, { name: 'Renamed', scrape_strategy: 'manual' });
    const brand = await getBrandById(ctx, id);
    expect(brand?.name).toBe('Renamed');
  });

  it('can set include_in_global to 0', async () => {
    const { db, ctx } = fresh();
    const id = await createBrand(ctx, { name: 'Brand', slug: 'brand', scrape_strategy: 'manual' });
    await updateBrand(ctx, id, { name: 'Brand', scrape_strategy: 'manual', include_in_global: 0 });
    const brand = await getBrandById(ctx, id);
    expect(brand?.include_in_global).toBe(0);
  });
});

describe('setBrandActive', () => {
  it('toggles active without touching other fields', async () => {
    const { ctx } = fresh();
    const id = await createBrand(ctx, {
      name: 'Keep', slug: 'keep', scrape_strategy: 'html_static',
      website_url: 'https://keep.example', tags: '["denim"]',
    });
    await setBrandActive(ctx, id, false);
    let brand = await getBrandById(ctx, id);
    expect(brand?.active).toBe(0);
    expect(brand?.name).toBe('Keep');
    expect(brand?.scrape_strategy).toBe('html_static');
    expect(brand?.website_url).toBe('https://keep.example');
    expect(brand?.tags).toBe('["denim"]');

    await setBrandActive(ctx, id, true);
    brand = await getBrandById(ctx, id);
    expect(brand?.active).toBe(1);
  });
});

describe('deleteBrand', () => {
  it('soft-deletes (sets active=0, does not hard-delete)', async () => {
    const { db, ctx } = fresh();
    const id = await createBrand(ctx, { name: 'Gone', slug: 'gone', scrape_strategy: 'manual' });
    await deleteBrand(ctx, id);

    // Still retrievable by id
    const brand = await getBrandById(ctx, id);
    expect(brand).not.toBeNull();
    expect(brand!.active).toBe(0);

    // Not returned in active listing
    const active = await getAllBrands(ctx);
    expect(active.find(b => b.id === id)).toBeUndefined();
  });
});

// ─── Stores ───────────────────────────────────────────────────

describe('getAllStores', () => {
  it('returns only active stores', async () => {
    const { db, ctx } = fresh();
    await insertStore(db, { id: 1, slug: 's1', active: 1 });
    await insertStore(db, { id: 2, slug: 's2', active: 0 });

    const stores = await getAllStores(ctx);
    expect(stores).toHaveLength(1);
    expect(stores[0].slug).toBe('s1');
  });

  it('orders by country, state_region, city', async () => {
    const { db, ctx } = fresh();
    await insertStore(db, { id: 1, slug: 'portland', city: 'Portland', state_region: 'OR', country: 'US' });
    await insertStore(db, { id: 2, slug: 'austin', city: 'Austin', state_region: 'TX', country: 'US' });

    const stores = await getAllStores(ctx);
    expect(stores[0].city).toBe('Portland'); // OR < TX alphabetically
    expect(stores[1].city).toBe('Austin');
  });
});

describe('store list and map snapshots', () => {
  const age = (db: any, hours: number) =>
    db.prepare(`UPDATE snapshots SET built_at = datetime('now', '-${hours} hours')`).run();

  it('serves the saved store list for an hour, then reads the stores again', async () => {
    const { db, ctx } = fresh();
    await insertStore(db, { id: 1, slug: 's1' });
    const first = await getAllStores(ctx);
    await insertStore(db, { id: 2, slug: 's2' });
    expect(await getAllStores(ctx)).toEqual(first);
    await age(db, 2);
    expect(await getAllStores(ctx)).toHaveLength(2);
  });

  it('serves the saved map until it ages out or a live brand changes', async () => {
    const { db, ctx } = fresh();
    const mapped = async (id: number) => {
      await insertStore(db, { id, slug: `s${id}` });
      await db.prepare(`UPDATE stores SET lat = 1, lng = 2 WHERE id = ?`).bind(id).run();
    };
    await insertBrand(db, { id: 1 });
    await mapped(1);
    await insertLink(db, 1, 1);
    const first = await getMapData(ctx);

    const batch = vi.spyOn(db, 'batch');
    await mapped(2);
    expect(await getMapData(ctx)).toEqual(first);
    expect(batch).not.toHaveBeenCalled();

    await db.prepare(`UPDATE brands SET name = 'Renamed' WHERE id = 1`).run();
    const renamed = await getMapData(ctx);
    expect(renamed.brands[0].name).toBe('Renamed');
    expect(renamed.stores).toHaveLength(2);

    await mapped(3);
    await age(db, 7);
    expect((await getMapData(ctx)).stores).toHaveLength(3);
  });
});

describe('getUnconfirmedMapData', () => {
  it('returns only mapped active stores with unconfirmed links, and only those brands', async () => {
    const { db, ctx } = fresh();
    await insertBrand(db, { id: 1, name: 'Zebra', slug: 'zebra' });
    await insertBrand(db, { id: 2, name: 'Alpha', slug: 'alpha' });
    await insertBrand(db, { id: 3, name: 'Hidden', slug: 'hidden', active: 0 });
    await insertStore(db, { id: 1, slug: 'mixed' });
    await insertStore(db, { id: 2, slug: 'confirmed' });
    await insertStore(db, { id: 3, slug: 'inactive', active: 0 });
    await insertStore(db, { id: 4, slug: 'no-coords' });
    await insertStore(db, { id: 5, slug: 'hidden-brand' });
    await db.prepare(`UPDATE stores SET lat = 45.5, lng = -122.6 WHERE id <> 4`).run();
    for (const [b, s] of [[1, 1], [2, 1], [2, 2], [1, 3], [1, 4], [3, 5]]) await insertLink(db, b, s);
    await db.prepare(`UPDATE brand_stores SET confirmed = 0 WHERE brand_id IN (1, 3)`).run();

    // The public map is saved separately and still has every store and brand
    expect((await getMapData(ctx)).stores).toHaveLength(3);
    for (let i = 0; i < 2; i++) { // built, then read back from the snapshot
      const { stores, brands } = await getUnconfirmedMapData(ctx);
      expect(stores.map(s => [s.slug, s.brandIds])).toEqual([['mixed', [1]]]);
      expect(brands).toEqual([{ id: 1, name: 'Zebra' }]);
    }
  });
});

describe('reviewLinks', () => {
  const links = async (db: D1Database) =>
    (await db.prepare(`SELECT brand_id, store_id, confirmed FROM brand_stores ORDER BY brand_id, store_id`).all<any>())
      .results.map(l => [l.brand_id, l.store_id, l.confirmed]);
  const scrape = (db: D1Database, brand: number, store: number) => db.prepare(
    `INSERT OR IGNORE INTO brand_stores (brand_id, store_id, confirmed, source) VALUES (?, ?, 0, 'scraped')`).bind(brand, store).run();

  async function setup() {
    const { db, ctx } = fresh();
    for (const id of [1, 2, 3]) {
      await insertBrand(db, { id, name: `B${id}` });
      await insertStore(db, { id });
    }
    await db.prepare(`UPDATE stores SET lat = 1, lng = 2`).run();
    for (const [b, s] of [[1, 1], [2, 1], [1, 2]]) await scrape(db, b, s);
    return { db, ctx };
  }

  it('confirms the given links and takes them off the saved admin map', async () => {
    const { db, ctx } = await setup();
    await getUnconfirmedMapData(ctx); // saved before the review
    expect(await reviewLinks(ctx, [[1, 1], [1, 2]], 'confirmed')).toBe(2);
    expect(await links(db)).toEqual([[1, 1, 1], [1, 2, 1], [2, 1, 0]]);
    const { stores, brands } = await getUnconfirmedMapData(ctx);
    expect(stores.map(s => [s.id, s.brandIds])).toEqual([[1, [2]]]);
    expect(brands.map(b => b.id)).toEqual([2]);
  });

  it('keeps a removed link out of later scrapes until it is linked by hand', async () => {
    const { db, ctx } = await setup();
    expect(await reviewLinks(ctx, [[1, 1]], 'removed')).toBe(1);
    expect((await scrape(db, 1, 1)).meta.changes).toBe(0);
    expect(await links(db)).toEqual([[1, 2, 0], [2, 1, 0]]);

    await linkBrandStore(ctx, 1, 1);
    expect(await links(db)).toContainEqual([1, 1, 1]);
    await unlinkBrandStore(ctx, 1, 1);
    await scrape(db, 1, 1); // the removal was taken back
    expect(await links(db)).toContainEqual([1, 1, 0]);
  });

  it('leaves links confirmed in the meantime alone', async () => {
    const { db, ctx } = await setup();
    await reviewLinks(ctx, [[1, 1]], 'confirmed');
    expect(await reviewLinks(ctx, [[1, 1]], 'removed')).toBe(0);
    expect(await links(db)).toContainEqual([1, 1, 1]);
  });

  it('carries removals over when a store or brand is merged', async () => {
    const { db, ctx } = await setup();
    await reviewLinks(ctx, [[1, 1], [1, 2]], 'removed');
    await mergeStoreInto({ DB: db }, 1, 3);
    await scrape(db, 1, 3);
    await mergeBrandInto({ DB: db }, 1, 3);
    await scrape(db, 3, 2);
    await scrape(db, 3, 3);
    expect(await links(db)).toEqual([[2, 3, 0]]);
  });
});

describe('getStoreBySlug', () => {
  it('returns store with linked active brands', async () => {
    const { db, ctx } = fresh();
    await insertBrand(db, { id: 1, slug: 'brand-a' });
    await insertBrand(db, { id: 2, slug: 'brand-b', active: 0 });
    await insertStore(db, { id: 1, slug: 'my-store' });
    await insertLink(db, 1, 1);
    await insertLink(db, 2, 1);

    const store = await getStoreBySlug(ctx, 'my-store');
    expect(store).not.toBeNull();
    expect(store!.brands).toHaveLength(1); // inactive brand excluded
    expect(store!.brands[0].slug).toBe('brand-a');
  });

  it('returns null for unknown slug', async () => {
    const { db, ctx } = fresh();
    expect(await getStoreBySlug(ctx, 'nope')).toBeNull();
  });

  it('attaches each brand\'s collabs, linking active partner brands', async () => {
    const { db, ctx } = fresh();
    await insertBrand(db, { id: 1, name: 'sacai', slug: 'sacai' });
    await insertBrand(db, { id: 2, name: 'Carhartt WIP', slug: 'carhartt-wip' });
    await insertBrand(db, { id: 3, name: 'Hidden', slug: 'hidden', active: 0 });
    await insertStore(db, { id: 1, name: '10 Corso Como', slug: 'my-store' });
    await insertLink(db, 1, 1);
    await insertLink(db, 2, 1);
    await db.prepare(`UPDATE brand_stores SET mainline = 0 WHERE brand_id = 2`).run();
    await db.prepare(`INSERT INTO brand_store_collabs (brand_store_id, partner_name, partner_brand_id, store_exclusive) VALUES
      (1, 'Carhartt WIP', 2, 0), (1, 'Hidden', 3, 0), (1, '10 Corso Como', NULL, 1)`).run();

    const store = await getStoreBySlug(ctx, 'my-store');
    const [carhartt, sacai] = store!.brands;
    expect(carhartt).toMatchObject({ name: 'Carhartt WIP', mainline: 0, collabs: [] });
    expect(sacai.mainline).toBe(1);
    expect(sacai.collabs!.map(c => [c.partner_name, c.partner_slug ?? null, c.store_exclusive])).toEqual([
      ['Carhartt WIP', 'carhartt-wip', 0], ['Hidden', null, 0], ['10 Corso Como', null, 1],
    ]);
  });

  it('returns null for inactive store', async () => {
    const { db, ctx } = fresh();
    await insertStore(db, { slug: 'inactive-store', active: 0 });
    expect(await getStoreBySlug(ctx, 'inactive-store')).toBeNull();
  });
});

describe('getMapData', () => {
  it('returns mapped active stores with their active brand ids, and the brand list', async () => {
    const { db, ctx } = fresh();
    await insertBrand(db, { id: 1, name: 'Zebra', slug: 'zebra' });
    await insertBrand(db, { id: 2, name: 'Alpha', slug: 'alpha' });
    await insertBrand(db, { id: 3, name: 'Hidden', slug: 'hidden', active: 0 });
    await insertStore(db, { id: 1, name: 'Mapped', slug: 'mapped' });
    await insertStore(db, { id: 2, slug: 'no-coords' });
    await insertStore(db, { id: 3, slug: 'inactive', active: 0 });
    await insertStore(db, { id: 4, name: 'No Brands', slug: 'no-brands' });
    await db.prepare(`UPDATE stores SET lat = 45.5, lng = -122.6, geocode_status = 'approx' WHERE id IN (1, 3, 4)`).run();
    for (const [b, s] of [[1, 1], [2, 1], [3, 1], [1, 2], [1, 3]]) await insertLink(db, b, s);

    const { stores, brands } = await getMapData(ctx);
    expect(brands).toEqual([{ id: 2, name: 'Alpha' }, { id: 1, name: 'Zebra' }]);
    expect(stores.map(s => s.slug).sort()).toEqual(['mapped', 'no-brands']);
    const mapped = stores.find(s => s.slug === 'mapped')!;
    expect(mapped).toMatchObject({
      name: 'Mapped', lat: 45.5, lng: -122.6, geocode_status: 'approx',
      country_label: 'United States', region_label: 'OR',
      brandIds: [2, 1], // name order, inactive brand left out
    });
    expect(stores.find(s => s.slug === 'no-brands')!.brandIds).toEqual([]);
  });

  it('sends only the columns the map uses, in one round trip', async () => {
    const { db, ctx } = fresh();
    await insertBrand(db, { id: 1 });
    await insertStore(db, { id: 1 });
    await db.prepare(`UPDATE stores SET lat = 1, lng = 2 WHERE id = 1`).run();
    await insertLink(db, 1, 1);
    const batch = vi.spyOn(db, 'batch');

    const { stores, brands } = await getMapData(ctx);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(Object.keys(stores[0]).sort()).toEqual([
      'address', 'brandIds', 'city', 'country', 'country_label', 'geocode_status', 'id',
      'lat', 'lng', 'name', 'region_label', 'slug', 'state_region',
    ]);
    expect(Object.keys(brands[0])).toEqual(['id', 'name']);
  });
});

describe('getStoreById', () => {
  it('returns store including inactive', async () => {
    const { db, ctx } = fresh();
    await insertStore(db, { id: 7, slug: 'inactive', active: 0 });
    const store = await getStoreById(ctx, 7);
    expect(store).not.toBeNull();
    expect(store!.active).toBe(0);
  });
});

describe('getBrandsAdminPage', () => {
  async function seed(db: D1Database) {
    const names = ['alden', 'Barbour', 'Écru Studio', '3sixteen', 'Beams', 'Engineered Garments'];
    for (const [i, name] of names.entries()) await insertBrand(db, { id: i + 1, name, active: i % 2 });
    await db.prepare(`UPDATE brands SET review_status = 'pending' WHERE id = 2`).run();
  }

  it('sorts case-insensitively and pages with the full total', async () => {
    const { db, ctx } = fresh();
    await seed(db);
    const p1 = await getBrandsAdminPage(ctx, 1, 4);
    const p2 = await getBrandsAdminPage(ctx, 2, 4);
    expect(p1.brands.map((b) => b.name)).toEqual(['3sixteen', 'alden', 'Barbour', 'Beams']);
    expect(p2.brands).toHaveLength(2);
    expect(p1.total).toBe(6);
  });

  it('filters by letter, folding accents, with # for digits and symbols', async () => {
    const { db, ctx } = fresh();
    await seed(db);
    const e = await getBrandsAdminPage(ctx, 1, 50, { letter: 'E' });
    const hash = await getBrandsAdminPage(ctx, 1, 50, { letter: '#' });
    const a = await getBrandsAdminPage(ctx, 1, 50, { letter: 'A' });
    expect(e.brands.map((b) => b.name).sort()).toEqual(['Engineered Garments', 'Écru Studio']);
    expect(hash.brands.map((b) => b.name)).toEqual(['3sixteen']);
    expect(a.brands.map((b) => b.name)).toEqual(['alden']);
  });

  it('filters by search and status', async () => {
    const { db, ctx } = fresh();
    await seed(db);
    expect((await getBrandsAdminPage(ctx, 1, 50, { q: 'bar' })).brands.map((b) => b.id)).toEqual([2]);
    expect((await getBrandsAdminPage(ctx, 1, 50, { status: 'pending' })).brands.map((b) => b.id)).toEqual([2]);
    expect((await getBrandsAdminPage(ctx, 1, 50, { status: 'active' })).total).toBe(3);
    // The total comes from the status counts, within the letter and search
    expect(await getBrandsAdminPage(ctx, 1, 50, { status: 'pending', q: 'bar' })).toMatchObject({
      total: 1, statusCounts: { total: 1, pending: 1 },
    });
  });

  it('counts statuses and lists present letters', async () => {
    const { db, ctx } = fresh();
    await seed(db);
    expect(await getBrandStatusCounts(ctx)).toEqual({ total: 6, active: 3, inactive: 3, pending: 1, rejected: 0 });
    expect((await getBrandStatusCounts(ctx, { letter: 'B' })).total).toBe(2);
    expect(await getBrandLetters(ctx)).toEqual(['A', 'B', 'E', '#']);
    expect(await getBrandLetters(ctx, 'bea')).toEqual(['B']);
  });

  it('keeps the saved counts and letters current as brands change', async () => {
    const { db, ctx } = fresh();
    await seed(db);
    expect(await getBrandStatusCounts(ctx, { letter: 'E' })).toEqual({ total: 2, active: 1, inactive: 1, pending: 0, rejected: 0 });
    await setBrandActive(ctx, 3, true); // Écru Studio
    await insertBrand(db, { id: 7, name: 'Zed', active: 0 });
    await db.prepare(`UPDATE brands SET review_status = 'rejected' WHERE id = 7`).run();
    expect(await getBrandStatusCounts(ctx, { letter: 'E' })).toEqual({ total: 2, active: 2, inactive: 0, pending: 0, rejected: 0 });
    expect(await getBrandStatusCounts(ctx)).toEqual({ total: 7, active: 4, inactive: 3, pending: 1, rejected: 1 });
    expect(await getBrandLetters(ctx)).toEqual(['A', 'B', 'E', 'Z', '#']);
    await db.prepare(`UPDATE brands SET name = 'Barker' WHERE id = 7`).run();
    expect(await getBrandLetters(ctx)).toEqual(['A', 'B', 'E', '#']);
    expect((await getBrandsAdminPage(ctx, 1, 50, { letter: 'B' })).total).toBe(3);
  });

  it('counts each letter the way the letter filter lists it', async () => {
    const { db, ctx } = fresh();
    const names = [' ßtudio', 'Ḁrc', '', '\u00e9cole', 'ñandu', '日本'];
    for (const [i, name] of names.entries()) await insertBrand(db, { id: i + 1, name });
    for (const letter of ['S', 'E', 'N', '#', 'A']) {
      const page = await getBrandsAdminPage(ctx, 1, 50, { letter });
      expect(page.total).toBe(page.brands.length);
    }
    expect(await getBrandLetters(ctx)).toEqual(['E', 'N', 'S', '#']);
  });

  it('indexes names by their unaccented first letter', () => {
    expect(brandIndexLetter(' écru')).toBe('E');
    expect(brandIndexLetter('ßtudio')).toBe('S');
    expect(brandIndexLetter('3sixteen')).toBe('#');
  });
});

describe('getAllStoresAdmin', () => {
  it('returns all stores including inactive', async () => {
    const { db, ctx } = fresh();
    await insertStore(db, { id: 1, slug: 's1', active: 1 });
    await insertStore(db, { id: 2, slug: 's2', active: 0 });

    const { stores, total } = await getAllStoresAdmin(ctx);
    expect(stores).toHaveLength(2);
    expect(total).toBe(2);
  });

  it('pages results and reports the full total', async () => {
    const { db, ctx } = fresh();
    for (let i = 1; i <= 5; i++) await insertStore(db, { id: i, slug: `s${i}` });

    const p1 = await getAllStoresAdmin(ctx, 1, 2);
    const p3 = await getAllStoresAdmin(ctx, 3, 2);
    expect(p1.stores).toHaveLength(2);
    expect(p3.stores).toHaveLength(1);
    expect(p1.total).toBe(5);
  });

  it('sorts by a whitelisted column in either direction, blanks last', async () => {
    const { db, ctx } = fresh();
    await insertStore(db, { id: 1, slug: 's1', name: 'B', city: 'Zurich' });
    await insertStore(db, { id: 2, slug: 's2', name: 'A', city: '' });
    await insertStore(db, { id: 3, slug: 's3', name: 'C', city: 'austin' });

    const asc = await getAllStoresAdmin(ctx, 1, 50, { sort: 'city', dir: 'asc' });
    const desc = await getAllStoresAdmin(ctx, 1, 50, { sort: 'city', dir: 'desc' });
    expect(asc.stores.map((s) => s.id)).toEqual([3, 1, 2]);
    expect(desc.stores.map((s) => s.id)).toEqual([1, 3, 2]);
  });

  it('filters by country and counts only matching stores', async () => {
    const { db, ctx } = fresh();
    await insertStore(db, { id: 1, slug: 's1', country: 'US' });
    await insertStore(db, { id: 2, slug: 's2', country: 'CA' });
    await insertStore(db, { id: 3, slug: 's3', country: 'US' });

    const { stores, total } = await getAllStoresAdmin(ctx, 1, 50, { country: 'US' });
    expect(stores.map((s) => s.id).sort()).toEqual([1, 3]);
    expect(total).toBe(2);
  });

  it('filters by status, combined with country', async () => {
    const { db, ctx } = fresh();
    await insertStore(db, { id: 1, slug: 's1', country: 'US', active: 1 });
    await insertStore(db, { id: 2, slug: 's2', country: 'US', active: 0 });
    await insertStore(db, { id: 3, slug: 's3', country: 'CA', active: 0 });

    const inactive = await getAllStoresAdmin(ctx, 1, 50, { status: 'inactive' });
    expect(inactive.stores.map((s) => s.id).sort()).toEqual([2, 3]);
    expect(inactive.total).toBe(2);

    const usActive = await getAllStoresAdmin(ctx, 1, 50, { country: 'US', status: 'active' });
    expect(usActive.stores.map((s) => s.id)).toEqual([1]);
    expect(usActive.total).toBe(1);
  });

  it('searches name, city and region case-insensitively, combined with filters', async () => {
    const { db, ctx } = fresh();
    await insertStore(db, { id: 1, slug: 's1', name: 'Blue Moon Goods', city: 'Austin', state_region: 'TX' });
    await insertStore(db, { id: 2, slug: 's2', name: 'Harbor', city: 'Moonachie', state_region: 'NJ', active: 0 });
    await insertStore(db, { id: 3, slug: 's3', name: 'Other', city: 'Paris', state_region: 'Île-de-France', country: 'FR' });

    const moon = await getAllStoresAdmin(ctx, 1, 50, { q: '  MOON ' });
    expect(moon.stores.map((s) => s.id).sort()).toEqual([1, 2]);
    expect(moon.total).toBe(2);

    const region = await getAllStoresAdmin(ctx, 1, 50, { q: 'de-france' });
    expect(region.stores.map((s) => s.id)).toEqual([3]);

    const activeMoon = await getAllStoresAdmin(ctx, 1, 50, { q: 'moon', status: 'active' });
    expect(activeMoon.stores.map((s) => s.id)).toEqual([1]);
  });

  it('treats LIKE wildcards in the search literally', async () => {
    const { db, ctx } = fresh();
    await insertStore(db, { id: 1, slug: 's1', name: '100% Cotton' });
    await insertStore(db, { id: 2, slug: 's2', name: '1000 Threads' });
    await insertStore(db, { id: 3, slug: 's3', name: 'a_b' });

    expect((await getAllStoresAdmin(ctx, 1, 50, { q: '100%' })).stores.map((s) => s.id)).toEqual([1]);
    expect((await getAllStoresAdmin(ctx, 1, 50, { q: '_' })).stores.map((s) => s.id)).toEqual([3]);
  });
});

describe('setStoresActive', () => {
  it('updates only the given stores and reports how many changed', async () => {
    const { db, ctx } = fresh();
    await insertStore(db, { id: 1, slug: 's1', active: 1 });
    await insertStore(db, { id: 2, slug: 's2', active: 1 });
    await insertStore(db, { id: 3, slug: 's3', active: 0 });

    expect(await setStoresActive(ctx, [1, 3, 3], false)).toBe(1); // 3 was already inactive
    expect((await getStoreById(ctx, 1))!.active).toBe(0);
    expect((await getStoreById(ctx, 2))!.active).toBe(1);

    expect(await setStoresActive(ctx, [1, 2, 3], true)).toBe(2);
    expect((await getStoreStatusCounts(ctx)).inactive).toBe(0);
  });

  it('does nothing for an empty or invalid id list', async () => {
    const { db, ctx } = fresh();
    await insertStore(db, { id: 1, slug: 's1', active: 1 });
    expect(await setStoresActive(ctx, [], false)).toBe(0);
    expect(await setStoresActive(ctx, [NaN, -1, 0], false)).toBe(0);
    expect((await getStoreById(ctx, 1))!.active).toBe(1);
  });

  it('handles more ids than one statement can bind', async () => {
    const { db, ctx } = fresh();
    const ids = Array.from({ length: 150 }, (_, i) => i + 1);
    for (const id of ids) await insertStore(db, { id, slug: `s${id}` });
    expect(await setStoresActive(ctx, ids, false)).toBe(150);
    expect((await getStoreStatusCounts(ctx)).inactive).toBe(150);
  });
});

describe('getStoreStatusCounts', () => {
  it('counts active and inactive stores, optionally within a country', async () => {
    const { db, ctx } = fresh();
    await insertStore(db, { id: 1, slug: 's1', country: 'US', active: 1 });
    await insertStore(db, { id: 2, slug: 's2', country: 'US', active: 0 });
    await insertStore(db, { id: 3, slug: 's3', country: 'CA', active: 1 });

    expect(await getStoreStatusCounts(ctx)).toEqual({ total: 3, active: 2, inactive: 1 });
    expect(await getStoreStatusCounts(ctx, 'US')).toEqual({ total: 2, active: 1, inactive: 1 });
    expect(await getStoreStatusCounts(ctx, 'FR')).toEqual({ total: 0, active: 0, inactive: 0 });
  });

  it('applies the search term to the counts', async () => {
    const { db, ctx } = fresh();
    await insertStore(db, { id: 1, slug: 's1', name: 'Alpha', active: 1 });
    await insertStore(db, { id: 2, slug: 's2', name: 'Alphabet', active: 0 });
    await insertStore(db, { id: 3, slug: 's3', name: 'Beta', active: 1 });

    expect(await getStoreStatusCounts(ctx, undefined, 'alpha')).toEqual({ total: 2, active: 1, inactive: 1 });
  });
});

describe('getStoreCountries', () => {
  it('returns distinct countries in order', async () => {
    const { db, ctx } = fresh();
    await insertStore(db, { id: 1, slug: 's1', country: 'US' });
    await insertStore(db, { id: 2, slug: 's2', country: 'CA' });
    await insertStore(db, { id: 3, slug: 's3', country: 'US' });

    expect(await getStoreCountries(ctx)).toEqual(['CA', 'US']);
  });
});

describe('getLinkedStoresForBrand', () => {
  it('pages only the brand\'s linked stores and reports the total', async () => {
    const { db, ctx } = fresh();
    await insertBrand(db, { id: 1 });
    for (let i = 1; i <= 5; i++) await insertStore(db, { id: i, slug: `s${i}` });
    for (const sid of [1, 2, 3]) await linkBrandStore(ctx, 1, sid);

    const p1 = await getLinkedStoresForBrand(ctx, 1, 1, 2);
    const p2 = await getLinkedStoresForBrand(ctx, 1, 2, 2);
    expect(p1.stores).toHaveLength(2);
    expect(p2.stores).toHaveLength(1);
    expect(p1.total).toBe(3);
  });
});

describe('admin collab editing', () => {
  async function setup() {
    const { db, ctx } = fresh();
    await insertBrand(db, { id: 1, name: 'sacai', slug: 'sacai' });
    await insertBrand(db, { id: 2, name: 'Carhartt WIP', slug: 'carhartt-wip' });
    await insertStore(db, { id: 1, name: '10 Corso Como', slug: 'corso' });
    await linkBrandStore(ctx, 1, 1);
    await linkBrandStore(ctx, 2, 1);
    return { db, ctx };
  }

  it('toggles mainline on one link', async () => {
    const { ctx } = await setup();
    await setBrandStoreMainline(ctx, 1, 1, false);
    expect((await getLinkedStoresForBrand(ctx, 1)).stores[0].mainline).toBe(0);
    expect((await getLinkedStoresForBrand(ctx, 2)).stores[0].mainline).toBe(1);
    await setBrandStoreMainline(ctx, 1, 1, true);
    expect((await getLinkedStoresForBrand(ctx, 1)).stores[0].mainline).toBe(1);
  });

  it('adds collabs, matching tracked partners by slug or name, and ignores repeats', async () => {
    const { ctx } = await setup();
    await addBrandStoreCollab(ctx, 1, 1, 'carhartt wip', false);
    await addBrandStoreCollab(ctx, 1, 1, "Levi's", false);
    await addBrandStoreCollab(ctx, 1, 1, '', true);
    await addBrandStoreCollab(ctx, 1, 1, '', true); // already there
    await addBrandStoreCollab(ctx, 1, 1, '   ', false); // blank partner: nothing
    await addBrandStoreCollab(ctx, 1, 99, 'Nobody', false); // not linked: nothing

    const collabs = (await getLinkedStoresForBrand(ctx, 1)).stores[0].collabs;
    expect(collabs.map(c => [c.partner_name, c.partner_brand_id, c.store_exclusive])).toEqual([
      ['Carhartt WIP', 2, 0], ["Levi's", null, 0], ['10 Corso Como', null, 1],
    ]);
  });

  it('removes a collab only through its own brand', async () => {
    const { ctx } = await setup();
    await addBrandStoreCollab(ctx, 1, 1, 'Carhartt WIP', false);
    const [c] = (await getLinkedStoresForBrand(ctx, 1)).stores[0].collabs;
    await removeBrandStoreCollab(ctx, 2, c.id); // wrong brand
    expect((await getLinkedStoresForBrand(ctx, 1)).stores[0].collabs).toHaveLength(1);
    await removeBrandStoreCollab(ctx, 1, c.id);
    expect((await getLinkedStoresForBrand(ctx, 1)).stores[0].collabs).toHaveLength(0);
  });
});

describe('searchStoresToLink', () => {
  it('matches name or city, skipping linked and inactive stores', async () => {
    const { db, ctx } = fresh();
    await insertBrand(db, { id: 1 });
    await insertStore(db, { id: 1, slug: 's1', city: 'Portland' });
    await insertStore(db, { id: 2, slug: 's2', city: 'Portland' });
    await insertStore(db, { id: 3, slug: 's3', city: 'Portland', active: 0 });
    await insertStore(db, { id: 4, slug: 's4', city: 'Seattle' });
    await linkBrandStore(ctx, 1, 1);

    const matches = await searchStoresToLink(ctx, 1, 'portland');
    expect(matches.map((s) => s.id)).toEqual([2]);
  });

  it('returns nothing for a blank query', async () => {
    const { ctx } = fresh();
    expect(await searchStoresToLink(ctx, 1, '  ')).toEqual([]);
  });
});

describe('createStore', () => {
  it('inserts and returns id with defaults (country=US, is_online_only=0)', async () => {
    const { db, ctx } = fresh();
    const id = await createStore(ctx, { name: 'New Store', slug: 'new-store' });
    expect(typeof id).toBe('number');
    const store = await getStoreById(ctx, id);
    expect(store?.country).toBe('US');
    expect(store?.is_online_only).toBe(0);
  });
});

describe('updateStore', () => {
  it('updates fields', async () => {
    const { db, ctx } = fresh();
    const id = await createStore(ctx, { name: 'Original Store', slug: 'orig-store' });
    await updateStore(ctx, id, { name: 'Renamed Store', country: 'CA' });
    const store = await getStoreById(ctx, id);
    expect(store?.name).toBe('Renamed Store');
    expect(store?.country).toBe('CA');
  });
});

describe('deleteStore', () => {
  it('soft-deletes (sets active=0, does not hard-delete)', async () => {
    const { db, ctx } = fresh();
    const id = await createStore(ctx, { name: 'Temp', slug: 'temp' });
    await deleteStore(ctx, id);

    const store = await getStoreById(ctx, id);
    expect(store).not.toBeNull();
    expect(store!.active).toBe(0);

    const active = await getAllStores(ctx);
    expect(active.find(s => s.id === id)).toBeUndefined();
  });
});

// ─── Links + Logs ─────────────────────────────────────────────

describe('linkBrandStore', () => {
  it('creates brand_stores row with confirmed=1, source=manual', async () => {
    const { db, ctx } = fresh();
    await insertBrand(db, { id: 1 });
    await insertStore(db, { id: 1 });
    await linkBrandStore(ctx, 1, 1);

    const row = await db.prepare(
      `SELECT confirmed, source FROM brand_stores WHERE brand_id = 1 AND store_id = 1`
    ).first<{ confirmed: number; source: string }>();
    expect(row?.confirmed).toBe(1);
    expect(row?.source).toBe('manual');
  });

  it('INSERT OR IGNORE on duplicate — no error, no duplicate row', async () => {
    const { db, ctx } = fresh();
    await insertBrand(db, { id: 1 });
    await insertStore(db, { id: 1 });
    await linkBrandStore(ctx, 1, 1);
    await linkBrandStore(ctx, 1, 1); // should not throw

    const result = await db.prepare(
      `SELECT COUNT(*) as cnt FROM brand_stores WHERE brand_id = 1 AND store_id = 1`
    ).first<{ cnt: number }>();
    expect(result?.cnt).toBe(1);
  });
});

describe('unlinkBrandStore', () => {
  it('removes the brand_stores row', async () => {
    const { db, ctx } = fresh();
    await insertBrand(db, { id: 1 });
    await insertStore(db, { id: 1 });
    await linkBrandStore(ctx, 1, 1);
    await unlinkBrandStore(ctx, 1, 1);

    const row = await db.prepare(
      `SELECT id FROM brand_stores WHERE brand_id = 1 AND store_id = 1`
    ).first();
    expect(row).toBeNull();
  });
});

describe('getRecentScrapeLogs', () => {
  it('returns logs with brand_name joined', async () => {
    const { db, ctx } = fresh();
    await insertBrand(db, { id: 1, name: 'Acme', slug: 'acme' });
    await db.prepare(
      `INSERT INTO scrape_logs (brand_id, status, stores_found, stores_added, message)
       VALUES (1, 'success', 5, 2, 'done')`
    ).run();

    const logs = await getRecentScrapeLogs(ctx, 10);
    expect(logs.results).toHaveLength(1);
    expect((logs.results[0] as any).brand_name).toBe('Acme');
    expect((logs.results[0] as any).status).toBe('success');
  });

  it('respects the limit parameter', async () => {
    const { db, ctx } = fresh();
    for (let i = 0; i < 5; i++) {
      await db.prepare(
        `INSERT INTO scrape_logs (status, stores_found, stores_added) VALUES ('success', 0, 0)`
      ).run();
    }

    const logs = await getRecentScrapeLogs(ctx, 3);
    expect(logs.results).toHaveLength(3);
  });
});

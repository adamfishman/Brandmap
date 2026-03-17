import { parseTags } from "./types";
function getDB(context) {
    return context.cloudflare.env.DB;
}
// ── Brands ──────────────────────────────────────────────────
export async function getAllBrands(context) {
    const db = getDB(context);
    const brands = await db.prepare(`SELECT * FROM brands WHERE active = 1 ORDER BY name ASC`).all();
    return brands.results.map(b => ({
        ...b,
        stores: [],
        parsedTags: parseTags(b.tags),
    }));
}
export async function getBrandBySlug(context, slug) {
    const db = getDB(context);
    const brand = await db.prepare(`SELECT * FROM brands WHERE slug = ? AND active = 1`).bind(slug).first();
    if (!brand)
        return null;
    const stores = await db.prepare(`
    SELECT s.* FROM stores s
    JOIN brand_stores bs ON bs.store_id = s.id
    WHERE bs.brand_id = ? AND s.active = 1
    ORDER BY s.country, s.state_region, s.city
  `).bind(brand.id).all();
    return {
        ...brand,
        stores: stores.results,
        parsedTags: parseTags(brand.tags),
    };
}
export async function getBrandById(context, id) {
    const db = getDB(context);
    return db.prepare(`SELECT * FROM brands WHERE id = ?`).bind(id).first();
}
export async function deleteBrand(context, id) {
    const db = getDB(context);
    await db.prepare(`UPDATE brands SET active = 0, updated_at = datetime('now') WHERE id = ?`).bind(id).run();
}
export async function getAllBrandsAdmin(context) {
    const db = getDB(context);
    const result = await db.prepare(`SELECT * FROM brands ORDER BY name ASC`).all();
    return result.results;
}
export async function createBrand(context, data) {
    const db = getDB(context);
    const result = await db.prepare(`
    INSERT INTO brands (name, slug, website_url, store_locator_url, scrape_strategy,
      sustainability_notes, tags, active, include_in_global)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
  `).bind(data.name, data.slug, data.website_url ?? null, data.store_locator_url ?? null, data.scrape_strategy ?? "manual", data.sustainability_notes ?? null, data.tags ?? "[]", data.include_in_global ?? 1).run();
    return result.meta.last_row_id;
}
export async function updateBrand(context, id, data) {
    const db = getDB(context);
    await db.prepare(`
    UPDATE brands SET
      name = ?, website_url = ?, store_locator_url = ?,
      scrape_strategy = ?, sustainability_notes = ?,
      tags = ?, active = ?, include_in_global = ?,
      updated_at = datetime('now')
    WHERE id = ?
  `).bind(data.name, data.website_url ?? null, data.store_locator_url ?? null, data.scrape_strategy ?? "manual", data.sustainability_notes ?? null, data.tags ?? "[]", data.active ?? 1, data.include_in_global ?? 1, id).run();
}
// ── Stores ───────────────────────────────────────────────────
export async function getAllStores(context) {
    const db = getDB(context);
    const stores = await db.prepare(`SELECT * FROM stores WHERE active = 1 ORDER BY country, state_region, city`).all();
    return stores.results.map(s => ({ ...s, brands: [] }));
}
export async function getStoreBySlug(context, slug) {
    const db = getDB(context);
    const store = await db.prepare(`SELECT * FROM stores WHERE slug = ? AND active = 1`).bind(slug).first();
    if (!store)
        return null;
    const brands = await db.prepare(`
    SELECT b.* FROM brands b
    JOIN brand_stores bs ON bs.brand_id = b.id
    WHERE bs.store_id = ? AND b.active = 1
    ORDER BY b.name
  `).bind(store.id).all();
    return { ...store, brands: brands.results };
}
export async function getStoresNearCity(context, city, radiusKm = 100) {
    // Geocode city via simple lookup, then filter by bounding box
    // For now return all stores in matching city/state (simple version)
    const db = getDB(context);
    const stores = await db.prepare(`
    SELECT s.* FROM stores s
    WHERE s.active = 1
      AND (lower(s.city) LIKE lower(?) OR lower(s.state_region) LIKE lower(?))
    ORDER BY s.city
  `).bind(`%${city}%`, `%${city}%`).all();
    return stores.results.map(s => ({ ...s, brands: [] }));
}
export async function getStoreById(context, id) {
    const db = getDB(context);
    return db.prepare(`SELECT * FROM stores WHERE id = ?`).bind(id).first();
}
export async function getAllStoresAdmin(context) {
    const db = getDB(context);
    const result = await db.prepare(`SELECT * FROM stores ORDER BY country, state_region, city, name`).all();
    return result.results;
}
export async function updateStore(context, id, data) {
    const db = getDB(context);
    await db.prepare(`
    UPDATE stores SET
      name = ?, address = ?, city = ?, state_region = ?, country = ?,
      postal_code = ?, lat = ?, lng = ?, website_url = ?, phone = ?,
      hours = ?, is_online_only = ?, active = ?,
      updated_at = datetime('now')
    WHERE id = ?
  `).bind(data.name, data.address ?? null, data.city ?? null, data.state_region ?? null, data.country ?? "US", data.postal_code ?? null, data.lat ?? null, data.lng ?? null, data.website_url ?? null, data.phone ?? null, data.hours ?? null, data.is_online_only ?? 0, data.active ?? 1, id).run();
}
export async function deleteStore(context, id) {
    const db = getDB(context);
    await db.prepare(`UPDATE stores SET active = 0, updated_at = datetime('now') WHERE id = ?`).bind(id).run();
}
export async function createStore(context, data) {
    const db = getDB(context);
    const result = await db.prepare(`
    INSERT INTO stores (name, slug, address, city, state_region, country,
      postal_code, lat, lng, website_url, phone, hours, is_online_only, active)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `).bind(data.name, data.slug, data.address ?? null, data.city ?? null, data.state_region ?? null, data.country ?? "US", data.postal_code ?? null, data.lat ?? null, data.lng ?? null, data.website_url ?? null, data.phone ?? null, data.hours ?? null, data.is_online_only ?? 0).run();
    return result.meta.last_row_id;
}
// ── Brand<->Store links ──────────────────────────────────────
export async function linkBrandStore(context, brandId, storeId) {
    const db = getDB(context);
    await db.prepare(`INSERT OR IGNORE INTO brand_stores (brand_id, store_id, confirmed, source) VALUES (?, ?, 1, 'manual')`).bind(brandId, storeId).run();
}
export async function unlinkBrandStore(context, brandId, storeId) {
    const db = getDB(context);
    await db.prepare(`DELETE FROM brand_stores WHERE brand_id = ? AND store_id = ?`).bind(brandId, storeId).run();
}
export async function getAllStoresWithBrands(context) {
    const db = getDB(context);
    const stores = await db.prepare(`SELECT * FROM stores WHERE active = 1 AND lat IS NOT NULL AND lng IS NOT NULL ORDER BY country, state_region, city`).all();
    if (stores.results.length === 0)
        return [];
    const links = await db.prepare(`
    SELECT bs.store_id, b.id, b.name, b.slug, b.tags, b.sustainability_notes,
           b.website_url, b.store_locator_url, b.scrape_strategy, b.active,
           b.last_scraped_at, b.created_at, b.updated_at
    FROM brand_stores bs
    JOIN brands b ON b.id = bs.brand_id
    WHERE b.active = 1
    ORDER BY b.name
  `).all();
    const brandsByStore = new Map();
    for (const row of links.results) {
        const { store_id, ...brand } = row;
        if (!brandsByStore.has(store_id))
            brandsByStore.set(store_id, []);
        brandsByStore.get(store_id).push(brand);
    }
    return stores.results.map(s => ({
        ...s,
        brands: brandsByStore.get(s.id) ?? [],
    }));
}
// ── Scrape logs ──────────────────────────────────────────────
export async function getRecentScrapeLogs(context, limit = 50) {
    const db = getDB(context);
    return db.prepare(`
    SELECT sl.*, b.name as brand_name
    FROM scrape_logs sl
    LEFT JOIN brands b ON b.id = sl.brand_id
    ORDER BY sl.ran_at DESC
    LIMIT ?
  `).bind(limit).all();
}

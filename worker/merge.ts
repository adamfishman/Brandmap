/**
 * Merging duplicate rows: a store or brand into its twin. Used by the duplicate cleanup
 * (worker/duplicates.ts, /admin/duplicates) and by enrichment (a discovered brand that
 * turns out to be one we have).
 *
 * The loser is kept, inactive, with merged_into_id set, so its old URL redirects and a
 * later scrape that names it lands on the survivor. Each merge is logged in `merges` with
 * a JSON snapshot of the loser, its links and collabs, and of the survivor's fields and
 * shared links the merge may change, taken in the same batch before anything moves. Each list in
 * it is wrapped in json(): newer SQLite (3.5x, as in better-sqlite3 13.2) no longer keeps a
 * subquery's json_group_array as JSON inside json_object, and would save it as a quoted string. Each merge is one list of statements, so several can share one D1 batch:
 * all or nothing, and one subrequest.
 */

import type { Env } from "./index";
import { brandMatchKey } from "../app/lib/match";

type DB = Pick<Env, "DB">["DB"];

export interface MergeMeta {
  tier: string;          // the rule that matched: S1, S3, B1, ... or 'manual'
  reason?: string;
  method: "auto" | "admin" | "enrich";
}

// ── Brands ──────────────────────────────────────────────────

export function brandMergeStatements(db: DB, loserId: number, survivorId: number, meta: MergeMeta): D1PreparedStatement[] {
  if (loserId === survivorId) throw new Error("can't merge a brand into itself");
  return [
    db.prepare(`
      INSERT INTO merges (kind, loser_id, survivor_id, tier, reason, method, snapshot)
      SELECT 'brand', b.id, ?, ?, ?, ?, json_object(
        'brand', json_object('name', b.name, 'slug', b.slug, 'active', b.active, 'review_status', b.review_status,
          'include_in_global', b.include_in_global, 'website_url', b.website_url, 'instagram_url', b.instagram_url,
          'store_locator_url', b.store_locator_url, 'sustainability_notes', b.sustainability_notes,
          'scrape_strategy', b.scrape_strategy, 'tags', b.tags),
        'links', json((SELECT json_group_array(json_object('store_id', store_id, 'confirmed', confirmed, 'source', source,
          'relationship', relationship, 'mainline', mainline, 'created_at', created_at)) FROM brand_stores WHERE brand_id = b.id)),
        'collabs', json((SELECT json_group_array(json_object('store_id', bs.store_id, 'partner_name', c.partner_name,
          'partner_brand_id', c.partner_brand_id)) FROM brand_store_collabs c JOIN brand_stores bs ON bs.id = c.brand_store_id
          WHERE bs.brand_id = b.id)),
        'partner_of', json((SELECT json_group_array(id) FROM brand_store_collabs WHERE partner_brand_id = b.id)),
        -- The survivor's fields and shared links as they were, since the merge below may change them
        'survivor', json_object('website_url', v.website_url, 'instagram_url', v.instagram_url,
          'store_locator_url', v.store_locator_url, 'sustainability_notes', v.sustainability_notes, 'tags', v.tags,
          'review_status', v.review_status, 'active', v.active, 'include_in_global', v.include_in_global,
          'scrape_strategy', v.scrape_strategy),
        'survivor_links', json((SELECT json_group_array(json_object('store_id', t.store_id, 'confirmed', t.confirmed,
          'mainline', t.mainline, 'relationship', t.relationship)) FROM brand_stores t
          WHERE t.brand_id = v.id AND t.store_id IN (SELECT store_id FROM brand_stores WHERE brand_id = b.id))))
      FROM brands b, brands v WHERE b.id = ? AND v.id = ?
    `).bind(survivorId, meta.tier, meta.reason ?? null, meta.method, loserId, survivorId),
    // Links keep their created_at, so the Stats page doesn't count moved links as new
    db.prepare(`
      INSERT OR IGNORE INTO brand_stores (brand_id, store_id, confirmed, source, relationship, mainline, created_at)
      SELECT ?, store_id, confirmed, source, relationship, mainline, created_at FROM brand_stores WHERE brand_id = ?
    `).bind(survivorId, loserId),
    // Where both had the store: confirmed, main line and "own shop" carry over if either had
    // them, as in a store merge
    db.prepare(`
      UPDATE brand_stores SET
        confirmed = MAX(brand_stores.confirmed, d.confirmed),
        mainline = MAX(brand_stores.mainline, d.mainline),
        relationship = CASE WHEN d.relationship = 'own' THEN 'own' ELSE brand_stores.relationship END
      FROM (SELECT store_id, confirmed, mainline, relationship FROM brand_stores WHERE brand_id = ?) AS d
      WHERE brand_stores.brand_id = ? AND brand_stores.store_id = d.store_id
    `).bind(loserId, survivorId),
    // Collabs move onto the survivor's links before the loser's links are deleted
    db.prepare(`
      UPDATE OR IGNORE brand_store_collabs SET brand_store_id = (
        SELECT t.id FROM brand_stores t JOIN brand_stores d ON d.store_id = t.store_id
        WHERE d.id = brand_store_collabs.brand_store_id AND t.brand_id = ?
      )
      WHERE brand_store_id IN (SELECT id FROM brand_stores WHERE brand_id = ?)
    `).bind(survivorId, loserId),
    db.prepare(`UPDATE brand_store_collabs SET partner_brand_id = ? WHERE partner_brand_id = ?`).bind(survivorId, loserId),
    db.prepare(`DELETE FROM brand_stores WHERE brand_id = ?`).bind(loserId),
    // Links an admin removed stay removed under the survivor, unless it has the store itself
    db.prepare(`
      INSERT OR IGNORE INTO link_reviews (brand_id, store_id, decision, reviewed_at)
      SELECT ?, r.store_id, r.decision, r.reviewed_at FROM link_reviews r
      WHERE r.brand_id = ? AND r.decision = 'removed'
        AND NOT EXISTS (SELECT 1 FROM brand_stores t WHERE t.brand_id = ? AND t.store_id = r.store_id)
    `).bind(survivorId, loserId, survivorId),
    // The survivor keeps what it has and takes what only the loser had
    db.prepare(`
      UPDATE brands SET
        website_url = COALESCE(NULLIF(brands.website_url, ''), NULLIF(l.website_url, '')),
        instagram_url = COALESCE(NULLIF(brands.instagram_url, ''), NULLIF(l.instagram_url, '')),
        store_locator_url = COALESCE(NULLIF(brands.store_locator_url, ''), NULLIF(l.store_locator_url, '')),
        sustainability_notes = COALESCE(NULLIF(brands.sustainability_notes, ''), NULLIF(l.sustainability_notes, '')),
        tags = CASE WHEN brands.tags = '[]' OR brands.tags IS NULL THEN COALESCE(l.tags, '[]') ELSE brands.tags END,
        -- Merging a curated brand into a discovered one must not unpublish it: the survivor
        -- becomes curated, public and scraped if the loser was
        review_status = CASE WHEN l.review_status IS NULL THEN NULL ELSE brands.review_status END,
        active = MAX(brands.active, l.active),
        include_in_global = MAX(brands.include_in_global, l.include_in_global),
        scrape_strategy = CASE WHEN brands.scrape_strategy = 'manual' THEN l.scrape_strategy ELSE brands.scrape_strategy END,
        updated_at = datetime('now')
      FROM (SELECT * FROM brands WHERE id = ?) AS l
      WHERE brands.id = ?
    `).bind(loserId, survivorId),
    db.prepare(`
      UPDATE brands SET active = 0, include_in_global = 0, review_status = 'merged', merged_into_id = ?,
        updated_at = datetime('now')
      WHERE id = ?
    `).bind(survivorId, loserId),
    // Rows merged into the loser earlier now point at the final survivor
    db.prepare(`UPDATE brands SET merged_into_id = ? WHERE merged_into_id = ?`).bind(survivorId, loserId),
  ];
}

export async function mergeBrandInto(
  env: Pick<Env, "DB">, loserId: number, survivorId: number, meta: MergeMeta = { tier: "manual", method: "admin" },
): Promise<void> {
  await env.DB.batch(brandMergeStatements(env.DB, loserId, survivorId, meta));
}

// Another brand with the same match key ("Fullcount" for "Full Count"), not rejected or
// merged: curated first, then the oldest. Null when the name has no key or no twin.
export async function findBrandTwinByKey(
  env: Pick<Env, "DB">, name: string, excludeId: number,
): Promise<{ id: number; name: string } | null> {
  const key = brandMatchKey(name);
  if (!key) return null;
  return env.DB.prepare(`
    SELECT id, name FROM brands
    WHERE match_key = ? AND id != ? AND (review_status IS NULL OR review_status = 'pending')
    ORDER BY review_status IS NOT NULL, id LIMIT 1
  `).bind(key, excludeId).first<{ id: number; name: string }>();
}

// ── Stores ──────────────────────────────────────────────────

export function storeMergeStatements(db: DB, loserId: number, survivorId: number, meta: MergeMeta): D1PreparedStatement[] {
  if (loserId === survivorId) throw new Error("can't merge a store into itself");
  return [
    db.prepare(`
      INSERT INTO merges (kind, loser_id, survivor_id, tier, reason, method, snapshot)
      SELECT 'store', s.id, ?, ?, ?, ?, json_object(
        'store', json_object('name', s.name, 'slug', s.slug, 'address', s.address, 'city', s.city,
          'state_region', s.state_region, 'country', s.country, 'postal_code', s.postal_code, 'lat', s.lat, 'lng', s.lng,
          'geocode_status', s.geocode_status, 'website_url', s.website_url, 'instagram_url', s.instagram_url,
          'phone', s.phone, 'hours', s.hours, 'google_place_id', s.google_place_id, 'osm_id', s.osm_id, 'active', s.active),
        'links', json((SELECT json_group_array(json_object('brand_id', brand_id, 'confirmed', confirmed, 'source', source,
          'relationship', relationship, 'mainline', mainline, 'created_at', created_at)) FROM brand_stores WHERE store_id = s.id)),
        'collabs', json((SELECT json_group_array(json_object('brand_id', bs.brand_id, 'partner_name', c.partner_name,
          'partner_brand_id', c.partner_brand_id, 'store_exclusive', c.store_exclusive)) FROM brand_store_collabs c
          JOIN brand_stores bs ON bs.id = c.brand_store_id WHERE bs.store_id = s.id)),
        -- The survivor's fields and shared links as they were, since the merge below may change them
        'survivor', json_object('address', v.address, 'city', v.city, 'state_region', v.state_region,
          'postal_code', v.postal_code, 'lat', v.lat, 'lng', v.lng, 'geocode_status', v.geocode_status,
          'website_url', v.website_url, 'instagram_url', v.instagram_url, 'phone', v.phone, 'hours', v.hours,
          'google_place_id', v.google_place_id, 'osm_id', v.osm_id, 'match_key', v.match_key, 'city_key', v.city_key),
        'survivor_links', json((SELECT json_group_array(json_object('brand_id', t.brand_id, 'confirmed', t.confirmed,
          'mainline', t.mainline, 'relationship', t.relationship)) FROM brand_stores t
          WHERE t.store_id = v.id AND t.brand_id IN (SELECT brand_id FROM brand_stores WHERE store_id = s.id))))
      FROM stores s, stores v WHERE s.id = ? AND v.id = ?
    `).bind(survivorId, meta.tier, meta.reason ?? null, meta.method, loserId, survivorId),
    db.prepare(`
      INSERT OR IGNORE INTO brand_stores (brand_id, store_id, confirmed, source, relationship, mainline, created_at)
      SELECT brand_id, ?, confirmed, source, relationship, mainline, created_at FROM brand_stores WHERE store_id = ?
    `).bind(survivorId, loserId),
    // Where both had the brand: confirmed, main line and "own shop" carry over if either had them
    db.prepare(`
      UPDATE brand_stores SET
        confirmed = MAX(brand_stores.confirmed, d.confirmed),
        mainline = MAX(brand_stores.mainline, d.mainline),
        relationship = CASE WHEN d.relationship = 'own' THEN 'own' ELSE brand_stores.relationship END
      FROM (SELECT brand_id, confirmed, mainline, relationship FROM brand_stores WHERE store_id = ?) AS d
      WHERE brand_stores.store_id = ? AND brand_stores.brand_id = d.brand_id
    `).bind(loserId, survivorId),
    db.prepare(`
      UPDATE OR IGNORE brand_store_collabs SET brand_store_id = (
        SELECT t.id FROM brand_stores t JOIN brand_stores d ON d.brand_id = t.brand_id
        WHERE d.id = brand_store_collabs.brand_store_id AND t.store_id = ?
      )
      WHERE brand_store_id IN (SELECT id FROM brand_stores WHERE store_id = ?)
    `).bind(survivorId, loserId),
    db.prepare(`DELETE FROM brand_stores WHERE store_id = ?`).bind(loserId),
    // Links an admin removed stay removed under the survivor, unless it has the brand itself
    db.prepare(`
      INSERT OR IGNORE INTO link_reviews (brand_id, store_id, decision, reviewed_at)
      SELECT r.brand_id, ?, r.decision, r.reviewed_at FROM link_reviews r
      WHERE r.store_id = ? AND r.decision = 'removed'
        AND NOT EXISTS (SELECT 1 FROM brand_stores t WHERE t.store_id = ? AND t.brand_id = r.brand_id)
    `).bind(survivorId, loserId, survivorId),
    // The survivor keeps what it has and takes what only the loser had; coordinates come
    // over whole, and only when the survivor has none or the loser's are exact
    db.prepare(`
      UPDATE stores SET
        address = COALESCE(NULLIF(stores.address, ''), NULLIF(l.address, '')),
        city = COALESCE(NULLIF(stores.city, ''), NULLIF(l.city, '')),
        -- A store's match key depends on its city (the city is dropped from the end of its name),
        -- so taking a city clears both keys; the match_keys backfill recomputes them
        match_key = CASE WHEN NULLIF(stores.city, '') IS NULL AND NULLIF(l.city, '') IS NOT NULL THEN NULL ELSE stores.match_key END,
        city_key = CASE WHEN NULLIF(stores.city, '') IS NULL AND NULLIF(l.city, '') IS NOT NULL THEN NULL ELSE stores.city_key END,
        state_region = COALESCE(NULLIF(stores.state_region, ''), NULLIF(l.state_region, '')),
        postal_code = COALESCE(NULLIF(stores.postal_code, ''), NULLIF(l.postal_code, '')),
        website_url = COALESCE(NULLIF(stores.website_url, ''), NULLIF(l.website_url, '')),
        instagram_url = COALESCE(NULLIF(stores.instagram_url, ''), NULLIF(l.instagram_url, '')),
        phone = COALESCE(NULLIF(stores.phone, ''), NULLIF(l.phone, '')),
        hours = COALESCE(stores.hours, l.hours),
        google_place_id = COALESCE(stores.google_place_id, l.google_place_id),
        osm_id = COALESCE(stores.osm_id, l.osm_id),
        lat = CASE WHEN l.take_coords THEN l.lat ELSE stores.lat END,
        lng = CASE WHEN l.take_coords THEN l.lng ELSE stores.lng END,
        geocode_status = CASE WHEN l.take_coords THEN l.geocode_status ELSE stores.geocode_status END,
        updated_at = datetime('now')
      FROM (
        SELECT s.*, (s.lat IS NOT NULL AND s.lng IS NOT NULL AND (
          v.lat IS NULL OR v.lng IS NULL
          OR (s.geocode_status IN ('exact', 'manual') AND COALESCE(v.geocode_status, '') NOT IN ('exact', 'manual'))
        )) AS take_coords
        FROM stores s, stores v WHERE s.id = ? AND v.id = ?
      ) AS l
      WHERE stores.id = ?
    `).bind(loserId, survivorId, survivorId),
    db.prepare(`DELETE FROM store_match_candidates WHERE store_id = ? OR candidate_id = ?`).bind(loserId, loserId),
    db.prepare(`
      UPDATE stores SET active = 0, merged_into_id = ?, updated_at = datetime('now') WHERE id = ?
    `).bind(survivorId, loserId),
    db.prepare(`UPDATE stores SET merged_into_id = ? WHERE merged_into_id = ?`).bind(survivorId, loserId),
  ];
}

export async function mergeStoreInto(
  env: Pick<Env, "DB">, loserId: number, survivorId: number, meta: MergeMeta = { tier: "manual", method: "admin" },
): Promise<void> {
  await env.DB.batch(storeMergeStatements(env.DB, loserId, survivorId, meta));
}

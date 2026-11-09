/**
 * Merging duplicate rows. One brand merge, shared by enrichment (a discovered brand that
 * turns out to be one we have) and, later, the duplicate cleanup (Plan 1).
 */

import type { Env } from "./index";
import { brandMatchKey } from "../app/lib/match";

// Moves everything of `loserId` onto `survivorId`, then deletes the loser: store links
// (the survivor keeps the main line where either had it), collabs on those links, and
// collabs naming the loser as partner. One D1 batch, so a failure leaves nothing half-merged.
export async function mergeBrandInto(env: Pick<Env, "DB">, loserId: number, survivorId: number): Promise<void> {
  if (loserId === survivorId) throw new Error("can't merge a brand into itself");
  await env.DB.batch([
    env.DB.prepare(`
      INSERT OR IGNORE INTO brand_stores (brand_id, store_id, confirmed, source, relationship, mainline)
      SELECT ?, store_id, confirmed, source, relationship, mainline FROM brand_stores WHERE brand_id = ?
    `).bind(survivorId, loserId),
    // Where both had the store, the survivor carries the main line if either did
    env.DB.prepare(`
      UPDATE brand_stores SET mainline = 1
      WHERE brand_id = ? AND mainline = 0
        AND store_id IN (SELECT store_id FROM brand_stores WHERE brand_id = ? AND mainline = 1)
    `).bind(survivorId, loserId),
    // Collabs move onto the survivor's links before the delete below cascades them away
    env.DB.prepare(`
      UPDATE OR IGNORE brand_store_collabs SET brand_store_id = (
        SELECT t.id FROM brand_stores t JOIN brand_stores d ON d.store_id = t.store_id
        WHERE d.id = brand_store_collabs.brand_store_id AND t.brand_id = ?
      )
      WHERE brand_store_id IN (SELECT id FROM brand_stores WHERE brand_id = ?)
    `).bind(survivorId, loserId),
    // Collabs naming the loser as partner (the brand delete would null them)
    env.DB.prepare(`UPDATE brand_store_collabs SET partner_brand_id = ? WHERE partner_brand_id = ?`)
      .bind(survivorId, loserId),
    env.DB.prepare(`DELETE FROM brand_stores WHERE brand_id = ?`).bind(loserId),
    env.DB.prepare(`DELETE FROM brands WHERE id = ?`).bind(loserId),
  ]);
}

// Another brand with the same match key ("Fullcount" for "Full Count"), not rejected:
// curated first, then the oldest. Null when the name has no key or no twin.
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

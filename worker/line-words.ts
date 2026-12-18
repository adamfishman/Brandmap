/**
 * Learns line words from brand merges. When a copy was merged into a brand whose name it starts
 * with ("Shwood Eyewear" into Shwood), its extra words are counted in brand_line_words
 * (migration 0019). A word counted in two merges is dropped when new names are matched
 * (app/lib/match.ts, brandLineKey), so the next "Shwood Eyewear" finds Shwood by itself.
 *
 * Merges come from the admin pages and from SQL files run in the D1 console, so the daily cron
 * counts them here rather than at merge time. It reads only merges newer than the last one it
 * counted (by primary key), so a normal day reads a handful of rows.
 */

import type { Env } from "./index";
import { extraLineWords, LINE_WORDS } from "../app/lib/match";

const CHUNK = 500;
const SEEN = "brand_line_words_seen";

// Words counted in this many merges are dropped when matching
export const LEARNED_MIN_MERGES = 2;

export const LEARNED_WORDS_SQL = `SELECT word FROM brand_line_words WHERE merges >= ${LEARNED_MIN_MERGES}`;

interface MergeRow { id: number; copy: string | null; brand: string | null }

// The extra words each merge's copy had over its brand, counted once per merge
export function countLineWords(rows: { copy: string | null; brand: string | null }[]): Map<string, number> {
  const known = new Set<string>(LINE_WORDS);
  const counts = new Map<string, number>();
  for (const r of rows) {
    if (!r.copy || !r.brand) continue;
    for (const w of new Set(extraLineWords(r.copy, r.brand))) {
      if (!known.has(w)) counts.set(w, (counts.get(w) ?? 0) + 1);
    }
  }
  return counts;
}

export async function learnLineWords(env: Pick<Env, "DB">, limit = 2000): Promise<{ merges: number; words: number }> {
  const seen = await env.DB.prepare(`SELECT version FROM data_versions WHERE name = ?`).bind(SEEN).first<number>("version");
  if (seen === null) return { merges: 0, words: 0 }; // before migration 0019
  let last = seen, merges = 0, words = 0;
  while (merges < limit) {
    const { results } = await env.DB.prepare(`
      SELECT m.id, json_extract(m.snapshot, '$.brand.name') AS copy, b.name AS brand
      FROM merges m LEFT JOIN brands b ON b.id = m.survivor_id
      WHERE m.id > ? AND m.kind = 'brand' ORDER BY m.id LIMIT ?`).bind(last, CHUNK).all<MergeRow>();
    if (!results.length) break;
    const counts = countLineWords(results);
    last = results[results.length - 1].id;
    merges += results.length;
    words += counts.size;
    const rows = JSON.stringify([...counts].map(([w, n]) => ({ w, n })));
    // The word counts and the cursor move together, so a failed run counts nothing twice
    await env.DB.batch([
      ...(counts.size ? [env.DB.prepare(`
        INSERT INTO brand_line_words (word, merges)
        SELECT json_extract(value, '$.w'), json_extract(value, '$.n') FROM json_each(?) WHERE true
        ON CONFLICT(word) DO UPDATE SET merges = merges + excluded.merges, updated_at = datetime('now')`).bind(rows)] : []),
      env.DB.prepare(`UPDATE data_versions SET version = ? WHERE name = ?`).bind(last, SEEN),
    ]);
    if (results.length < CHUNK) break;
  }
  return { merges, words };
}

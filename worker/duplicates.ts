/**
 * Duplicate cleanup (Plan 1): finds stores and brands that are the same row twice, by the
 * match keys from app/lib/match.ts, and sorts them into tiers.
 *
 *   Auto (merged by "Run auto-merge" on /admin/duplicates):
 *     S1  stores with the same name key, country and city key
 *     S3  a store with no usable city, when only one city's store of that name is in the country
 *         and coordinates, where both have them, are within 25 km
 *     B1  brands with the same match key, without different websites
 *     B2  a garbled discovered brand ("g.gold") with no twin: rejected
 *     text  names, cities and addresses with HTML entities or mojibake, fixed in place, and
 *           street addresses run into names ("Mildblend Supply Co. 1342 N Milwaukee Ave") moved out
 *   Review (an admin merges or dismisses each pair):
 *     R-region  an S1 or S3 pair whose region codes differ (Portland OR / Portland ME)
 *     R-city    same name key, different city keys, exact coordinates within 1 km
 *     R-nocity  a store with no usable city where several branches of that name could be it,
 *               or an S3 pair whose coordinates are more than 25 km apart
 *     R-site    same website and city, one name key containing the other
 *     R-brand   brands with the same match key but different websites
 *     R-line    a pending brand that is another brand without a line's words ("CFCL Womens", "Shwood")
 *     R-digits  a pending brand whose digits read as letters give another brand ("LEf1JE" / Lefije)
 *     R-typo    a pending brand one letter from exactly one other brand, same first letter
 *     R-rejected  a pending brand whose name starts with a rejected brand's ("Nike ACG")
 *     R-scrape  pairs a scrape couldn't settle (store_match_candidates)
 *     R-osm     stores that OpenStreetMap places at the same shop (same stores.osm_id). Review
 *               only: a name search in a city can land two branches of a chain on one shop.
 *
 * Different city keys with nothing else in common are a chain's branches and left alone.
 * Plans are stars: a survivor is never also a loser, so a whole plan's merges can run in
 * any order, several to a D1 batch.
 */

import type { Env } from "./index";
import { brandLineKey, brandMatchKey, brandWordKey, cityKey, digitReadings, withinOneEdit, decodeEntities, distanceKm, pairKey, repairMojibake, sameBrandSpelling, storeMatchKey } from "../app/lib/match";
import { looksGarbled, ungarble } from "./store-brands";
import { hostOf } from "../app/lib/url";
import { splitStreetAddress } from "../app/lib/street-address";
import { brandMergeStatements, storeMergeStatements } from "./merge";
import { LEARNED_WORDS_SQL } from "./line-words";

type DB = Pick<Env, "DB">["DB"];

export interface StoreRow {
  id: number; name: string; city: string | null; state_region: string | null; address: string | null;
  country: string | null; match_key: string | null; city_key: string | null;
  lat: number | null; lng: number | null; geocode_status: string | null; website_url: string | null; links: number;
  osm_id?: string | null;
}

export interface BrandRow {
  id: number; name: string; review_status: string | null; match_key: string | null;
  website_url: string | null; links: number; review_note?: string | null;
}

export interface Side { id: number; name: string; where: string; links: number; website: string | null }

export interface Pair {
  kind: "store" | "brand";
  tier: string;
  reason: string;
  survivor: Side;  // suggested; an admin can flip it
  loser: Side;
}

export interface TextFix {
  kind: "store" | "brand"; id: number; name: string;
  set: Record<string, string | null>;  // changed columns, keys included
}

export interface DuplicatePlan {
  auto: Pair[];
  review: Pair[];
  rejects: { id: number; name: string; reason: string }[];
  textFixes: TextFix[];
}

const SAME_PLACE_KM = 1;
// An S3 store with no city is only merged automatically when it has no coordinates or they
// put it within this distance of the store it would merge into (one metro area)
const NO_CITY_MAX_KM = 25;
const EXACT = new Set(["exact", "manual"]);

// Distance between two stores, or null when either has no coordinates
function apartKm(a: StoreRow, b: StoreRow): number | null {
  if (a.lat === null || a.lng === null || b.lat === null || b.lng === null) return null;
  return distanceKm({ lat: a.lat, lng: a.lng }, { lat: b.lat, lng: b.lng });
}

// Two region codes that disagree ("OR" / "ME", "13" / "14"). Regions are compared only when
// both are clean ISO subdivision codes; older rows hold names ("Munich", "東京都") that can't be.
const REGION_CODE = /^[A-Z0-9]{1,3}$/;
export function regionsConflict(a: StoreRow, b: StoreRow): boolean {
  const ra = (a.state_region ?? "").trim(), rb = (b.state_region ?? "").trim();
  return REGION_CODE.test(ra) && REGION_CODE.test(rb) && ra !== rb;
}

export { pairKey };

function clean(s: string | null): string | null {
  return s === null ? null : repairMojibake(decodeEntities(s)).trim();
}

// Appends to a grouping map; pushing in place keeps grouping linear for a big chain
function addTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

const storeSide = (s: StoreRow): Side => ({
  id: s.id, name: s.name, where: [s.city, s.state_region, s.country].filter(Boolean).join(", "),
  links: s.links, website: s.website_url,
});
const brandSide = (b: BrandRow): Side => ({
  id: b.id, name: b.name, where: b.review_status === null ? "curated" : b.review_status, links: b.links, website: b.website_url,
});

// Exact coordinates first, then the most brand links, then a website, then the oldest
export function pickStoreSurvivor(rows: StoreRow[]): StoreRow {
  const rank = (s: StoreRow) => [
    EXACT.has(s.geocode_status ?? "") ? 1 : 0, s.lat !== null ? 1 : 0, s.links, s.website_url ? 1 : 0, -s.id,
  ];
  return [...rows].sort((a, b) => {
    const ra = rank(a), rb = rank(b);
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return rb[i] - ra[i];
    return 0;
  })[0];
}

// Curated first, then the most store links, then the oldest
export function pickBrandSurvivor(rows: BrandRow[]): BrandRow {
  return [...rows].sort((a, b) =>
    (a.review_status === null ? 0 : 1) - (b.review_status === null ? 0 : 1) || b.links - a.links || a.id - b.id)[0];
}

// Fixes entities and mojibake in place and recomputes keys; returns the fixes made
export function fixStoreText(rows: StoreRow[]): TextFix[] {
  const fixes: TextFix[] = [];
  for (const s of rows) {
    const set: Record<string, string | null> = {};
    for (const f of ["name", "city", "state_region", "address"] as const) {
      const v = clean(s[f]);
      if (v !== s[f] && (f !== "name" || v)) { set[f] = v; (s as any)[f] = v; }
    }
    // A street address run into the name ("Blue Owl Workshop 124 NW Canal St") goes to the
    // address field, so the name keys like the shop's other rows
    const split = s.name ? splitStreetAddress(s.name) : null;
    if (split) {
      set.name = s.name = split.name;
      if (!s.address?.trim()) set.address = s.address = split.address;
    }
    if (!Object.keys(set).length) continue;
    s.match_key = storeMatchKey(s.name, s.city) ?? "";
    s.city_key = cityKey(s.city);
    fixes.push({ kind: "store", id: s.id, name: s.name, set: { ...set, match_key: s.match_key, city_key: s.city_key } });
  }
  return fixes;
}

export function fixBrandText(rows: BrandRow[]): TextFix[] {
  const fixes: TextFix[] = [];
  for (const b of rows) {
    const name = clean(b.name);
    if (!name || name === b.name) continue;
    b.name = name;
    b.match_key = brandMatchKey(name) ?? "";
    fixes.push({ kind: "brand", id: b.id, name, set: { name, match_key: b.match_key } });
  }
  return fixes;
}

export function planStores(rows: StoreRow[], dismissed: Set<string>, logged: [number, number][] = []): { auto: Pair[]; review: Pair[] } {
  const auto: Pair[] = [];
  const review: Pair[] = [];
  const seen = new Set<string>();
  // True when the pair was added: a dismissed pair isn't, and its store stays in the other checks
  const add = (list: Pair[], tier: string, reason: string, survivor: StoreRow, loser: StoreRow): boolean => {
    const k = pairKey("store", survivor.id, loser.id);
    if (survivor.id === loser.id || dismissed.has(k) || seen.has(k)) return false;
    seen.add(k);
    list.push({ kind: "store", tier, reason, survivor: storeSide(survivor), loser: storeSide(loser) });
    return true;
  };
  const losers = new Set<number>();

  const groups = new Map<string, StoreRow[]>();
  for (const s of rows) {
    if (!s.match_key) continue;
    const g = `${s.match_key}|${(s.country ?? "").trim().toUpperCase()}`;
    addTo(groups, g, s);
  }

  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const byCity = new Map<string, StoreRow[]>();
    const noCity: StoreRow[] = [];
    for (const s of group) {
      if (s.city_key) addTo(byCity, s.city_key, s);
      else noCity.push(s);
    }

    const heads = new Map<string, StoreRow>();
    for (const [ck, rowsInCity] of byCity) {
      const head = pickStoreSurvivor(rowsInCity);
      heads.set(ck, head);
      for (const s of rowsInCity) {
        if (s === head) continue;
        if (regionsConflict(head, s)) {
          add(review, "R-region", `same name and city, regions differ (${head.state_region}, ${s.state_region})`, head, s);
          continue;
        }
        if (add(auto, "S1", "same name and city", head, s)) losers.add(s.id);
      }
    }

    if (noCity.length) {
      if (heads.size <= 1) {
        const head = heads.size ? [...heads.values()][0] : pickStoreSurvivor(noCity);
        for (const s of noCity) {
          if (s === head) continue;
          if (regionsConflict(head, s)) {
            add(review, "R-region", `no city, regions differ (${head.state_region}, ${s.state_region})`, head, s);
            continue;
          }
          // The name alone can't tell a generic "General Store" in Maine from one in Oregon:
          // coordinates that put them in different places send the pair to review
          const km = apartKm(head, s);
          if (km !== null && km > NO_CITY_MAX_KM) {
            add(review, "R-nocity", `no city, and ${Math.round(km)} km from the store of this name`, head, s);
            continue;
          }
          if (add(auto, "S3", heads.size ? "no city; the only store of this name in the country" : "same name, no city on either", head, s)) {
            losers.add(s.id);
          }
        }
      } else {
        const top = pickStoreSurvivor([...heads.values()]);
        for (const s of noCity) add(review, "R-nocity", `no city; ${heads.size} stores of this name in the country`, top, s);
      }
    }

    // Branch heads in different cities at the same exact spot: one shop, two city spellings
    const list = [...heads.values()];
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
      const a = list[i], b = list[j];
      if (a.lat === null || a.lng === null || b.lat === null || b.lng === null) continue;
      if (!EXACT.has(a.geocode_status ?? "") || !EXACT.has(b.geocode_status ?? "")) continue;
      if (distanceKm({ lat: a.lat, lng: a.lng }, { lat: b.lat, lng: b.lng }) > SAME_PLACE_KM) continue;
      const head = pickStoreSurvivor([a, b]);
      add(review, "R-city", `same place, city given as "${a.city}" and "${b.city}"`, head, head === a ? b : a);
    }
  }

  // Same website and city, one name containing the other ("Blue Owl" / "Blue Owl Workshop").
  // Review only: a chain's branches share a site, and "Movement" may be any of its shops.
  const bySite = new Map<string, StoreRow[]>();
  for (const s of rows) {
    const h = hostOf(s.website_url);
    if (!h || !s.city_key || !s.match_key) continue;
    const g = `${h}|${s.city_key}`;
    addTo(bySite, g, s);
  }
  for (const group of bySite.values()) {
    for (let i = 0; i < group.length; i++) for (let j = i + 1; j < group.length; j++) {
      const a = group[i], b = group[j];
      if (a.match_key === b.match_key || losers.has(a.id) || losers.has(b.id)) continue;
      const [short, long] = a.match_key!.length <= b.match_key!.length ? [a, b] : [b, a];
      if (short.match_key!.length < 4 || !long.match_key!.startsWith(short.match_key!)) continue;
      const head = pickStoreSurvivor([a, b]);
      add(review, "R-site", `same website and city; "${long.name}" contains "${short.name}"`, head, head === a ? b : a);
    }
  }

  // Same OpenStreetMap shop under two names or city spellings ("Blue Owl" / "The Blue Owl
  // Workshop", "NYC" / "New York"). Pairs the name checks above already made are skipped.
  const byOsm = new Map<string, StoreRow[]>();
  for (const s of rows) if (s.osm_id && !losers.has(s.id)) addTo(byOsm, s.osm_id, s);
  for (const [osmId, group] of byOsm) {
    if (group.length < 2) continue;
    const head = pickStoreSurvivor(group);
    for (const s of group) {
      if (s === head) continue;
      add(review, "R-osm", `OpenStreetMap places both at the same shop (${osmId})`, head, s);
    }
  }

  const byId = new Map(rows.map((s) => [s.id, s]));
  for (const [storeId, candidateId] of logged) {
    const a = byId.get(storeId), b = byId.get(candidateId);
    if (!a || !b || losers.has(a.id) || losers.has(b.id)) continue;
    const head = pickStoreSurvivor([a, b]);
    add(review, "R-scrape", "a scrape couldn't tell these apart", head, head === a ? b : a);
  }

  return { auto, review };
}

export function planBrands(rows: BrandRow[], dismissed: Set<string>, opts: { rejected?: BrandRow[]; lineWords?: ReadonlySet<string> } = {}): {
  auto: Pair[]; review: Pair[]; rejects: DuplicatePlan["rejects"];
} {
  const auto: Pair[] = [];
  const review: Pair[] = [];
  const groups = new Map<string, BrandRow[]>();
  for (const b of rows) if (b.match_key) addTo(groups, b.match_key, b);

  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const head = pickBrandSurvivor(group);
    for (const b of group) {
      if (b === head || dismissed.has(pairKey("brand", head.id, b.id))) continue;
      const pair: Pair = { kind: "brand", tier: "B1", reason: "same name apart from spacing and punctuation", survivor: brandSide(head), loser: brandSide(b) };
      const [h1, h2] = [hostOf(head.website_url), hostOf(b.website_url)];
      if (h1 && h2 && h1 !== h2) review.push({ ...pair, tier: "R-brand", reason: `same name, different websites (${h1}, ${h2})` });
      else if (!sameBrandSpelling(head.name, b.name)) review.push({ ...pair, tier: "R-brand", reason: "same name apart from a suffix run into it (\"Omotodenim\")" });
      else auto.push(pair);
    }
  }

  review.push(...planNearBrands(rows, dismissed, opts));

  // Garbled names ("g.gold") that match nothing we have, even with the stray prefix removed
  const keys = new Set(rows.map((b) => b.match_key).filter(Boolean));
  const rejects = rows
    .filter((b) => b.review_status === "pending" && looksGarbled(b.name) && (groups.get(b.match_key ?? "")?.length ?? 0) < 2)
    .filter((b) => { const u = ungarble(b.name); return !u || !keys.has(brandMatchKey(u)); })
    .map((b) => ({ id: b.id, name: b.name, reason: "Garbled name from a store page (a separately styled first letter)" }));

  return { auto, review, rejects };
}

// Shorter names than this aren't offered as typos: too many real brands are a letter apart
const TYPO_MIN = 5;

// Pairs the store-page matcher (worker/store-brands.ts, findKnownBrand) would now catch, or
// would catch if they were a letter longer, for an admin to look at. Every pair has a pending
// brand on the losing side; two curated brands are never offered.
export function planNearBrands(rows: BrandRow[], dismissed: Set<string>, opts: { rejected?: BrandRow[]; lineWords?: ReadonlySet<string> } = {}): Pair[] {
  const out: Pair[] = [];
  const offered = new Set<string>();
  const byKey = new Map<string, BrandRow[]>();
  for (const b of rows) if (b.match_key) addTo(byKey, b.match_key, b);
  const offer = (loser: BrandRow, survivor: BrandRow, tier: string, reason: string) => {
    if (loser === survivor || loser.match_key === survivor.match_key) return;
    if (loser.review_status !== "pending") [loser, survivor] = [survivor, loser];
    if (loser.review_status !== "pending") return;
    const k = pairKey("brand", loser.id, survivor.id);
    if (offered.has(k) || dismissed.has(k)) return;
    offered.add(k);
    out.push({ kind: "brand", tier, reason, survivor: brandSide(survivor), loser: brandSide(loser) });
  };
  const head = (key: string) => { const g = byKey.get(key); return g ? pickBrandSurvivor(g) : undefined; };

  // A line's words dropped: the key matches another brand's whole name or its line key
  const byLine = new Map<string, BrandRow[]>();
  for (const b of rows) {
    const line = brandLineKey(b.name, opts.lineWords);
    if (line) addTo(byLine, line, b);
  }
  for (const [line, group] of byLine) {
    const target = head(line) ?? pickBrandSurvivor(group);
    for (const b of group) {
      if (b === target) continue;
      const dropped = brandWordKey(b.name).split("-").filter((w) => !line.includes(w));
      offer(b, target, "R-line", `the same name without ${dropped.length ? `"${dropped.join(" ")}"` : "a line's words"}`);
    }
  }

  // Digits read as letters
  for (const b of rows) {
    if (b.review_status !== "pending" || !b.match_key) continue;
    for (const k of digitReadings(b.match_key)) {
      const t = head(k);
      if (t) { offer(b, t, "R-digits", "the same name with digits read as letters"); break; }
    }
  }

  // One letter apart from exactly one other brand. Keys are indexed with each letter removed,
  // so every pair one edit apart shares an entry without comparing every brand with every other.
  const long = [...byKey.keys()].filter((k) => k.length >= TYPO_MIN && !/\d/.test(k));
  const variants = new Map<string, string[]>();
  for (const k of long) {
    for (const v of new Set([k, ...Array.from(k, (_, i) => k.slice(0, i) + k.slice(i + 1))])) addTo(variants, v, k);
  }
  for (const k of long) {
    const near = new Set<string>();
    for (const v of new Set([k, ...Array.from(k, (_, i) => k.slice(0, i) + k.slice(i + 1))])) {
      for (const o of variants.get(v) ?? []) if (o !== k && o[0] === k[0] && withinOneEdit(o, k)) near.add(o);
    }
    if (near.size !== 1) continue;
    const [a, b] = [head(k)!, head([...near][0])!];
    offer(b.review_status === "pending" ? b : a, b.review_status === "pending" ? a : b, "R-typo", "one letter apart");
  }

  // Starts with a rejected brand's whole name ("Nike ACG" after Nike was rejected). Review only:
  // curated brands like Ami Paris and Japan Blue start with rejected names too.
  const rejected = new Map<string, BrandRow>();
  for (const r of opts.rejected ?? []) {
    const words = brandWordKey(r.name);
    if (r.review_note !== "Not a brand" && words.replace(/-/g, "").length >= 4) rejected.set(words, r);
  }
  if (rejected.size) {
    for (const b of rows) {
      if (b.review_status !== "pending") continue;
      const words = brandWordKey(b.name).split("-");
      for (let n = words.length - 1; n >= 1; n--) {
        const r = rejected.get(words.slice(0, n).join("-"));
        if (r) { offer(b, r, "R-rejected", `starts with ${r.name}, which was rejected`); break; }
      }
    }
  }
  return out;
}

// ── Reading and applying ────────────────────────────────────

export async function loadDuplicatePlan(env: Pick<Env, "DB">): Promise<DuplicatePlan> {
  const [stores, brands, dismissed, logged, words] = await env.DB.batch<any>([
    env.DB.prepare(`
      SELECT s.id, s.name, s.city, s.state_region, s.address, s.country, s.match_key, s.city_key, s.lat, s.lng,
        s.geocode_status, s.website_url, s.osm_id, (SELECT COUNT(*) FROM brand_stores bs WHERE bs.store_id = s.id) AS links
      FROM stores s WHERE s.active = 1
    `),
    env.DB.prepare(`
      SELECT b.id, b.name, b.review_status, b.match_key, b.website_url,
        CASE WHEN b.review_status = 'rejected' THEN b.review_note END AS review_note,
        CASE WHEN b.review_status = 'rejected' THEN 0 ELSE (SELECT COUNT(*) FROM brand_stores bs WHERE bs.brand_id = b.id) END AS links
      FROM brands b WHERE b.merged_into_id IS NULL
    `),
    env.DB.prepare(`SELECT kind, a_id, b_id FROM not_duplicates`),
    env.DB.prepare(`SELECT store_id, candidate_id FROM store_match_candidates`),
    env.DB.prepare(LEARNED_WORDS_SQL),
  ]);
  const storeRows = stores.results as StoreRow[];
  // Rejected brands are read in the same pass, for R-rejected only
  const allBrands = brands.results as BrandRow[];
  const brandRows = allBrands.filter((b) => b.review_status !== "rejected");
  const rejectedRows = allBrands.filter((b) => b.review_status === "rejected");
  const lineWords = new Set((words.results as { word: string }[]).map((w) => w.word));
  const dismissedSet = new Set((dismissed.results as { kind: string; a_id: number; b_id: number }[])
    .map((d) => pairKey(d.kind, d.a_id, d.b_id)));

  // Rows the match_keys backfill hasn't reached yet get their keys here, so the plan is whole
  for (const r of storeRows) if (r.match_key === null) { r.match_key = storeMatchKey(r.name, r.city) ?? ""; r.city_key = cityKey(r.city); }
  for (const r of brandRows) if (r.match_key === null) r.match_key = brandMatchKey(r.name) ?? "";

  // Text first: a fixed name or city can give a row the key its twin has
  const textFixes = [...fixStoreText(storeRows), ...fixBrandText(brandRows)];
  const s = planStores(storeRows, dismissedSet,
    (logged.results as { store_id: number; candidate_id: number }[]).map((l) => [l.store_id, l.candidate_id]));
  const b = planBrands(brandRows, dismissedSet, { rejected: rejectedRows, lineWords });
  return { auto: [...s.auto, ...b.auto], review: [...s.review, ...b.review], rejects: b.rejects, textFixes };
}

// Merges per D1 batch: each is about ten statements
const MERGES_PER_BATCH = 10;

export interface ApplyResult { textFixes: number; rejected: number; merged: number; remaining: number }

// Applies the plan's automatic part: text fixes, garbled rejects, then up to `maxMerges`
// merges (each request has a limited number of D1 calls; run again for the rest).
// Merges per "Run auto-merge" click; the page lists this many auto pairs so each one can be
// seen, and dismissed, before it runs
export const AUTO_MERGES_PER_RUN = 150;

export async function applyAutoPlan(env: Pick<Env, "DB">, plan: DuplicatePlan, maxMerges = AUTO_MERGES_PER_RUN): Promise<ApplyResult> {
  const db = env.DB;
  const textStatements = plan.textFixes.map((f) => {
    const cols = Object.keys(f.set);
    return db.prepare(`UPDATE ${f.kind === "store" ? "stores" : "brands"} SET ${cols.map((c) => `${c} = ?`).join(", ")},
      updated_at = datetime('now') WHERE id = ?`).bind(...cols.map((c) => f.set[c]), f.id);
  });
  const rejectStatements = plan.rejects.map((r) => db.prepare(`
    UPDATE brands SET review_status = 'rejected', active = 0, review_note = ?, updated_at = datetime('now')
    WHERE id = ? AND review_status = 'pending'
  `).bind(r.reason, r.id));
  for (let i = 0; i < textStatements.length + rejectStatements.length; i += 100) {
    await db.batch([...textStatements, ...rejectStatements].slice(i, i + 100));
  }

  const todo = plan.auto.slice(0, maxMerges);
  for (let i = 0; i < todo.length; i += MERGES_PER_BATCH) {
    await db.batch(todo.slice(i, i + MERGES_PER_BATCH).flatMap((p) => mergeStatements(db, p, "auto")));
  }
  return { textFixes: textStatements.length, rejected: rejectStatements.length, merged: todo.length, remaining: plan.auto.length - todo.length };
}

export function mergeStatements(db: DB, p: Pick<Pair, "kind" | "tier" | "reason"> & { survivor: { id: number }; loser: { id: number } },
  method: "auto" | "admin"): D1PreparedStatement[] {
  const meta = { tier: p.tier, reason: p.reason, method };
  return p.kind === "store"
    ? storeMergeStatements(db, p.loser.id, p.survivor.id, meta)
    : brandMergeStatements(db, p.loser.id, p.survivor.id, meta);
}

export async function dismissPair(env: Pick<Env, "DB">, kind: "store" | "brand", a: number, b: number): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO not_duplicates (kind, a_id, b_id) VALUES (?, ?, ?)`)
      .bind(kind, Math.min(a, b), Math.max(a, b)),
    env.DB.prepare(`DELETE FROM store_match_candidates WHERE ? = 'store' AND
      ((store_id = ? AND candidate_id = ?) OR (store_id = ? AND candidate_id = ?))`).bind(kind, a, b, b, a),
  ]);
}

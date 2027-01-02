import type {
  Brand, BrandStoreCollab, BrandStoreRelationship, BrandListItem, BrandWithStores, LinkDecision, LinkPair, MapBrand, MapStore, PartnerCollab, Store, StoreWithBrands,
} from "./types";
import { parseTags } from "./types";
import { countryName, withGeoLabels } from "./geo.server";
import { type AppContext, getEnv } from "../load-context";
import { scrapeLogStatusSql } from "../../worker/scrape-log";
import { CLOSE_CALL_SQL } from "../../worker/review-sql";
import { brandMatchKey, cityKey, storeMatchKey } from "./match";
import { ADMIN_BRAND_LETTERS, brandIndexLetter } from "./brand-letters";
import { cachedSnapshot } from "./snapshots.server";
import { withoutLinks } from "./map-links";

function getDB(context: AppContext) {
  return getEnv(context).DB;
}

// ── Brands ──────────────────────────────────────────────────

// The public brands list reads every live brand's links and stores (~20k rows), so it is saved
// as a snapshot: rebuilt when a live brand changes (data_versions.brands_public, migration 0015)
// and at least every PUBLIC_BRANDS_MAX_AGE, which is how long new store counts can take to show.
const PUBLIC_BRANDS_MAX_AGE = 6 * 60 * 60;

type PublicBrandRow = Pick<Brand, "id" | "name" | "slug" | "scrape_strategy" | "sustainability_notes" | "tags"> & {
  store_count: number;
  country_count: number;
};

export async function getAllBrands(context: AppContext): Promise<BrandListItem[]> {
  const db = getDB(context);
  const rows = await cachedSnapshot(db, "public_brands", "brands_public", PUBLIC_BRANDS_MAX_AGE, async () =>
    (await db.prepare(`
      SELECT b.id, b.name, b.slug, b.scrape_strategy, b.sustainability_notes, b.tags,
        COUNT(DISTINCT s.id) AS store_count,
        COUNT(DISTINCT s.country) AS country_count
      FROM brands b
      LEFT JOIN brand_stores bs ON bs.brand_id = b.id
      LEFT JOIN stores s ON s.id = bs.store_id AND s.active = 1 AND s.is_online_only = 0
      WHERE b.active = 1
      GROUP BY b.id
      ORDER BY b.name ASC
    `).all<PublicBrandRow>()).results);

  return rows.map(b => ({ ...b, parsedTags: parseTags(b.tags) }));
}

export interface HomeCity {
  city: string;
  country: string;
  countryName: string;
  /** Where the city's pin goes: the middle of its stores, to 3 decimal places */
  lat: number;
  lng: number;
  /** Physical, active stores in the city */
  count: number;
}

export interface HomeOverview {
  brandCount: number;
  storeCount: number;
  countryCount: number;
  // Most common tags across active brands, most-used first
  topTags: { tag: string; count: number }[];
  // Cities with the most stores, most first: chips and map pins on the home page
  cities: HomeCity[];
}

// The home page reads every live brand's tags and scans the stores twice (~20k rows), so it is
// saved as a snapshot like the public brands list: rebuilt when a live brand changes and at
// least every HOME_MAX_AGE, which is how long new stores can take to show. A visit then reads
// two rows.
const HOME_MAX_AGE = 6 * 60 * 60;
const HOME_TAGS = 12;
// One pin per city on the home map; past this many the smallest cities are left off
const HOME_CITY_PINS = 400;

export async function getHomeOverview(context: AppContext): Promise<HomeOverview> {
  const db = getDB(context);
  return cachedSnapshot(db, "home_overview", "brands_public", HOME_MAX_AGE, () => buildHomeOverview(db));
}

async function buildHomeOverview(db: D1Database): Promise<HomeOverview> {
  const [brands, stores, cities] = await db.batch<any>([
    db.prepare(`SELECT tags FROM brands WHERE active = 1`),
    db.prepare(
      `SELECT COUNT(*) AS stores, COUNT(DISTINCT country) AS countries
       FROM stores WHERE active = 1 AND is_online_only = 0`
    ),
    // A city is its name, ignoring case and spaces at the ends, within a country. Stores
    // without coordinates still count; a city none of whose stores is pinned has no pin.
    db.prepare(`
      SELECT MIN(TRIM(city)) AS city, country, COUNT(*) AS count, AVG(lat) AS lat, AVG(lng) AS lng
      FROM stores
      WHERE active = 1 AND is_online_only = 0 AND TRIM(COALESCE(city, '')) <> ''
      GROUP BY country, LOWER(TRIM(city))
      HAVING AVG(lat) IS NOT NULL AND AVG(lng) IS NOT NULL
      ORDER BY count DESC, city
      LIMIT ${HOME_CITY_PINS}
    `),
  ]);

  const tagCounts = new Map<string, number>();
  for (const b of brands.results as { tags: string }[]) {
    for (const tag of parseTags(b.tags)) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
  }
  const topTags = [...tagCounts]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
    .slice(0, HOME_TAGS);

  const round = (n: number) => Math.round(n * 1000) / 1000;
  const counts = stores.results[0] as { stores: number; countries: number } | undefined;
  return {
    brandCount: brands.results.length,
    storeCount: counts?.stores ?? 0,
    countryCount: counts?.countries ?? 0,
    topTags,
    cities: (cities.results as { city: string; country: string; count: number; lat: number; lng: number }[])
      .map((c) => ({
        city: c.city, country: c.country, countryName: countryName(c.country),
        lat: round(c.lat), lng: round(c.lng), count: c.count,
      })),
  };
}

export async function getBrandBySlug(context: AppContext, slug: string): Promise<BrandWithStores | null> {
  const db = getDB(context);
  // One round trip to D1: the stores and collabs find the brand by slug themselves
  const brandId = `(SELECT id FROM brands WHERE slug = ? AND active = 1)`;
  const [brands, stores, partnerCollabs] = await db.batch<any>([
    db.prepare(`SELECT * FROM brands WHERE slug = ? AND active = 1`).bind(slug),
    db.prepare(`
      SELECT s.*, bs.relationship, bs.mainline FROM stores s
      JOIN brand_stores bs ON bs.store_id = s.id
      WHERE bs.brand_id = ${brandId} AND s.active = 1
      ORDER BY bs.relationship = 'own' DESC, s.country, s.state_region, s.city
    `).bind(slug),
    // Collabs where this brand is the partner ("Alpha Industries x Cecilie Bahnsen at 10 Corso Como")
    db.prepare(`
      SELECT c.id, o.name AS owner_name, CASE WHEN o.active = 1 THEN o.slug END AS owner_slug,
        c.partner_name, c.store_exclusive, s.name AS store_name, s.slug AS store_slug
      FROM brand_store_collabs c
      JOIN brand_stores bs ON bs.id = c.brand_store_id
      JOIN brands o ON o.id = bs.brand_id
      JOIN stores s ON s.id = bs.store_id AND s.active = 1
      WHERE c.partner_brand_id = ${brandId}
      ORDER BY o.name, s.name
    `).bind(slug),
  ]);

  const brand = brands.results[0] as Brand | undefined;
  if (!brand) return null;

  return {
    ...brand,
    stores: (stores.results as (Store & { relationship: BrandStoreRelationship; mainline: number })[]).map(withGeoLabels),
    parsedTags: parseTags(brand.tags),
    partnerCollabs: partnerCollabs.results as PartnerCollab[],
  };
}

// Collabs for many brand_stores links in one query; the ids go in as a JSON array
// so the query doesn't hit D1's 100-parameter limit on big stores.
export async function getCollabsForBrandStores(
  db: D1Database,
  brandStoreIds: number[],
): Promise<Map<number, BrandStoreCollab[]>> {
  const byLink = new Map<number, BrandStoreCollab[]>();
  if (brandStoreIds.length === 0) return byLink;
  const { results } = await db.prepare(`
    SELECT c.*, p.slug AS partner_slug
    FROM brand_store_collabs c
    LEFT JOIN brands p ON p.id = c.partner_brand_id AND p.active = 1
    WHERE c.brand_store_id IN (SELECT value FROM json_each(?))
    ORDER BY c.store_exclusive, c.partner_name
  `).bind(JSON.stringify(brandStoreIds)).all<BrandStoreCollab>();
  for (const c of results) {
    const list = byLink.get(c.brand_store_id);
    if (list) list.push(c);
    else byLink.set(c.brand_store_id, [c]);
  }
  return byLink;
}

export async function getBrandById(context: AppContext, id: number): Promise<Brand | null> {
  const db = getDB(context);
  return db.prepare(`SELECT * FROM brands WHERE id = ?`).bind(id).first<Brand>();
}

export async function deleteBrand(context: AppContext, id: number): Promise<void> {
  const db = getDB(context);
  await db.prepare(`UPDATE brands SET active = 0, updated_at = datetime('now') WHERE id = ?`).bind(id).run();
}

export async function setBrandActive(context: AppContext, id: number, active: boolean): Promise<void> {
  const db = getDB(context);
  // Activating an auto-rejected brand overrides the rejection
  await db.prepare(`
    UPDATE brands SET active = ?,
      review_status = CASE WHEN ? = 1 THEN NULL ELSE review_status END,
      updated_at = datetime('now')
    WHERE id = ?
  `).bind(active ? 1 : 0, active ? 1 : 0, id).run();
}

// Just the columns the admin brands list shows
export type AdminBrandRow = Pick<Brand, "id" | "name" | "slug" | "scrape_strategy" | "tags" | "active" | "review_status">;

export const ADMIN_BRANDS_PAGE_SIZE = 100;

export const ADMIN_BRAND_STATUSES = ["active", "inactive", "pending", "rejected"] as const;
export type AdminBrandStatus = (typeof ADMIN_BRAND_STATUSES)[number];

export function isAdminBrandStatus(value: string | null): value is AdminBrandStatus {
  return (ADMIN_BRAND_STATUSES as readonly (string | null)[]).includes(value);
}

// Every first character (both cases, accented Latin included) that indexes under each
// letter A–Z. SQLite's UPPER() only folds ASCII and knows nothing of accents, so the
// letter filter matches the name's raw first character against this list instead.
const LETTER_INITIALS: Map<string, string[]> = (() => {
  const map = new Map<string, string[]>();
  for (let cp = 0x41; cp <= 0x24f; cp++) {
    const ch = String.fromCodePoint(cp);
    const letter = brandIndexLetter(ch);
    if (letter === "#") continue;
    map.set(letter, [...(map.get(letter) ?? []), ch]);
  }
  return map;
})();
const ALL_LETTER_INITIALS = [...LETTER_INITIALS.values()].flat();

const BRAND_INITIAL_SQL = `SUBSTR(LTRIM(name), 1, 1)`;

export interface AdminBrandsQuery {
  status?: AdminBrandStatus;
  /** "A"–"Z", or "#" for names starting with a digit or symbol. */
  letter?: string;
  /** Free-text search over name and slug. */
  q?: string;
}

function adminBrandsWhere(query: AdminBrandsQuery) {
  const clauses: string[] = [];
  const args: (string | number)[] = [];
  const q = query.q?.trim();
  if (q) {
    clauses.push(`(name LIKE ? ESCAPE '\\' OR slug LIKE ? ESCAPE '\\')`);
    args.push(likeContains(q), likeContains(q));
  }
  if (query.letter) {
    const initials = query.letter === "#" ? ALL_LETTER_INITIALS : LETTER_INITIALS.get(query.letter) ?? [];
    // Inlined, not bound: the list comes from code (never user input) and "#" needs
    // ~300 entries, past D1's 100-parameter limit.
    const list = initials.map((c) => `'${c.replace(/'/g, "''")}'`).join(", ");
    clauses.push(`${BRAND_INITIAL_SQL} ${query.letter === "#" ? "NOT IN" : "IN"} (${list})`);
  }
  if (query.status === "active") clauses.push(`active = 1`);
  else if (query.status === "inactive") clauses.push(`active = 0`);
  else if (query.status) {
    clauses.push(`review_status = ?`);
    args.push(query.status);
  }
  return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", args };
}

// Index letter of a name's first character (as BRAND_INITIAL_SQL takes it), by the same lists
// the letter filter uses, so the counts below always agree with the filtered list.
const INITIAL_LETTER: Map<string, string> = new Map(
  [...LETTER_INITIALS].flatMap(([letter, initials]) => initials.map((c) => [c, letter] as [string, string])),
);

type BrandCounts = { total: number; active: number; pending: number; rejected: number };

// Brand counts by index letter, for the admin list's letter bar and status counts. Reading them
// means a pass over every brand (~9k rows), so they are saved as a snapshot and rebuilt only
// when a brand is added, removed, renamed, switched on or off, or reviewed (data_versions.brands,
// migrations 0013 and 0015). The day limit is only a backstop.
const BRAND_INDEX_MAX_AGE = 24 * 60 * 60;

async function getBrandIndex(context: AppContext): Promise<Record<string, BrandCounts>> {
  const db = getDB(context);
  return cachedSnapshot(db, "admin_brand_index", "brands", BRAND_INDEX_MAX_AGE, async () => {
    const { results } = await db.prepare(`
      SELECT ${BRAND_INITIAL_SQL} AS initial, COUNT(*) AS total,
        COALESCE(SUM(active = 1), 0) AS active,
        COALESCE(SUM(review_status = 'pending'), 0) AS pending,
        COALESCE(SUM(review_status = 'rejected'), 0) AS rejected
      FROM brands GROUP BY initial
    `).all<BrandCounts & { initial: string | null }>();
    const byLetter: Record<string, BrandCounts> = {};
    for (const r of results) {
      const letter = INITIAL_LETTER.get(r.initial ?? "") ?? "#";
      const c = (byLetter[letter] ??= { total: 0, active: 0, pending: 0, rejected: 0 });
      c.total += r.total;
      c.active += r.active;
      c.pending += r.pending;
      c.rejected += r.rejected;
    }
    return byLetter;
  });
}

function withInactive(c: BrandCounts): Record<AdminBrandStatus, number> & { total: number } {
  return { total: c.total, active: c.active, inactive: c.total - c.active, pending: c.pending, rejected: c.rejected };
}

// Paged: rendering every brand in one request blows the Workers Free plan CPU limit.
// Sorting happens in SQL (NOCASE, on idx_brands_name_nocase) rather than with localeCompare in
// the Worker, so a page reads about one page of rows. The total comes from the per-status counts,
// which the page shows anyway.
export async function getBrandsAdminPage(
  context: AppContext,
  page = 1,
  pageSize = ADMIN_BRANDS_PAGE_SIZE,
  query: AdminBrandsQuery = {},
): Promise<{ brands: AdminBrandRow[]; total: number; statusCounts: Record<AdminBrandStatus, number> & { total: number } }> {
  const db = getDB(context);
  const offset = (Math.max(1, page) - 1) * pageSize;
  const { where, args } = adminBrandsWhere(query);
  const [result, statusCounts] = await Promise.all([
    db.prepare(
      `SELECT id, name, slug, scrape_strategy, tags, active, review_status FROM brands ${where}
       ORDER BY name COLLATE NOCASE, id LIMIT ? OFFSET ?`
    ).bind(...args, pageSize, offset).all<AdminBrandRow>(),
    getBrandStatusCounts(context, { letter: query.letter, q: query.q }),
  ]);
  const total = query.status ? statusCounts[query.status] : statusCounts.total;
  return { brands: result.results, total, statusCounts };
}

// Per-status counts for the admin status filter, within the given letter and search. Without a
// search they come from the saved letter index; a search counts its matches directly.
export async function getBrandStatusCounts(
  context: AppContext,
  query: Pick<AdminBrandsQuery, "letter" | "q"> = {},
): Promise<Record<AdminBrandStatus, number> & { total: number }> {
  if (!query.q?.trim()) {
    const index = await getBrandIndex(context);
    const sum: BrandCounts = { total: 0, active: 0, pending: 0, rejected: 0 };
    for (const [letter, c] of Object.entries(index)) {
      if (query.letter && letter !== query.letter) continue;
      sum.total += c.total;
      sum.active += c.active;
      sum.pending += c.pending;
      sum.rejected += c.rejected;
    }
    return withInactive(sum);
  }
  const db = getDB(context);
  const { where, args } = adminBrandsWhere(query);
  const row = await db.prepare(`
    SELECT COUNT(*) AS total,
      COALESCE(SUM(active = 1), 0) AS active,
      COALESCE(SUM(review_status = 'pending'), 0) AS pending,
      COALESCE(SUM(review_status = 'rejected'), 0) AS rejected
    FROM brands ${where}
  `).bind(...args).first<BrandCounts>();
  return withInactive(row ?? { total: 0, active: 0, pending: 0, rejected: 0 });
}

// Letters of the index bar that have at least one brand (within the given search).
export async function getBrandLetters(context: AppContext, q?: string): Promise<string[]> {
  if (!q?.trim()) {
    const index = await getBrandIndex(context);
    return ADMIN_BRAND_LETTERS.filter((l) => (index[l]?.total ?? 0) > 0);
  }
  const db = getDB(context);
  const { where, args } = adminBrandsWhere({ q });
  const result = await db.prepare(
    `SELECT DISTINCT ${BRAND_INITIAL_SQL} AS initial FROM brands ${where}`
  ).bind(...args).all<{ initial: string }>();
  const present = new Set(result.results.map((r) => INITIAL_LETTER.get(r.initial ?? "") ?? "#"));
  return ADMIN_BRAND_LETTERS.filter((l) => present.has(l));
}

export async function createBrand(context: AppContext, data: Partial<Brand>): Promise<number> {
  const db = getDB(context);
  const result = await db.prepare(`
    INSERT INTO brands (name, slug, match_key, website_url, store_locator_url, instagram_url, scrape_strategy,
      sustainability_notes, tags, active, include_in_global)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
  `).bind(
    data.name, data.slug, brandMatchKey(data.name ?? ""),
    data.website_url ?? null, data.store_locator_url ?? null, data.instagram_url ?? null,
    data.scrape_strategy ?? "manual",
    data.sustainability_notes ?? null,
    data.tags ?? "[]",
    data.include_in_global ?? 1,
  ).run();
  return result.meta.last_row_id as number;
}

export async function updateBrand(context: AppContext, id: number, data: Partial<Brand>): Promise<void> {
  const db = getDB(context);
  await db.prepare(`
    UPDATE brands SET
      name = ?, match_key = ?, website_url = ?, store_locator_url = ?, instagram_url = ?,
      scrape_strategy = ?, sustainability_notes = ?,
      tags = ?, active = ?, include_in_global = ?, use_recipe = COALESCE(?, use_recipe),
      review_status = CASE WHEN ? = 1 THEN NULL ELSE review_status END,
      updated_at = datetime('now')
    WHERE id = ?
  `).bind(
    data.name, brandMatchKey(data.name ?? ""), data.website_url ?? null, data.store_locator_url ?? null, data.instagram_url ?? null,
    data.scrape_strategy ?? "manual", data.sustainability_notes ?? null,
    data.tags ?? "[]", data.active ?? 1, data.include_in_global ?? 1, data.use_recipe ?? null, data.active ?? 1, id
  ).run();
}

// ── Stores ───────────────────────────────────────────────────

// Just what the public stores list shows and filters on: it sends every active store
// to the browser, so the full rows (coordinates, hours, timestamps) added up
export type StoreListItem = Pick<Store,
  "id" | "name" | "slug" | "address" | "city" | "state_region" | "country" | "phone" | "is_online_only"
> & { country_label: string; region_label: string | null };

// The list reads every store (~5.5k rows), so it is saved as a snapshot. No data version moves
// when a store changes, so STORE_LIST_MAX_AGE is how long a change can take to show.
const STORE_LIST_MAX_AGE = 60 * 60;

export async function getAllStores(context: AppContext): Promise<StoreListItem[]> {
  const db = getDB(context);
  return cachedSnapshot(db, "public_stores", null, STORE_LIST_MAX_AGE, () => buildStoreList(db));
}

async function buildStoreList(db: D1Database): Promise<StoreListItem[]> {
  const stores = await db.prepare(
    `SELECT id, name, slug, address, city, state_region, country, phone, is_online_only
     FROM stores WHERE active = 1 ORDER BY country, state_region, city`
  ).all<Omit<StoreListItem, "country_label" | "region_label">>();

  return stores.results.map(withGeoLabels);
}

// The slug a merged-away store or brand now lives at, for a redirect from its old URL
export async function getMergedSlug(context: AppContext, kind: "stores" | "brands", slug: string): Promise<string | null> {
  const row = await getDB(context).prepare(`
    SELECT s.slug FROM ${kind} m JOIN ${kind} s ON s.id = m.merged_into_id
    WHERE m.slug = ? AND s.active = 1
  `).bind(slug).first<{ slug: string }>();
  return row?.slug ?? null;
}

export async function getStoreBySlug(context: AppContext, slug: string): Promise<StoreWithBrands | null> {
  const db = getDB(context);
  // One round trip to D1: the brands and collabs find the store by slug themselves
  const storeId = `(SELECT id FROM stores WHERE slug = ? AND active = 1)`;
  const [stores, brandRows, collabRows] = await db.batch<any>([
    db.prepare(`SELECT * FROM stores WHERE slug = ? AND active = 1`).bind(slug),
    db.prepare(`
      SELECT b.*, bs.relationship, bs.mainline, bs.id AS brand_store_id FROM brands b
      JOIN brand_stores bs ON bs.brand_id = b.id
      WHERE bs.store_id = ${storeId} AND b.active = 1
      ORDER BY bs.relationship = 'own' DESC, b.name
    `).bind(slug),
    db.prepare(`
      SELECT c.*, p.slug AS partner_slug
      FROM brand_store_collabs c
      JOIN brand_stores bs ON bs.id = c.brand_store_id
      JOIN brands b ON b.id = bs.brand_id AND b.active = 1
      LEFT JOIN brands p ON p.id = c.partner_brand_id AND p.active = 1
      WHERE bs.store_id = ${storeId}
      ORDER BY c.store_exclusive, c.partner_name
    `).bind(slug),
  ]);

  const store = stores.results[0] as Store | undefined;
  if (!store) return null;

  const collabs = new Map<number, BrandStoreCollab[]>();
  for (const c of collabRows.results as BrandStoreCollab[]) {
    const list = collabs.get(c.brand_store_id);
    if (list) list.push(c);
    else collabs.set(c.brand_store_id, [c]);
  }
  const brands = brandRows.results as (Brand & { relationship: BrandStoreRelationship; mainline: number; brand_store_id: number })[];
  return {
    ...withGeoLabels(store),
    brands: brands.map(({ brand_store_id, ...b }) => ({ ...b, collabs: collabs.get(brand_store_id) ?? [] })),
  };
}

export async function getStoreById(context: AppContext, id: number): Promise<Store | null> {
  const db = getDB(context);
  return db.prepare(`SELECT * FROM stores WHERE id = ?`).bind(id).first<Store>();
}

export const ADMIN_STORES_PAGE_SIZE = 50;

// Whitelisted sort keys -> SQL expressions; user input never reaches the query directly.
const ADMIN_STORE_SORTS = {
  name: "name COLLATE NOCASE",
  city: "city COLLATE NOCASE",
  state_region: "state_region COLLATE NOCASE",
  country: "country COLLATE NOCASE",
  active: "active",
} as const;

export type AdminStoreSort = keyof typeof ADMIN_STORE_SORTS;
export type SortDir = "asc" | "desc";

export function isAdminStoreSort(v: unknown): v is AdminStoreSort {
  return typeof v === "string" && Object.prototype.hasOwnProperty.call(ADMIN_STORE_SORTS, v);
}

export interface AdminStoresQuery {
  sort?: AdminStoreSort;
  dir?: SortDir;
  country?: string;
  status?: AdminStoreStatus;
  /** Free-text search over name, city, state/region, address and postal code. */
  q?: string;
}

export type AdminStoreStatus = "active" | "inactive";

export function isAdminStoreStatus(value: string | null): value is AdminStoreStatus {
  return value === "active" || value === "inactive";
}

// LIKE pattern matching `term` literally anywhere (used with ESCAPE '\').
function likeContains(term: string): string {
  return `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

function adminStoresWhere(query: Pick<AdminStoresQuery, "country" | "status" | "q">) {
  const clauses: string[] = [];
  const args: (string | number)[] = [];
  const q = query.q?.trim();
  if (q) {
    const cols = ["name", "city", "state_region", "address", "postal_code"];
    clauses.push(`(${cols.map((c) => `${c} LIKE ? ESCAPE '\\'`).join(" OR ")})`);
    args.push(...cols.map(() => likeContains(q)));
  }
  if (query.country) {
    clauses.push(`country = ?`);
    args.push(query.country);
  }
  if (query.status) {
    clauses.push(`active = ?`);
    args.push(query.status === "active" ? 1 : 0);
  }
  return { where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "", args };
}

// Paged: rendering every store in one request blows the Workers Free plan CPU limit.
export async function getAllStoresAdmin(
  context: AppContext,
  page = 1,
  pageSize = ADMIN_STORES_PAGE_SIZE,
  query: AdminStoresQuery = {},
): Promise<{ stores: Store[]; total: number }> {
  const db = getDB(context);
  const offset = (Math.max(1, page) - 1) * pageSize;
  const { where, args: whereArgs } = adminStoresWhere(query);

  let orderBy = `country, state_region, city, name`;
  if (query.sort) {
    const col = ADMIN_STORE_SORTS[query.sort];
    const dir = query.dir === "desc" ? "DESC" : "ASC";
    // Blank values sort last in either direction; name/id keep paging stable.
    orderBy = `(${query.sort} IS NULL OR ${query.sort} = ''), ${col} ${dir}, name COLLATE NOCASE, id`;
  }

  const [result, count] = await Promise.all([
    db.prepare(
      `SELECT * FROM stores ${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`
    ).bind(...whereArgs, pageSize, offset).all<Store>(),
    db.prepare(`SELECT COUNT(*) AS n FROM stores ${where}`).bind(...whereArgs).first<{ n: number }>(),
  ]);
  return { stores: result.results, total: count?.n ?? 0 };
}

// Active/inactive counts for the admin status filter, within the given country and
// search (if any).
export async function getStoreStatusCounts(
  context: AppContext,
  country?: string,
  q?: string,
): Promise<{ total: number; active: number; inactive: number }> {
  const db = getDB(context);
  const { where, args } = adminStoresWhere({ country, q });
  const row = await db.prepare(
    `SELECT COUNT(*) AS total, COALESCE(SUM(active = 1), 0) AS active FROM stores ${where}`
  ).bind(...args).first<{ total: number; active: number }>();
  const total = row?.total ?? 0;
  const active = row?.active ?? 0;
  return { total, active, inactive: total - active };
}

export async function getStoreCountries(context: AppContext): Promise<string[]> {
  const db = getDB(context);
  const result = await db.prepare(
    `SELECT DISTINCT country FROM stores WHERE country IS NOT NULL AND country != '' ORDER BY country`
  ).all<{ country: string }>();
  return result.results.map((r) => r.country);
}

// Bulk activate/deactivate from the admin list. Returns how many rows changed.
export async function setStoresActive(context: AppContext, ids: number[], active: boolean): Promise<number> {
  const unique = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))];
  if (unique.length === 0) return 0;
  const db = getDB(context);
  let changed = 0;
  // Chunked to stay under D1's 100 bound-parameter limit.
  for (let i = 0; i < unique.length; i += 90) {
    const chunk = unique.slice(i, i + 90);
    const result = await db.prepare(
      `UPDATE stores SET active = ?, updated_at = datetime('now')
       WHERE active != ? AND id IN (${chunk.map(() => "?").join(", ")})`
    ).bind(active ? 1 : 0, active ? 1 : 0, ...chunk).run();
    changed += result.meta?.changes ?? 0;
  }
  return changed;
}

export async function updateStore(context: AppContext, id: number, data: Partial<Store>): Promise<void> {
  const db = getDB(context);
  await db.prepare(`
    UPDATE stores SET
      name = ?, match_key = ?, city_key = ?, address = ?, city = ?, state_region = ?, country = ?,
      postal_code = ?, lat = ?, lng = ?, website_url = ?, instagram_url = ?,
      google_place_id = ?, phone = ?,
      hours = ?, is_online_only = ?, active = ?,
      -- Hand-edited coordinates are 'manual'; cleared ones go back in the geocoding queue
      geocode_status = CASE
        WHEN ? IS NULL OR ? IS NULL THEN NULL
        WHEN lat IS ? AND lng IS ? THEN geocode_status
        ELSE 'manual' END,
      updated_at = datetime('now')
    WHERE id = ?
  `).bind(
    data.name, storeMatchKey(data.name ?? "", data.city), cityKey(data.city),
    data.address ?? null, data.city ?? null, data.state_region ?? null,
    data.country ?? "US", data.postal_code ?? null,
    data.lat ?? null, data.lng ?? null,
    data.website_url ?? null, data.instagram_url ?? null,
    data.google_place_id ?? null, data.phone ?? null,
    data.hours ?? null, data.is_online_only ?? 0, data.active ?? 1,
    data.lat ?? null, data.lng ?? null, data.lat ?? null, data.lng ?? null,
    id
  ).run();
}

export async function deleteStore(context: AppContext, id: number): Promise<void> {
  const db = getDB(context);
  await db.prepare(`UPDATE stores SET active = 0, updated_at = datetime('now') WHERE id = ?`).bind(id).run();
}

export async function createStore(context: AppContext, data: Partial<Store>): Promise<number> {
  const db = getDB(context);
  const result = await db.prepare(`
    INSERT INTO stores (name, slug, match_key, city_key, address, city, state_region, country,
      postal_code, lat, lng, website_url, instagram_url, google_place_id, phone, hours, is_online_only, active)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `).bind(
    data.name, data.slug, storeMatchKey(data.name ?? "", data.city), cityKey(data.city),
    data.address ?? null, data.city ?? null, data.state_region ?? null,
    data.country ?? "US", data.postal_code ?? null,
    data.lat ?? null, data.lng ?? null,
    data.website_url ?? null, data.instagram_url ?? null, data.google_place_id ?? null,
    data.phone ?? null, data.hours ?? null,
    data.is_online_only ?? 0
  ).run();
  return result.meta.last_row_id as number;
}

// ── Brand<->Store links ──────────────────────────────────────

export const BRAND_LINKED_STORES_PAGE_SIZE = 50;

export async function getLinkedStoresForBrand(
  context: AppContext,
  brandId: number,
  page = 1,
  pageSize = BRAND_LINKED_STORES_PAGE_SIZE,
): Promise<{ stores: LinkedStore[]; total: number }> {
  const db = getDB(context);
  const offset = (Math.max(1, page) - 1) * pageSize;
  const [result, count] = await Promise.all([
    db.prepare(`
      SELECT s.*, bs.relationship, bs.mainline, bs.id AS brand_store_id FROM stores s
      JOIN brand_stores bs ON bs.store_id = s.id
      WHERE bs.brand_id = ?
      ORDER BY bs.relationship = 'own' DESC, s.country, s.state_region, s.city, s.name
      LIMIT ? OFFSET ?
    `).bind(brandId, pageSize, offset).all<Omit<LinkedStore, "collabs">>(),
    db.prepare(`SELECT COUNT(*) AS n FROM brand_stores WHERE brand_id = ?`)
      .bind(brandId).first<{ n: number }>(),
  ]);
  const collabs = await getCollabsForBrandStores(db, result.results.map(s => s.brand_store_id));
  return {
    stores: result.results.map(s => ({ ...withGeoLabels(s), collabs: collabs.get(s.brand_store_id) ?? [] })),
    total: count?.n ?? 0,
  };
}

export type LinkedStore = Store & {
  relationship: BrandStoreRelationship;
  mainline: number;
  brand_store_id: number;
  collabs: BrandStoreCollab[];
};

// Active stores matching name or city that are not yet linked to the brand.
export async function searchStoresToLink(
  context: AppContext,
  brandId: number,
  query: string,
  limit = 20,
): Promise<Store[]> {
  const q = query.trim();
  if (!q) return [];
  const db = getDB(context);
  const like = `%${q}%`;
  const result = await db.prepare(`
    SELECT * FROM stores
    WHERE active = 1
      AND (name LIKE ? OR city LIKE ?)
      AND id NOT IN (SELECT store_id FROM brand_stores WHERE brand_id = ?)
    ORDER BY name
    LIMIT ?
  `).bind(like, like, brandId, limit).all<Store>();
  return result.results.map(withGeoLabels);
}

export async function linkBrandStore(
  context: AppContext,
  brandId: number,
  storeId: number
): Promise<void> {
  const db = getDB(context);
  await db.prepare(
    `INSERT OR IGNORE INTO brand_stores (brand_id, store_id, confirmed, source) VALUES (?, ?, 1, 'manual')`
  ).bind(brandId, storeId).run();
}

export async function setBrandStoreRelationship(
  context: AppContext,
  brandId: number,
  storeId: number,
  relationship: BrandStoreRelationship
): Promise<void> {
  const db = getDB(context);
  await db.prepare(
    `UPDATE brand_stores SET relationship = ? WHERE brand_id = ? AND store_id = ?`
  ).bind(relationship, brandId, storeId).run();
}

export async function setBrandStoreMainline(
  context: AppContext,
  brandId: number,
  storeId: number,
  mainline: boolean
): Promise<void> {
  const db = getDB(context);
  await db.prepare(
    `UPDATE brand_stores SET mainline = ? WHERE brand_id = ? AND store_id = ?`
  ).bind(mainline ? 1 : 0, brandId, storeId).run();
}

// Adds a collab to the brand's link at a store. A store exclusive is recorded with the
// store as partner; otherwise the partner is matched to a tracked brand by slug or name.
export async function addBrandStoreCollab(
  context: AppContext,
  brandId: number,
  storeId: number,
  partnerName: string,
  storeExclusive: boolean,
): Promise<void> {
  const db = getDB(context);
  const link = await db.prepare(`
    SELECT bs.id, s.name AS store_name FROM brand_stores bs JOIN stores s ON s.id = bs.store_id
    WHERE bs.brand_id = ? AND bs.store_id = ?
  `).bind(brandId, storeId).first<{ id: number; store_name: string }>();
  const name = partnerName.trim();
  if (!link || (!storeExclusive && !name)) return;

  const partner = storeExclusive ? null : await db.prepare(
    `SELECT id, name FROM brands WHERE slug = ? OR lower(name) = lower(?) ORDER BY slug = ? DESC LIMIT 1`
  ).bind(slugOf(name), name, slugOf(name)).first<{ id: number; name: string }>();
  await db.prepare(`
    INSERT OR IGNORE INTO brand_store_collabs (brand_store_id, partner_name, partner_brand_id, store_exclusive)
    VALUES (?, ?, ?, ?)
  `).bind(link.id, storeExclusive ? link.store_name : partner?.name ?? name, partner?.id ?? null, storeExclusive ? 1 : 0).run();
}

export async function removeBrandStoreCollab(
  context: AppContext,
  brandId: number,
  collabId: number,
): Promise<void> {
  const db = getDB(context);
  // Scoped to the brand so a form can't delete another brand's collab
  await db.prepare(`
    DELETE FROM brand_store_collabs
    WHERE id = ? AND brand_store_id IN (SELECT id FROM brand_stores WHERE brand_id = ?)
  `).bind(collabId, brandId).run();
}

// Same shape as brand slugs made by the scrapers (worker/scraper.ts slugify)
function slugOf(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

export async function unlinkBrandStore(
  context: AppContext,
  brandId: number,
  storeId: number
): Promise<void> {
  const db = getDB(context);
  await db.prepare(
    `DELETE FROM brand_stores WHERE brand_id = ? AND store_id = ?`
  ).bind(brandId, storeId).run();
}

// The map reads every mapped store and all their brand links (40k+ rows: about 120 uncached
// views would use up D1's daily 5M), so it is saved as a snapshot like the home page: rebuilt
// when a live brand changes and at least every MAP_MAX_AGE, which is how long a new or moved
// store can take to show. The body is a bit over 1 MB; D1 refuses a value past 2 MB, and then
// cachedSnapshot logs "not saved" and every view reads the tables again.
const MAP_MAX_AGE = 6 * 60 * 60;

export async function getMapData(context: AppContext): Promise<{ stores: MapStore[]; brands: MapBrand[] }> {
  const db = getDB(context);
  return cachedSnapshot(db, "map_data", "brands_public", MAP_MAX_AGE, () => buildMapData(db));
}

// The admin map: only stores with an unconfirmed link (confirmed = 0) to an active brand, each
// carrying just those brands. Saved like the public map, since it reads the same rows; links
// reviewed since it was saved are taken off here.
export async function getUnconfirmedMapData(context: AppContext): Promise<{ stores: MapStore[]; brands: MapBrand[] }> {
  const db = getDB(context);
  const data = await cachedSnapshot(db, "map_data_unconfirmed", "brands_public", MAP_MAX_AGE, async () =>
    withoutLinks(await buildMapData(db, true), []));
  // An hour more than the saved data can be old
  const { results } = await db.prepare(`SELECT brand_id, store_id FROM link_reviews WHERE reviewed_at > datetime('now', ?)`)
    .bind(`-${MAP_MAX_AGE + 3600} seconds`).all<{ brand_id: number; store_id: number }>();
  return withoutLinks(data, results.map((r): LinkPair => [r.brand_id, r.store_id]));
}

// Confirms or removes links that are still unconfirmed; one confirmed since the page loaded is
// left alone. Returns how many changed. Removed ones aren't scraped back in (migration 0022).
export async function reviewLinks(context: AppContext, links: LinkPair[], decision: LinkDecision): Promise<number> {
  const db = getDB(context);
  // The pairs go in as one JSON array, clear of D1's 100-parameter limit
  const pairs = JSON.stringify(links);
  const ids = `
    SELECT l.id FROM json_each(?) j CROSS JOIN brand_stores l
    WHERE l.brand_id = json_extract(j.value, '$[0]') AND l.store_id = json_extract(j.value, '$[1]') AND l.confirmed = 0`;
  const [, changed] = await db.batch([
    db.prepare(`
      INSERT INTO link_reviews (brand_id, store_id, decision)
      SELECT brand_id, store_id, ? FROM brand_stores WHERE id IN (${ids})
      ON CONFLICT(brand_id, store_id) DO UPDATE SET decision = excluded.decision, reviewed_at = excluded.reviewed_at
    `).bind(decision, pairs),
    db.prepare(decision === "confirmed"
      ? `UPDATE brand_stores SET confirmed = 1 WHERE id IN (${ids})`
      : `DELETE FROM brand_stores WHERE id IN (${ids})`).bind(pairs),
  ]);
  return changed.meta.changes ?? 0;
}

// Everything the map page shows, in one round trip to D1. It takes only the columns the pins
// and popups use, and each store carries brand ids (names come from `brands`).
async function buildMapData(db: D1Database, unconfirmedOnly = false): Promise<{ stores: MapStore[]; brands: MapBrand[] }> {
  const [stores, links, brands] = await db.batch<any>([
    db.prepare(`
      SELECT id, name, slug, address, city, state_region, country, lat, lng, geocode_status
      FROM stores WHERE active = 1 AND lat IS NOT NULL AND lng IS NOT NULL
      ORDER BY country, state_region, city
    `),
    db.prepare(`
      SELECT bs.store_id, bs.brand_id
      FROM brand_stores bs
      JOIN stores s ON s.id = bs.store_id AND s.active = 1 AND s.lat IS NOT NULL AND s.lng IS NOT NULL
      JOIN brands b ON b.id = bs.brand_id AND b.active = 1
      ${unconfirmedOnly ? "WHERE bs.confirmed = 0" : ""}
      ORDER BY b.name
    `),
    db.prepare(`SELECT id, name FROM brands WHERE active = 1 ORDER BY name ASC`),
  ]);

  const brandIdsByStore = new Map<number, number[]>();
  for (const { store_id, brand_id } of links.results as { store_id: number; brand_id: number }[]) {
    const list = brandIdsByStore.get(store_id);
    if (list) list.push(brand_id);
    else brandIdsByStore.set(store_id, [brand_id]);
  }

  return {
    stores: (stores.results as Omit<MapStore, "brandIds" | "country_label" | "region_label">[]).map(s => ({
      ...withGeoLabels(s),
      brandIds: brandIdsByStore.get(s.id) ?? [],
    })),
    brands: brands.results as MapBrand[],
  };
}

// ── Scrape logs ──────────────────────────────────────────────

// status is 'running' for a scrape still underway, and 'timeout' for one left running
// past SCRAPE_TIMEOUT_MINUTES (worker/scrape-log.ts)
export async function getRecentScrapeLogs(context: AppContext, limit = 50) {
  const db = getDB(context);
  return db.prepare(`
    SELECT sl.id, sl.brand_id, sl.store_id, ${scrapeLogStatusSql("sl")} AS status, sl.stores_found, sl.stores_added,
      sl.stores_updated, sl.message, sl.ran_at, sl.finished_at, b.name as brand_name, s.name as store_name
    FROM scrape_logs sl
    LEFT JOIN brands b ON b.id = sl.brand_id
    LEFT JOIN stores s ON s.id = sl.store_id
    ORDER BY sl.ran_at DESC, sl.id DESC
    LIMIT ?
  `).bind(limit).all();
}

// ── Review queue (store-site discovery) ──────────────────────

// Discovered brands that enrichment rejected (not a brand, or not a fit), newest first
export async function getRejectedBrands(context: AppContext, limit = 300) {
  const db = getDB(context);
  const result = await db.prepare(`
    SELECT b.id, b.name, b.slug, b.website_url, b.review_note, b.fit_score, COUNT(bs.store_id) AS store_count,
           (SELECT GROUP_CONCAT(name, ', ') FROM (
              SELECT s.name FROM brand_stores x JOIN stores s ON s.id = x.store_id
              WHERE x.brand_id = b.id ORDER BY s.name LIMIT 3)) AS store_names
    FROM brands b
    LEFT JOIN brand_stores bs ON bs.brand_id = b.id
    WHERE b.review_status = 'rejected'
    GROUP BY b.id
    ORDER BY b.enriched_at DESC, b.name COLLATE NOCASE
    LIMIT ?
  `).bind(limit).all<{
    id: number; name: string; slug: string; website_url: string | null; review_note: string | null; fit_score: number | null;
    store_count: number; store_names: string | null;
  }>();
  return result.results;
}

// Brands found on store sites and not yet researched, the most widely stocked first
export async function getDiscoveredBrands(context: AppContext, limit = 100) {
  const db = getDB(context);
  const result = await db.prepare(`
    SELECT b.id, b.name, COUNT(bs.store_id) AS store_count,
           (SELECT GROUP_CONCAT(name, ', ') FROM (
              SELECT s.name FROM brand_stores x JOIN stores s ON s.id = x.store_id
              WHERE x.brand_id = b.id ORDER BY s.name LIMIT 3)) AS store_names
    FROM brands b
    LEFT JOIN brand_stores bs ON bs.brand_id = b.id
    WHERE b.review_status = 'pending'
    GROUP BY b.id
    ORDER BY store_count DESC, b.name COLLATE NOCASE
    LIMIT ?
  `).bind(limit).all<{ id: number; name: string; store_count: number; store_names: string | null }>();
  return result.results;
}

// Overrides an auto-rejection: the brand goes live with the links scrapes kept for it
export async function publishRejectedBrand(context: AppContext, id: number): Promise<void> {
  const db = getDB(context);
  await db.prepare(`
    UPDATE brands SET active = 1, include_in_global = 1, review_status = NULL, auto_published_at = NULL, updated_at = datetime('now')
    WHERE id = ? AND review_status = 'rejected'
  `).bind(id).run();
}

export interface WebsiteSuggestion {
  id: number; name: string; city: string | null; country: string; suggested_website_url: string;
  source: "osm" | "ai" | null; confidence: "high" | "medium" | null; brand_count: number; brand_names: string | null;
}

export async function getWebsiteSuggestions(context: AppContext, limit = 300): Promise<WebsiteSuggestion[]> {
  const db = getDB(context);
  const result = await db.prepare(`
    SELECT s.id, s.name, s.city, s.country, s.suggested_website_url,
      s.suggested_website_source AS source, s.suggested_website_confidence AS confidence,
      (SELECT COUNT(*) FROM brand_stores x WHERE x.store_id = s.id) AS brand_count,
      (SELECT GROUP_CONCAT(name, ', ') FROM (
         SELECT b.name FROM brand_stores x INDEXED BY idx_brand_stores_curated JOIN brands b ON b.id = x.brand_id
         WHERE x.store_id = s.id AND x.curated = 1 AND b.review_status IS NULL AND b.active = 1
         ORDER BY b.name COLLATE NOCASE LIMIT 3)) AS brand_names
    FROM stores s
    WHERE s.active = 1 AND s.suggested_website_url IS NOT NULL
    ORDER BY s.name COLLATE NOCASE
    LIMIT ?
  `).bind(limit).all<WebsiteSuggestion>();
  return result.results;
}

export async function acceptSuggestedWebsite(context: AppContext, storeId: number): Promise<void> {
  const db = getDB(context);
  await db.prepare(`
    UPDATE stores SET website_url = suggested_website_url, suggested_website_url = NULL,
      brands_scraped_at = NULL, updated_at = datetime('now')
    WHERE id = ? AND suggested_website_url IS NOT NULL
  `).bind(storeId).run();
}

export async function dismissSuggestedWebsite(context: AppContext, storeId: number): Promise<void> {
  const db = getDB(context);
  await db.prepare(`
    UPDATE stores SET suggested_website_url = NULL, suggested_website_source = NULL, suggested_website_confidence = NULL
    WHERE id = ?
  `).bind(storeId).run();
}

// ── Review queue (research triage) ───────────────────────────

export interface CloseCallBrand {
  id: number; name: string; fit_score: number | null; review_note: string | null;
  website_url: string | null; instagram_url: string | null; sustainability_notes: string | null; tags: string;
  store_count: number; store_names: string | null;
  us_store_count: number;  // US retailers carrying it, from the nightly ranking
}

// Researched discovered brands that scored between the publish and reject bands (or got no
// score), waiting for an admin: brands at US shops first, then best scores first
export async function getCloseCallBrands(context: AppContext, limit = 200): Promise<CloseCallBrand[]> {
  const db = getDB(context);
  const result = await db.prepare(`
    SELECT b.id, b.name, b.fit_score, b.review_note, b.website_url, b.instagram_url, b.sustainability_notes, b.tags,
      (SELECT COUNT(*) FROM brand_stores x WHERE x.brand_id = b.id) AS store_count,
      (SELECT GROUP_CONCAT(name, ', ') FROM (
         SELECT s.name FROM brand_stores x JOIN stores s ON s.id = x.store_id
         WHERE x.brand_id = b.id ORDER BY s.name LIMIT 3)) AS store_names,
      COALESCE(l.us_store_count, 0) AS us_store_count
    FROM brands b
    LEFT JOIN brand_leads l ON l.brand_id = b.id
    WHERE b.review_status = 'pending' AND b.merged_into_id IS NULL AND ${CLOSE_CALL_SQL}
    -- Brands at US shops first (counted by the nightly ranking), then by fit
    ORDER BY COALESCE(l.us_store_count, 0) = 0, b.fit_score IS NULL, b.fit_score DESC, b.name COLLATE NOCASE
    LIMIT ?
  `).bind(limit).all<CloseCallBrand>();
  return result.results;
}

export async function countCloseCallBrands(context: AppContext): Promise<number> {
  const row = await getDB(context).prepare(`
    SELECT COUNT(*) AS n FROM brands b
    WHERE b.review_status = 'pending' AND b.merged_into_id IS NULL AND ${CLOSE_CALL_SQL}
  `).first<{ n: number }>();
  return row?.n ?? 0;
}

// Discovered brands that research published on its own lately, newest first, to spot-check
export async function getAutoPublishedBrands(context: AppContext, days = 14, limit = 100) {
  const db = getDB(context);
  const result = await db.prepare(`
    SELECT id, name, fit_score, review_note, website_url, auto_published_at FROM brands
    WHERE auto_published_at > datetime('now', ?) AND review_status IS NULL AND active = 1 AND merged_into_id IS NULL
    ORDER BY auto_published_at DESC, id DESC
    LIMIT ?
  `).bind(`-${days} days`, limit).all<{
    id: number; name: string; fit_score: number | null; review_note: string | null; website_url: string | null; auto_published_at: string;
  }>();
  return result.results;
}

// An admin's call on a close call: publish it with the links store scrapes kept for it
export async function publishPendingBrand(context: AppContext, id: number): Promise<void> {
  await getDB(context).prepare(`
    UPDATE brands SET active = 1, include_in_global = 1, review_status = NULL, updated_at = datetime('now')
    WHERE id = ? AND review_status = 'pending'
  `).bind(id).run();
}

// An admin's "no" on a pending brand, or on one research published: hidden, links kept, so
// "Publish anyway" can still restore it. Research's own reason is kept after the admin's.
export async function rejectBrandInReview(context: AppContext, id: number): Promise<void> {
  await getDB(context).prepare(`
    UPDATE brands SET active = 0, review_status = 'rejected',
      review_note = 'Rejected in review' || CASE WHEN review_note IS NOT NULL AND review_note != ''
        THEN ' (research said: ' || review_note || ')' ELSE '' END,
      updated_at = datetime('now')
    WHERE id = ? AND (review_status = 'pending' OR (review_status IS NULL AND auto_published_at IS NOT NULL))
  `).bind(id).run();
}

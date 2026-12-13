// Admin stats: growth over time, recent additions, crawl activity, coverage and trivia.
// Every count comes from the rows as they are now, bucketed by when each was created, so a
// store deactivated last week drops out of the whole curve rather than dipping at the end.

import { utcDay, utcMonday, utcMonth } from "d3-time";
import { countryName } from "~/lib/geo.server";
import { scrapeLogStatusSql } from "../../worker/scrape-log";
import { cachedSnapshot } from "~/lib/snapshots.server";

import { RANGES, type BrandKind, type Range } from "~/lib/stats";

export { RANGES, type BrandKind, type Range };
export type Granularity = "day" | "week" | "month";

const RANGE_DAYS: Record<Exclude<Range, "all">, number> = { "30d": 30, "90d": 90, "1y": 365 };
const INTERVALS = { day: utcDay, week: utcMonday, month: utcMonth };

export function parseRange(value: string | null): Range {
  return RANGES.some((r) => r.value === value) ? (value as Range) : "90d";
}

// D1 dates are UTC 'YYYY-MM-DD HH:MM:SS'; date() trims them to the day
export function parseDay(day: string): Date {
  return new Date(`${day.slice(0, 10)}T00:00:00Z`);
}

function isoDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export interface Timeline {
  granularity: Granularity;
  // Start day of each bucket, oldest first
  dates: string[];
}

// Days for short ranges, weeks for a year, months once "all time" runs past two years
export function buildTimeline(range: Range, now: Date, earliest: string | null): Timeline {
  const end = utcDay.floor(now);
  let start = range === "all"
    ? (earliest ? parseDay(earliest) : end)
    : utcDay.offset(end, -(RANGE_DAYS[range] - 1));
  if (start > end) start = end;
  const span = utcDay.count(start, end);
  const granularity: Granularity = range === "30d" || range === "90d" ? "day"
    : range === "1y" ? "week"
    : span <= 120 ? "day" : span <= 730 ? "week" : "month";
  const interval = INTERVALS[granularity];
  const dates = interval.range(interval.floor(start), utcDay.offset(end, 1)).map(isoDay);
  return { granularity, dates };
}

type DayCount = { d: string; n: number };

// Index of the bucket holding `day`, or -1 when it falls before the first bucket
export function bucketIndex(dates: string[], day: string): number {
  let lo = 0, hi = dates.length - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (dates[mid] <= day) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return found;
}

// Rows added within each bucket
export function bucketCounts(dates: string[], rows: DayCount[]): number[] {
  const out = dates.map(() => 0);
  for (const r of rows) {
    const i = bucketIndex(dates, r.d);
    if (i >= 0) out[i] += r.n;
  }
  return out;
}

// Running total at the end of each bucket, counting everything before the first one too
export function cumulativeCounts(dates: string[], rows: DayCount[]): number[] {
  let total = rows.reduce((sum, r) => (dates.length && r.d < dates[0] ? sum + r.n : sum), 0);
  return bucketCounts(dates, rows).map((n) => (total += n));
}

// "3 days ago" from a D1 UTC timestamp, worked out on the server so it renders the same in both passes
export function timeAgo(timestamp: string, now: Date): string {
  const then = new Date(`${timestamp.replace(" ", "T")}Z`).getTime();
  const mins = Math.max(0, Math.round((now.getTime() - then) / 60_000));
  if (mins < 60) return mins <= 1 ? "just now" : `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} hr ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return days === 1 ? "yesterday" : `${days} days ago`;
  const months = Math.round(days / 30.4);
  return months < 12 ? `${months} mo ago` : `${Math.round(months / 12)} yr ago`;
}

// ── Geography ───────────────────────────────────────────────

export interface GeoPoint { id: number; name: string; city: string | null; country: string; lat: number; lng: number }

const EARTH_KM = 6371;
const KM_PER_DEG_LAT = (Math.PI * EARTH_KM) / 180;

export function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

// The store whose nearest neighbour is farthest away. Sorting by latitude lets each scan stop
// once the latitude gap alone exceeds the nearest distance found so far.
export function mostIsolated(points: GeoPoint[]): { point: GeoPoint; nearest: GeoPoint; km: number } | null {
  if (points.length < 2) return null;
  const sorted = [...points].sort((a, b) => a.lat - b.lat);
  let best: { point: GeoPoint; nearest: GeoPoint; km: number } | null = null;
  for (let i = 0; i < sorted.length; i++) {
    let nearKm = Infinity;
    let near = sorted[i];
    for (const step of [-1, 1]) {
      for (let j = i + step; j >= 0 && j < sorted.length; j += step) {
        if (Math.abs(sorted[j].lat - sorted[i].lat) * KM_PER_DEG_LAT >= nearKm) break;
        const km = haversineKm(sorted[i], sorted[j]);
        if (km < nearKm) { nearKm = km; near = sorted[j]; }
      }
    }
    if (!best || nearKm > best.km) best = { point: sorted[i], nearest: near, km: nearKm };
  }
  return best;
}

// ── Brands-per-store histogram ──────────────────────────────

const HISTOGRAM_BINS: { label: string; min: number; max: number }[] = [
  { label: "0", min: 0, max: 0 },
  { label: "1", min: 1, max: 1 },
  { label: "2", min: 2, max: 2 },
  { label: "3", min: 3, max: 3 },
  { label: "4–5", min: 4, max: 5 },
  { label: "6–10", min: 6, max: 10 },
  { label: "11–20", min: 11, max: 20 },
  { label: "21–50", min: 21, max: 50 },
  { label: "51+", min: 51, max: Infinity },
];

export function brandsPerStore(rows: { n: number; stores: number }[]) {
  const bins = HISTOGRAM_BINS.map((b) => ({ label: b.label, stores: 0 }));
  let total = 0, sum = 0;
  for (const r of rows) {
    bins[HISTOGRAM_BINS.findIndex((b) => r.n >= b.min && r.n <= b.max)].stores += r.stores;
    total += r.stores;
    sum += r.n * r.stores;
  }
  // Median from the sorted distribution: the value where half the stores are reached
  let seen = 0, median = 0;
  for (const r of [...rows].sort((a, b) => a.n - b.n)) {
    seen += r.stores;
    if (seen >= total / 2) { median = r.n; break; }
  }
  return { bins, mean: total ? sum / total : 0, median };
}

// ── Loader data ─────────────────────────────────────────────

// Curated brands were added by hand; discovered ones came from a store-site crawl and were
// published by enrichment, which writes review_note. Pending still await enrichment.
const BRAND_KIND_SQL = `CASE
  WHEN review_status = 'pending' THEN 'pending'
  WHEN review_note IS NOT NULL THEN 'discovered'
  ELSE 'curated' END`;

// Brand ↔ store links that show on the public site
const LIVE_LINKS_SQL = `
  SELECT bs.brand_id, bs.store_id, bs.created_at FROM brand_stores bs
  JOIN brands b ON b.id = bs.brand_id AND b.active = 1
  JOIN stores s ON s.id = bs.store_id AND s.active = 1`;

type Named = { id: number; name: string; n: number };

export interface Duplicates {
  store_groups: number; store_extra: number; brand_groups: number; brand_extra: number; ambiguous: number; unkeyed: number;
}

// Every row the page needs, whatever the range: the range only picks buckets from these in
// shapeStats, so one saved copy serves all four ranges.
export async function loadStatsRows(db: D1Database, now = new Date()) {
  const status = scrapeLogStatusSql("l");
  const [storeDays, brandDays, linkDays, earliestRow, crawlRows, coverageRow, brandCoverageRow, histogramRows, topBrands,
    topStores, topCountries, topCities, pairs, recentStores, recentBrands, points, duplicatesRow] = await Promise.all([
    db.prepare(`SELECT date(created_at) AS d, COUNT(*) AS n FROM stores WHERE active = 1 GROUP BY d ORDER BY d`)
      .all<DayCount>(),
    db.prepare(`
      SELECT date(created_at) AS d, ${BRAND_KIND_SQL} AS kind, COUNT(*) AS n FROM brands
      WHERE review_status = 'pending' OR (review_status IS NULL AND active = 1)
      GROUP BY d, kind ORDER BY d
    `).all<DayCount & { kind: BrandKind }>(),
    db.prepare(`SELECT date(created_at) AS d, COUNT(*) AS n FROM (${LIVE_LINKS_SQL}) GROUP BY d ORDER BY d`)
      .all<DayCount>(),
    db.prepare(`
      SELECT MIN(d) AS d FROM (
        SELECT MIN(created_at) AS d FROM stores UNION ALL SELECT MIN(created_at) FROM brands
        UNION ALL SELECT MIN(ran_at) FROM scrape_logs
      )
    `).first<{ d: string | null }>(),
    db.prepare(`
      SELECT date(l.ran_at) AS d, CASE ${status} WHEN 'success' THEN 'success' WHEN 'skipped' THEN 'skipped' ELSE 'error' END AS outcome,
        COUNT(*) AS n
      FROM scrape_logs l
      WHERE ${status} NOT IN ('running', 'queued')
      GROUP BY d, outcome
    `).all<DayCount & { outcome: "success" | "error" | "skipped" }>(),
    db.prepare(`
      SELECT COUNT(*) AS total,
        COALESCE(SUM(is_online_only = 1), 0) AS online,
        COALESCE(SUM(is_online_only = 0 AND lat IS NOT NULL AND lng IS NOT NULL), 0) AS geocoded,
        COALESCE(SUM(website_url IS NOT NULL AND website_url != ''), 0) AS website,
        COALESCE(SUM(brands_scraped_at IS NOT NULL), 0) AS scraped,
        COUNT(DISTINCT country) AS countries,
        COUNT(DISTINCT CASE WHEN city IS NOT NULL AND city != '' THEN lower(city) || '|' || country END) AS cities
      FROM stores WHERE active = 1
    `).first<{ total: number; online: number; geocoded: number; website: number; scraped: number; countries: number; cities: number }>(),
    db.prepare(`
      SELECT COALESCE(SUM(active = 1), 0) AS active,
        COALESCE(SUM(active = 1 AND website_url IS NOT NULL AND website_url != ''), 0) AS website,
        COALESCE(SUM(active = 1 AND store_locator_url IS NOT NULL AND store_locator_url != ''), 0) AS locator,
        COALESCE(SUM(active = 1 AND NOT EXISTS (
          SELECT 1 FROM brand_stores bs JOIN stores s ON s.id = bs.store_id AND s.active = 1 WHERE bs.brand_id = brands.id
        )), 0) AS orphans,
        COALESCE(SUM(review_status = 'pending'), 0) AS pending,
        COALESCE(SUM(review_status = 'rejected'), 0) AS rejected
      FROM brands
    `).first<{ active: number; website: number; locator: number; orphans: number; pending: number; rejected: number }>(),
    // D1 row reads: a correlated subquery here let SQLite walk every active brand per store
    // (1.6M rows a load). The join, `+b.active` (no index on it) and the CROSS JOINs and
    // MATERIALIZED CTEs below pin the plan: picking the 15 recent rows first, then looking
    // their links up by index. Check rows_read before changing any of them.
    db.prepare(`
      SELECT n, COUNT(*) AS stores FROM (
        SELECT COUNT(b.id) AS n FROM stores s
        LEFT JOIN brand_stores bs ON bs.store_id = s.id
        LEFT JOIN brands b ON b.id = bs.brand_id AND +b.active = 1
        WHERE s.active = 1 GROUP BY s.id
      ) GROUP BY n
    `).all<{ n: number; stores: number }>(),
    db.prepare(`
      SELECT b.id, b.name, COUNT(*) AS n FROM (${LIVE_LINKS_SQL}) l JOIN brands b ON b.id = l.brand_id
      GROUP BY b.id ORDER BY n DESC, b.name LIMIT 10
    `).all<Named>(),
    db.prepare(`
      SELECT s.id, s.name, COUNT(*) AS n FROM (${LIVE_LINKS_SQL}) l JOIN stores s ON s.id = l.store_id
      GROUP BY s.id ORDER BY n DESC, s.name LIMIT 10
    `).all<Named>(),
    db.prepare(`SELECT country AS code, COUNT(*) AS n FROM stores WHERE active = 1 GROUP BY country ORDER BY n DESC, country LIMIT 10`)
      .all<{ code: string; n: number }>(),
    db.prepare(`
      SELECT MIN(city) AS city, country, COUNT(*) AS n FROM stores
      WHERE active = 1 AND city IS NOT NULL AND city != ''
      GROUP BY lower(city), country ORDER BY n DESC, city LIMIT 10
    `).all<{ city: string; country: string; n: number }>(),
    // Pairs among the 40 most-stocked brands: a pair can't be carried together more often
    // than its rarer brand is carried at all, so the top pairs live there, and it keeps the
    // self-join small however many brands a store site lists.
    db.prepare(`
      WITH live AS MATERIALIZED (${LIVE_LINKS_SQL}),
        top AS MATERIALIZED (SELECT brand_id FROM live GROUP BY brand_id ORDER BY COUNT(*) DESC LIMIT 40),
        tl AS MATERIALIZED (SELECT brand_id, store_id FROM live WHERE brand_id IN (SELECT brand_id FROM top)),
        p AS (
          SELECT a.brand_id AS a_id, b.brand_id AS b_id, COUNT(*) AS n FROM tl a
          JOIN tl b ON b.store_id = a.store_id AND a.brand_id < b.brand_id
          GROUP BY a.brand_id, b.brand_id ORDER BY n DESC LIMIT 8
        )
      SELECT p.a_id, ba.name AS a_name, p.b_id, bb.name AS b_name, p.n FROM p
      JOIN brands ba ON ba.id = p.a_id JOIN brands bb ON bb.id = p.b_id
      ORDER BY p.n DESC, ba.name
    `).all<{ a_id: number; a_name: string; b_id: number; b_name: string; n: number }>(),
    db.prepare(`
      WITH recent AS MATERIALIZED (
        SELECT id, name, city, country, created_at FROM stores WHERE active = 1
        ORDER BY created_at DESC, id DESC LIMIT 15
      )
      SELECT s.id, s.name, s.city, s.country, s.created_at,
        (SELECT COUNT(*) FROM brand_stores bs WHERE bs.store_id = s.id) AS brands,
        (SELECT b.name FROM brand_stores bs CROSS JOIN brands b ON b.id = bs.brand_id
         WHERE bs.store_id = s.id ORDER BY bs.created_at, bs.id LIMIT 1) AS via
      FROM recent s ORDER BY s.created_at DESC, s.id DESC
    `).all<{ id: number; name: string; city: string | null; country: string; created_at: string; brands: number; via: string | null }>(),
    db.prepare(`
      WITH recent AS MATERIALIZED (
        SELECT id, name, created_at, ${BRAND_KIND_SQL} AS kind FROM brands
        WHERE review_status = 'pending' OR (review_status IS NULL AND active = 1)
        ORDER BY created_at DESC, id DESC LIMIT 15
      )
      SELECT b.id, b.name, b.created_at, b.kind,
        (SELECT COUNT(*) FROM brand_stores bs WHERE bs.brand_id = b.id) AS stores,
        (SELECT s.name FROM brand_stores bs CROSS JOIN stores s ON s.id = bs.store_id
         WHERE bs.brand_id = b.id ORDER BY bs.created_at, bs.id LIMIT 1) AS via
      FROM recent b ORDER BY b.created_at DESC, b.id DESC
    `).all<{ id: number; name: string; created_at: string; kind: BrandKind; stores: number; via: string | null }>(),
    db.prepare(`
      SELECT id, name, city, country, lat, lng FROM stores
      WHERE active = 1 AND is_online_only = 0 AND lat IS NOT NULL AND lng IS NOT NULL
    `).all<GeoPoint>(),
    // Rows sharing a match key (app/lib/match.ts) that the duplicate cleanup would merge:
    // stores in the same country and city, brands that aren't rejected. Rows the backfill
    // hasn't reached have no key yet and aren't counted.
    db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM (SELECT 1 FROM stores WHERE active = 1 AND match_key != '' AND city_key IS NOT NULL
          GROUP BY match_key, country, city_key HAVING COUNT(*) > 1)) AS store_groups,
        (SELECT COALESCE(SUM(n - 1), 0) FROM (SELECT COUNT(*) AS n FROM stores WHERE active = 1 AND match_key != '' AND city_key IS NOT NULL
          GROUP BY match_key, country, city_key HAVING n > 1)) AS store_extra,
        (SELECT COUNT(*) FROM (SELECT 1 FROM brands WHERE match_key != '' AND merged_into_id IS NULL AND COALESCE(review_status, '') != 'rejected'
          GROUP BY match_key HAVING COUNT(*) > 1)) AS brand_groups,
        (SELECT COALESCE(SUM(n - 1), 0) FROM (SELECT COUNT(*) AS n FROM brands WHERE match_key != '' AND merged_into_id IS NULL AND COALESCE(review_status, '') != 'rejected'
          GROUP BY match_key HAVING n > 1)) AS brand_extra,
        (SELECT COUNT(DISTINCT c.store_id) FROM store_match_candidates c
          JOIN stores a ON a.id = c.store_id AND a.active = 1 JOIN stores b ON b.id = c.candidate_id AND b.active = 1) AS ambiguous,
        (SELECT COUNT(*) FROM stores WHERE match_key IS NULL) + (SELECT COUNT(*) FROM brands WHERE match_key IS NULL) AS unkeyed
    `).first<Duplicates>(),
  ]);

  return {
    builtAt: now.toISOString(),
    storeDays: storeDays.results,
    brandDays: brandDays.results,
    linkDays: linkDays.results,
    earliest: earliestRow?.d ?? null,
    crawlRows: crawlRows.results,
    coverageRow,
    brandCoverageRow,
    histogramRows: histogramRows.results,
    topBrands: topBrands.results,
    topStores: topStores.results,
    topCountries: topCountries.results,
    topCities: topCities.results,
    pairs: pairs.results,
    recentStores: recentStores.results,
    recentBrands: recentBrands.results,
    points: points.results,
    duplicatesRow,
  };
}

export type StatsRows = Awaited<ReturnType<typeof loadStatsRows>>;

// The page from saved rows: buckets for the range, totals, top lists and trivia
export function shapeStats(rows: StatsRows, range: Range, now = new Date()) {
  const { storeDays, brandDays, linkDays, crawlRows, coverageRow, brandCoverageRow, histogramRows, topBrands, topStores,
    topCountries, topCities, pairs, recentStores, recentBrands, points, duplicatesRow } = rows;
  const timeline = buildTimeline(range, now, rows.earliest);
  const { dates } = timeline;

  const brandRows = (kind: BrandKind) => brandDays.filter((r) => r.kind === kind);
  const crawlRowsFor = (outcome: string) => crawlRows.filter((r) => r.outcome === outcome);
  const storeAdds = bucketCounts(dates, storeDays);

  const geo = points;
  const byLat = [...geo].sort((a, b) => b.lat - a.lat);
  const isolated = mostIsolated(geo);
  const place = (p: GeoPoint) => ({ id: p.id, name: p.name, where: [p.city, countryName(p.country)].filter(Boolean).join(", ") });
  const biggestDay = storeDays.reduce<DayCount | null>((best, r) => (!best || r.n > best.n ? r : best), null);
  const coverage = coverageRow ?? { total: 0, online: 0, geocoded: 0, website: 0, scraped: 0, countries: 0, cities: 0 };
  const brandCoverage = brandCoverageRow ?? { active: 0, website: 0, locator: 0, orphans: 0, pending: 0, rejected: 0 };
  const linkTotal = linkDays.reduce((s, r) => s + r.n, 0);
  const weekAgo = isoDay(utcDay.offset(utcDay.floor(now), -6));
  const sinceWeekAgo = (list: DayCount[]) => list.reduce((s, r) => (r.d >= weekAgo ? s + r.n : s), 0);

  return {
    range,
    builtAt: rows.builtAt,
    timeline,
    totals: {
      stores: coverage.total,
      brands: brandCoverage.active,
      links: linkTotal,
      pending: brandCoverage.pending,
      storesThisWeek: sinceWeekAgo(storeDays),
      brandsThisWeek: sinceWeekAgo(brandDays),
      linksThisWeek: sinceWeekAgo(linkDays),
    },
    growth: {
      stores: cumulativeCounts(dates, storeDays),
      storesAdded: storeAdds,
      brands: {
        curated: cumulativeCounts(dates, brandRows("curated")),
        discovered: cumulativeCounts(dates, brandRows("discovered")),
        pending: cumulativeCounts(dates, brandRows("pending")),
      },
      links: cumulativeCounts(dates, linkDays),
    },
    crawl: {
      success: bucketCounts(dates, crawlRowsFor("success")),
      error: bucketCounts(dates, crawlRowsFor("error")),
      skipped: bucketCounts(dates, crawlRowsFor("skipped")),
    },
    recentStores: recentStores.map((s) => ({ ...s, country: countryName(s.country) })),
    recentBrands: recentBrands,
    coverage: { ...coverage, unlinked: (histogramRows.find((r) => r.n === 0)?.stores ?? 0) },
    brandCoverage,
    duplicates: duplicatesRow ?? { store_groups: 0, store_extra: 0, brand_groups: 0, brand_extra: 0, ambiguous: 0, unkeyed: 0 },
    top: {
      brands: topBrands,
      stores: topStores,
      countries: topCountries.map((c) => ({ id: c.code, name: countryName(c.code), n: c.n })),
      cities: topCities.map((c) => ({ id: `${c.city}|${c.country}`, name: `${c.city}, ${countryName(c.country)}`, n: c.n })),
    },
    pairs: pairs,
    brandsPerStore: brandsPerStore(histogramRows),
    trivia: {
      northernmost: byLat.length ? place(byLat[0]) : null,
      southernmost: byLat.length ? place(byLat[byLat.length - 1]) : null,
      isolated: isolated ? { ...place(isolated.point), nearest: place(isolated.nearest), km: Math.round(isolated.km) } : null,
      biggestDay,
      storesPerBrand: brandCoverage.active ? linkTotal / brandCoverage.active : 0,
    },
  };
}

export async function getStats(db: D1Database, range: Range, now = new Date()) {
  return shapeStats(await loadStatsRows(db, now), range, now);
}

// One build reads a few hundred thousand rows (D1's free tier allows 5M a day), so the rows are
// saved for a day and rebuilt only when that runs out or an admin asks with Refresh.
export const STATS_MAX_AGE = 24 * 60 * 60;

export async function getCachedStats(db: D1Database, range: Range, now = new Date(), refresh = false) {
  const rows = await cachedSnapshot(db, "admin_stats", null, STATS_MAX_AGE, () => loadStatsRows(db, now), refresh);
  return shapeStats(rows, range, now);
}

export type Stats = ReturnType<typeof shapeStats>;

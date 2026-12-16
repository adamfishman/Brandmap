// The travel search: stores in and around a typed destination.
//
// "Ithaca, NY" is read as a city plus the state or country it's in. The city is matched
// against the cities we have stores in, allowing for a partial name ("San Fran") or a small
// misspelling ("Ithica"), and the results are every store within TRAVEL_RADIUS_KM of it. A
// destination we have no stores in ("Cortland, NY") is looked up on OpenStreetMap instead.
// A state, region or country on its own ("NY", "Tokyo", "Japan") lists the stores in it, and a
// US ZIP code ("44107") is looked up like a destination we have no stores in.

import type { Store, StoreWithBrands } from "./types";
import { findRegionsByName, normalizeCountry, regionLabel, countryName, withGeoLabels } from "./geo.server";
import { cityKey, distanceKm } from "./match";
import { type AppContext, getEnv } from "../load-context";
import { geocodePlace, US_ZIP } from "../../worker/geocode";

export const TRAVEL_RADIUS_KM = 100;

// A city name shared by more places than this ("Springfield") isn't one destination, so the
// search lists the stores in those cities without reaching out around each
const MAX_CENTERS = 5;
// D1 takes at most 100 bound parameters a query, so a long list of cities is asked for in parts
const CITY_NAMES_PER_QUERY = 50;
const LOOKUP_DAYS = 30;
// Nominatim asks for no more than a request a second and blocks clients that overdo it, which
// would also stop the store geocoding. Anyone can type a search, so new lookups are rationed.
const LOOKUPS_PER_HOUR = 60;
const MAX_QUERY_LENGTH = 80;

export type TravelStore = StoreWithBrands & {
  /** From the destination; null when the search was for a whole region, or the store has no coordinates */
  distance_km: number | null;
};

export interface TravelResult {
  stores: TravelStore[];
  /** The destination searched around, when it's one place: "Ithaca, NY" */
  place: string | null;
  /** The typed city wasn't found and `place` is the closest name we have */
  corrected: boolean;
  /** Null when the results are a whole state, region or country rather than a radius */
  radiusKm: number | null;
}

interface Place {
  city: string;
  state_region: string | null;
  country: string;
  lat: number | null;
  lng: number | null;
}

type Located = Pick<Place, "state_region" | "country">;
type Center = { lat: number; lng: number };

export async function searchTravel(
  context: AppContext,
  query: string,
  radiusKm = TRAVEL_RADIUS_KM,
): Promise<TravelResult> {
  const db = getEnv(context).DB;
  const none: TravelResult = { stores: [], place: null, corrected: false, radiusKm: null };
  const parts = query.slice(0, MAX_QUERY_LENGTH).split(",").map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return none;
  const [head, ...rest] = parts;

  // "NY" / "New York" / "USA" after the comma: each must be the place's state or its country
  const qualifiers = rest.map((q) => ({
    code: q.toLowerCase(), regions: new Set(findRegionsByName(q)), country: normalizeCountry(q),
  }));
  const qualifies = (p: Located) => qualifiers.every((q) =>
    p.state_region?.toLowerCase() === q.code || q.regions.has(`${p.country}-${p.state_region}`) || p.country === q.country);

  // The first part as a state or region (stored as ISO codes: "13" for Tokyo), or a country
  const regions = findRegionsByName(head);
  const country = head.length > 2 ? normalizeCountry(head) : null;
  const inRegion = (p: Located) =>
    p.state_region?.toLowerCase() === head.toLowerCase() || regions.includes(`${p.country}-${p.state_region}`) || p.country === country;

  const places = (await db.prepare(`
    SELECT city, state_region, country, AVG(lat) AS lat, AVG(lng) AS lng
    FROM stores
    WHERE active = 1 AND city IS NOT NULL AND city != ''
    GROUP BY city, state_region, country
    ORDER BY COUNT(*) DESC
  `).all<Place>()).results.filter(qualifies);
  // A region or country name isn't a misspelt city: "Maine" shouldn't find Mainz
  const match = matchPlaces(places, head, regions.length > 0 || country !== null);

  // A name that is both a city we have and a region ("New York", "Tokyo") means the city
  const asRegion = match.places.length === 0;

  const collect = async (cityPlaces: Place[], centers: Center[]): Promise<TravelStore[]> => {
    const clauses: string[] = [];
    const binds: (string | number)[] = [];

    if (asRegion) {
      clauses.push("lower(s.state_region) = lower(?)");
      binds.push(head);
      if (regions.length) {
        clauses.push(`(s.country || '-' || s.state_region) IN (${regions.map(() => "?").join(", ")})`);
        binds.push(...regions);
      }
      if (country) {
        clauses.push("s.country = ?");
        binds.push(country);
      }
    }
    for (const c of centers) {
      // A box around the circle, so the distance is only worked out for stores that could be in it
      const dLat = radiusKm / 111;
      const dLng = dLat / Math.cos(c.lat * Math.PI / 180);
      if (dLng > 0 && c.lng - dLng > -180 && c.lng + dLng < 180) {
        clauses.push("(s.lat BETWEEN ? AND ? AND s.lng BETWEEN ? AND ?)");
        binds.push(c.lat - dLat, c.lat + dLat, c.lng - dLng, c.lng + dLng);
      } else {
        clauses.push("(s.lat BETWEEN ? AND ?)");
        binds.push(c.lat - dLat, c.lat + dLat);
      }
    }

    const select = (where: string, values: (string | number)[]) =>
      db.prepare(`SELECT s.* FROM stores s WHERE s.active = 1 AND (${where})`).bind(...values).all<Store>();
    const queries = clauses.length ? [select(clauses.join(" OR "), binds)] : [];
    // "San" starts the names of more cities than one query can list
    const cityNames = [...new Set(cityPlaces.map((p) => p.city))];
    for (let i = 0; i < cityNames.length; i += CITY_NAMES_PER_QUERY) {
      const names = cityNames.slice(i, i + CITY_NAMES_PER_QUERY);
      queries.push(select(`s.city IN (${names.map(() => "?").join(", ")})`, names));
    }
    const byId = new Map<number, Store>();
    for (const result of await Promise.all(queries)) {
      for (const row of result.results) byId.set(row.id, row);
    }
    const rows = [...byId.values()];

    const cityKeys = new Set(cityPlaces.map(tupleKey));
    const found: (TravelStore & { rank: number })[] = [];
    for (const s of rows) {
      const inCity = s.city != null && cityKeys.has(tupleKey({ ...s, city: s.city }));
      const distance = centers.length && s.lat != null && s.lng != null
        ? Math.min(...centers.map((c) => distanceKm(c, { lat: s.lat!, lng: s.lng! })))
        : null;
      const near = distance !== null && distance <= radiusKm;
      if (!inCity && !near && !(asRegion && qualifies(s) && inRegion(s))) continue;
      found.push({
        ...withGeoLabels(s), brands: [], distance_km: distance,
        // Nearest first; a store in the city without coordinates sits with the city's own
        rank: distance ?? (inCity ? 0 : Infinity),
      });
    }
    found.sort((a, b) => a.rank - b.rank || (a.city ?? "").localeCompare(b.city ?? "") || a.name.localeCompare(b.name));
    return found.map(({ rank, ...store }) => store);
  };

  const located = match.places.filter((p): p is Place & Center => p.lat != null && p.lng != null);
  const centers = match.places.length <= MAX_CENTERS ? located : [];
  const stores = await collect(match.places, centers);
  if (stores.length) {
    return {
      stores,
      place: match.places.length === 1 ? placeLabel(match.places[0]) : null,
      corrected: match.fuzzy,
      radiusKm: centers.length ? radiusKm : null,
    };
  }

  // Nowhere we have stores, and not a region we know: ask OpenStreetMap where it is
  if (regions.length || country) return none;
  const spot = await lookUpPlace(db, parts.join(", "));
  if (!spot) return none;
  return { stores: await collect([], [spot]), place: spot.label, corrected: false, radiusKm };
}

// ── Stores near a point ("Use my location") ──────────────────

export async function searchNear(
  context: AppContext,
  center: Center,
  radiusKm = TRAVEL_RADIUS_KM,
): Promise<TravelResult> {
  const db = getEnv(context).DB;
  const dLat = radiusKm / 111;
  const dLng = dLat / Math.cos(center.lat * Math.PI / 180);
  const boxed = dLng > 0 && center.lng - dLng > -180 && center.lng + dLng < 180;
  const rows = (boxed
    ? await db.prepare(`SELECT * FROM stores WHERE active = 1 AND lat BETWEEN ? AND ? AND lng BETWEEN ? AND ?`)
      .bind(center.lat - dLat, center.lat + dLat, center.lng - dLng, center.lng + dLng).all<Store>()
    : await db.prepare(`SELECT * FROM stores WHERE active = 1 AND lat BETWEEN ? AND ?`)
      .bind(center.lat - dLat, center.lat + dLat).all<Store>()
  ).results;

  const stores: TravelStore[] = [];
  for (const s of rows) {
    if (s.lat == null || s.lng == null) continue;
    const distance = distanceKm(center, { lat: s.lat, lng: s.lng });
    if (distance <= radiusKm) stores.push({ ...withGeoLabels(s), brands: [], distance_km: distance });
  }
  stores.sort((a, b) => a.distance_km! - b.distance_km! || a.name.localeCompare(b.name));
  return { stores, place: null, corrected: false, radiusKm };
}

// "41.481,-81.798" from the URL; null unless it's a real latitude and longitude
export function parseNear(value: string | null): Center | null {
  const m = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(value ?? "");
  if (!m) return null;
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null;
}

// ── Matching the typed city to the cities we have ────────────

// Exact name first, then names starting with what was typed, then the closest spelling
function matchPlaces(places: Place[], typed: string, exactOnly: boolean): { places: Place[]; fuzzy: boolean } {
  const key = placeKey(typed);
  const keyed = places.map((place) => ({ place, key: placeKey(place.city) }));

  const exact = keyed.filter((p) => p.key === key);
  if (exact.length || exactOnly) return { places: exact.map((p) => p.place), fuzzy: false };

  if (key.length >= 3) {
    const partial = keyed.filter((p) => p.key.startsWith(key));
    if (partial.length) return { places: partial.map((p) => p.place), fuzzy: false };
  }

  // One slip in a short name, two in a long one; shorter names are too easily another city
  if (key.length >= 5) {
    const allowed = key.length >= 8 ? 2 : 1;
    const scored = keyed.map((p) => ({ ...p, d: editDistance(key, p.key) })).filter((p) => p.d <= allowed);
    const best = Math.min(...scored.map((p) => p.d));
    return { places: scored.filter((p) => p.d === best).map((p) => p.place), fuzzy: scored.length > 0 };
  }
  return { places: [], fuzzy: false };
}

// cityKey folds case, accents and "St."/"Saint"; cities in other scripts compare as written
const placeKey = (city: string) => cityKey(city) ?? city.trim().toLowerCase();

const tupleKey = (p: Pick<Place, "city" | "state_region" | "country">) => `${p.city}|${p.state_region ?? ""}|${p.country}`;

function placeLabel(p: Place): string {
  return [p.city, regionLabel(p.country, p.state_region) ?? countryName(p.country)].filter(Boolean).join(", ");
}

// Edits to turn one word into the other, counting two swapped neighbours ("Chiacgo") as one
export function editDistance(a: string, b: string): number {
  let prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        row[j] = Math.min(row[j], prev2[j - 2] + 1);
      }
    }
    prev2 = prev;
    prev = row;
  }
  return prev[b.length];
}

// ── Destinations we have no stores in ────────────────────────

// Each destination is looked up on OpenStreetMap once and remembered (place_lookups), found
// or not. If the lookup itself fails the search just comes back empty, and tries again next time,
// as it does once LOOKUPS_PER_HOUR new destinations have been looked up within the hour.
async function lookUpPlace(db: D1Database, query: string): Promise<(Center & { label: string }) | null> {
  const key = query.toLowerCase().replace(/\s+/g, " ");
  // A place name has letters, and at least a few characters; or it's a US ZIP code
  if (!US_ZIP.test(key) && (key.length < 3 || !/\p{L}/u.test(key))) return null;
  try {
    const known = await db.prepare(`
      SELECT lat, lng, label FROM place_lookups
      WHERE query_key = ? AND looked_up_at > datetime('now', '-${LOOKUP_DAYS} days')
    `).bind(key).first<{ lat: number | null; lng: number | null; label: string | null }>();
    if (known) {
      return known.lat != null && known.lng != null ? { lat: known.lat, lng: known.lng, label: known.label ?? query } : null;
    }
    const recent = await db.prepare(
      `SELECT COUNT(*) AS n FROM place_lookups WHERE looked_up_at > datetime('now', '-1 hour')`,
    ).first<number>("n");
    if ((recent ?? 0) >= LOOKUPS_PER_HOUR) return null;

    const place = await geocodePlace(query);
    await db.prepare(`DELETE FROM place_lookups WHERE looked_up_at <= datetime('now', '-${LOOKUP_DAYS} days')`).run();
    await db.prepare(`
      INSERT OR REPLACE INTO place_lookups (query_key, lat, lng, label, looked_up_at) VALUES (?, ?, ?, ?, datetime('now'))
    `).bind(key, place?.lat ?? null, place?.lng ?? null, place?.label ?? null).run();
    return place;
  } catch (err) {
    console.warn(`Travel search couldn't look up "${query}":`, err);
    return null;
  }
}

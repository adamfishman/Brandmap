/**
 * Geocoding, and store website lookups, via OpenStreetMap Nominatim.
 * Usage policy: at most 1 request/second and an identifying User-Agent.
 * https://operations.osmfoundation.org/policies/nominatim/
 */

import { fetchWithRetry } from "./scraper";
import { normalizeCountry, regionLabel } from "../app/lib/geo.server";

const NOMINATIM_URL = "https://nominatim.openstreetmap.org/search";
const USER_AGENT = "Brandmap/1.0 (store locator; https://github.com/adamfishman/brandmap)";
export const NOMINATIM_GAP_MS = 1100;

export type GeocodeStatus = "exact" | "approx" | "failed";

export interface GeocodeInput {
  name: string;
  address: string | null;
  city: string | null;
  state_region: string | null;
  country: string | null;
  postal_code: string | null;
}

export interface GeocodeResult {
  status: GeocodeStatus;
  lat: number | null;
  lng: number | null;
  /** The shop's own OpenStreetMap object ("node/123"), when the search matched the shop by name */
  osmId: string | null;
}

interface NominatimHit {
  lat: string;
  lon: string;
  osm_type?: string;
  osm_id?: number;
  name?: string;
  category?: string;
  type?: string;
  addresstype?: string;
  extratags?: Record<string, string> | null;
  address?: Record<string, string>;
}

// OSM categories that mean the search matched the shop itself rather than a street or town
const PLACE_CATEGORIES = new Set(["shop", "amenity", "building", "craft", "office", "tourism"]);

// Tries the street address, then the shop by name within its city, then the city itself.
// Each attempt is one Nominatim request; callers must leave NOMINATIM_GAP_MS between calls,
// which `sleepBetween` handles inside this function.
export async function geocodeStore(
  store: GeocodeInput,
  sleepBetween: (ms: number) => Promise<void> = sleep,
): Promise<GeocodeResult> {
  const iso = normalizeCountry(store.country);
  const country = iso?.toLowerCase();
  const city = store.city?.trim() || undefined;
  // state_region holds an ISO subdivision code ("13" for Tokyo); Nominatim wants the name
  const state = (iso && regionLabel(iso, store.state_region)) || undefined;
  let first = true;
  const search = async (params: Record<string, string | undefined>) => {
    if (!first) await sleepBetween(NOMINATIM_GAP_MS);
    first = false;
    return nominatimSearch({ ...params, countrycodes: country });
  };

  if (store.address?.trim()) {
    const hit = await search({
      street: store.address.trim(),
      city,
      state,
      postalcode: store.postal_code ?? undefined,
    });
    if (hit) return { status: "exact", ...coords(hit), osmId: shopOsmId(hit, store.name) };
  }

  if (city) {
    const hit = await search({ q: `${store.name}, ${city}` });
    if (hit && PLACE_CATEGORIES.has(hit.category ?? "")) return { status: "exact", ...coords(hit), osmId: shopOsmId(hit, store.name) };

    const cityHit = await search({ city, state });
    if (cityHit) return { status: "approx", ...coords(cityHit), osmId: null };
  }

  return { status: "failed", lat: null, lng: null, osmId: null };
}

// "node/123" for a hit that is the shop itself: a shop-like place whose name matches the
// store's. A street, house or town that a search landed on gives no id, so two stores only
// share an id when OpenStreetMap placed both at the same named shop.
export function shopOsmId(hit: Pick<NominatimHit, "osm_type" | "osm_id" | "category" | "name">, storeName: string): string | null {
  if (!PLACE_CATEGORIES.has(hit.category ?? "") || !sameName(hit.name, storeName)) return null;
  const type = hit.osm_type?.toLowerCase();
  if (!type || !["node", "way", "relation"].includes(type) || !Number.isSafeInteger(hit.osm_id) || hit.osm_id! <= 0) return null;
  return `${type}/${hit.osm_id}`;
}

async function nominatimSearch(params: Record<string, string | undefined>): Promise<NominatimHit | null> {
  return (await nominatimHits(params, 1))[0] ?? null;
}

async function nominatimHits(
  params: Record<string, string | undefined>, limit: number, retry = true,
): Promise<NominatimHit[]> {
  const url = new URL(NOMINATIM_URL);
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("limit", String(limit));
  for (const [k, v] of Object.entries(params)) {
    if (v) url.searchParams.set(k, v);
  }
  const init = { headers: { "User-Agent": USER_AGENT, "Accept-Language": "en" } };
  const res = retry ? await fetchWithRetry(url.toString(), init) : await fetch(url.toString(), init);
  if (!res.ok) throw new Error(`Nominatim returned ${res.status}`);
  return await res.json() as NominatimHit[];
}

// ── Destinations typed into the travel search ───────────────

export interface GeocodedPlace {
  lat: number;
  lng: number;
  /** "Cortland, New York, United States" */
  label: string;
}

// Where a typed destination is ("Cortland, NY", "Kyoto"): one Nominatim request, without
// retries and with a short timeout since a visitor is waiting on it. Only towns, regions and
// addresses count (layer=address), so a shop that happens to share the name isn't taken.
// Null when nothing matches; throws when Nominatim can't be reached, so callers can tell a
// miss (worth remembering) from an outage (worth trying again).
// A US ZIP code ("44107", "44107-1234") is looked up as a postcode in the US: as free text
// Nominatim errors on a bare number, or finds the same digits in another country.
export async function geocodePlace(query: string): Promise<GeocodedPlace | null> {
  const zip = US_ZIP.exec(query.trim())?.[1];
  const url = new URL(NOMINATIM_URL);
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("limit", "1");
  url.searchParams.set("addressdetails", "1");
  if (zip) {
    url.searchParams.set("postalcode", zip);
    url.searchParams.set("countrycodes", "us");
  } else {
    url.searchParams.set("layer", "address");
    url.searchParams.set("q", query);
  }
  const res = await fetch(url.toString(), {
    headers: { "User-Agent": USER_AGENT, "Accept-Language": "en" },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`Nominatim returned ${res.status}`);
  const hit = (await res.json() as NominatimHit[])[0];
  if (!hit) return null;
  const { lat, lng } = coords(hit);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (zip) {
    // "Lakewood, Ohio 44107"
    const a = hit.address ?? {};
    const town = a.city ?? a.town ?? a.village ?? a.hamlet ?? a.suburb;
    return { lat, lng, label: [town, [a.state, zip].filter(Boolean).join(" ")].filter(Boolean).join(", ") };
  }
  const parts = [hit.name, hit.address?.state, hit.address?.country].filter(Boolean) as string[];
  const label = parts.filter((p, i) => parts.indexOf(p) === i).join(", ") || query;
  return { lat, lng, label };
}

export const US_ZIP = /^(\d{5})(?:-\d{4})?$/;

// ── Store websites from OpenStreetMap ───────────────────────

// Tags OSM mappers put a shop's site under, most common first
const WEBSITE_TAGS = ["website", "contact:website", "url"];

// The website OSM lists for this shop, found by name within its city: one Nominatim request,
// without retries (a miss just leaves the search to the AI). Only a shop-like place whose name
// matches the store's counts, so a same-named street or a neighbour's site isn't taken.
// osmId is the first such shop, with a website or not.
export async function osmStoreWebsite(
  store: Pick<GeocodeInput, "name" | "city" | "country">,
): Promise<{ url: string | null; osmId: string | null }> {
  const city = store.city?.trim();
  if (!city || !store.name.trim()) return { url: null, osmId: null };
  const hits = await nominatimHits(
    { q: `${store.name}, ${city}`, countrycodes: normalizeCountry(store.country)?.toLowerCase(), extratags: "1" },
    3, false,
  );
  let osmId: string | null = null;
  for (const hit of hits) {
    if (!PLACE_CATEGORIES.has(hit.category ?? "") || !sameName(hit.name, store.name)) continue;
    const id = shopOsmId(hit, store.name);
    osmId ??= id;
    const site = WEBSITE_TAGS.map((t) => hit.extratags?.[t]?.trim()).find(Boolean);
    if (site) return { url: /^https?:\/\//i.test(site) ? site : `https://${site}`, osmId: id };
  }
  return { url: null, osmId };
}

// "Son of a Stag" matches "Son Of A Stag Ltd" and "The Son of a Stag"; one name must hold the other
export function sameName(a: string | undefined, b: string): boolean {
  const norm = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ").replace(/^the\s+/, "").replace(/[^a-z0-9]+/g, "");
  const x = norm(a ?? "");
  const y = norm(b);
  return x.length >= 3 && y.length >= 3 && (x.includes(y) || y.includes(x));
}

function coords(hit: NominatimHit): { lat: number; lng: number } {
  return { lat: parseFloat(hit.lat), lng: parseFloat(hit.lon) };
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

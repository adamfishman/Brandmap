/**
 * Geocoding via OpenStreetMap Nominatim.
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
}

interface NominatimHit {
  lat: string;
  lon: string;
  category?: string;
  type?: string;
  addresstype?: string;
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
    if (hit) return { status: "exact", ...coords(hit) };
  }

  if (city) {
    const hit = await search({ q: `${store.name}, ${city}` });
    if (hit && PLACE_CATEGORIES.has(hit.category ?? "")) return { status: "exact", ...coords(hit) };

    const cityHit = await search({ city, state });
    if (cityHit) return { status: "approx", ...coords(cityHit) };
  }

  return { status: "failed", lat: null, lng: null };
}

async function nominatimSearch(params: Record<string, string | undefined>): Promise<NominatimHit | null> {
  const url = new URL(NOMINATIM_URL);
  url.searchParams.set("format", "jsonv2");
  url.searchParams.set("limit", "1");
  for (const [k, v] of Object.entries(params)) {
    if (v) url.searchParams.set(k, v);
  }
  const res = await fetchWithRetry(url.toString(), {
    headers: { "User-Agent": USER_AGENT, "Accept-Language": "en" },
  });
  if (!res.ok) throw new Error(`Nominatim returned ${res.status}`);
  const hits = await res.json() as NominatimHit[];
  return hits[0] ?? null;
}

function coords(hit: NominatimHit): { lat: number; lng: number } {
  return { lat: parseFloat(hit.lat), lng: parseFloat(hit.lon) };
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

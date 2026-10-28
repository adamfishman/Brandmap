// Client-side filtering for the public brands and stores lists. State lives in
// the URL search params so filtered views are shareable.
import type { BrandListItem, Store } from "~/lib/types";

// Case- and accent-insensitive comparison form ("Café" matches "cafe")
export function normalize(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
}

export function filterBrands(
  brands: BrandListItem[],
  { q, tag }: { q?: string | null; tag?: string | null },
): BrandListItem[] {
  const needle = normalize(q ?? "");
  return brands.filter(
    (b) =>
      (!tag || b.parsedTags.includes(tag)) &&
      (!needle || normalize(b.name).includes(needle)),
  );
}

export type StoreKind = "physical" | "online";

export function isStoreKind(v: unknown): v is StoreKind {
  return v === "physical" || v === "online";
}

export interface StoreFilters {
  q?: string | null;
  country?: string | null; // ISO alpha-2
  region?: string | null; // state_region code, only meaningful with a country
  kind?: StoreKind | null;
}

// The store fields the list filters read
type FilterableStore = Pick<Store, "name" | "city" | "address" | "country" | "state_region" | "is_online_only"> & {
  country_label?: string;
  region_label?: string | null;
};

export function filterStores<T extends FilterableStore>(stores: T[], f: StoreFilters): T[] {
  const needle = normalize(f.q ?? "");
  return stores.filter((s) => {
    if (f.country && s.country !== f.country) return false;
    if (f.country && f.region && s.state_region !== f.region) return false;
    if (f.kind === "online" && !s.is_online_only) return false;
    if (f.kind === "physical" && s.is_online_only) return false;
    if (!needle) return true;
    return [s.name, s.city, s.address].some((v) => v && normalize(v).includes(needle));
  });
}

export interface Option {
  code: string;
  name: string;
}

const byOptionName = (a: Option, b: Option) => a.name.localeCompare(b.name);

export function storeCountryOptions(stores: FilterableStore[]): Option[] {
  const seen = new Map<string, string>();
  for (const s of stores) {
    if (!seen.has(s.country)) seen.set(s.country, s.country_label || s.country);
  }
  return [...seen].map(([code, name]) => ({ code, name })).sort(byOptionName);
}

export function storeRegionOptions(stores: FilterableStore[], country: string | null): Option[] {
  if (!country) return [];
  const seen = new Map<string, string>();
  for (const s of stores) {
    if (s.country !== country || !s.state_region || seen.has(s.state_region)) continue;
    seen.set(s.state_region, s.region_label || s.state_region);
  }
  return [...seen].map(([code, name]) => ({ code, name })).sort(byOptionName);
}

/**
 * shouldRevalidate for list pages that filter client-side: changing only the
 * query string (search box, dropdowns, tags) must not refetch the loader.
 */
export function skipRevalidateOnFilterChange({
  currentUrl,
  nextUrl,
  formMethod,
  defaultShouldRevalidate,
}: {
  currentUrl: URL;
  nextUrl: URL;
  formMethod?: string;
  defaultShouldRevalidate: boolean;
}): boolean {
  if (!formMethod && currentUrl.pathname === nextUrl.pathname) return false;
  return defaultShouldRevalidate;
}

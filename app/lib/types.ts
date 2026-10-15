export interface Brand {
  id: number;
  name: string;
  slug: string;
  website_url: string | null;
  store_locator_url: string | null;
  instagram_url: string | null;
  scrape_strategy: "html_static" | "stockist_api" | "manual";
  sustainability_notes: string | null;
  tags: string; // JSON array string
  active: number;
  include_in_global: number;
  last_scraped_at: string | null;
  review_status?: "pending" | "rejected" | null; // set on brands discovered on store sites
  review_note?: string | null; // why enrichment published or rejected a discovered brand
  enriched_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface Store {
  id: number;
  name: string;
  slug: string;
  address: string | null;
  city: string | null;
  state_region: string | null; // ISO 3166-2 subdivision code without the country prefix ("NY", "13")
  country: string; // ISO 3166-1 alpha-2
  postal_code: string | null;
  lat: number | null;
  lng: number | null;
  website_url: string | null;
  instagram_url: string | null;
  google_place_id: string | null;
  phone: string | null;
  hours: string | null; // JSON object string
  is_online_only: number;
  active: number;
  geocode_status?: GeocodeStatus | null; // NULL = not geocoded yet
  geocoded_at?: string | null;
  brands_scraped_at?: string | null;
  suggested_website_url?: string | null;
  website_searched_at?: string | null;
  created_at: string;
  updated_at: string;
  // Display labels added by the db layer (see withGeoLabels); not columns
  country_label?: string;
  region_label?: string | null;
}

// 'approx' pins sit at the city centre because the shop itself wasn't found
export type GeocodeStatus = "exact" | "approx" | "manual" | "failed";

export interface BrandStore {
  brand_id: number;
  store_id: number;
  confirmed: number;
  source: string;
  relationship: BrandStoreRelationship;
}

// 'own' marks a brand's own shop (e.g. a flagship) rather than an independent stockist.
export type BrandStoreRelationship = "stockist" | "own";

export interface ScrapeLog {
  id: number;
  brand_id: number | null;
  status: string;
  stores_found: number;
  stores_added: number;
  stores_updated: number;
  message: string | null;
  ran_at: string;
}

export interface StoreWithBrands extends Store {
  brands: (Brand & { relationship?: BrandStoreRelationship })[];
}

export interface BrandWithStores extends Brand {
  stores: (Store & { relationship?: BrandStoreRelationship })[];
  parsedTags: string[];
}

export interface BrandListItem extends BrandWithStores {
  store_count: number;
  country_count: number;
}

export function parseTags(tags: string): string[] {
  try {
    return JSON.parse(tags);
  } catch {
    return [];
  }
}

export function parseHours(hours: string | null): Record<string, string> {
  if (!hours) return {};
  try {
    return JSON.parse(hours);
  } catch {
    return {};
  }
}

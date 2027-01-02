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
  // Scraper recipes (worker/recipe.ts)
  use_recipe?: number;
  scrape_recipe?: string | null;
  scrape_recipe_status?: string | null;
  scrape_recipe_note?: string | null;
  scrape_recipe_at?: string | null;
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
  osm_id?: string | null; // the shop's OpenStreetMap object ("node/123"), from the geocoder or website search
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
  id: number;
  brand_id: number;
  store_id: number;
  confirmed: number;
  source: string;
  relationship: BrandStoreRelationship;
  mainline: number; // 1 = carries the brand's own line, 0 = only collabs involving it
}

// Qualifies a brand_stores link: "sacai x Carhartt WIP" at a store is the sacai link
// plus a collab with partner "Carhartt WIP". A collab is never a brand of its own.
export interface BrandStoreCollab {
  id: number;
  brand_store_id: number;
  partner_name: string;
  partner_brand_id: number | null; // set when the partner is a tracked brand
  store_exclusive: number; // 1 = made with the store itself
  source_label: string | null; // raw text as the store listed it
  created_at: string;
  // Added by the db layer: the partner's slug when it's an active brand, for linking
  partner_slug?: string | null;
}

// A collab where the brand being viewed is the partner, with the owning brand and store
export interface PartnerCollab {
  id: number;
  owner_name: string;
  owner_slug: string | null; // null when the owning brand isn't public
  partner_name: string;
  store_exclusive: number;
  store_name: string;
  store_slug: string;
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
  brands: (Brand & { relationship?: BrandStoreRelationship; mainline?: number; collabs?: BrandStoreCollab[] })[];
}

export interface BrandWithStores extends Brand {
  stores: (Store & { relationship?: BrandStoreRelationship; mainline?: number })[];
  parsedTags: string[];
  partnerCollabs?: PartnerCollab[];
}

// A brand as the public brands list shows it
export type BrandListItem = Pick<Brand, "id" | "name" | "slug" | "scrape_strategy" | "sustainability_notes" | "tags"> & {
  parsedTags: string[];
  store_count: number;
  country_count: number;
};

// What the map page needs of a store: the pin, the popup, and its brands by id
export interface MapStore extends Pick<Store,
  "id" | "name" | "slug" | "address" | "city" | "state_region" | "country" | "geocode_status"
> {
  lat: number;
  lng: number;
  country_label: string;
  region_label: string | null;
  brandIds: number[]; // active brands, in name order
}

export type MapBrand = Pick<Brand, "id" | "name">;

export type LinkPair = [brandId: number, storeId: number];
export type LinkDecision = "confirmed" | "removed";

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

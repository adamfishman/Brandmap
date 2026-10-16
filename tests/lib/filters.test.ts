import { describe, it, expect } from 'vitest';
import {
  filterBrands,
  filterStores,
  normalize,
  skipRevalidateOnFilterChange,
  storeCountryOptions,
  storeRegionOptions,
} from '~/lib/filters';
import type { BrandListItem, StoreWithBrands } from '~/lib/types';

const brand = (name: string, tags: string[]) =>
  ({ name, parsedTags: tags }) as unknown as BrandListItem;

const store = (s: Partial<StoreWithBrands>) =>
  ({ name: 'Shop', city: null, address: null, state_region: null, is_online_only: 0, brands: [], ...s }) as StoreWithBrands;

describe('normalize', () => {
  it('ignores case, accents and surrounding whitespace', () => {
    expect(normalize('  Café Ñandú ')).toBe('cafe nandu');
  });
});

describe('filterBrands', () => {
  const brands = [brand('Alpha Denim', ['denim']), brand('Béta', ['footwear']), brand('Gamma', ['denim'])];

  it('returns everything with no filters', () => {
    expect(filterBrands(brands, {})).toHaveLength(3);
  });

  it('matches name substrings, ignoring case and accents', () => {
    expect(filterBrands(brands, { q: 'BETA' }).map(b => b.name)).toEqual(['Béta']);
    expect(filterBrands(brands, { q: 'denim' }).map(b => b.name)).toEqual(['Alpha Denim']);
  });

  it('combines search with the tag filter', () => {
    expect(filterBrands(brands, { tag: 'denim' })).toHaveLength(2);
    expect(filterBrands(brands, { tag: 'denim', q: 'gam' }).map(b => b.name)).toEqual(['Gamma']);
  });
});

describe('filterStores', () => {
  const stores = [
    store({ id: 1, name: 'Shop One', city: 'Portland', address: '1 Main St', country: 'US', state_region: 'OR' }),
    store({ id: 2, name: 'Denim Hut', city: 'Seattle', country: 'US', state_region: 'WA' }),
    store({ id: 3, name: 'Tokyo Goods', city: 'Shibuya', country: 'JP', state_region: '13' }),
    store({ id: 4, name: 'Webshop', country: 'US', is_online_only: 1 }),
  ];
  const ids = (r: StoreWithBrands[]) => r.map(s => s.id);

  it('searches name, city and address', () => {
    expect(ids(filterStores(stores, { q: 'hut' }))).toEqual([2]);
    expect(ids(filterStores(stores, { q: 'shibuya' }))).toEqual([3]);
    expect(ids(filterStores(stores, { q: 'main st' }))).toEqual([1]);
  });

  it('filters by country and region', () => {
    expect(ids(filterStores(stores, { country: 'US' }))).toEqual([1, 2, 4]);
    expect(ids(filterStores(stores, { country: 'US', region: 'WA' }))).toEqual([2]);
  });

  it('ignores a region without a country', () => {
    expect(filterStores(stores, { region: 'WA' })).toHaveLength(4);
  });

  it('filters physical vs online-only stores', () => {
    expect(ids(filterStores(stores, { kind: 'online' }))).toEqual([4]);
    expect(ids(filterStores(stores, { kind: 'physical' }))).toEqual([1, 2, 3]);
  });
});

describe('store filter options', () => {
  const stores = [
    store({ country: 'US', country_label: 'United States', state_region: 'WA', region_label: 'Washington' }),
    store({ country: 'US', country_label: 'United States', state_region: 'OR', region_label: 'Oregon' }),
    store({ country: 'JP', country_label: 'Japan', state_region: '13', region_label: 'Tokyo' }),
    store({ country: 'US', country_label: 'United States', state_region: null }),
  ];

  it('lists each country once, sorted by name', () => {
    expect(storeCountryOptions(stores)).toEqual([
      { code: 'JP', name: 'Japan' },
      { code: 'US', name: 'United States' },
    ]);
  });

  it('lists regions for the chosen country only', () => {
    expect(storeRegionOptions(stores, 'US')).toEqual([
      { code: 'OR', name: 'Oregon' },
      { code: 'WA', name: 'Washington' },
    ]);
    expect(storeRegionOptions(stores, null)).toEqual([]);
  });
});

describe('skipRevalidateOnFilterChange', () => {
  const args = (from: string, to: string, formMethod?: string) => ({
    currentUrl: new URL(from, 'http://x'),
    nextUrl: new URL(to, 'http://x'),
    formMethod,
    defaultShouldRevalidate: true,
  });

  it('skips the loader when only the query string changes', () => {
    expect(skipRevalidateOnFilterChange(args('/stores', '/stores?q=a'))).toBe(false);
    expect(skipRevalidateOnFilterChange(args('/brands?q=a', '/brands?q=ab&tag=denim'))).toBe(false);
  });

  it('defers to the default for other navigations and form submissions', () => {
    expect(skipRevalidateOnFilterChange(args('/stores', '/brands'))).toBe(true);
    expect(skipRevalidateOnFilterChange(args('/stores', '/stores?q=a', 'POST'))).toBe(true);
  });
});

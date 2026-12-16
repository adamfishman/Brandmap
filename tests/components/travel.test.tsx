import { describe, it, expect, vi } from 'vitest';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';

const data = vi.hoisted(() => ({ current: {} as any, navigation: { state: 'idle' } as any }));

// The page reads its data with useLoaderData and navigates after locating the visitor, which
// need a data router; a memory router and a plain form are enough to render it
vi.mock('react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router')>()),
  useLoaderData: () => data.current,
  useNavigation: () => data.navigation,
  Form: ({ children, method }: any) => <form method={method}>{children}</form>,
}));
vi.mock('~/components/StoreMap', () => ({ default: () => null }));

async function render(loaderData: any, navigation: any = { state: 'idle' }) {
  data.current = loaderData;
  data.navigation = navigation;
  const { default: Travel } = await import('~/routes/_public.travel');
  return renderToString(<MemoryRouter><Travel /></MemoryRouter>);
}

const store = {
  id: 1, slug: 'pdx-shop', name: 'PDX Shop', address: '1 Main St', city: 'Portland', state_region: 'OR',
  region_label: 'Oregon', phone: null, lat: 45.5, lng: -122.6, distance_km: 3.2,
};

describe('travel page', () => {
  it('offers the location button before anything is searched', async () => {
    const html = await render({ stores: [], city: '', place: null, corrected: false, radiusKm: null, near: false });

    expect(html).toContain('Use my location');
    expect(html).toContain('City, state or ZIP');
    expect(html).toContain('Browse all stores');
  });

  it('lists the stores near the visitor', async () => {
    const html = await render({ stores: [store], city: '', place: null, corrected: false, radiusKm: 100, near: true });

    expect(html).toMatch(/1 store(<!-- -->)? within 100 km \(62 mi\) of (<!-- -->)?your location/);
    expect(html).toContain('href="/stores/pdx-shop"');
    expect(html).toMatch(/3 km/);
    expect(html).not.toContain('Browse all stores');
  });

  it('shows "Locating…" while near-me results load, not while a typed search does', async () => {
    const empty = { stores: [], city: '', place: null, corrected: false, radiusKm: null, near: false };

    const near = await render(empty, { state: 'loading', location: { search: '?near=41.481,-81.798' } });
    expect(near).toContain('Locating…');

    const typed = await render(empty, { state: 'loading', location: { search: '?city=44107' } });
    expect(typed).toContain('Use my location');
    expect(typed).not.toContain('Locating…');
  });

  it('names the place a city search found', async () => {
    const html = await render({ stores: [], city: '44107', place: 'Lakewood, Ohio 44107', corrected: false, radiusKm: 100, near: false });

    expect(html).toMatch(/No stores found within 100 km \(62 mi\) of (<!-- -->)?Lakewood, Ohio 44107/);
  });
});

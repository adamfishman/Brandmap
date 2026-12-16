import { describe, it, expect, vi, afterEach } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { makeContext } from '../mocks/context';
import { searchTravel, searchNear, parseNear, editDistance } from '~/lib/travel.server';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(__dirname, '../../migrations');

type Row = { slug: string; city: string; state: string; country?: string; lat?: number; lng?: number; active?: number };

// Ithaca and Cortland are 30 km apart; Buffalo is 200 km from both
const UPSTATE: Row[] = [
  { slug: 'ithaca-shop', city: 'Ithaca', state: 'NY', lat: 42.4406, lng: -76.4966 },
  { slug: 'cortland-shop', city: 'Cortland', state: 'NY', lat: 42.6012, lng: -76.1805 },
  { slug: 'buffalo-shop', city: 'Buffalo', state: 'NY', lat: 42.8864, lng: -78.8784 },
  { slug: 'portland-or-shop', city: 'Portland', state: 'OR', lat: 45.5152, lng: -122.6784 },
  { slug: 'portland-me-shop', city: 'Portland', state: 'ME', lat: 43.6591, lng: -70.2568 },
];

async function setup(rows: Row[] = UPSTATE) {
  const db = makeD1(MIGRATIONS);
  let id = 1;
  for (const r of rows) {
    await db.prepare(
      `INSERT INTO stores (id, name, slug, city, state_region, country, lat, lng, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id++, r.slug, r.slug, r.city, r.state, r.country ?? 'US', r.lat ?? null, r.lng ?? null, r.active ?? 1).run();
  }
  return { db, ctx: makeContext(db) };
}

// Nominatim answering with one place, or with nothing
function stubNominatim(hit?: { lat: string; lon: string; name: string; address?: Record<string, string> }) {
  const fetchMock = vi.fn(async (_url: string) => new Response(JSON.stringify(hit ? [hit] : []), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const slugs = (r: { stores: { slug: string }[] }) => r.stores.map((s) => s.slug);

afterEach(() => vi.unstubAllGlobals());

describe('searchTravel', () => {
  it('reads "City, ST" as a city and its state', async () => {
    const { ctx } = await setup();
    const fetchMock = stubNominatim();

    const res = await searchTravel(ctx, 'Ithaca, NY');

    expect(slugs(res)).toEqual(['ithaca-shop', 'cortland-shop']);
    expect(res).toMatchObject({ place: 'Ithaca, NY', corrected: false, radiusKm: 100 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('finds the city despite a misspelling, and says so', async () => {
    const { ctx } = await setup();
    stubNominatim();

    const res = await searchTravel(ctx, 'Ithica, NY');

    expect(slugs(res)).toEqual(['ithaca-shop', 'cortland-shop']);
    expect(res).toMatchObject({ place: 'Ithaca, NY', corrected: true });
  });

  it('lists nearby stores nearest first, with distances', async () => {
    const { ctx } = await setup();

    const res = await searchTravel(ctx, 'ithaca');

    expect(res.stores[0].distance_km).toBeCloseTo(0, 1);
    expect(res.stores[1].distance_km).toBeGreaterThan(25);
    expect(res.stores[1].distance_km).toBeLessThan(35);
  });

  it('names no single place when a misspelling fits several cities', async () => {
    const { ctx } = await setup();

    const res = await searchTravel(ctx, 'Portlnd');

    expect(slugs(res).sort()).toEqual(['portland-me-shop', 'portland-or-shop']);
    expect(res).toMatchObject({ place: null, corrected: true });
  });

  it('uses the state to tell same-named cities apart', async () => {
    const { ctx } = await setup();

    expect(slugs(await searchTravel(ctx, 'Portland, OR'))).toEqual(['portland-or-shop']);
    expect(slugs(await searchTravel(ctx, 'Portland, Maine'))).toEqual(['portland-me-shop']);
    expect(slugs(await searchTravel(ctx, 'Portland')).sort()).toEqual(['portland-me-shop', 'portland-or-shop']);
  });

  it('accepts a country after the city', async () => {
    const { ctx } = await setup([
      { slug: 'paris-shop', city: 'Paris', state: '75C', country: 'FR', lat: 48.8566, lng: 2.3522 },
      { slug: 'paris-tx-shop', city: 'Paris', state: 'TX', lat: 33.6609, lng: -95.5555 },
    ]);

    expect(slugs(await searchTravel(ctx, 'Paris, France'))).toEqual(['paris-shop']);
  });

  it('matches the start of a city name', async () => {
    const { ctx } = await setup();

    const res = await searchTravel(ctx, 'Buff');

    expect(slugs(res)).toEqual(['buffalo-shop']);
    expect(res).toMatchObject({ place: 'Buffalo, NY', corrected: false });
  });

  it('lists a whole state for a state code or name, without a radius', async () => {
    const { ctx } = await setup();

    const byCode = await searchTravel(ctx, 'ny');
    expect(slugs(byCode)).toEqual(['buffalo-shop', 'cortland-shop', 'ithaca-shop']);
    expect(byCode.radiusKm).toBeNull();
    expect(byCode.stores[0].distance_km).toBeNull();
    expect(slugs(await searchTravel(ctx, 'New York'))).toEqual(['buffalo-shop', 'cortland-shop', 'ithaca-shop']);
  });

  it('does not take a region name for a misspelt city', async () => {
    const { ctx } = await setup([{ slug: 'mainz-shop', city: 'Mainz', state: 'RP', country: 'DE', lat: 49.99, lng: 8.27 }]);
    const fetchMock = stubNominatim();

    expect(slugs(await searchTravel(ctx, 'Maine'))).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('includes a store in the city that has no coordinates', async () => {
    const { ctx } = await setup([...UPSTATE, { slug: 'ithaca-unmapped', city: 'Ithaca', state: 'NY' }]);

    expect(slugs(await searchTravel(ctx, 'Ithaca, NY'))).toEqual(['ithaca-shop', 'ithaca-unmapped', 'cortland-shop']);
  });

  it('leaves out inactive stores', async () => {
    const { ctx } = await setup([...UPSTATE, { slug: 'ithaca-closed', city: 'Ithaca', state: 'NY', lat: 42.44, lng: -76.5, active: 0 }]);

    expect(slugs(await searchTravel(ctx, 'Ithaca, NY'))).not.toContain('ithaca-closed');
  });

  it('looks up a destination with no stores of its own, once', async () => {
    const { ctx, db } = await setup();
    const fetchMock = stubNominatim({
      lat: '42.5423', lon: '-76.6661', name: 'Trumansburg', address: { state: 'New York', country: 'United States' },
    });

    const res = await searchTravel(ctx, 'Trumansburg, NY');

    expect(slugs(res)).toEqual(['ithaca-shop', 'cortland-shop']);
    expect(res).toMatchObject({ place: 'Trumansburg, New York, United States', corrected: false, radiusKm: 100 });
    const url = new URL(fetchMock.mock.calls[0][0]);
    expect(url.searchParams.get('q')).toBe('Trumansburg, NY');
    expect(url.searchParams.get('layer')).toBe('address');

    const again = await searchTravel(ctx, 'trumansburg,  ny');
    expect(slugs(again)).toEqual(['ithaca-shop', 'cortland-shop']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM place_lookups`).first('n')).toBe(1);
  });

  it('remembers a destination OpenStreetMap does not know', async () => {
    const { ctx } = await setup();
    const fetchMock = stubNominatim();

    expect((await searchTravel(ctx, 'Zzyzzyx')).stores).toEqual([]);
    expect((await searchTravel(ctx, 'Zzyzzyx')).stores).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('finds every city a short prefix matches, however many', async () => {
    const towns: Row[] = Array.from({ length: 120 }, (_, i) => (
      { slug: `san-${i}`, city: `San ${String.fromCharCode(65 + (i % 26))}${'x'.repeat(1 + Math.floor(i / 26))}`, state: 'CA' }
    ));
    const { ctx } = await setup(towns);

    expect((await searchTravel(ctx, 'San')).stores).toHaveLength(120);
  });

  it('looks up a US ZIP code as a postcode in the US', async () => {
    const { ctx } = await setup();
    const fetchMock = stubNominatim({
      lat: '42.4440', lon: '-76.5021', name: '14850', address: { postcode: '14850', city: 'Ithaca', state: 'New York' },
    });

    const res = await searchTravel(ctx, '14850');

    expect(slugs(res)).toEqual(['ithaca-shop', 'cortland-shop']);
    expect(res).toMatchObject({ place: 'Ithaca, New York 14850', radiusKm: 100 });
    const url = new URL(fetchMock.mock.calls[0][0]);
    expect(url.searchParams.get('postalcode')).toBe('14850');
    expect(url.searchParams.get('countrycodes')).toBe('us');
    expect(url.searchParams.get('q')).toBeNull();

    await searchTravel(ctx, '14850-1234');
    expect(new URL(fetchMock.mock.calls[1][0]).searchParams.get('postalcode')).toBe('14850');
  });

  it('does not look up searches that could not be a place name', async () => {
    const { ctx, db } = await setup();
    const fetchMock = stubNominatim();

    for (const q of ['1234', '123456', 'ab', '!!!', '90210, 55']) await searchTravel(ctx, q);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM place_lookups`).first('n')).toBe(0);
  });

  it('stops looking up new destinations once the hour\'s allowance is used', async () => {
    const { ctx, db } = await setup();
    const fetchMock = stubNominatim();
    for (let i = 0; i < 60; i++) {
      await db.prepare(`INSERT INTO place_lookups (query_key) VALUES (?)`).bind(`somewhere ${i}`).run();
    }

    expect((await searchTravel(ctx, 'Trumansburg, NY')).stores).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    // One already looked up still answers
    await db.prepare(`UPDATE place_lookups SET lat = 42.5423, lng = -76.6661, label = 'Trumansburg' WHERE query_key = 'somewhere 0'`).run();
    expect(slugs(await searchTravel(ctx, 'Somewhere 0'))).toEqual(['ithaca-shop', 'cortland-shop']);
  });

  it('forgets lookups older than a month when it makes a new one', async () => {
    const { ctx, db } = await setup();
    stubNominatim();
    await db.prepare(`INSERT INTO place_lookups (query_key, looked_up_at) VALUES ('old place', datetime('now', '-40 days'))`).run();

    await searchTravel(ctx, 'Zzyzzyx');

    const keys = (await db.prepare(`SELECT query_key FROM place_lookups`).all<{ query_key: string }>()).results;
    expect(keys.map((k) => k.query_key)).toEqual(['zzyzzyx']);
  });

  it('comes back empty, and tries again later, when the lookup fails', async () => {
    const { ctx } = await setup();
    const fetchMock = vi.fn(async () => new Response('busy', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect((await searchTravel(ctx, 'Trumansburg, NY')).stores).toEqual([]);
    expect((await searchTravel(ctx, 'Trumansburg, NY')).stores).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});

describe('editDistance', () => {
  it('counts insertions, deletions, substitutions and swapped neighbours as one each', () => {
    expect(editDistance('ithica', 'ithaca')).toBe(1);
    expect(editDistance('chiacgo', 'chicago')).toBe(1);
    expect(editDistance('seatle', 'seattle')).toBe(1);
    expect(editDistance('portland', 'portland')).toBe(0);
    expect(editDistance('austin', 'boston')).toBe(3);
  });
});

describe('searchNear', () => {
  it('lists stores within the radius, nearest first', async () => {
    const { ctx } = await setup();

    // Just outside Ithaca, closer to it than to Cortland
    const res = await searchNear(ctx, { lat: 42.45, lng: -76.48 });

    expect(slugs(res)).toEqual(['ithaca-shop', 'cortland-shop']);
    expect(res.radiusKm).toBe(100);
    expect(res.stores[0].distance_km).toBeLessThan(res.stores[1].distance_km!);
  });

  it('reads a latitude and longitude from the URL', () => {
    expect(parseNear('41.481,-81.798')).toEqual({ lat: 41.481, lng: -81.798 });
    expect(parseNear(' -33.9 , 151.2 ')).toEqual({ lat: -33.9, lng: 151.2 });
    for (const bad of [null, '', '41.4', '91,0', '0,181', 'abc,def', '1e3,2']) expect(parseNear(bad)).toBeNull();
  });
});

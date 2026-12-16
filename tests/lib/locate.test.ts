import { describe, it, expect, vi, afterEach } from 'vitest';
import { locateVisitor, nearUrl } from '~/lib/locate';

const PERMISSION_DENIED = 1;

// A browser whose geolocation answers with a position or an error code
function stubGeolocation(answer: { lat: number; lng: number } | { code: number }) {
  const getCurrentPosition = vi.fn((ok: PositionCallback, fail: PositionErrorCallback, _options?: PositionOptions) => {
    if ('code' in answer) fail({ code: answer.code, PERMISSION_DENIED } as GeolocationPositionError);
    else ok({ coords: { latitude: answer.lat, longitude: answer.lng } } as GeolocationPosition);
  });
  vi.stubGlobal('navigator', { geolocation: { getCurrentPosition } });
  return getCurrentPosition;
}

afterEach(() => vi.unstubAllGlobals());

describe('locateVisitor', () => {
  it('resolves with the browser\'s position', async () => {
    const get = stubGeolocation({ lat: 41.4812, lng: -81.7983 });

    await expect(locateVisitor()).resolves.toEqual({ lat: 41.4812, lng: -81.7983 });
    expect(get.mock.calls[0][2]).toMatchObject({ enableHighAccuracy: false });
  });

  it('says so when the visitor blocks location access', async () => {
    stubGeolocation({ code: PERMISSION_DENIED });

    await expect(locateVisitor()).rejects.toThrow(/blocked/);
  });

  it('suggests trying again when the position can\'t be found', async () => {
    stubGeolocation({ code: 3 });

    await expect(locateVisitor()).rejects.toThrow(/Couldn't find your location/);
  });

  it('rejects when the browser has no geolocation', async () => {
    vi.stubGlobal('navigator', {});

    await expect(locateVisitor()).rejects.toThrow(/can't share its location/);
  });
});

describe('nearUrl', () => {
  it('rounds the position to about 100 m', () => {
    expect(nearUrl({ lat: 41.481224, lng: -81.798354 })).toBe('/travel?near=41.481,-81.798');
  });
});

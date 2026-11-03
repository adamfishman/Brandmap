import { describe, it, expect } from 'vitest';
import {
  brandsPerStore, bucketCounts, bucketIndex, buildTimeline, cumulativeCounts, haversineKm, mostIsolated, parseRange, timeAgo,
  type GeoPoint,
} from '~/lib/stats.server';

const NOW = new Date('2026-11-03T15:00:00Z');

describe('parseRange', () => {
  it('accepts known ranges and falls back to 90 days', () => {
    expect(parseRange('1y')).toBe('1y');
    expect(parseRange('all')).toBe('all');
    expect(parseRange('forever')).toBe('90d');
    expect(parseRange(null)).toBe('90d');
  });
});

describe('buildTimeline', () => {
  it('uses one bucket per day for 30 days, ending today', () => {
    const t = buildTimeline('30d', NOW, null);
    expect(t.granularity).toBe('day');
    expect(t.dates).toHaveLength(30);
    expect(t.dates[0]).toBe('2026-10-05');
    expect(t.dates.at(-1)).toBe('2026-11-03');
  });

  it('uses Monday weeks for a year', () => {
    const t = buildTimeline('1y', NOW, null);
    expect(t.granularity).toBe('week');
    expect(t.dates.at(-1)).toBe('2026-11-02'); // the Monday of this week
    expect(new Date(`${t.dates[0]}T00:00:00Z`).getUTCDay()).toBe(1);
  });

  it('picks the bucket size for all time from the span of the data', () => {
    expect(buildTimeline('all', NOW, '2026-09-01 10:00:00').granularity).toBe('day');
    expect(buildTimeline('all', NOW, '2025-09-01 10:00:00').granularity).toBe('week');
    const months = buildTimeline('all', NOW, '2022-03-15 10:00:00');
    expect(months.granularity).toBe('month');
    expect(months.dates[0]).toBe('2022-03-01');
    expect(buildTimeline('all', NOW, null).dates).toEqual(['2026-11-03']);
  });
});

describe('bucketing', () => {
  const dates = ['2026-01-01', '2026-01-08', '2026-01-15'];

  it('finds the bucket a day falls into', () => {
    expect(bucketIndex(dates, '2025-12-31')).toBe(-1);
    expect(bucketIndex(dates, '2026-01-01')).toBe(0);
    expect(bucketIndex(dates, '2026-01-14')).toBe(1);
    expect(bucketIndex(dates, '2026-03-01')).toBe(2);
  });

  it('counts additions per bucket and running totals including earlier rows', () => {
    const rows = [
      { d: '2025-06-01', n: 10 },
      { d: '2026-01-02', n: 2 },
      { d: '2026-01-07', n: 1 },
      { d: '2026-01-16', n: 4 },
    ];
    expect(bucketCounts(dates, rows)).toEqual([3, 0, 4]);
    expect(cumulativeCounts(dates, rows)).toEqual([13, 13, 17]);
  });
});

describe('geography', () => {
  const pt = (id: number, lat: number, lng: number): GeoPoint => ({ id, name: `S${id}`, city: null, country: 'US', lat, lng });

  it('measures great-circle distance', () => {
    // Portland, OR to Seattle, WA is about 234 km
    expect(haversineKm({ lat: 45.5152, lng: -122.6784 }, { lat: 47.6062, lng: -122.3321 })).toBeCloseTo(234, -1);
  });

  it('finds the store farthest from its nearest neighbour', () => {
    const points = [pt(1, 45.5, -122.6), pt(2, 45.52, -122.65), pt(3, 47.6, -122.3), pt(4, 21.3, -157.8)];
    const result = mostIsolated(points)!;
    expect(result.point.id).toBe(4); // Honolulu
    expect(result.nearest.id).toBe(2); // the westernmost Portland point
    expect(result.km).toBeGreaterThan(4000);
  });

  it('matches a brute-force search on scattered points', () => {
    let seed = 7;
    const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const points = Array.from({ length: 200 }, (_, i) => pt(i, rand() * 140 - 70, rand() * 360 - 180));
    let best = 0;
    for (const a of points) {
      const near = Math.min(...points.filter((b) => b !== a).map((b) => haversineKm(a, b)));
      best = Math.max(best, near);
    }
    expect(mostIsolated(points)!.km).toBeCloseTo(best, 6);
  });

  it('needs two stores', () => {
    expect(mostIsolated([pt(1, 0, 0)])).toBeNull();
  });
});

describe('brandsPerStore', () => {
  it('bins the distribution and reports mean and median', () => {
    const result = brandsPerStore([{ n: 0, stores: 2 }, { n: 1, stores: 3 }, { n: 4, stores: 1 }, { n: 60, stores: 1 }]);
    expect(result.bins.find((b) => b.label === '0')!.stores).toBe(2);
    expect(result.bins.find((b) => b.label === '4–5')!.stores).toBe(1);
    expect(result.bins.find((b) => b.label === '51+')!.stores).toBe(1);
    expect(result.mean).toBeCloseTo(67 / 7);
    expect(result.median).toBe(1);
  });

  it('handles no stores', () => {
    expect(brandsPerStore([])).toMatchObject({ mean: 0, median: 0 });
  });
});

describe('timeAgo', () => {
  it('reads like a person would say it', () => {
    expect(timeAgo('2026-11-03 14:59:30', NOW)).toBe('just now');
    expect(timeAgo('2026-11-03 14:20:00', NOW)).toBe('40 min ago');
    expect(timeAgo('2026-11-03 10:00:00', NOW)).toBe('5 hr ago');
    expect(timeAgo('2026-11-02 12:00:00', NOW)).toBe('yesterday');
    expect(timeAgo('2026-10-20 12:00:00', NOW)).toBe('14 days ago');
    expect(timeAgo('2026-06-01 12:00:00', NOW)).toBe('5 mo ago');
    expect(timeAgo('2024-11-01 12:00:00', NOW)).toBe('2 yr ago');
  });
});

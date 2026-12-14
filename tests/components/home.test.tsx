import { describe, it, expect, vi } from 'vitest';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';

const data = vi.hoisted(() => ({
  current: {
    brandCount: 480, storeCount: 3620, countryCount: 56,
    topTags: [{ tag: 'small-batch', count: 113 }],
    cities: [
      { city: 'Tokyo', country: 'JP', countryName: 'Japan', lat: 35.68, lng: 139.69, count: 158 },
      { city: 'New York', country: 'US', countryName: 'United States', lat: 40.71, lng: -74, count: 51 },
    ],
  } as any,
}));

// The page reads its data with useLoaderData and posts the search with Form, which need a data
// router; a memory router and a plain form are enough to render it
vi.mock('react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router')>()),
  useLoaderData: () => data.current,
  Form: ({ children, method, action, className }: any) => <form method={method} action={action} className={className}>{children}</form>,
}));

async function render() {
  const { default: Index } = await import('~/routes/_public._index');
  return renderToString(<MemoryRouter><Index /></MemoryRouter>);
}

describe('home page', () => {
  it('opens on the biggest city, with chips for the top cities and a link to its shops', async () => {
    const html = await render();
    expect(html).toContain('Find heritage shops anywhere');
    expect(html).toMatch(/class="home-city home-city--on"[^>]*aria-pressed="true"[^>]*><span>Tokyo<\/span>/);
    expect(html).toContain('<span>New York</span>');
    expect(html).toContain('href="/travel?city=Tokyo%2C%20Japan"');
    expect(html).toMatch(/Japan(<!-- -->)? · (<!-- -->)?158 shops/);
    expect(html).toContain('480 brands · 3,620 shops · 56 countries');
    expect(html).toContain('small batch');
    // Leaflet only loads in the browser: the server draws the empty map box
    expect(html).toContain('class="home-map__canvas"');
  });

  it('drops the map and city chips when no city has a pinned store', async () => {
    data.current = { brandCount: 0, storeCount: 0, countryCount: 0, topTags: [], cities: [] };
    const html = await render();
    expect(html).toContain('home-top--no-map');
    expect(html).not.toContain('home-map');
    expect(html).not.toContain('Start with a city');
    expect(html).not.toContain('home-counts');
  });
});

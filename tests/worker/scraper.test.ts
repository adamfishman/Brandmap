import { describe, it, expect, vi, afterEach } from 'vitest';
import { makeD1 } from '../mocks/d1';
import {
  scrapeBrand, runAllScrapers, upsertStore, slugify, parseStoreArray, zendeskArticleApiUrl, fetchWithRetry,
} from '../../worker/scraper';

function freshEnv() {
  const db = makeD1();
  return { db, env: { DB: db, ANTHROPIC_API_KEY: 'test-key', ADMIN_SECRET: 'test', ENVIRONMENT: 'test' } as any };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// runAllScrapers sleeps between brands; fast-forward through it
async function runWithFakeTimers(env: any) {
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  const done = runAllScrapers(env);
  await vi.runAllTimersAsync();
  await done;
}

// ─── slugify ──────────────────────────────────────────────────

describe('slugify', () => {
  it('lowercases and replaces spaces', () => {
    expect(slugify('Hello World')).toBe('hello-world');
  });

  it('collapses consecutive special chars into one hyphen', () => {
    expect(slugify('foo  &  bar')).toBe('foo-bar');
  });

  it('strips leading and trailing hyphens', () => {
    expect(slugify('  hello  ')).toBe('hello');
  });

  it('truncates to 80 characters', () => {
    const long = 'a'.repeat(100);
    expect(slugify(long)).toHaveLength(80);
  });

  it('removes non-ascii characters', () => {
    expect(slugify('Café Store')).toBe('caf-store');
  });
});

// ─── scrapeBrand ─────────────────────────────────────────────

describe('scrapeBrand — skipped', () => {
  it('logs skipped when store_locator_url is null', async () => {
    const { db, env } = freshEnv();
    const brand = { id: 1, name: 'Manual Co', slug: 'manual-co', store_locator_url: null, scrape_strategy: 'manual' as const };
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, tags) VALUES (1, 'Manual Co', 'manual-co', 'manual', '[]')`).run();

    await scrapeBrand(brand, env);

    const log = await db.prepare(`SELECT status, message FROM scrape_logs LIMIT 1`).first<{ status: string; message: string }>();
    expect(log?.status).toBe('skipped');
  });
});

describe('scrapeBrand — stockist_api', () => {
  it('fetches stores, upserts them, logs success', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags) VALUES (1, 'Naked & Famous', 'naked-and-famous', 'stockist_api', 'https://stockist.co', '[]')`).run();

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => [
        { name: 'Test Shop', city: 'Portland', state: 'OR', country: 'US', address_1: '123 Main St', zip: '97201' },
      ],
    }));

    const brand = { id: 1, name: 'Naked & Famous', slug: 'naked-and-famous', store_locator_url: 'https://stockist.co', scrape_strategy: 'stockist_api' as const };
    await scrapeBrand(brand, env);

    const log = await db.prepare(`SELECT status FROM scrape_logs LIMIT 1`).first<{ status: string }>();
    expect(log?.status).toBe('success');

    const store = await db.prepare(`SELECT slug FROM stores LIMIT 1`).first<{ slug: string }>();
    expect(store).not.toBeNull();
  });

  it('logs error when no Stockist key configured', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags) VALUES (1, 'Unknown Brand', 'unknown-brand', 'stockist_api', 'https://example.com', '[]')`).run();

    const brand = { id: 1, name: 'Unknown Brand', slug: 'unknown-brand', store_locator_url: 'https://example.com', scrape_strategy: 'stockist_api' as const };
    await scrapeBrand(brand, env);

    const log = await db.prepare(`SELECT status, message FROM scrape_logs LIMIT 1`).first<{ status: string; message: string }>();
    expect(log?.status).toBe('error');
    expect(log?.message).toContain('No Stockist.app key');
  });
});

describe('scrapeBrand — html_static', () => {
  it('fetches HTML, sends to Claude, upserts returned stores', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags) VALUES (1, 'Eco Brand', 'eco-brand', 'html_static', 'https://eco.example.com/stockists', '[]')`).run();

    const claudeResponse = JSON.stringify([
      { name: 'Green Shop', city: 'Seattle', state_region: 'WA', country: 'US' },
    ]);

    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => '<html><body>Green Shop Seattle WA</body></html>',
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ content: [{ type: 'text', text: claudeResponse }] }),
      }),
    );

    const brand = { id: 1, name: 'Eco Brand', slug: 'eco-brand', store_locator_url: 'https://eco.example.com/stockists', scrape_strategy: 'html_static' as const };
    await scrapeBrand(brand, env);

    const log = await db.prepare(`SELECT status FROM scrape_logs LIMIT 1`).first<{ status: string }>();
    expect(log?.status).toBe('success');

    const stores = await db.prepare(`SELECT * FROM stores`).all<{ slug: string }>();
    expect(stores.results.length).toBeGreaterThan(0);
  });
});

describe('scrapeBrand — error handling', () => {
  it('logs error and does not rethrow when fetch throws', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags) VALUES (1, 'Fail Brand', 'fail-brand', 'html_static', 'https://fail.example.com', '[]')`).run();

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Network error')));

    const brand = { id: 1, name: 'Fail Brand', slug: 'fail-brand', store_locator_url: 'https://fail.example.com', scrape_strategy: 'html_static' as const };
    await expect(scrapeBrand(brand, env)).resolves.toBeUndefined();

    const log = await db.prepare(`SELECT status, message FROM scrape_logs LIMIT 1`).first<{ status: string; message: string }>();
    expect(log?.status).toBe('error');
    expect(log?.message).toContain('Network error');
  });
});

// ─── upsertStore ─────────────────────────────────────────────

describe('upsertStore', () => {
  it('new store: inserts store + brand_stores link, returns true', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Test Brand', 'test-brand', '[]')`).run();

    const added = await upsertStore(env, 1, { name: 'Green Shop', city: 'Portland', state_region: 'OR', country: 'US' });
    expect(added).toBe(true);

    const store = await db.prepare(`SELECT * FROM stores WHERE slug LIKE 'green-shop%'`).first<{ id: number }>();
    expect(store).not.toBeNull();

    const link = await db.prepare(`SELECT * FROM brand_stores WHERE brand_id = 1 AND store_id = ?`).bind(store!.id).first();
    expect(link).not.toBeNull();
  });

  it('existing store (same slug): reuses store id, inserts link, returns true', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Brand A', 'brand-a', '[]')`).run();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (2, 'Brand B', 'brand-b', '[]')`).run();

    const store = { name: 'Green Shop', city: 'Portland', state_region: 'OR', country: 'US' };
    await upsertStore(env, 1, store);
    const added = await upsertStore(env, 2, store); // different brand, same store
    expect(added).toBe(true);

    const count = await db.prepare(`SELECT COUNT(*) as cnt FROM stores WHERE slug LIKE 'green-shop%'`).first<{ cnt: number }>();
    expect(count?.cnt).toBe(1); // only 1 store record
  });

  it('duplicate link: INSERT OR IGNORE fires, returns false', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Brand', 'brand', '[]')`).run();

    const store = { name: 'Repeat Shop', city: 'Austin', state_region: 'TX', country: 'US' };
    await upsertStore(env, 1, store); // first time
    const added = await upsertStore(env, 1, store); // duplicate
    expect(added).toBe(false);
  });
});

// ─── runAllScrapers ───────────────────────────────────────────

describe('runAllScrapers', () => {
  it('iterates only non-manual active brands', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags, active) VALUES (1, 'Manual Brand', 'manual', 'manual', null, '[]', 1)`).run();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags, active) VALUES (2, 'Auto Brand', 'auto', 'stockist_api', 'https://example.com', '[]', 1)`).run();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags, active) VALUES (3, 'Inactive', 'inactive', 'html_static', 'https://example.com', '[]', 0)`).run();

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('expected in test')));

    await runWithFakeTimers(env);

    const logs = await db.prepare(`SELECT brand_id FROM scrape_logs`).all<{ brand_id: number }>();
    const loggedIds = logs.results.map(r => r.brand_id);

    // Only brand 2 (stockist_api, active) should be attempted
    expect(loggedIds).toContain(2);
    expect(loggedIds).not.toContain(1); // manual skipped
    expect(loggedIds).not.toContain(3); // inactive skipped
  });

  it('skips brands with include_in_global = 0', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags, active, include_in_global) VALUES (1, 'Excluded Brand', 'excluded', 'stockist_api', 'https://example.com', '[]', 1, 0)`).run();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags, active, include_in_global) VALUES (2, 'Included Brand', 'included', 'stockist_api', 'https://example.com', '[]', 1, 1)`).run();

    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('expected in test')));

    await runWithFakeTimers(env);

    const logs = await db.prepare(`SELECT brand_id FROM scrape_logs`).all<{ brand_id: number }>();
    const loggedIds = logs.results.map(r => r.brand_id);

    expect(loggedIds).toContain(2);
    expect(loggedIds).not.toContain(1); // include_in_global=0 excluded
  });
});

// ─── html_static edge cases ──────────────────────────────────

describe('scrapeBrand — html_static edge cases', () => {
  const brand = { id: 1, name: 'Eco Brand', slug: 'eco-brand', store_locator_url: 'https://eco.example.com/stockists', scrape_strategy: 'html_static' as const };

  async function scrapeWith(claude: object) {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url) VALUES (1, 'Eco Brand', 'eco-brand', 'html_static', 'https://eco.example.com/stockists')`).run();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('<script>x()</script><style>p{}</style><p>Green   Shop</p>'))
      .mockResolvedValueOnce(new Response(JSON.stringify(claude), { status: 'status' in claude ? (claude as any).status : 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await scrapeBrand(brand, env);
    const log = await db.prepare(`SELECT status, stores_found, message FROM scrape_logs`).first<any>();
    return { log, fetchMock };
  }

  it('strips markup before prompting and skips thinking blocks', async () => {
    const { log, fetchMock } = await scrapeWith({
      content: [{ type: 'thinking', thinking: '...' }, { type: 'text', text: '[{"name":"Green Shop"}]' }],
    });
    expect(log).toMatchObject({ status: 'success', stores_found: 1 });
    const prompt = JSON.parse(fetchMock.mock.calls[1][1].body).messages[0].content;
    expect(prompt).toContain('PAGE CONTENT:\nGreen Shop');
    expect(prompt).not.toMatch(/<script|x\(\)|p\{\}/);
  });

  it('treats a response with no text block as no stores', async () => {
    const { log } = await scrapeWith({ content: [] });
    expect(log).toMatchObject({ status: 'success', stores_found: 0 });
  });

  it('logs an error when Claude refuses', async () => {
    const { log } = await scrapeWith({ stop_reason: 'refusal', content: [] });
    expect(log).toMatchObject({ status: 'error', message: 'Claude declined to process this page' });
  });

  it('logs an error when the Claude API fails', async () => {
    const { log } = await scrapeWith({ status: 500 });
    expect(log).toMatchObject({ status: 'error', message: 'Claude API error: 500' });
  });

  it('logs an error when the stockist page fails to load', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug) VALUES (1, 'Eco Brand', 'eco-brand')`).run();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 404 })));
    await scrapeBrand(brand, env);
    expect(await db.prepare(`SELECT message FROM scrape_logs`).first('message')).toBe('Fetch returned 404');
  });

  it('reads Zendesk Help Center pages through the JSON API', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug) VALUES (1, 'Feit', 'feit')`).run();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ article: { body: '<p>Shop</p>' } }))
      .mockResolvedValueOnce(Response.json({ content: [{ type: 'text', text: '[]' }] }));
    vi.stubGlobal('fetch', fetchMock);

    await scrapeBrand({ ...brand, store_locator_url: 'https://help.feit.com/hc/en-us/articles/123-stockists' }, env);

    expect(fetchMock.mock.calls[0][0]).toBe('https://help.feit.com/api/v2/help_center/en-us/articles/123.json');
    expect(await db.prepare(`SELECT status FROM scrape_logs`).first('status')).toBe('success');
  });

  it.each([
    [new Response('', { status: 404 }), 'Zendesk API returned 404'],
    [Response.json({ article: {} }), 'Zendesk API returned no article body'],
  ])('logs Zendesk failures', async (res, message) => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug) VALUES (1, 'Feit', 'feit')`).run();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(res));
    await scrapeBrand({ ...brand, store_locator_url: 'https://help.feit.com/hc/en-us/articles/123' }, env);
    expect(await db.prepare(`SELECT message FROM scrape_logs`).first('message')).toBe(message);
  });
});

describe('scrapeBrand — stockist_api mapping', () => {
  it('maps Stockist fields, drops unnamed locations, and logs API errors', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug) VALUES (1, 'Naked & Famous', 'naked-and-famous')`).run();
    const brand = { id: 1, name: 'Naked & Famous', slug: 'naked-and-famous', store_locator_url: 'https://stockist.co', scrape_strategy: 'stockist_api' as const };

    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json([
      { name: 'Denim Bar', city: 'Toronto', province: 'ON', country: 'CA', latitude: '43.6', longitude: '-79.4', url: 'https://denim.example.com', phone: '555' },
      { name: '', city: 'Nowhere' },
    ])));
    await scrapeBrand(brand, env);
    const store = await db.prepare(`SELECT * FROM stores`).all<any>();
    expect(store.results).toHaveLength(1);
    expect(store.results[0]).toMatchObject({
      name: 'Denim Bar', state_region: 'ON', country: 'CA', lat: 43.6, lng: -79.4,
      website_url: 'https://denim.example.com', phone: '555',
    });

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 404 })));
    await scrapeBrand(brand, env);
    const last = await db.prepare(`SELECT message FROM scrape_logs ORDER BY id DESC`).first('message');
    expect(last).toBe('Stockist API returned 404');
  });
});

describe('upsertStore — unsafe URLs', () => {
  it('drops non-http website URLs from scraped data', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug) VALUES (1, 'B', 'b')`).run();
    await upsertStore(env, 1, { name: 'Sneaky', website_url: 'javascript:alert(1)' });
    expect(await db.prepare(`SELECT website_url, country FROM stores`).first()).toEqual({ website_url: null, country: 'US' });
  });
});

// ─── parseStoreArray ─────────────────────────────────────────

describe('parseStoreArray', () => {
  it('parses a bare array', () => {
    expect(parseStoreArray('[{"name":"A"}]')).toEqual([{ name: 'A' }]);
  });

  it('unwraps code fences and surrounding prose', () => {
    expect(parseStoreArray('Here you go:\n```json\n[{"name":"A"}]\n```\nDone.')).toEqual([{ name: 'A' }]);
  });

  it('drops entries without a non-empty string name', () => {
    expect(parseStoreArray('[{"name":"A"},{"name":""},{"name":3},null,{}]')).toEqual([{ name: 'A' }]);
  });

  it('throws on text with no array or invalid JSON', () => {
    expect(() => parseStoreArray('no stores here')).toThrow('Failed to parse Claude response as JSON');
    expect(() => parseStoreArray('[{"name": }]')).toThrow('Failed to parse Claude response as JSON');
    expect(() => parseStoreArray('] then [')).toThrow('Failed to parse Claude response as JSON');
  });
});

// ─── zendeskArticleApiUrl ────────────────────────────────────

describe('zendeskArticleApiUrl', () => {
  it('maps Help Center article URLs to the API', () => {
    expect(zendeskArticleApiUrl('https://help.x.com/hc/EN-US/articles/42-title')).toBe('https://help.x.com/api/v2/help_center/en-us/articles/42.json');
    expect(zendeskArticleApiUrl('https://help.x.com/hc/fr/articles/7')).toBe('https://help.x.com/api/v2/help_center/fr/articles/7.json');
  });

  it('returns null for other URLs', () => {
    expect(zendeskArticleApiUrl('https://x.com/stockists')).toBeNull();
    expect(zendeskArticleApiUrl('not a url')).toBeNull();
  });
});

// ─── fetchWithRetry ──────────────────────────────────────────

describe('fetchWithRetry', () => {
  function respond(...statuses: Array<number | [number, string]>) {
    const fetchMock = vi.fn();
    for (const s of statuses) {
      const [status, retryAfter] = Array.isArray(s) ? s : [s];
      fetchMock.mockResolvedValueOnce(new Response(null, { status, headers: retryAfter ? { 'Retry-After': retryAfter } : {} }));
    }
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  async function run(retries?: number) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const done = fetchWithRetry('https://x.test', {}, retries, 100);
    await vi.runAllTimersAsync();
    const res = await done;
    return { res, delays: setTimeoutSpy.mock.calls.map(c => c[1]) };
  }

  it('returns non-retryable responses immediately', async () => {
    const fetchMock = respond(404);
    const { res } = await run();
    expect(res.status).toBe(404);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('retries transient errors with exponential backoff', async () => {
    const fetchMock = respond(503, 429, 200);
    const { res, delays } = await run();
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(delays).toEqual([100, 200]);
  });

  it('gives up after the retry budget', async () => {
    const fetchMock = respond(502, 502, 502);
    const { res } = await run(2);
    expect(res.status).toBe(502);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('honors Retry-After seconds and dates, clamped to 0–10s', async () => {
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    respond([429, '3'], [429, 'Thu, 01 Jan 2026 00:00:08 GMT'], [429, '999'], [429, 'Wed, 31 Dec 2025 00:00:00 GMT'], 200);
    const { delays } = await run(4);
    expect(delays).toEqual([3000, 5000, 10_000, 0]); // the date is 8s out, measured after the first 3s wait
  });

  it('falls back to backoff for an unparseable Retry-After', async () => {
    respond([429, 'soon'], 200);
    const { delays } = await run();
    expect(delays).toEqual([100]);
  });
});

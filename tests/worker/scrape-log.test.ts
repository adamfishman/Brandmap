import { describe, it, expect, vi, afterEach } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { makeContext } from '../mocks/context';
import { scrapeBrand } from '../../worker/scraper';
import { scrapeStoreBrands } from '../../worker/store-brands';
import { expireStaleScrapeLogs, startScrapeLog } from '../../worker/scrape-log';
import { getRecentScrapeLogs } from '~/lib/db.server';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(__dirname, '../../migrations');

function freshEnv() {
  const db = makeD1(MIGRATIONS);
  return { db, env: { DB: db, ANTHROPIC_API_KEY: 'test-key', ENVIRONMENT: 'test' } as any };
}

afterEach(() => vi.unstubAllGlobals());

// One stockist in the server-rendered list scrapeBrand parses without Claude
const STOCKISTS_HTML = `
<section class="stockists__country" data-country="Germany">
  <h4 class="stockists__group-title">Aachen</h4>
  <ul class="stockists__list">
    <li class="stockists__item" data-search="dreist aachen germany">
      <span class="stockists__name">Dreist</span>
      <span class="stockists__address">Wirichsbongardstr. 12, 52062 Aachen</span>
    </li>
  </ul>
</section>`;

const logs = (db: D1Database) =>
  db.prepare(`SELECT brand_id, store_id, status, stores_found, message, finished_at FROM scrape_logs ORDER BY id`).all<any>()
    .then((r) => r.results);

describe('in-progress scrape logs', () => {
  it('logs a brand scrape as running while it works, then with its outcome', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, scrape_strategy, store_locator_url, tags)
      VALUES (1, 'Acme', 'acme', 'html_static', 'https://acme.example/stockists', '[]')`).run();
    let duringFetch: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async () => {
      duringFetch = await logs(db);
      return { ok: true, status: 200, text: async () => STOCKISTS_HTML };
    }));

    const result = await scrapeBrand({ id: 1, name: 'Acme', slug: 'acme', store_locator_url: 'https://acme.example/stockists', scrape_strategy: 'html_static' }, env);

    expect(duringFetch).toEqual([{ brand_id: 1, store_id: null, status: 'running', stores_found: 0, message: null, finished_at: null }]);
    expect(result).toMatchObject({ status: 'success', stores_found: 1, stores_added: 1 });
    const rows = await logs(db);
    expect(rows).toMatchObject([{ brand_id: 1, status: 'success', stores_found: 1 }]);
    expect(rows[0].finished_at).toBeTruthy();
  });

  it('finishes a skipped brand scrape in the same row', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO brands (id, name, slug, tags) VALUES (1, 'Acme', 'acme', '[]')`).run();

    expect(await scrapeBrand({ id: 1, name: 'Acme', slug: 'acme', store_locator_url: null, scrape_strategy: 'html_static' } as any, env))
      .toEqual({ status: 'skipped', stores_found: 0, stores_added: 0, message: 'No store locator URL' });
    expect(await logs(db)).toMatchObject([{ status: 'skipped', message: 'No store locator URL' }]);
  });

  it('logs a store-site scrape as running, then finishes it as an error when it fails', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO stores (id, name, slug, website_url) VALUES (10, 'Shop', 'shop', 'https://shop.example')`).run();
    let duringFetch: any[] = [];
    vi.stubGlobal('fetch', vi.fn(async () => {
      duringFetch = await logs(db);
      throw new Error('connection reset');
    }));

    await expect(scrapeStoreBrands({ id: 10, name: 'Shop', website_url: 'https://shop.example' }, env)).rejects.toThrow();

    expect(duringFetch).toMatchObject([{ store_id: 10, brand_id: null, status: 'running', finished_at: null }]);
    const [row] = await logs(db);
    expect(row).toMatchObject({ store_id: 10, status: 'error' });
    expect(row.finished_at).toBeTruthy();
  });
});

describe('scrapes left running', () => {
  async function insertRunning(db: D1Database, minutesAgo: number) {
    await db.prepare(`INSERT INTO scrape_logs (status, ran_at) VALUES ('running', datetime('now', ?))`)
      .bind(`-${minutesAgo} minutes`).run();
  }

  it('read as timed out after 15 minutes', async () => {
    const { db } = freshEnv();
    await insertRunning(db, 20);
    await insertRunning(db, 5);

    const { results } = await getRecentScrapeLogs(makeContext(db), 10);
    expect(results.map((r: any) => r.status).sort()).toEqual(['running', 'timeout']);
  });

  it('are marked timed out when the next scrape starts, leaving recent ones running', async () => {
    const { db, env } = freshEnv();
    await insertRunning(db, 20);
    await insertRunning(db, 5);

    await startScrapeLog(env, { brandId: undefined });

    expect(await logs(db)).toMatchObject([
      { status: 'timeout', message: expect.stringContaining('Did not finish'), finished_at: null },
      { status: 'running' },
      { status: 'running' },
    ]);
  });

  it('leave finished rows alone', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO scrape_logs (status, ran_at, finished_at) VALUES ('success', datetime('now', '-1 day'), datetime('now', '-1 day'))`).run();
    await expireStaleScrapeLogs(env);
    expect(await logs(db)).toMatchObject([{ status: 'success' }]);
  });
});

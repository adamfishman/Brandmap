import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { makeD1 } from '../mocks/d1';
import { routeArgs } from '../mocks/context';
import { adminContext, adminRequest, stubAccessCerts } from '../mocks/access';
import * as layout from '~/routes/_admin';
import * as logs from '~/routes/_admin.admin.logs';

beforeEach(() => stubAccessCerts());
afterEach(() => vi.unstubAllGlobals());

describe('admin layout loader', () => {
  it('allows a valid Access JWT', async () => {
    const ctx = adminContext(makeD1());
    const res = await layout.loader(routeArgs({ request: await adminRequest('http://localhost/admin'), context: ctx, params: {} }));
    expect(res).toEqual({});
  });

  it('rejects requests without an Access JWT', async () => {
    const ctx = adminContext(makeD1());
    await expect(layout.loader(routeArgs({ request: new Request('http://localhost/admin'), context: ctx, params: {} })))
      .rejects.toMatchObject({ status: 401 });
  });
});

describe('admin logs loader', () => {
  it('returns recent logs newest first, with brand names', async () => {
    const db = makeD1();
    await db.prepare(`INSERT INTO brands (id, name, slug) VALUES (1, 'Alpha', 'alpha')`).run();
    await db.prepare(`INSERT INTO scrape_logs (brand_id, status, ran_at) VALUES (1, 'success', '2026-01-01 00:00:00')`).run();
    await db.prepare(`INSERT INTO scrape_logs (brand_id, status, ran_at) VALUES (NULL, 'error', '2026-02-01 00:00:00')`).run();

    const data = await logs.loader(routeArgs({ request: await adminRequest('http://localhost/admin/logs'), context: adminContext(db), params: {} })) as any;
    expect(data.logs).toMatchObject([
      { status: 'error', brand_name: null },
      { status: 'success', brand_name: 'Alpha' },
    ]);
  });

  it('rejects requests without an Access JWT', async () => {
    const ctx = adminContext(makeD1());
    await expect(logs.loader(routeArgs({ request: new Request('http://localhost/admin/logs'), context: ctx, params: {} })))
      .rejects.toMatchObject({ status: 401 });
  });
});

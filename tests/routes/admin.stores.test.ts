import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { makeContext, routeArgs } from '../mocks/context';
import { ACCESS_ENV, signAccessJwt, stubAccessCerts } from '../mocks/access';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(__dirname, '../../migrations');

beforeEach(() => stubAccessCerts());
afterEach(() => vi.unstubAllGlobals());

async function setup() {
  const db = makeD1(MIGRATIONS);
  const ctx = makeContext(db, 'test', ACCESS_ENV);
  for (const [id, name, city, active] of [
    [1, 'Blue Moon', 'Austin', 1],
    [2, 'Harbor', 'Moonachie', 0],
    [3, 'Corner Shop', 'Paris', 1],
  ] as const) {
    await db.prepare(`INSERT INTO stores (id, name, slug, city, country, active) VALUES (?, ?, ?, ?, 'US', ?)`)
      .bind(id, name, `s${id}`, city, active).run();
  }
  return { db, ctx };
}

async function adminRequest(url: string, init: RequestInit = {}) {
  return new Request(url, { ...init, headers: { 'CF-Access-Jwt-Assertion': await signAccessJwt() } });
}

function bulkForm(intent: string, ids: number[]) {
  const body = new FormData();
  body.set('_action', intent);
  for (const id of ids) body.append('id', String(id));
  return body;
}

describe('admin stores loader', () => {
  it('filters by the q search param and echoes it back', async () => {
    const { ctx } = await setup();
    const { loader } = await import('~/routes/_admin.admin.stores._index');
    const req = await adminRequest('http://localhost/admin/stores?q=moon');
    const data = await loader(routeArgs({ request: req, context: ctx, params: {} })) as any;

    expect(data.q).toBe('moon');
    expect(data.stores.map((s: any) => s.id).sort()).toEqual([1, 2]);
    expect(data.statusCounts).toEqual({ total: 2, active: 1, inactive: 1 });
  });
});

describe('admin stores bulk action', () => {
  it('deactivates and activates the selected stores', async () => {
    const { db, ctx } = await setup();
    const { action } = await import('~/routes/_admin.admin.stores._index');

    const off = await adminRequest('http://localhost/admin/stores', { method: 'POST', body: bulkForm('deactivate', [1, 2, 3]) });
    expect(await action(routeArgs({ request: off, context: ctx, params: {} })))
      .toEqual({ message: 'Deactivated 2 stores (1 already inactive).' });
    const after = await db.prepare(`SELECT SUM(active) AS n FROM stores`).first<{ n: number }>();
    expect(after!.n).toBe(0);

    const on = await adminRequest('http://localhost/admin/stores', { method: 'POST', body: bulkForm('activate', [3]) });
    expect(await action(routeArgs({ request: on, context: ctx, params: {} })))
      .toEqual({ message: 'Activated 1 store.' });
  });

  it('rejects an empty selection or unknown action', async () => {
    const { ctx } = await setup();
    const { action } = await import('~/routes/_admin.admin.stores._index');

    const none = await adminRequest('http://localhost/admin/stores', { method: 'POST', body: bulkForm('activate', []) });
    expect(await action(routeArgs({ request: none, context: ctx, params: {} }))).toEqual({ error: 'No stores selected.' });

    const bad = await adminRequest('http://localhost/admin/stores', { method: 'POST', body: bulkForm('delete', [1]) });
    expect(await action(routeArgs({ request: bad, context: ctx, params: {} }))).toEqual({ error: 'Unknown action.' });
  });

  it('requires an admin', async () => {
    const { ctx } = await setup();
    const { action } = await import('~/routes/_admin.admin.stores._index');
    const req = new Request('http://localhost/admin/stores', { method: 'POST', body: bulkForm('deactivate', [1]) });
    await expect(action(routeArgs({ request: req, context: ctx, params: {} }))).rejects.toMatchObject({ status: 401 });
  });
});

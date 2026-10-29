import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { makeContext, routeArgs } from '../mocks/context';
import { ACCESS_ENV, signAccessJwt, stubAccessCerts } from '../mocks/access';

// Every admin loader and action must authenticate on its own. A layout loader
// (_admin.tsx) doesn't protect its children: React Router calls child loaders and
// all actions directly. worker/index.ts also gates /admin, but only as a backstop.
//
// The route list comes from the filesystem, so a new admin route is covered here
// the moment it's added.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(__dirname, '../../migrations');

const modules = import.meta.glob<Record<string, unknown>>([
  '../../app/routes/_admin*.tsx',
  '../../app/routes/admin.*.tsx',
]);

type Handler = (args: any) => Promise<unknown>;
const handlers: [string, 'loader' | 'action'][] = [];
for (const file of Object.keys(modules)) {
  const mod = await modules[file]();
  for (const kind of ['loader', 'action'] as const) {
    if (typeof mod[kind] === 'function') handlers.push([path.basename(file), kind]);
  }
}

beforeEach(() => stubAccessCerts());
afterEach(() => vi.unstubAllGlobals());

// Records every statement run, so a test can prove nothing was written.
function recordingDb() {
  const db = makeD1(MIGRATIONS);
  const sql: string[] = [];
  const prepare = db.prepare.bind(db);
  (db as any).prepare = (q: string) => { sql.push(q); return prepare(q); };
  return { db, writes: () => sql.filter((q) => /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(q)) };
}

function queue() {
  return { send: vi.fn(async () => {}), sendBatch: vi.fn(async () => {}) };
}

// Form fields every action reads, so a handler that skipped the gate would get
// far enough to write something.
function postBody() {
  const form = new FormData();
  for (const [k, v] of Object.entries({ id: '1', name: 'X', slug: 'x', country: 'US', active: '1' })) form.set(k, v);
  return form;
}

async function call(file: string, kind: 'loader' | 'action', headers: HeadersInit, env: Record<string, unknown>) {
  const mod = await modules[Object.keys(modules).find((f) => path.basename(f) === file)!]();
  const { db, writes } = recordingDb();
  const q = queue();
  const context = makeContext(db as any, 'production', { SCRAPE_QUEUE: q as any, ...env } as any);
  const request = new Request('https://brandmap.example/admin/x', kind === 'action'
    ? { method: 'POST', headers, body: postBody() }
    : { headers });
  const params = { id: '1', task: 'geocode' };
  let outcome: unknown;
  try {
    outcome = await (mod[kind] as Handler)(routeArgs({ request, context, params }));
  } catch (thrown) {
    outcome = thrown;
  }
  return { outcome, writes: writes(), queued: q.send.mock.calls.length + q.sendBatch.mock.calls.length };
}

describe('every admin loader and action requires Cloudflare Access', () => {
  it('finds the admin routes', () => {
    // Sanity check on the glob: an empty list would make every test below vacuous.
    expect(handlers.length).toBeGreaterThanOrEqual(18);
  });

  it.each(handlers)('%s %s rejects a request with no Access token', async (file, kind) => {
    const { outcome, writes, queued } = await call(file, kind, {}, ACCESS_ENV);
    expect(outcome).toBeInstanceOf(Response);
    expect((outcome as Response).status).toBe(401);
    expect(writes).toEqual([]);
    expect(queued).toBe(0);
  });

  it.each(handlers)('%s %s rejects a forged Access token', async (file, kind) => {
    const forged = await signAccessJwt({ aud: ['some-other-app'] });
    const { outcome, writes } = await call(file, kind, { 'CF-Access-Jwt-Assertion': forged }, ACCESS_ENV);
    expect((outcome as Response).status).toBe(401);
    expect(writes).toEqual([]);
  });

  it.each(handlers)('%s %s fails closed when Access isn\'t configured', async (file, kind) => {
    const token = await signAccessJwt();
    const { outcome, writes } = await call(file, kind, { 'CF-Access-Jwt-Assertion': token }, {});
    expect((outcome as Response).status).toBe(503);
    expect(writes).toEqual([]);
  });

  it.each(handlers.filter(([, kind]) => kind === 'loader'))('%s loader admits a valid Access token', async (file) => {
    const token = await signAccessJwt();
    const { outcome } = await call(file, 'loader', { 'CF-Access-Jwt-Assertion': token }, ACCESS_ENV);
    // Past the gate: either data, or the route's own 404 for the missing fixture id.
    if (outcome instanceof Response) expect(outcome.status).toBe(404);
    else expect(outcome).toBeTypeOf('object');
  });
});

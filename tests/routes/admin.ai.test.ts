import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { makeContext, routeArgs } from '../mocks/context';
import { ACCESS_ENV, signAccessJwt, stubAccessCerts } from '../mocks/access';
import { usageRange } from '~/lib/ai.server';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(__dirname, '../../migrations');

beforeEach(() => stubAccessCerts());
afterEach(() => vi.unstubAllGlobals());

function setup() {
  const db = makeD1(MIGRATIONS);
  return { db, ctx: makeContext(db, 'test', ACCESS_ENV) };
}

async function adminRequest(url: string, form?: Record<string, string>) {
  const headers = { 'CF-Access-Jwt-Assertion': await signAccessJwt({ email: 'admin@example.com' }) };
  return form
    ? new Request(url, { method: 'POST', headers, body: new URLSearchParams(form) })
    : new Request(url, { headers });
}

const MODEL_FORM = {
  id: 'claude-haiku-6', label: 'Claude Haiku 6', input_price: '0.2', output_price: '1',
  cache_write_price: '0.25', cache_read_price: '0.02', web_search_tool: 'web_search_20250305', active: 'on',
};

const level = (supported: boolean) => ({ supported });
const HAIKU_6 = {
  id: 'claude-haiku-6', display_name: 'Claude Haiku 6',
  capabilities: { effort: { supported: true, low: level(true), medium: level(true), high: level(true), xhigh: level(false), max: level(false) } },
};
const NO_EFFORT = { id: 'claude-tiny-1', display_name: 'Claude Tiny 1', capabilities: { effort: { supported: false } } };
const SONNET = { id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5', capabilities: {} };

// Serves the Models API on top of the Access certs stub; `down` makes it return 500
function stubModelsApi(models: object[], { down = false } = {}) {
  const certs = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: any) => {
    if (!url.startsWith('https://api.anthropic.com/v1/models')) return certs(url, init);
    if (down) return new Response('{}', { status: 500 });
    const id = decodeURIComponent(new URL(url).pathname.split('/')[3] ?? '');
    if (id) {
      const m = models.find((x: any) => x.id === id);
      return m ? Response.json(m) : new Response('{}', { status: 404 });
    }
    return Response.json({ data: models, has_more: false, last_id: null });
  }));
}

describe('/admin/ai-models', () => {
  async function post(ctx: any, form: Record<string, string>) {
    const { action } = await import('~/routes/_admin.admin.ai-models');
    return action(routeArgs({ request: await adminRequest('http://localhost/admin/ai-models', form), context: ctx, params: {} })) as any;
  }
  async function load(ctx: any) {
    const { loader } = await import('~/routes/_admin.admin.ai-models');
    return loader(routeArgs({ request: await adminRequest('http://localhost/admin/ai-models'), context: ctx, params: {} })) as any;
  }

  it('requires admin', async () => {
    const { ctx } = setup();
    const { loader } = await import('~/routes/_admin.admin.ai-models');
    const req = new Request('http://localhost/admin/ai-models');
    await expect(loader(routeArgs({ request: req, context: ctx, params: {} }))).rejects.toMatchObject({ status: 401 });
  });

  it('lists every task on its default, the seeded models, and API models not yet added', async () => {
    const { ctx } = setup();
    stubModelsApi([HAIKU_6, SONNET]);
    const data = await load(ctx);

    expect(data.tasks.map((t: any) => [t.task, t.model, t.effort, t.configured])).toEqual([
      ['websites', 'claude-haiku-5-5', 'low', null],
      ['store_brands', 'claude-haiku-5-5', 'low', null],
      ['enrich_brands', 'claude-haiku-5-5', 'low', null],
      ['brand_stockists', 'claude-haiku-5-5', 'low', null],
    ]);
    expect(data.models.map((m: any) => m.id)).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5']);
    expect(data.available).toEqual([{ id: 'claude-haiku-6', display_name: 'Claude Haiku 6', efforts: ['low', 'medium', 'high'] }]);
    expect(data.apiError).toBeNull();
  });

  it('still loads when the Models API is down', async () => {
    const { ctx } = setup();
    stubModelsApi([], { down: true });
    const data = await load(ctx);
    expect(data.available).toEqual([]);
    expect(data.apiError).toContain('500');
    expect(data.tasks).toHaveLength(4);
  });

  it('switches a task and logs who changed it', async () => {
    const { db, ctx } = setup();
    const res = await post(ctx, { _action: 'save_task', task: 'enrich_brands', model: 'claude-sonnet-5-5', effort: 'medium' });

    expect(res.notice).toContain('Claude Sonnet 5.5');
    expect(await db.prepare(`SELECT * FROM ai_task_settings`).first()).toMatchObject({
      task: 'enrich_brands', model: 'claude-sonnet-5-5', effort: 'medium', updated_by: 'admin@example.com',
    });
    expect(await db.prepare(`SELECT change, changed_by FROM ai_setting_changes`).first()).toEqual({
      change: 'Enrich brands: default Claude Haiku 5.5 (low) → Claude Sonnet 5.5 (medium)', changed_by: 'admin@example.com',
    });

    await post(ctx, { _action: 'save_task', task: 'enrich_brands', model: 'claude-opus-5-5', effort: 'high' });
    expect(await db.prepare(`SELECT model FROM ai_task_settings WHERE task = 'enrich_brands'`).first('model')).toBe('claude-opus-5-5');
    expect(await db.prepare(`SELECT change FROM ai_setting_changes ORDER BY id DESC`).first('change'))
      .toBe('Enrich brands: Claude Sonnet 5.5 (medium) → Claude Opus 5.5 (high)');
  });

  it('rejects unknown tasks, efforts the model does not take, and inactive models', async () => {
    const { db, ctx } = setup();
    await db.prepare(`UPDATE ai_models SET active = 0 WHERE id = 'claude-opus-5-5'`).run();
    await db.prepare(`UPDATE ai_models SET efforts = '["low","medium"]' WHERE id = 'claude-sonnet-5-5'`).run();

    expect((await post(ctx, { _action: 'save_task', task: 'nope', model: 'claude-sonnet-5-5', effort: 'low' })).error).toBeTruthy();
    expect((await post(ctx, { _action: 'save_task', task: 'websites', model: 'claude-sonnet-5-5', effort: 'max' })).error).toContain("doesn't take");
    expect((await post(ctx, { _action: 'save_task', task: 'websites', model: 'claude-opus-5-5', effort: 'low' })).error).toBeTruthy();
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM ai_task_settings`).first('n')).toBe(0);
  });

  it('adds a model the API offers, with its effort levels, and refuses a duplicate', async () => {
    const { db, ctx } = setup();
    stubModelsApi([HAIKU_6]);

    expect((await post(ctx, { _action: 'add_model', ...MODEL_FORM })).saved).toBe('claude-haiku-6');
    expect(await db.prepare(`SELECT * FROM ai_models WHERE id = 'claude-haiku-6'`).first()).toMatchObject({
      label: 'Claude Haiku 6', input_price: 0.2, web_search_tool: 'web_search_20250305', efforts: '["low","medium","high"]', active: 1,
    });
    expect(await db.prepare(`SELECT change FROM ai_setting_changes ORDER BY id DESC`).first('change')).toContain('effort low/medium/high');
    expect((await post(ctx, { _action: 'add_model', ...MODEL_FORM })).error).toContain('already');
  });

  it('refuses a model the API does not offer, or when the API is down', async () => {
    const { db, ctx } = setup();
    stubModelsApi([HAIKU_6]);
    expect((await post(ctx, { _action: 'add_model', ...MODEL_FORM, id: 'claude-made-up-9' })).error).toContain("doesn't offer");

    stubModelsApi([HAIKU_6], { down: true });
    expect((await post(ctx, { _action: 'add_model', ...MODEL_FORM })).error).toContain("Couldn't reach");
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM ai_models`).first('n')).toBe(3);
  });

  it('saves a task with no effort for a model that takes none', async () => {
    const { db, ctx } = setup();
    stubModelsApi([NO_EFFORT]);
    await post(ctx, { _action: 'add_model', ...MODEL_FORM, id: 'claude-tiny-1', label: 'Claude Tiny 1' });

    const res = await post(ctx, { _action: 'save_task', task: 'store_brands', model: 'claude-tiny-1', effort: '' });
    expect(res.notice).toBe('Read store sites for brands now uses Claude Tiny 1.');
    expect(await db.prepare(`SELECT effort FROM ai_task_settings`).first('effort')).toBeNull();
  });

  it('edits a model, refreshing its effort levels from the API', async () => {
    const { db, ctx } = setup();
    stubModelsApi([HAIKU_6]);
    await post(ctx, { _action: 'add_model', ...MODEL_FORM });

    stubModelsApi([{ ...HAIKU_6, capabilities: { effort: { supported: true, low: level(true), xhigh: level(true) } } }]);
    const { active, ...inactive } = MODEL_FORM;
    await post(ctx, { _action: 'update_model', ...inactive, output_price: '1.5' });
    expect(await db.prepare(`SELECT output_price, efforts, active FROM ai_models WHERE id = 'claude-haiku-6'`).first())
      .toEqual({ output_price: 1.5, efforts: '["low","xhigh"]', active: 0 });
    expect(await db.prepare(`SELECT change FROM ai_setting_changes ORDER BY id DESC`).first('change'))
      .toBe('Claude Haiku 6 (claude-haiku-6): output 1 → 1.5, effort low/medium/high → low/xhigh, deactivated');

    // API down: the edit still saves, keeping the stored effort levels
    stubModelsApi([], { down: true });
    await post(ctx, { _action: 'update_model', ...inactive, output_price: '2' });
    expect(await db.prepare(`SELECT output_price, efforts FROM ai_models WHERE id = 'claude-haiku-6'`).first())
      .toEqual({ output_price: 2, efforts: '["low","xhigh"]' });
  });

  it('validates model fields and keeps the default model active', async () => {
    const { ctx } = setup();
    stubModelsApi([HAIKU_6]);
    expect((await post(ctx, { _action: 'add_model', ...MODEL_FORM, id: 'Bad Model!' })).error).toContain('Pick a model');
    expect((await post(ctx, { _action: 'add_model', ...MODEL_FORM, input_price: '-1' })).error).toContain('Input');
    expect((await post(ctx, { _action: 'add_model', ...MODEL_FORM, web_search_tool: 'web_search_20991231' })).error).toContain('web search');

    const { active, ...haiku } = { ...MODEL_FORM, id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' };
    expect((await post(ctx, { _action: 'update_model', ...haiku })).error).toContain('default');
  });
});

describe('/admin/ai-usage', () => {
  it('totals usage by task and model within the range, with the latest calls', async () => {
    const { db, ctx } = setup();
    await db.prepare(`INSERT INTO brands (id, name, slug) VALUES (3, 'orSlow', 'orslow')`).run();
    const insert = (task: string, model: string, created: string, cost: number | null, brandId: number | null = null) => db.prepare(`
      INSERT INTO ai_usage_events (task, model, input_tokens, output_tokens, cache_read_input_tokens, web_search_requests, cost_usd, brand_id, created_at)
      VALUES (?, ?, 1000, 100, 1000, 1, ?, ?, ?)`).bind(task, model, cost, brandId, created).run();
    await insert('enrich_brands', 'claude-haiku-5-5', '2026-10-10 12:00:00', 0.01, 3);
    await insert('enrich_brands', 'claude-haiku-5-5', '2026-10-11 23:59:59', 0.01);
    await insert('websites', 'claude-sonnet-5-5', '2026-10-11 08:00:00', null);
    await insert('websites', 'claude-sonnet-5-5', '2026-09-01 08:00:00', 5); // out of range

    const { loader } = await import('~/routes/_admin.admin.ai-usage');
    const req = await adminRequest('http://localhost/admin/ai-usage?from=2026-10-10&to=2026-10-11');
    const data = await loader(routeArgs({ request: req, context: ctx, params: {} })) as any;

    expect(data.report.totals).toMatchObject({
      calls: 3, inputTokens: 6000, outputTokens: 300, cacheHitRate: 0.5, webSearches: 3, unpricedCalls: 1,
    });
    expect(data.report.totals.costUsd).toBeCloseTo(0.02);
    expect(data.report.byTaskModel.map((r: any) => [r.task, r.model, r.calls])).toEqual([
      ['enrich_brands', 'claude-haiku-5-5', 2], ['websites', 'claude-sonnet-5-5', 1],
    ]);
    expect(data.report.byPeriod.map((r: any) => [r.period, r.task, r.calls])).toEqual([
      ['2026-10-11', 'enrich_brands', 1], ['2026-10-11', 'websites', 1], ['2026-10-10', 'enrich_brands', 1],
    ]);
    expect(data.report.recent.at(-1)).toMatchObject({ brand_id: 3, brand_name: 'orSlow' });
    expect(data.modelLabels['claude-sonnet-5-5']).toBe('Claude Sonnet 5.5');
  });
});

describe('usageRange', () => {
  const today = new Date('2026-10-16T15:00:00Z');

  it('defaults to the last 30 days, by day', () => {
    expect(usageRange(new URLSearchParams(), today)).toEqual({ from: '2026-09-17', to: '2026-10-16', preset: '30d', interval: 'day' });
  });

  it('uses a preset, switching to months past 92 days', () => {
    expect(usageRange(new URLSearchParams('range=365d'), today)).toMatchObject({ from: '2025-10-17', interval: 'month' });
  });

  it('prefers a valid custom range and ignores an invalid one', () => {
    expect(usageRange(new URLSearchParams('from=2026-01-01&to=2026-01-31'), today))
      .toEqual({ from: '2026-01-01', to: '2026-01-31', preset: null, interval: 'day' });
    expect(usageRange(new URLSearchParams('from=2026-02-30&to=2026-03-01'), today).preset).toBe('30d');
    expect(usageRange(new URLSearchParams('from=2026-03-01&to=2026-02-01'), today).preset).toBe('30d');
  });
});

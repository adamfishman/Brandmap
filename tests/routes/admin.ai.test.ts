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
  cache_write_price: '0.25', cache_read_price: '0.02', web_search_tool: 'web_search_20270101', active: 'on',
};

describe('/admin/ai-models', () => {
  async function post(ctx: any, form: Record<string, string>) {
    const { action } = await import('~/routes/_admin.admin.ai-models');
    return action(routeArgs({ request: await adminRequest('http://localhost/admin/ai-models', form), context: ctx, params: {} })) as any;
  }

  it('requires admin', async () => {
    const { ctx } = setup();
    const { loader } = await import('~/routes/_admin.admin.ai-models');
    const req = new Request('http://localhost/admin/ai-models');
    await expect(loader(routeArgs({ request: req, context: ctx, params: {} }))).rejects.toMatchObject({ status: 401 });
  });

  it('lists every task on its default, and the seeded models', async () => {
    const { ctx } = setup();
    const { loader } = await import('~/routes/_admin.admin.ai-models');
    const data = await loader(routeArgs({ request: await adminRequest('http://localhost/admin/ai-models'), context: ctx, params: {} })) as any;

    expect(data.tasks.map((t: any) => [t.task, t.model, t.effort, t.configured])).toEqual([
      ['websites', 'claude-haiku-5-5', 'low', null],
      ['store_brands', 'claude-haiku-5-5', 'low', null],
      ['enrich_brands', 'claude-haiku-5-5', 'low', null],
      ['brand_stockists', 'claude-haiku-5-5', 'low', null],
    ]);
    expect(data.models.map((m: any) => m.id)).toEqual(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5']);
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

  it('rejects unknown tasks, efforts and inactive models', async () => {
    const { db, ctx } = setup();
    await db.prepare(`UPDATE ai_models SET active = 0 WHERE id = 'claude-opus-5-5'`).run();

    expect((await post(ctx, { _action: 'save_task', task: 'nope', model: 'claude-sonnet-5-5', effort: 'low' })).error).toBeTruthy();
    expect((await post(ctx, { _action: 'save_task', task: 'websites', model: 'claude-sonnet-5-5', effort: 'huge' })).error).toBeTruthy();
    expect((await post(ctx, { _action: 'save_task', task: 'websites', model: 'claude-opus-5-5', effort: 'low' })).error).toBeTruthy();
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM ai_task_settings`).first('n')).toBe(0);
  });

  it('adds a new model, refuses a duplicate, and edits it', async () => {
    const { db, ctx } = setup();

    expect((await post(ctx, { _action: 'add_model', ...MODEL_FORM })).saved).toBe('claude-haiku-6');
    expect(await db.prepare(`SELECT * FROM ai_models WHERE id = 'claude-haiku-6'`).first()).toMatchObject({
      label: 'Claude Haiku 6', input_price: 0.2, web_search_tool: 'web_search_20270101', active: 1,
    });
    expect((await post(ctx, { _action: 'add_model', ...MODEL_FORM })).error).toContain('already');

    const { active, ...inactive } = MODEL_FORM;
    await post(ctx, { _action: 'update_model', ...inactive, output_price: '1.5' });
    expect(await db.prepare(`SELECT output_price, active FROM ai_models WHERE id = 'claude-haiku-6'`).first())
      .toEqual({ output_price: 1.5, active: 0 });
    expect(await db.prepare(`SELECT change FROM ai_setting_changes ORDER BY id DESC`).first('change'))
      .toBe('Claude Haiku 6 (claude-haiku-6): output 1 → 1.5, deactivated');
  });

  it('validates model fields and keeps the default model active', async () => {
    const { ctx } = setup();
    expect((await post(ctx, { _action: 'add_model', ...MODEL_FORM, id: 'Bad Model!' })).error).toContain('API model ID');
    expect((await post(ctx, { _action: 'add_model', ...MODEL_FORM, input_price: '-1' })).error).toContain('Input');
    expect((await post(ctx, { _action: 'add_model', ...MODEL_FORM, web_search_tool: 'search' })).error).toContain('Web search');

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

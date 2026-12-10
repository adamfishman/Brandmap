import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { contextWithEnv, makeContext, routeArgs } from '../mocks/context';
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

// Workers AI catalog entries, as the AI binding's models() returns them
const catalogModel = (name: string, functionCalling = true) => ({
  id: `uuid-${name}`, source: 1, name, description: `${name} model`, task: { id: 't', name: 'Text Generation', description: '' }, tags: [],
  properties: functionCalling ? [{ property_id: 'function_calling', value: 'true' }] : [],
});
const QWEN = catalogModel('@cf/qwen/qwen3-30b-a3b-fp8');
const LLAMA = catalogModel('@cf/meta/llama-3.1-8b-instruct-fp8', false);
const GEMMA = catalogModel('@cf/google/gemma-4-26b-a4b-it');

// A context whose env has an AI binding serving the given catalog; `down` makes models() throw
function setupWithAi(catalog: object[], { down = false } = {}) {
  const db = makeD1(MIGRATIONS);
  const models = vi.fn(async (params?: { search?: string }) => {
    if (down) throw new Error('catalog unavailable');
    return params?.search ? catalog.filter((m: any) => m.name.includes(params.search!)) : catalog;
  });
  const ctx = contextWithEnv({ DB: db, ENVIRONMENT: 'test', ANTHROPIC_API_KEY: 'test', ...ACCESS_ENV, AI: { models } });
  return { db, ctx, models };
}

const WORKERS_AI_FORM = {
  provider: 'workers_ai', id: '@cf/qwen/qwen3-30b-a3b-fp8', label: 'Qwen 3 30B (Workers AI)', input_price: '0.051',
  output_price: '0.335', cache_read_price: '0', web_search_tool: 'ceramic', active: 'on',
};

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
      ['scrape_recipes', 'claude-haiku-5-5', 'low', null],
    ]);
    expect(data.models.map((m: any) => m.id)).toEqual([
      'claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', '@cf/zai-org/glm-4.7-flash', '@cf/google/gemma-4-26b-a4b-it',
    ]);
    expect(data.available.anthropic).toEqual({
      list: [{ id: 'claude-haiku-6', display_name: 'Claude Haiku 6', efforts: ['low', 'medium', 'high'] }], error: null,
    });
    // No AI binding in this env: the Workers AI picker is empty but the page loads
    expect(data.available.workers_ai.list).toEqual([]);
    expect(data.available.workers_ai.error).toContain('binding');
  });

  it('lists Workers AI catalog models not yet added, with function calling', async () => {
    const { ctx } = setupWithAi([QWEN, LLAMA, GEMMA]);
    stubModelsApi([]);
    const data = await load(ctx);
    expect(data.available.workers_ai).toEqual({
      list: [
        { id: '@cf/meta/llama-3.1-8b-instruct-fp8', description: '@cf/meta/llama-3.1-8b-instruct-fp8 model', functionCalling: false },
        { id: '@cf/qwen/qwen3-30b-a3b-fp8', description: '@cf/qwen/qwen3-30b-a3b-fp8 model', functionCalling: true },
      ],
      error: null,
    });
  });

  it('still loads when the Models API is down', async () => {
    const { ctx } = setup();
    stubModelsApi([], { down: true });
    const data = await load(ctx);
    expect(data.available.anthropic.list).toEqual([]);
    expect(data.available.anthropic.error).toContain('500');
    expect(data.tasks).toHaveLength(5);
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
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM ai_models`).first('n')).toBe(5);
  });

  it('adds a Workers AI model from the catalog, with no effort or cache write price', async () => {
    const { db, ctx } = setupWithAi([QWEN]);
    expect((await post(ctx, { _action: 'add_model', ...WORKERS_AI_FORM, cache_write_price: '9' })).saved).toBe('@cf/qwen/qwen3-30b-a3b-fp8');
    expect(await db.prepare(`SELECT * FROM ai_models WHERE id = '@cf/qwen/qwen3-30b-a3b-fp8'`).first()).toMatchObject({
      provider: 'workers_ai', input_price: 0.051, cache_write_price: 0, web_search_tool: 'ceramic', efforts: '[]', active: 1,
    });
    expect(await db.prepare(`SELECT change FROM ai_setting_changes ORDER BY id DESC`).first('change')).toContain('Workers AI, $0.051 in');
  });

  it('refuses a Workers AI model the catalog lacks, a Claude search tool, or a down catalog', async () => {
    const { db, ctx } = setupWithAi([QWEN]);
    expect((await post(ctx, { _action: 'add_model', ...WORKERS_AI_FORM, id: '@cf/made/up-1' })).error).toContain("doesn't offer");
    expect((await post(ctx, { _action: 'add_model', ...WORKERS_AI_FORM, web_search_tool: 'web_search_20250305' })).error)
      .toContain('search provider');
    expect((await post(ctx, { _action: 'add_model', ...WORKERS_AI_FORM, id: 'claude-haiku-6' })).error).toContain('Pick a model');

    const down = setupWithAi([QWEN], { down: true });
    expect((await post(down.ctx, { _action: 'add_model', ...WORKERS_AI_FORM })).error).toContain('catalog');
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM ai_models`).first('n')).toBe(5);
  });

  it('edits a Workers AI model without asking Anthropic, and keeps its provider', async () => {
    const { db, ctx } = setupWithAi([]);
    const fetchMock = vi.fn(globalThis.fetch);
    vi.stubGlobal('fetch', fetchMock);
    const gemma = { ...WORKERS_AI_FORM, id: '@cf/google/gemma-4-26b-a4b-it', label: 'Gemma 4 26B (Workers AI)', input_price: '0.1', output_price: '0.3' };

    await post(ctx, { _action: 'update_model', ...gemma, web_search_tool: 'linkup' });
    expect(await db.prepare(`SELECT web_search_tool, efforts FROM ai_models WHERE id = ?`).bind(gemma.id).first())
      .toEqual({ web_search_tool: 'linkup', efforts: '[]' });
    expect(fetchMock.mock.calls.some(([url]) => new URL(String(url)).hostname === 'api.anthropic.com')).toBe(false);

    // A Claude form can't retarget a Workers AI model
    expect((await post(ctx, { _action: 'update_model', ...MODEL_FORM, id: gemma.id, label: 'Gemma' })).error).toBeTruthy();
    expect(await db.prepare(`SELECT provider FROM ai_models WHERE id = ?`).bind(gemma.id).first('provider')).toBe('workers_ai');
  });

  it('switches a task to a Workers AI model, with no effort', async () => {
    const { db, ctx } = setup();
    const res = await post(ctx, { _action: 'save_task', task: 'store_brands', model: '@cf/google/gemma-4-26b-a4b-it', effort: '' });
    expect(res.notice).toBe('Read store sites for brands now uses Gemma 4 26B (Workers AI).');
    expect(await db.prepare(`SELECT model, effort FROM ai_task_settings`).first())
      .toEqual({ model: '@cf/google/gemma-4-26b-a4b-it', effort: null });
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

describe('/admin/ai-usage Workers AI neurons', () => {
  it('totals neurons in the range and shows today against the daily limit', async () => {
    const { db, ctx } = setup();
    const insert = (neurons: number | null, created: string) => db.prepare(`
      INSERT INTO ai_usage_events (task, model, cost_usd, neurons, created_at) VALUES ('store_brands', ?, 0.001, ?, ${created})`)
      .bind(neurons === null ? 'claude-haiku-5-5' : '@cf/google/gemma-4-26b-a4b-it', neurons).run();
    await insert(120.4, "datetime('now')");
    await insert(80, "datetime('now', '-1 day')");
    await insert(null, "datetime('now')");

    const { loader } = await import('~/routes/_admin.admin.ai-usage');
    const req = await adminRequest('http://localhost/admin/ai-usage?range=7d');
    const data = await loader(routeArgs({ request: req, context: ctx, params: {} })) as any;

    expect(data.report.totals.neurons).toBeCloseTo(200.4);
    expect(data.report.workersAiToday.neurons).toBeCloseTo(120.4);
    expect(data.report.workersAiToday.limit).toBe(9500);
    expect(data.report.byTaskModel.find((r: any) => r.model === 'claude-haiku-5-5').neurons).toBe(0);
  });
});

describe('/admin/ai-usage failed calls', () => {
  it('counts failed calls and lists their errors', async () => {
    const { db, ctx } = setup();
    await db.prepare(`INSERT INTO ai_usage_events (task, model, cost_usd, error) VALUES ('brand_stockists', 'claude-haiku-5-5', 0, 'Claude API error: 400 Your credit balance is too low')`).run();
    await db.prepare(`INSERT INTO ai_usage_events (task, model, cost_usd) VALUES ('brand_stockists', 'claude-haiku-5-5', 0.001)`).run();

    const { loader } = await import('~/routes/_admin.admin.ai-usage');
    const req = await adminRequest('http://localhost/admin/ai-usage?range=7d');
    const data = await loader(routeArgs({ request: req, context: ctx, params: {} })) as any;

    expect(data.report.totals).toMatchObject({ calls: 2, failedCalls: 1 });
    expect(data.report.byTaskModel[0]).toMatchObject({ calls: 2, failed_calls: 1 });
    expect(data.report.recent.map((e: any) => e.error)).toContain('Claude API error: 400 Your credit balance is too low');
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

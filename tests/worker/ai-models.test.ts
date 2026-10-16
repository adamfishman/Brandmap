import { describe, it, expect, vi, afterEach } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { callAi } from '../../worker/ai';
import { effortsFromCapabilities, estimateCost, getTaskConfig, resolveEffort } from '../../worker/ai-models';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(__dirname, '../../migrations');

function freshEnv() {
  const db = makeD1(MIGRATIONS);
  return { db, env: { DB: db, ANTHROPIC_API_KEY: 'test-key' } };
}

afterEach(() => vi.unstubAllGlobals());

const usage = { input_tokens: 1000, output_tokens: 200, cache_creation_input_tokens: 0, cache_read_input_tokens: 500, server_tool_use: { web_search_requests: 2 } };

function stubClaude(body: Record<string, unknown> = {}) {
  const fn = vi.fn(async (_url: string, _init?: any) => ({
    ok: true, status: 200,
    json: async () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'answer' }], usage, ...body }),
  }));
  vi.stubGlobal('fetch', fn);
  return fn;
}

const sentBody = (fn: ReturnType<typeof stubClaude>) => JSON.parse(fn.mock.calls[0][1].body);
const setTask = (db: D1Database, task: string, model: string, effort: string) =>
  db.prepare(`INSERT INTO ai_task_settings (task, model, effort) VALUES (?, ?, ?)`).bind(task, model, effort).run();

describe('callAi model selection', () => {
  it('uses the default model and effort, with the basic web search tool, when a task has no setting', async () => {
    const { env } = freshEnv();
    const fetchMock = stubClaude();

    expect(await callAi(env, 'websites', { max_tokens: 4096, webSearchMaxUses: 3, messages: [{ role: 'user', content: 'hi' }] })).toBe('answer');

    expect(sentBody(fetchMock)).toMatchObject({
      model: 'claude-haiku-5-5', max_tokens: 4096, output_config: { effort: 'low' },
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }],
    });
  });

  it('uses the configured model, its web search tool, and the configured effort', async () => {
    const { db, env } = freshEnv();
    await setTask(db, 'enrich_brands', 'claude-sonnet-5-5', 'medium');
    const fetchMock = stubClaude();

    await callAi(env, 'enrich_brands', { max_tokens: 4096, webSearchMaxUses: 4, messages: [{ role: 'user', content: 'hi' }] });

    expect(sentBody(fetchMock)).toMatchObject({
      model: 'claude-sonnet-5-5', output_config: { effort: 'medium' },
      tools: [{ type: 'web_search_20260209', max_uses: 4 }],
    });
  });

  it('sends no tools for tasks that do not search', async () => {
    const { env } = freshEnv();
    const fetchMock = stubClaude();
    await callAi(env, 'store_brands', { max_tokens: 16000, messages: [{ role: 'user', content: 'hi' }] });
    expect(sentBody(fetchMock).tools).toBeUndefined();
  });

  it('falls back to the default when the configured model is deactivated', async () => {
    const { db, env } = freshEnv();
    await setTask(db, 'websites', 'claude-opus-5-5', 'high');
    await db.prepare(`UPDATE ai_models SET active = 0 WHERE id = 'claude-opus-5-5'`).run();

    expect(await getTaskConfig(env, 'websites')).toMatchObject({ model: { id: 'claude-haiku-5-5' }, effort: 'low' });
  });

  it('picks up a model added after deploy', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO ai_models (id, label, input_price, output_price, cache_write_price, cache_read_price, web_search_tool, efforts)
      VALUES ('claude-haiku-6', 'Claude Haiku 6', 0.2, 1, 0.25, 0.02, 'web_search_20250305', '["low","medium"]')`).run();
    await setTask(db, 'websites', 'claude-haiku-6', 'medium');
    const fetchMock = stubClaude();

    await callAi(env, 'websites', { max_tokens: 4096, messages: [{ role: 'user', content: 'hi' }] });

    expect(sentBody(fetchMock)).toMatchObject({ model: 'claude-haiku-6', output_config: { effort: 'medium' } });
  });

  it('sends no effort to a model that takes none', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO ai_models (id, label, input_price, output_price, cache_write_price, cache_read_price, efforts)
      VALUES ('claude-tiny-1', 'Claude Tiny 1', 0.1, 0.5, 0.125, 0.01, '[]')`).run();
    await setTask(db, 'store_brands', 'claude-tiny-1', 'low');
    const fetchMock = stubClaude();

    await callAi(env, 'store_brands', { max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] });

    expect(sentBody(fetchMock).output_config).toBeUndefined();
  });

  it('falls back to a supported effort when the saved one is no longer offered', () => {
    expect(resolveEffort({ efforts: '["low","medium"]' }, 'max')).toBe('low');
    expect(resolveEffort({ efforts: '["medium","high"]' }, 'max')).toBe('medium');
    expect(resolveEffort({ efforts: '["low","medium"]' }, 'medium')).toBe('medium');
    expect(resolveEffort({ efforts: '[]' }, 'low')).toBeNull();
  });

  it('reads effort levels from the Models API capabilities', () => {
    const level = (supported: boolean) => ({ supported });
    expect(effortsFromCapabilities({ effort: { supported: true, low: level(true), medium: level(false), max: level(true) } }))
      .toEqual(['low', 'max']);
    expect(effortsFromCapabilities({ effort: { supported: false } })).toEqual([]);
    expect(effortsFromCapabilities(undefined)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });
});

describe('usage recording', () => {
  it('records each call with its tokens, searches, cost and subject', async () => {
    const { db, env } = freshEnv();
    await db.prepare(`INSERT INTO stores (id, name, slug) VALUES (7, 'Store', 'store')`).run();
    stubClaude();

    await callAi(env, 'websites', { max_tokens: 4096, messages: [{ role: 'user', content: 'hi' }] }, { storeId: 7 });

    const row = await db.prepare(`SELECT * FROM ai_usage_events`).first<any>();
    expect(row).toMatchObject({
      task: 'websites', model: 'claude-haiku-5-5', effort: 'low', input_tokens: 1000, output_tokens: 200,
      cache_read_input_tokens: 500, web_search_requests: 2, store_id: 7, brand_id: null,
    });
    // (1000 × 0.10 + 200 × 0.50 + 500 × 0.01) / 1M + 2 searches × $0.01
    expect(row.cost_usd).toBeCloseTo(0.000205 + 0.02, 9);
  });

  it('records a refusal before throwing, since it is billed', async () => {
    const { db, env } = freshEnv();
    stubClaude({ stop_reason: 'refusal', content: [] });

    await expect(callAi(env, 'store_brands', { max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toThrow('declined');
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM ai_usage_events`).first('n')).toBe(1);
  });

  it('throws on a cut-off answer, after recording it, so the item is retried', async () => {
    const { db, env } = freshEnv();
    stubClaude({ stop_reason: 'max_tokens', content: [{ type: 'text', text: '{"url": "https://exa' }] });

    await expect(callAi(env, 'websites', { max_tokens: 4096, messages: [{ role: 'user', content: 'hi' }] }))
      .rejects.toThrow('ran out of tokens');
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM ai_usage_events`).first('n')).toBe(1);
  });

  it('still returns the answer when the usage row cannot be saved', async () => {
    const { db, env } = freshEnv();
    await db.exec(`DROP TABLE ai_usage_events`);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    stubClaude();

    expect(await callAi(env, 'store_brands', { max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] })).toBe('answer');
  });

  it('records a rejected request with the API error message, and throws it', async () => {
    const { db, env } = freshEnv();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' } }),
      { status: 400 },
    )));

    await expect(callAi(env, 'brand_stockists', { max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] }, { brandId: undefined }))
      .rejects.toThrow('Claude API error: 400 Your credit balance is too low');
    expect(await db.prepare(`SELECT * FROM ai_usage_events`).first()).toMatchObject({
      task: 'brand_stockists', model: 'claude-haiku-5-5', input_tokens: 0, output_tokens: 0, cost_usd: 0,
      error: 'Claude API error: 400 Your credit balance is too low to access the Anthropic API.',
    });
  });

  it('records a request that never reached the API', async () => {
    const { db, env } = freshEnv();
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('connection reset'); }));
    await expect(callAi(env, 'store_brands', { max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow('connection reset');
    expect(await db.prepare(`SELECT error FROM ai_usage_events`).first('error')).toBe('Request failed: connection reset');
  });

  it('records successful calls with no error, and refusals with one', async () => {
    const { db, env } = freshEnv();
    stubClaude();
    await callAi(env, 'store_brands', { max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] });
    stubClaude({ stop_reason: 'refusal', content: [] });
    await callAi(env, 'store_brands', { max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] }).catch(() => {});
    const { results } = await db.prepare(`SELECT error FROM ai_usage_events ORDER BY id`).all<any>();
    expect(results).toEqual([{ error: null }, { error: 'Claude declined to process this request' }]);
  });

  it('prices cache writes and web searches', () => {
    const model = { input_price: 2, output_price: 10, cache_write_price: 2.5, cache_read_price: 0.2 };
    expect(estimateCost(model, { cache_creation_input_tokens: 1_000_000 })).toBeCloseTo(2.5);
    expect(estimateCost(model, { server_tool_use: { web_search_requests: 1000 } })).toBeCloseTo(10);
  });
});

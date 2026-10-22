import { describe, it, expect, vi, afterEach } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { callAi } from '../../worker/ai';
import { getTaskConfig, AI_TASKS, type AiTask } from '../../worker/ai-models';
import { renderResults, searchQuery, stripThinking } from '../../worker/workers-ai';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = path.resolve(__dirname, '../../migrations');

const GEMMA = '@cf/google/gemma-4-26b-a4b-it';

afterEach(() => vi.unstubAllGlobals());

const answer = (content: string, usage = { prompt_tokens: 1000, completion_tokens: 200 }, finish_reason = 'stop') =>
  ({ choices: [{ message: { content }, finish_reason }], usage });
const searchCall = (query: string, id = 'call_1') => ({
  choices: [{ message: { content: null, tool_calls: [{ id, type: 'function', function: { name: 'web_search', arguments: JSON.stringify({ query }) } }] }, finish_reason: 'tool_calls' }],
  usage: { prompt_tokens: 500, completion_tokens: 20 },
});

// An AI binding that answers run() from `replies` in order, and websearch() with `search`
function setup(replies: object[], search: () => Response = () => Response.json({ items: [
  { url: 'https://example-store.com', title: 'Example Store', description: 'An independent shop. '.repeat(100) },
] })) {
  const db = makeD1(MIGRATIONS);
  const run = vi.fn(async (_model: string, _inputs: any) => {
    const next = replies.shift();
    if (!next) throw new Error('no more replies');
    return next;
  });
  const websearch = vi.fn(async (_req: any) => search());
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  const env = { DB: db, ANTHROPIC_API_KEY: 'test-key', AI: { run, websearch } as unknown as Ai };
  return { db, env, run, websearch, fetchMock };
}

const setTask = (db: D1Database, task: string, model: string) =>
  db.prepare(`INSERT INTO ai_task_settings (task, model, effort) VALUES (?, ?, NULL)`).bind(task, model).run();
const hi = [{ role: 'user' as const, content: 'hi' }];

describe('Workers AI provider', () => {
  it('adds Workers AI models without moving any task off Claude', async () => {
    const { db, env } = setup([]);
    expect(await db.prepare(`SELECT id FROM ai_models WHERE provider = 'workers_ai' ORDER BY id`).all())
      .toMatchObject({ results: [{ id: GEMMA }, { id: '@cf/zai-org/glm-4.7-flash' }] });
    for (const task of Object.keys(AI_TASKS) as AiTask[]) {
      expect((await getTaskConfig(env, task)).model).toMatchObject({ id: 'claude-haiku-5-5', provider: 'anthropic' });
    }
  });

  it('runs a non-search task on the AI binding and records its neurons', async () => {
    const { db, env, run, fetchMock } = setup([answer('<think>hmm</think>["orSlow"]')]);
    await db.prepare(`INSERT INTO stores (id, name, slug) VALUES (7, 'Store', 'store')`).run();
    await setTask(db, 'store_brands', GEMMA);

    expect(await callAi(env, 'store_brands', { max_tokens: 16000, messages: hi }, { storeId: 7 })).toBe('["orSlow"]');

    // An extraction task, so the model doesn't think first
    expect(run).toHaveBeenCalledWith(GEMMA, { messages: hi, max_tokens: 16000, chat_template_kwargs: { enable_thinking: false } });
    expect(fetchMock).not.toHaveBeenCalled();
    const row = await db.prepare(`SELECT * FROM ai_usage_events`).first<any>();
    expect(row).toMatchObject({ task: 'store_brands', model: GEMMA, effort: null, input_tokens: 1000, output_tokens: 200, web_search_requests: 0, store_id: 7 });
    // (1000 × $0.10 + 200 × $0.30) / 1M = $0.00016, at $0.011 per 1,000 neurons
    expect(row.cost_usd).toBeCloseTo(0.00016, 9);
    expect(row.neurons).toBeCloseTo(0.00016 / 0.000011, 6);
  });

  it('runs searches the model asks for, then returns its answer', async () => {
    const { db, env, run, websearch } = setup([searchCall('Example Store Portland'), answer('{"url": "https://example-store.com", "confidence": "high"}')]);
    await setTask(db, 'websites', GEMMA);

    const text = await callAi(env, 'websites', { max_tokens: 4096, webSearchMaxUses: 3, messages: hi });
    expect(text).toContain('example-store.com');

    expect(websearch).toHaveBeenCalledWith({ gatewayId: 'default', query: 'Example Store Portland', limit: 5, provider: 'ceramic' });
    expect(run.mock.calls[0][1].tools[0].function.name).toBe('web_search');
    expect(run.mock.calls[0][1].chat_template_kwargs).toBeUndefined(); // search tasks keep thinking
    const toolMessage = run.mock.calls[1][1].messages.at(-1);
    expect(toolMessage).toMatchObject({ role: 'tool', tool_call_id: 'call_1' });
    expect(toolMessage.content).toContain('1. Example Store\nhttps://example-store.com');
    expect(toolMessage.content.length).toBeLessThan(800); // long descriptions are trimmed

    const row = await db.prepare(`SELECT * FROM ai_usage_events`).first<any>();
    expect(row).toMatchObject({ input_tokens: 1500, output_tokens: 220, web_search_requests: 1 });
    // Tokens, plus one Ceramic search at $0.25 per 1,000; neurons count the tokens only
    expect(row.cost_usd).toBeCloseTo((1500 * 0.1 + 220 * 0.3) / 1e6 + 0.00025, 9);
    expect(row.neurons).toBeCloseTo((1500 * 0.1 + 220 * 0.3) / 1e6 / 0.000011, 6);
  });

  it('stops offering search once the task has used its searches', async () => {
    const { db, env, run, websearch } = setup([searchCall('a'), searchCall('b', 'call_2'), answer('{"url": null}')]);
    await setTask(db, 'websites', GEMMA);

    await callAi(env, 'websites', { max_tokens: 4096, webSearchMaxUses: 2, messages: hi });

    expect(websearch).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledTimes(3);
    expect(run.mock.calls[2][1].tools).toBeUndefined();
  });

  it('uses the AI Gateway and search provider configured', async () => {
    const { db, env, websearch } = setup([searchCall('q'), answer('{}')]);
    await setTask(db, 'enrich_brands', GEMMA);
    await db.prepare(`UPDATE ai_models SET web_search_tool = 'linkup' WHERE id = ?`).bind(GEMMA).run();

    await callAi({ ...env, AI_GATEWAY_ID: 'brandmap' }, 'enrich_brands', { max_tokens: 4096, webSearchMaxUses: 4, messages: hi });
    expect(websearch.mock.calls[0][0]).toMatchObject({ gatewayId: 'brandmap', provider: 'linkup' });
  });

  it('fails a search that the gateway refuses, recording the round that ran', async () => {
    const { db, env } = setup([searchCall('q')], () => new Response('insufficient credits', { status: 402 }));
    await setTask(db, 'websites', GEMMA);

    await expect(callAi(env, 'websites', { max_tokens: 4096, messages: hi })).rejects.toThrow('web search error: 402 insufficient credits');
    expect(await db.prepare(`SELECT web_search_requests, error FROM ai_usage_events`).first())
      .toEqual({ web_search_requests: 1, error: 'Workers AI web search error: 402 insufficient credits' });
  });

  it('throws on a cut-off answer so the item is retried', async () => {
    const { db, env } = setup([answer('[{"name": "orSl', undefined, 'length')]);
    await setTask(db, 'store_brands', GEMMA);
    await expect(callAi(env, 'store_brands', { max_tokens: 100, messages: hi })).rejects.toThrow('ran out of tokens');
    expect(await db.prepare(`SELECT COUNT(*) AS n FROM ai_usage_events`).first('n')).toBe(1);
  });

  it('records a model call that fails before answering', async () => {
    const { db, env, run } = setup([]);
    run.mockRejectedValueOnce(new Error('3040: Capacity temporarily exceeded'));
    await setTask(db, 'brand_stockists', GEMMA);

    await expect(callAi(env, 'brand_stockists', { max_tokens: 100, messages: hi }, { brandId: undefined })).rejects.toThrow('3040');
    expect(await db.prepare(`SELECT model, input_tokens, error FROM ai_usage_events`).first())
      .toEqual({ model: GEMMA, input_tokens: 0, error: '3040: Capacity temporarily exceeded' });
  });

  it('stops for the day at the neuron limit', async () => {
    const { db, env, run } = setup([answer('[]')]);
    await setTask(db, 'store_brands', GEMMA);
    await db.prepare(`INSERT INTO ai_usage_events (task, model, neurons) VALUES ('store_brands', ?, 9000)`).bind(GEMMA).run();
    // Yesterday's neurons don't count
    await db.prepare(`INSERT INTO ai_usage_events (task, model, neurons, created_at) VALUES ('store_brands', ?, 9000, datetime('now', '-1 day'))`).bind(GEMMA).run();

    await expect(callAi({ ...env, WORKERS_AI_DAILY_NEURONS: '9000' }, 'store_brands', { max_tokens: 100, messages: hi }))
      .rejects.toThrow('daily limit reached (9000 of 9000 neurons)');
    expect(run).not.toHaveBeenCalled();

    expect(await callAi(env, 'store_brands', { max_tokens: 100, messages: hi })).toBe('[]'); // under the default 9,500
  });

  it('fails clearly without an AI binding', async () => {
    const { db, env } = setup([]);
    await setTask(db, 'store_brands', GEMMA);
    await expect(callAi({ DB: env.DB, ANTHROPIC_API_KEY: 'k' }, 'store_brands', { max_tokens: 100, messages: hi }))
      .rejects.toThrow('No Workers AI binding');
  });
});

describe('Workers AI helpers', () => {
  it('reads the search query from string or object arguments', () => {
    expect(searchQuery('{"query": " denim shop "}')).toBe('denim shop');
    expect(searchQuery({ query: 'boots' })).toBe('boots');
    expect(searchQuery('plain text')).toBe('plain text');
    expect(searchQuery('{}')).toBeNull();
  });

  it('renders results as a numbered list, dropping ones without a URL', () => {
    expect(renderResults('q', [{ title: 'No URL' }, { url: 'https://a.com', title: 'A', description: 'About A' }]))
      .toBe('1 result for "q":\n\n1. A\nhttps://a.com\nAbout A');
    expect(renderResults('q', [])).toBe('No results for "q".');
  });

  it('strips reasoning left in the answer', () => {
    expect(stripThinking('<think>a\nb</think>\n{"x": 1}')).toBe('{"x": 1}');
  });
});

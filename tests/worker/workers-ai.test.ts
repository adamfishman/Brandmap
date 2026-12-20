import { describe, it, expect, vi, afterEach } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import { makeD1 } from '../mocks/d1';
import { callAi } from '../../worker/ai';
import { getTaskConfig, isStopError, AI_TASKS, type AiTask } from '../../worker/ai-models';
import { braveDailyAllowance, braveMonthlyLimit, braveSearch, braveTaskLimit } from '../../worker/brave';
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

  it('runs firstSearch before the model answers and puts its results in the prompt', async () => {
    // The model answers straight away, as Gemma often did, so the results must already be there
    const { db, env, run, websearch } = setup([answer('{"is_brand": true}')]);
    await setTask(db, 'enrich_brands', GEMMA);

    await callAi(env, 'enrich_brands', { max_tokens: 4096, webSearchMaxUses: 2, firstSearch: 'East Harbour Surplus brand', messages: hi });

    expect(websearch).toHaveBeenCalledTimes(1);
    expect(websearch.mock.calls[0][0]).toMatchObject({ query: 'East Harbour Surplus brand' });
    const prompt = run.mock.calls[0][1].messages[0].content;
    expect(prompt.startsWith('hi\n\nWeb search results, run for you:')).toBe(true);
    expect(prompt).toContain('1 result for "East Harbour Surplus brand"');
    expect(prompt).toContain('https://example-store.com');
    // It counts as one of the task's searches, so the model has one left
    expect(run.mock.calls[0][1].tools[0].function.name).toBe('web_search');
    expect(await db.prepare(`SELECT web_search_requests FROM ai_usage_events`).first('web_search_requests')).toBe(1);
  });

  it('counts firstSearch against the task\'s searches', async () => {
    const { db, env, run, websearch } = setup([searchCall('more'), answer('{}')]);
    await setTask(db, 'enrich_brands', GEMMA);

    await callAi(env, 'enrich_brands', { max_tokens: 4096, webSearchMaxUses: 2, firstSearch: 'Brand', messages: hi });

    expect(websearch).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][1].tools).toBeUndefined();
  });

  it('ignores firstSearch on a task that doesn\'t search', async () => {
    const { db, env, run, websearch } = setup([answer('[]')]);
    await setTask(db, 'store_brands', GEMMA);

    await callAi(env, 'store_brands', { max_tokens: 100, firstSearch: 'Brand', messages: hi });

    expect(websearch).not.toHaveBeenCalled();
    expect(run.mock.calls[0][1].messages).toEqual(hi);
  });

  it('fails, recording the error, when firstSearch is refused', async () => {
    const { db, env, run } = setup([], () => new Response('insufficient credits', { status: 402 }));
    await setTask(db, 'enrich_brands', GEMMA);

    await expect(callAi(env, 'enrich_brands', { max_tokens: 4096, firstSearch: 'Brand', messages: hi })).rejects.toThrow('402');
    expect(run).not.toHaveBeenCalled();
    expect(await db.prepare(`SELECT error FROM ai_usage_events`).first('error')).toBe('Workers AI web search error: 402 insufficient credits');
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

describe('Brave search provider', () => {
  const braveBody = (n = 1) => ({ web: { results: Array.from({ length: n }, (_, i) => ({
    url: `https://store${i + 1}.example`, title: `Store &amp; Co ${i + 1}`, description: 'An &quot;independent&quot; shop &lt;script&gt; <b>.',
  })) } });
  async function braveSetup(replies: object[], brave: () => Response = () => Response.json(braveBody())) {
    const s = setup(replies);
    s.fetchMock.mockImplementation(async (url: string) => {
      if (!String(url).startsWith('https://api.search.brave.com/')) throw new Error(`unexpected fetch ${url}`);
      return brave();
    });
    await setTask(s.db, 'websites', GEMMA);
    await s.db.prepare(`UPDATE ai_models SET web_search_tool = 'brave' WHERE id = ?`).bind(GEMMA).run();
    return { ...s, env: { ...s.env, BRAVE_SEARCH_API_KEY: 'brave-key' } };
  }
  const usageRows = (db: D1Database) =>
    db.prepare(`SELECT web_search_requests, search_provider, error FROM ai_usage_events ORDER BY id`).all().then((r) => r.results);

  it('searches Brave with our key instead of the AI Gateway', async () => {
    const { db, env, run, websearch, fetchMock } = await braveSetup([searchCall('Example Store Portland'), answer('{"url": null}')]);

    await callAi(env, 'websites', { max_tokens: 4096, webSearchMaxUses: 3, messages: hi });

    expect(websearch).not.toHaveBeenCalled();
    const [url, init] = fetchMock.mock.calls[0];
    expect(new URL(url).searchParams.get('q')).toBe('Example Store Portland');
    expect(new URL(url).searchParams.get('count')).toBe('5');
    expect(init.headers['X-Subscription-Token']).toBe('brave-key');
    // Entities are decoded and angle brackets dropped before the model sees them
    expect(run.mock.calls[1][1].messages.at(-1).content).toBe('1 result for "Example Store Portland":\n\n1. Store & Co 1\nhttps://store1.example\nAn "independent" shop script b.');

    const [row] = await usageRows(db);
    expect(row).toEqual({ web_search_requests: 1, search_provider: 'brave', error: null });
    // Brave's $5 per 1,000 list price, before its free monthly credit
    expect(await db.prepare(`SELECT cost_usd FROM ai_usage_events`).first('cost_usd')).toBeCloseTo((1500 * 0.1 + 220 * 0.3) / 1e6 + 0.005, 9);
  });

  it('stops at the monthly limit, counting only this month\'s Brave searches', async () => {
    const { db, env, fetchMock } = await braveSetup([searchCall('a'), searchCall('b', 'call_2'), answer('{}')]);
    const months = (month: string, n: number) =>
      db.prepare(`INSERT OR REPLACE INTO brave_search_months (month, searches) VALUES (${month}, ?)`).bind(n).run();
    await months("strftime('%Y-%m', 'now')", 8);
    await months("strftime('%Y-%m', 'now', 'start of month', '-1 day')", 500);

    // 8 made this month + 1 in this call reaches 9; the second search is refused before Brave is called
    await expect(callAi({ ...env, BRAVE_MONTHLY_SEARCHES: '9' }, 'websites', { max_tokens: 4096, webSearchMaxUses: 3, messages: hi }))
      .rejects.toThrow('Brave search monthly limit reached (9 of 9 searches)');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await usageRows(db)).at(-1)).toMatchObject({ web_search_requests: 1, search_provider: 'brave' });
    expect(isStopError('Brave search monthly limit reached (9 of 9 searches)')).toBe(true);
  });

  it('counts a search only once Brave answers it', async () => {
    const count = (db: D1Database) =>
      db.prepare(`SELECT searches FROM brave_search_months WHERE month = strftime('%Y-%m', 'now')`).first('searches');
    const ok = await braveSetup([searchCall('a'), answer('{}')]);
    await callAi(ok.env, 'websites', { max_tokens: 4096, messages: hi });
    expect(await count(ok.db)).toBe(1);

    const refused = await braveSetup([searchCall('q')], () => new Response('busy', { status: 429 }));
    await callAi(refused.env, 'websites', { max_tokens: 4096, messages: hi }).catch(() => {});
    expect(await count(refused.db)).toBe(0);
  });

  it('keeps a search\'s results when counting it fails', async () => {
    const { db, env, run } = await braveSetup([searchCall('Example Store Portland'), answer('{"url": null}')]);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Fails the counting write but not the monthly check before it
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation((sql: string) =>
      sql.includes('INSERT INTO brave_search_months') ? prepare('INSERT INTO no_such_table VALUES (1)') : prepare(sql));

    await callAi(env, 'websites', { max_tokens: 4096, webSearchMaxUses: 3, messages: hi });
    expect(run.mock.calls[1][1].messages.at(-1).content).toContain('Example Store Portland');
    expect(errors).toHaveBeenCalled();
    // The missed search still counts toward the cap in this isolate
    await expect(braveSearch({ ...env, BRAVE_MONTHLY_SEARCHES: '1' }, 'q', 5)).rejects.toThrow('monthly limit reached (1 of 1');
    errors.mockRestore();
  });

  it('defaults to 950 searches a month', async () => {
    expect(braveMonthlyLimit({})).toBe(950);
    expect(braveMonthlyLimit({ BRAVE_MONTHLY_SEARCHES: '0' })).toBe(0);
    expect(braveMonthlyLimit({ BRAVE_MONTHLY_SEARCHES: 'lots' })).toBe(950);
  });

  it('gives each task its share of the month, and the rest to tasks not listed', () => {
    expect(braveTaskLimit({}, 'websites')).toBe(600);
    expect(braveTaskLimit({}, 'enrich_brands')).toBe(350);
    expect(braveTaskLimit({}, 'other')).toBe(0);
    expect(braveTaskLimit({ BRAVE_TASK_SEARCHES: 'websites:200' }, 'enrich_brands')).toBe(750);
    // A share is never more than the month, and a bad setting falls back to the default shares
    expect(braveTaskLimit({ BRAVE_MONTHLY_SEARCHES: '100' }, 'websites')).toBe(100);
    expect(braveTaskLimit({ BRAVE_TASK_SEARCHES: 'websites:lots' }, 'websites')).toBe(600);
  });

  it('stops a task at its share, counting each task\'s searches apart', async () => {
    const { db, env, fetchMock } = await braveSetup([searchCall('a'), searchCall('b', 'call_2'), answer('{}')]);
    await db.prepare(`INSERT INTO brave_search_task_months (month, task, searches) VALUES (strftime('%Y-%m', 'now'), 'enrich_brands', 40)`).run();
    const shares = { ...env, BRAVE_TASK_SEARCHES: 'websites:1,enrich_brands:400' };

    // Enrichment's 40 don't count against websites; its own 1 search does
    await expect(callAi(shares, 'websites', { max_tokens: 4096, webSearchMaxUses: 3, messages: hi }))
      .rejects.toThrow('Brave search monthly limit reached for websites (1 of 1 searches)');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const rows = await db.prepare(`SELECT task, searches FROM brave_search_task_months ORDER BY task`).all();
    expect(rows.results).toEqual([{ task: 'enrich_brands', searches: 40 }, { task: 'websites', searches: 1 }]);
    expect(await db.prepare(`SELECT searches FROM brave_search_months`).first('searches')).toBe(1);
    expect(isStopError('Brave search monthly limit reached for websites (1 of 1 searches)')).toBe(true);
  });

  it('spreads what is left of a task\'s share over the days left in the month', async () => {
    const { db, env } = await braveSetup([]);
    const may = new Date(Date.UTC(2026, 4, 22, 4));
    // 10 days left in May, today included
    await db.prepare(`INSERT INTO brave_search_task_months (month, task, searches) VALUES (strftime('%Y-%m', 'now'), 'websites', 500)`).run();
    expect(await braveDailyAllowance(env, 'websites', may)).toBe(10);
    // The month's total caps it too
    await db.prepare(`INSERT OR REPLACE INTO brave_search_months (month, searches) VALUES (strftime('%Y-%m', 'now'), 945)`).run();
    expect(await braveDailyAllowance(env, 'websites', may)).toBe(1);
    await db.prepare(`UPDATE brave_search_task_months SET searches = 650`).run();
    expect(await braveDailyAllowance(env, 'websites', may)).toBe(0);
  });

  it('fails clearly, and stops the batch, without a key or when Brave refuses it', async () => {
    const { env, fetchMock } = await braveSetup([searchCall('q')]);
    const err = await callAi({ ...env, BRAVE_SEARCH_API_KEY: undefined }, 'websites', { max_tokens: 4096, messages: hi }).catch((e) => e.message);
    expect(err).toContain('No Brave Search API key');
    expect(isStopError(err)).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    const refused = await braveSetup([searchCall('q')], () => new Response('{"error":"invalid token"}', { status: 401 }));
    const err2 = await callAi(refused.env, 'websites', { max_tokens: 4096, messages: hi }).catch((e) => e.message);
    expect(err2).toBe('Brave search error: 401 {"error":"invalid token"}');
    expect(isStopError(err2)).toBe(true);
    // A rate limit is worth retrying, not a reason to stop
    expect(isStopError('Brave search error: 429 rate limited')).toBe(false);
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

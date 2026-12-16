/**
 * Which Claude model and effort each AI task uses, and what each call cost.
 *   - Tasks are fixed in code (AI_TASKS); models live in the ai_models table, so an admin
 *     can add a new model and switch tasks to it at /admin/ai-models without a deploy.
 *     Models are picked from Anthropic's Models API, which also says which effort levels
 *     each one takes; prices are entered by hand since the API doesn't publish them.
 *   - A task with no setting, or set to a model that's since been deactivated, uses its
 *     default. A failed settings lookup also falls back, so AI work never stops on it.
 *   - Every call's usage block is saved to ai_usage_events (/admin/ai-usage).
 *   - A model's provider is Anthropic (Claude) or Cloudflare Workers AI (worker/workers-ai.ts).
 *     Workers AI models are picked from the AI binding's model catalog.
 */

import type { Env } from "./index";

// thinking: whether Workers AI reasoning models think before answering. The extraction tasks
// only copy names out of a page; thinking there multiplied their output, and long stockist
// pages ran into Workers AI's request timeout (3046).
export const AI_TASKS = {
  websites: { label: "Find store websites", help: "Web search for a store's own site (Dashboard → Find websites)", webSearch: true, thinking: true },
  store_brands: { label: "Read store sites for brands", help: "Lists the brands a store's website sells", webSearch: false, thinking: false },
  enrich_brands: { label: "Enrich brands", help: "Web search to fill in a brand and judge whether it fits", webSearch: true, thinking: true },
  brand_stockists: { label: "Read brand stockist pages", help: "Pulls stores from a brand's stockist page (weekly scrape)", webSearch: false, thinking: false },
  scrape_recipes: { label: "Write scraper recipes", help: "Writes down once how a brand's stockist page lists its shops, so weekly scrapes read it without a model", webSearch: false, thinking: true },
} as const;

export type AiTask = keyof typeof AI_TASKS;

export const AI_PROVIDERS = {
  anthropic: { label: "Anthropic" },
  workers_ai: { label: "Workers AI" },
} as const;
export type AiProvider = keyof typeof AI_PROVIDERS;

export function isAiProvider(provider: unknown): provider is AiProvider {
  return typeof provider === "string" && Object.hasOwn(AI_PROVIDERS, provider);
}

export function modelProvider(model: Pick<AiModel, "provider">): AiProvider {
  return isAiProvider(model.provider) ? model.provider : "anthropic";
}

export const DEFAULT_MODEL = "claude-haiku-5-5";
export const DEFAULT_EFFORT: Effort = "low";
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = typeof EFFORTS[number];

// USD per Claude web search; the same on every Claude model
export const WEB_SEARCH_PRICE = 10 / 1000;

// Search providers for Workers AI models, USD per search at list price. ceramic, linkup and exa
// go through Cloudflare's Web Search API, billed to AI Gateway credits
// (developers.cloudflare.com/web-search/providers). brave is called directly with our own key
// (worker/brave.ts); Brave's ~$5 monthly free credit covers BRAVE_MONTHLY_SEARCHES of them.
export const WORKERS_AI_SEARCH_PROVIDERS = {
  ceramic: 0.25 / 1000,
  linkup: 5 / 1000,
  exa: 7 / 1000,
  brave: 5 / 1000,
} as const;

// USD per neuron past the free allowance; Workers AI token prices are neurons at this rate
export const NEURON_PRICE = 0.011 / 1000;
// Free neurons per day (reset 00:00 UTC). Calls stop short of it unless WORKERS_AI_DAILY_NEURONS says otherwise.
export const WORKERS_AI_FREE_NEURONS = 10_000;
export const DEFAULT_DAILY_NEURON_LIMIT = 9_500;

// Web search tool versions a model can be set to. The newer one needs a current Sonnet or Opus.
export const WEB_SEARCH_TOOLS = ["web_search_20260209", "web_search_20250305"] as const;

export function defaultWebSearchTool(modelId: string): string {
  return modelId.includes("haiku") ? "web_search_20250305" : "web_search_20260209";
}

// What web_search_tool can hold for a provider: a Claude tool version, or a Web Search API provider
export function webSearchOptions(provider: AiProvider): readonly string[] {
  return provider === "workers_ai" ? Object.keys(WORKERS_AI_SEARCH_PROVIDERS) : WEB_SEARCH_TOOLS;
}

export function searchPrice(model: Pick<AiModel, "provider" | "web_search_tool">): number {
  if (modelProvider(model) === "anthropic") return WEB_SEARCH_PRICE;
  return WORKERS_AI_SEARCH_PROVIDERS[model.web_search_tool as keyof typeof WORKERS_AI_SEARCH_PROVIDERS] ?? 0;
}

export interface AiModel {
  id: string;
  label: string;
  provider: string;       // AiProvider
  input_price: number;
  output_price: number;
  cache_write_price: number;
  cache_read_price: number;
  web_search_tool: string;
  efforts: string;        // JSON array of Effort
  active: number;
}

export interface AiTaskConfig {
  model: AiModel;
  effort: Effort | null;  // null: the model takes no effort setting
}

// The default model's settings if its ai_models row is missing (the migration seeds it)
const FALLBACK_MODEL: AiModel = {
  id: DEFAULT_MODEL, label: "Claude Haiku 5.5", provider: "anthropic", input_price: 0.10, output_price: 0.50,
  cache_write_price: 0.125, cache_read_price: 0.01, web_search_tool: "web_search_20250305",
  efforts: JSON.stringify(EFFORTS), active: 1,
};

export function isAiTask(task: unknown): task is AiTask {
  return typeof task === "string" && Object.hasOwn(AI_TASKS, task);
}

export function isEffort(effort: unknown): effort is Effort {
  return typeof effort === "string" && (EFFORTS as readonly string[]).includes(effort);
}

export function modelEfforts(model: Pick<AiModel, "efforts">): Effort[] {
  try {
    const parsed = JSON.parse(model.efforts);
    return Array.isArray(parsed) ? EFFORTS.filter((e) => parsed.includes(e)) : [];
  } catch {
    return [];
  }
}

// The configured effort if the model takes it, else the default (or the lowest it takes)
export function resolveEffort(model: Pick<AiModel, "efforts">, wanted: unknown): Effort | null {
  const supported = modelEfforts(model);
  if (!supported.length) return null;
  if (isEffort(wanted) && supported.includes(wanted)) return wanted;
  return supported.includes(DEFAULT_EFFORT) ? DEFAULT_EFFORT : supported[0];
}

export async function getTaskConfig(env: Pick<Env, "DB">, task: AiTask): Promise<AiTaskConfig> {
  try {
    const row = await env.DB.prepare(`
      SELECT m.*, s.effort AS task_effort FROM ai_task_settings s
      JOIN ai_models m ON m.id = s.model AND m.active = 1
      WHERE s.task = ?
    `).bind(task).first<AiModel & { task_effort: string | null }>();
    if (row) {
      const { task_effort, ...model } = row;
      return { model, effort: resolveEffort(model, task_effort) };
    }
    const model = await env.DB.prepare(`SELECT * FROM ai_models WHERE id = ?`).bind(DEFAULT_MODEL).first<AiModel>()
      ?? FALLBACK_MODEL;
    return { model, effort: resolveEffort(model, DEFAULT_EFFORT) };
  } catch (err) {
    console.error(`[ai-models] ${task}: settings lookup failed, using default`, err);
    return { model: FALLBACK_MODEL, effort: DEFAULT_EFFORT };
  }
}

// The response's usage block (Messages API)
export interface ClaudeUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  server_tool_use?: { web_search_requests?: number };
}

export interface UsageSubject {
  brandId?: number;
  storeId?: number;
}

type PricedModel = Pick<AiModel, "input_price" | "output_price" | "cache_write_price" | "cache_read_price">
  & Partial<Pick<AiModel, "provider" | "web_search_tool">>;

function tokenCost(model: PricedModel, usage: ClaudeUsage): number {
  return ((usage.input_tokens ?? 0) * model.input_price
    + (usage.output_tokens ?? 0) * model.output_price
    + (usage.cache_creation_input_tokens ?? 0) * model.cache_write_price
    + (usage.cache_read_input_tokens ?? 0) * model.cache_read_price) / 1_000_000;
}

export function estimateCost(model: PricedModel, usage: ClaudeUsage): number {
  const search = searchPrice({ provider: model.provider ?? "anthropic", web_search_tool: model.web_search_tool ?? "" });
  return tokenCost(model, usage) + (usage.server_tool_use?.web_search_requests ?? 0) * search;
}

// Workers AI bills tokens in neurons; searches are billed to AI Gateway credits, not neurons
export function estimateNeurons(model: PricedModel, usage: ClaudeUsage): number | null {
  if (modelProvider({ provider: model.provider ?? "anthropic" }) !== "workers_ai") return null;
  return tokenCost(model, usage) / NEURON_PRICE;
}

// Never throws: losing a usage row must not cost the caller the answer it already paid for.
// A failed call is recorded with its error, and with whatever usage it had (none if rejected).
export async function recordUsage(
  env: Pick<Env, "DB">, task: AiTask, config: AiTaskConfig, usage: ClaudeUsage | undefined,
  subject: UsageSubject = {}, error: string | null = null,
): Promise<void> {
  if (!usage && !error) return;
  const u = usage ?? {};
  try {
    await env.DB.prepare(`
      INSERT INTO ai_usage_events (task, model, effort, input_tokens, output_tokens, cache_creation_input_tokens,
        cache_read_input_tokens, web_search_requests, search_provider, cost_usd, neurons, brand_id, store_id, error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      task, config.model.id, config.effort,
      u.input_tokens ?? 0, u.output_tokens ?? 0,
      u.cache_creation_input_tokens ?? 0, u.cache_read_input_tokens ?? 0,
      u.server_tool_use?.web_search_requests ?? 0,
      // Which provider ran the searches, so Brave's monthly cap can count its own
      u.server_tool_use?.web_search_requests ? config.model.web_search_tool : null,
      estimateCost(config.model, u), estimateNeurons(config.model, u), subject.brandId ?? null, subject.storeId ?? null,
      error ? error.slice(0, 500) : null,
    ).run();
  } catch (err) {
    console.error(`[ai-models] ${task}: failed to record usage`, err);
  }
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Failures every later call would hit too until someone acts: no Anthropic credits or a bad
// key, no AI Gateway credits for Workers AI searches, no Brave key or its monthly searches
// spent, the day's neurons spent, or the invocation's subrequests used up. Batches stop on
// these rather than fail each item.
const STOP_ERRORS = [
  /credit balance is too low/i,
  /Claude API error: 401\b/,
  /web search error: 402\b/,
  /payment_required/i,
  /daily limit reached/i,
  /monthly limit reached/i,
  /No Brave Search API key/i,
  /Brave search error: (401|402|403)\b/,
  /Too many subrequests/i,
];

export function isStopError(message: string): boolean {
  return STOP_ERRORS.some((re) => re.test(message));
}

// How long queued items skip a task after a stop error, so a backlog of them records one
// failure instead of one each. Items stay pending and are queued again by the next daily run.
const STOP_PAUSE = "-1 hour";

// The stop error a task's latest call failed with, if it was within STOP_PAUSE
export async function recentStopError(env: Pick<Env, "DB">, task: AiTask): Promise<string | null> {
  const row = await env.DB.prepare(`
    SELECT error FROM ai_usage_events
    WHERE task = ? AND created_at > datetime('now', '${STOP_PAUSE}')
    ORDER BY id DESC LIMIT 1
  `).bind(task).first<{ error: string | null }>();
  return row?.error && isStopError(row.error) ? row.error : null;
}

// ── Anthropic Models API ────────────────────────────────────

export interface AnthropicModel {
  id: string;
  display_name: string;
  efforts: Effort[];
}

const MODELS_API = "https://api.anthropic.com/v1/models";

function modelsApiHeaders(env: Pick<Env, "ANTHROPIC_API_KEY">) {
  return { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" };
}

// capabilities.effort is { supported, low: { supported }, ... }. Without a capabilities
// block, assume every level rather than dropping effort from the request.
export function effortsFromCapabilities(capabilities: any): Effort[] {
  if (!capabilities || typeof capabilities !== "object") return [...EFFORTS];
  const effort = capabilities.effort;
  if (!effort?.supported) return [];
  return EFFORTS.filter((e) => effort[e]?.supported === true);
}

function toAnthropicModel(m: any): AnthropicModel {
  return { id: String(m.id), display_name: String(m.display_name ?? m.id), efforts: effortsFromCapabilities(m.capabilities) };
}

// Every model the API key can call, newest first. Throws if the API can't be reached.
export async function listAnthropicModels(env: Pick<Env, "ANTHROPIC_API_KEY">): Promise<AnthropicModel[]> {
  const models: AnthropicModel[] = [];
  let afterId: string | null = null;
  for (let page = 0; page < 10; page++) {
    const url = new URL(MODELS_API);
    url.searchParams.set("limit", "1000");
    if (afterId) url.searchParams.set("after_id", afterId);
    const res = await fetch(url.toString(), { headers: modelsApiHeaders(env) });
    if (!res.ok) throw new Error(`Models API error: ${res.status}`);
    const data = await res.json() as { data?: any[]; has_more?: boolean; last_id?: string | null };
    models.push(...(data.data ?? []).map(toAnthropicModel));
    if (!data.has_more || !data.last_id) break;
    afterId = data.last_id;
  }
  return models;
}

// One model, or null if the API doesn't know it. Throws if the API can't be reached.
export async function getAnthropicModel(env: Pick<Env, "ANTHROPIC_API_KEY">, id: string): Promise<AnthropicModel | null> {
  const res = await fetch(`${MODELS_API}/${encodeURIComponent(id)}`, { headers: modelsApiHeaders(env) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Models API error: ${res.status}`);
  return toAnthropicModel(await res.json());
}

// ── Workers AI daily allowance ──────────────────────────────

export function dailyNeuronLimit(env: { WORKERS_AI_DAILY_NEURONS?: string }): number {
  const n = Number(env.WORKERS_AI_DAILY_NEURONS);
  return env.WORKERS_AI_DAILY_NEURONS && Number.isFinite(n) && n >= 0 ? n : DEFAULT_DAILY_NEURON_LIMIT;
}

// Neurons recorded since 00:00 UTC, when the free allowance resets
export async function neuronsUsedToday(env: Pick<Env, "DB">): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT COALESCE(SUM(neurons), 0) AS n FROM ai_usage_events WHERE created_at >= date('now')`
  ).first<{ n: number }>();
  return row?.n ?? 0;
}

// ── Workers AI model catalog ────────────────────────────────

export interface WorkersAiModel {
  id: string;
  description: string;
  functionCalling: boolean;
}

function aiBinding(env: Partial<Pick<Env, "AI">>): Ai {
  if (!env.AI) throw new Error("No Workers AI binding (add AI: bindings.ai({}) to cloudflare.config.ts)");
  return env.AI;
}

// The catalog's `name` is the ID models are run by (@cf/...); its `id` is an internal UUID
function toWorkersAiModel(m: AiModelsSearchObject): WorkersAiModel {
  return {
    id: m.name,
    description: m.description,
    functionCalling: m.properties?.some((p) => p.property_id === "function_calling" && String(p.value) === "true") ?? false,
  };
}

// Text generation models the AI binding offers. Throws if the catalog can't be read.
export async function listWorkersAiModels(env: Partial<Pick<Env, "AI">>): Promise<WorkersAiModel[]> {
  const models = await aiBinding(env).models({ task: "Text Generation", hide_experimental: true, per_page: 100 });
  return models.map(toWorkersAiModel).sort((a, b) => a.id.localeCompare(b.id));
}

// One catalog model, or null if the binding doesn't offer it. Throws if the catalog can't be read.
export async function getWorkersAiModel(env: Partial<Pick<Env, "AI">>, id: string): Promise<WorkersAiModel | null> {
  const models = await aiBinding(env).models({ search: id, per_page: 50 });
  const m = models.find((x) => x.name === id);
  return m ? toWorkersAiModel(m) : null;
}

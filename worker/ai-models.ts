/**
 * Which Claude model and effort each AI task uses, and what each call cost.
 *   - Tasks are fixed in code (AI_TASKS); models live in the ai_models table, so an admin
 *     can add a new model and switch tasks to it at /admin/ai-models without a deploy.
 *     Models are picked from Anthropic's Models API, which also says which effort levels
 *     each one takes; prices are entered by hand since the API doesn't publish them.
 *   - A task with no setting, or set to a model that's since been deactivated, uses its
 *     default. A failed settings lookup also falls back, so AI work never stops on it.
 *   - Every call's usage block is saved to ai_usage_events (/admin/ai-usage).
 */

import type { Env } from "./index";

export const AI_TASKS = {
  websites: { label: "Find store websites", help: "Web search for a store's own site (Dashboard → Find websites)", webSearch: true },
  store_brands: { label: "Read store sites for brands", help: "Lists the brands a store's website sells", webSearch: false },
  enrich_brands: { label: "Enrich brands", help: "Web search to fill in a brand and judge whether it fits", webSearch: true },
  brand_stockists: { label: "Read brand stockist pages", help: "Pulls stores from a brand's stockist page (weekly scrape)", webSearch: false },
} as const;

export type AiTask = keyof typeof AI_TASKS;

export const DEFAULT_MODEL = "claude-haiku-5-5";
export const DEFAULT_EFFORT: Effort = "low";
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = typeof EFFORTS[number];

// USD per search; the same on every model
export const WEB_SEARCH_PRICE = 10 / 1000;

// Web search tool versions a model can be set to. The newer one needs a current Sonnet or Opus.
export const WEB_SEARCH_TOOLS = ["web_search_20260209", "web_search_20250305"] as const;

export function defaultWebSearchTool(modelId: string): string {
  return modelId.includes("haiku") ? "web_search_20250305" : "web_search_20260209";
}

export interface AiModel {
  id: string;
  label: string;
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
  id: DEFAULT_MODEL, label: "Claude Haiku 5.5", input_price: 0.10, output_price: 0.50,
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

export function estimateCost(model: Pick<AiModel, "input_price" | "output_price" | "cache_write_price" | "cache_read_price">, usage: ClaudeUsage): number {
  return ((usage.input_tokens ?? 0) * model.input_price
    + (usage.output_tokens ?? 0) * model.output_price
    + (usage.cache_creation_input_tokens ?? 0) * model.cache_write_price
    + (usage.cache_read_input_tokens ?? 0) * model.cache_read_price) / 1_000_000
    + (usage.server_tool_use?.web_search_requests ?? 0) * WEB_SEARCH_PRICE;
}

// Never throws: losing a usage row must not cost the caller the answer it already paid for
export async function recordUsage(
  env: Pick<Env, "DB">, task: AiTask, config: AiTaskConfig, usage: ClaudeUsage | undefined, subject: UsageSubject = {},
): Promise<void> {
  if (!usage) return;
  try {
    await env.DB.prepare(`
      INSERT INTO ai_usage_events (task, model, effort, input_tokens, output_tokens, cache_creation_input_tokens,
        cache_read_input_tokens, web_search_requests, cost_usd, brand_id, store_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(
      task, config.model.id, config.effort,
      usage.input_tokens ?? 0, usage.output_tokens ?? 0,
      usage.cache_creation_input_tokens ?? 0, usage.cache_read_input_tokens ?? 0,
      usage.server_tool_use?.web_search_requests ?? 0,
      estimateCost(config.model, usage), subject.brandId ?? null, subject.storeId ?? null,
    ).run();
  } catch (err) {
    console.error(`[ai-models] ${task}: failed to record usage`, err);
  }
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

/**
 * Which Claude model and effort each AI task uses, and what each call cost.
 *   - Tasks are fixed in code (AI_TASKS); models live in the ai_models table, so an admin
 *     can add a new model and switch tasks to it at /admin/ai-models without a deploy.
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

export interface AiModel {
  id: string;
  label: string;
  input_price: number;
  output_price: number;
  cache_write_price: number;
  cache_read_price: number;
  web_search_tool: string;
  active: number;
}

export interface AiTaskConfig {
  model: AiModel;
  effort: Effort;
}

// The default model's settings if its ai_models row is missing (the migration seeds it)
const FALLBACK_MODEL: AiModel = {
  id: DEFAULT_MODEL, label: "Claude Haiku 5.5", input_price: 0.10, output_price: 0.50,
  cache_write_price: 0.125, cache_read_price: 0.01, web_search_tool: "web_search_20250305", active: 1,
};

export function isAiTask(task: unknown): task is AiTask {
  return typeof task === "string" && Object.hasOwn(AI_TASKS, task);
}

export function isEffort(effort: unknown): effort is Effort {
  return typeof effort === "string" && (EFFORTS as readonly string[]).includes(effort);
}

export async function getTaskConfig(env: Pick<Env, "DB">, task: AiTask): Promise<AiTaskConfig> {
  try {
    const row = await env.DB.prepare(`
      SELECT m.*, s.effort AS task_effort FROM ai_task_settings s
      JOIN ai_models m ON m.id = s.model AND m.active = 1
      WHERE s.task = ?
    `).bind(task).first<AiModel & { task_effort: string }>();
    if (row) {
      const { task_effort, ...model } = row;
      return { model, effort: isEffort(task_effort) ? task_effort : DEFAULT_EFFORT };
    }
    const model = await env.DB.prepare(`SELECT * FROM ai_models WHERE id = ?`).bind(DEFAULT_MODEL).first<AiModel>();
    return { model: model ?? FALLBACK_MODEL, effort: DEFAULT_EFFORT };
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

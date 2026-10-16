import {
  AI_PROVIDERS, AI_TASKS, DEFAULT_EFFORT, DEFAULT_MODEL, dailyNeuronLimit, isAiProvider, neuronsUsedToday, resolveEffort,
  webSearchOptions, type AiModel, type AiTask, type Effort,
} from "../../worker/ai-models";
import { type AppContext, getEnv } from "../load-context";

function getDB(context: AppContext) {
  return getEnv(context).DB;
}

// ── Models and task settings (/admin/ai-models) ─────────────

export async function getAiModels(context: AppContext): Promise<AiModel[]> {
  const { results } = await getDB(context).prepare(
    `SELECT * FROM ai_models ORDER BY active DESC, provider, input_price, label`
  ).all<AiModel>();
  return results;
}

export interface TaskSettingRow {
  task: AiTask;
  label: string;
  help: string;
  model: string;          // the model the task runs on now
  effort: Effort | null;  // the effort it runs at; null if the model takes none
  configured: { model: string; effort: string | null; updated_by: string | null; updated_at: string } | null;
  fallback: boolean;      // configured model is inactive, so the default runs
}

export async function getTaskSettings(context: AppContext, models: AiModel[]): Promise<TaskSettingRow[]> {
  const { results } = await getDB(context).prepare(`SELECT * FROM ai_task_settings`)
    .all<{ task: string; model: string; effort: string | null; updated_by: string | null; updated_at: string }>();
  const byTask = new Map(results.map((r) => [r.task, r]));
  const active = new Map(models.filter((m) => m.active).map((m) => [m.id, m]));
  const defaultModel = models.find((m) => m.id === DEFAULT_MODEL);

  // Same resolution as getTaskConfig in worker/ai-models.ts
  return (Object.keys(AI_TASKS) as AiTask[]).map((task) => {
    const configured = byTask.get(task) ?? null;
    const usable = configured !== null && active.has(configured.model);
    return {
      task, ...AI_TASKS[task],
      model: usable ? configured.model : DEFAULT_MODEL,
      effort: usable
        ? resolveEffort(active.get(configured.model)!, configured.effort)
        : defaultModel ? resolveEffort(defaultModel, DEFAULT_EFFORT) : DEFAULT_EFFORT,
      configured,
      fallback: configured !== null && !usable,
    };
  });
}

export async function saveTaskSetting(
  context: AppContext, task: AiTask, model: string, effort: Effort | null, by: string | null, change: string,
): Promise<void> {
  const db = getDB(context);
  await db.batch([
    db.prepare(`
      INSERT INTO ai_task_settings (task, model, effort, updated_by, updated_at) VALUES (?, ?, ?, ?, datetime('now'))
      ON CONFLICT(task) DO UPDATE SET model = excluded.model, effort = excluded.effort,
        updated_by = excluded.updated_by, updated_at = excluded.updated_at
    `).bind(task, model, effort, by),
    logChangeStatement(context, change, by),
  ]);
}

export type AiModelInput = Omit<AiModel, "active"> & { active: boolean };
// What the admin enters; the ID is picked from the Models API and efforts come from it
export type AiModelForm = Omit<AiModelInput, "efforts">;

export async function insertAiModel(context: AppContext, m: AiModelInput, by: string | null): Promise<boolean> {
  const db = getDB(context);
  if (await db.prepare(`SELECT 1 FROM ai_models WHERE id = ?`).bind(m.id).first()) return false;
  await db.batch([
    db.prepare(`
      INSERT INTO ai_models (id, label, provider, input_price, output_price, cache_write_price, cache_read_price, web_search_tool, efforts, active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(m.id, m.label, m.provider, m.input_price, m.output_price, m.cache_write_price, m.cache_read_price, m.web_search_tool, m.efforts, m.active ? 1 : 0),
    logChangeStatement(context, `Added ${m.label} (${m.id}): ${priceSummary(m)}`, by),
  ]);
  return true;
}

export async function updateAiModel(context: AppContext, m: AiModelInput, by: string | null): Promise<boolean> {
  const db = getDB(context);
  const before = await db.prepare(`SELECT * FROM ai_models WHERE id = ?`).bind(m.id).first<AiModel>();
  if (!before) return false;
  if (before.provider !== m.provider) throw new Error(`${m.id} is a ${before.provider} model`);
  const diff = modelDiff(before, m);
  if (!diff) return true;
  await db.batch([
    db.prepare(`
      UPDATE ai_models SET label = ?, input_price = ?, output_price = ?, cache_write_price = ?, cache_read_price = ?,
        web_search_tool = ?, efforts = ?, active = ?, updated_at = datetime('now')
      WHERE id = ?
    `).bind(m.label, m.input_price, m.output_price, m.cache_write_price, m.cache_read_price, m.web_search_tool, m.efforts, m.active ? 1 : 0, m.id),
    logChangeStatement(context, `${before.label} (${m.id}): ${diff}`, by),
  ]);
  return true;
}

export async function getAiModel(context: AppContext, id: string): Promise<AiModel | null> {
  return getDB(context).prepare(`SELECT * FROM ai_models WHERE id = ?`).bind(id).first<AiModel>();
}

// Checked against the provider's model list in the action; this only rules out junk
const MODEL_ID = {
  anthropic: /^[a-z0-9][a-z0-9.-]{1,62}$/,
  workers_ai: /^@(cf|hf)\/[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]{0,80}$/i,
};

export function parseModelForm(form: FormData): { model: AiModelForm } | { error: string } {
  const text = (name: string) => String(form.get(name) ?? "").trim();
  const provider = text("provider") || "anthropic";
  if (!isAiProvider(provider)) return { error: "Pick a provider." };
  const id = text("id");
  const label = text("label");
  if (!MODEL_ID[provider].test(id)) return { error: "Pick a model from the list." };
  if (!label) return { error: "Give the model a label." };
  if (label.length > 60) return { error: "Keep the label under 60 characters." };

  const prices: Record<string, number> = {};
  for (const [name, title] of [["input_price", "Input"], ["output_price", "Output"], ["cache_write_price", "Cache write"], ["cache_read_price", "Cache read"]]) {
    // Workers AI has no cache write price
    const raw = provider === "workers_ai" && name === "cache_write_price" ? "0" : text(name);
    const value = Number(raw);
    if (raw === "" || !Number.isFinite(value) || value < 0 || value > 1000) {
      return { error: `${title} price must be a number of dollars per million tokens.` };
    }
    prices[name] = value;
  }

  const webSearchTool = text("web_search_tool");
  if (!webSearchOptions(provider).includes(webSearchTool)) {
    return { error: provider === "workers_ai" ? "Pick a web search provider." : "Pick a web search tool version." };
  }

  return {
    model: {
      id, label, provider,
      input_price: prices.input_price, output_price: prices.output_price,
      cache_write_price: prices.cache_write_price, cache_read_price: prices.cache_read_price,
      web_search_tool: webSearchTool, active: form.get("active") === "on",
    },
  };
}

function logChangeStatement(context: AppContext, change: string, by: string | null) {
  return getDB(context).prepare(`INSERT INTO ai_setting_changes (change, changed_by) VALUES (?, ?)`).bind(change, by);
}

function priceSummary(m: Omit<AiModel, "id" | "label" | "active">): string {
  const provider = isAiProvider(m.provider) ? AI_PROVIDERS[m.provider].label : m.provider;
  return `${provider}, $${m.input_price} in / $${m.output_price} out / $${m.cache_write_price} cache write / $${m.cache_read_price} cache read per MTok, ${m.web_search_tool}, effort ${effortSummary(m.efforts)}`;
}

function effortSummary(efforts: string): string {
  try {
    const list = JSON.parse(efforts);
    return Array.isArray(list) && list.length ? list.join("/") : "none";
  } catch {
    return "none";
  }
}

function modelDiff(before: AiModel, after: AiModelInput): string {
  const fields: [keyof AiModel, string][] = [
    ["label", "label"], ["input_price", "input"], ["output_price", "output"], ["cache_write_price", "cache write"],
    ["cache_read_price", "cache read"], ["web_search_tool", "web search tool"],
  ];
  const changes = fields
    .filter(([key]) => before[key] !== after[key])
    .map(([key, name]) => `${name} ${before[key]} → ${after[key]}`);
  if (before.efforts !== after.efforts) changes.push(`effort ${effortSummary(before.efforts)} → ${effortSummary(after.efforts)}`);
  if (Boolean(before.active) !== after.active) changes.push(after.active ? "activated" : "deactivated");
  return changes.join(", ");
}

export async function getAiSettingChanges(context: AppContext, limit = 25) {
  const { results } = await getDB(context).prepare(
    `SELECT * FROM ai_setting_changes ORDER BY changed_at DESC, id DESC LIMIT ?`
  ).bind(limit).all<{ id: number; change: string; changed_by: string | null; changed_at: string }>();
  return results;
}

// ── Usage report (/admin/ai-usage) ──────────────────────────

export const USAGE_PRESETS = { "7d": 7, "30d": 30, "90d": 90, "365d": 365 } as const;
export type UsagePreset = keyof typeof USAGE_PRESETS;
const DEFAULT_PRESET: UsagePreset = "30d";
// Longer ranges are broken down by month instead of by day
const DAILY_LIMIT_DAYS = 92;
const RECENT_LIMIT = 25;

export interface UsageRange {
  from: string;           // YYYY-MM-DD, inclusive (UTC)
  to: string;
  preset: UsagePreset | null;
  interval: "day" | "month";
}

// A valid from/to pair wins; otherwise the preset (or the default) picks a range ending today
export function usageRange(params: URLSearchParams, today = new Date()): UsageRange {
  const from = parseDate(params.get("from"));
  const to = parseDate(params.get("to"));
  let range: Omit<UsageRange, "interval">;
  if (from && to && from <= to) {
    range = { from, to, preset: null };
  } else {
    const raw = params.get("range");
    const preset: UsagePreset = raw && Object.hasOwn(USAGE_PRESETS, raw) ? raw as UsagePreset : DEFAULT_PRESET;
    const end = today.toISOString().slice(0, 10);
    const start = new Date(`${end}T00:00:00Z`);
    start.setUTCDate(start.getUTCDate() - (USAGE_PRESETS[preset] - 1));
    range = { from: start.toISOString().slice(0, 10), to: end, preset };
  }
  const days = (Date.parse(range.to) - Date.parse(range.from)) / 86_400_000;
  return { ...range, interval: days < DAILY_LIMIT_DAYS ? "day" : "month" };
}

function parseDate(value: string | null): string | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const d = new Date(`${value}T00:00:00Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value ? value : null;
}

export interface UsageRow {
  period?: string;
  task: string;
  model: string;
  calls: number;
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
  web_search_requests: number;
  cost_usd: number;
  neurons: number;
  failed_calls: number;
  unpriced_calls: number;
}

const SUMS = `COUNT(*) AS calls,
  SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens,
  SUM(cache_creation_input_tokens) AS cache_creation_input_tokens, SUM(cache_read_input_tokens) AS cache_read_input_tokens,
  SUM(web_search_requests) AS web_search_requests,
  COALESCE(SUM(cost_usd), 0) AS cost_usd, COALESCE(SUM(neurons), 0) AS neurons, SUM(error IS NOT NULL) AS failed_calls,
  SUM(cost_usd IS NULL) AS unpriced_calls`;
// created_at is 'YYYY-MM-DD HH:MM:SS' UTC
const IN_RANGE = `created_at >= ? AND created_at < date(?, '+1 day')`;

export async function getUsageReport(context: AppContext, range: UsageRange) {
  const db = getDB(context);
  const periodLength = range.interval === "day" ? 10 : 7;
  const env = getEnv(context);
  const [byTaskModel, byPeriod, recent, neuronsToday] = await Promise.all([
    db.prepare(`SELECT task, model, ${SUMS} FROM ai_usage_events WHERE ${IN_RANGE} GROUP BY task, model ORDER BY task, model`)
      .bind(range.from, range.to).all<UsageRow>(),
    db.prepare(`
      SELECT substr(created_at, 1, ${periodLength}) AS period, task, model, ${SUMS}
      FROM ai_usage_events WHERE ${IN_RANGE}
      GROUP BY period, task, model ORDER BY period DESC, task, model
    `).bind(range.from, range.to).all<UsageRow>(),
    db.prepare(`
      SELECT e.*, b.name AS brand_name, s.name AS store_name
      FROM ai_usage_events e
      LEFT JOIN brands b ON b.id = e.brand_id
      LEFT JOIN stores s ON s.id = e.store_id
      WHERE e.created_at >= ? AND e.created_at < date(?, '+1 day')
      ORDER BY e.created_at DESC, e.id DESC LIMIT ?
    `).bind(range.from, range.to, RECENT_LIMIT).all<UsageEvent>(),
    neuronsUsedToday(env),
  ]);

  const rows = byTaskModel.results;
  const sum = (key: keyof UsageRow) => rows.reduce((n, r) => n + Number(r[key] ?? 0), 0);
  const billedInput = sum("input_tokens") + sum("cache_creation_input_tokens") + sum("cache_read_input_tokens");
  return {
    totals: {
      calls: sum("calls"),
      inputTokens: billedInput,
      outputTokens: sum("output_tokens"),
      cacheHitRate: billedInput ? sum("cache_read_input_tokens") / billedInput : null,
      webSearches: sum("web_search_requests"),
      costUsd: sum("cost_usd"),
      neurons: sum("neurons"),
      failedCalls: sum("failed_calls"),
      unpricedCalls: sum("unpriced_calls"),
    },
    // Workers AI's free allowance resets at 00:00 UTC
    workersAiToday: { neurons: neuronsToday, limit: dailyNeuronLimit(env) },
    byTaskModel: rows,
    byPeriod: byPeriod.results,
    recent: recent.results,
  };
}

export interface UsageEvent {
  id: number;
  task: string;
  model: string;
  effort: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
  web_search_requests: number;
  cost_usd: number | null;
  neurons: number | null;
  error: string | null;
  brand_id: number | null;
  store_id: number | null;
  brand_name: string | null;
  store_name: string | null;
  created_at: string;
}

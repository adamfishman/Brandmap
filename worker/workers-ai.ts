/**
 * AI calls on Cloudflare Workers AI, for tasks set to a Workers AI model (worker/ai-models.ts).
 *   - Runs on the AI binding's chat completions (OpenAI-style messages and tool calls).
 *   - Searching tasks get a web_search function. The model asks for a search, we run it and
 *     hand back the results, until it answers or runs out of searches. A request's firstSearch
 *     is run before the model's first turn and its results put in the prompt: Gemma often
 *     answered from memory without searching, and called real but little-known brands "not a brand". The model's
 *     web_search_tool picks where: "brave" calls Brave's API with our own key (worker/brave.ts,
 *     capped per month); the others go through Cloudflare's Web Search API on an AI Gateway
 *     (AI_GATEWAY_ID), which needs credits on it.
 *   - Calls stop for the day once today's neurons reach WORKERS_AI_DAILY_NEURONS, so the
 *     free allowance isn't overrun; the item then fails and is retried on a later batch.
 */

import type { AiEnv, AiRequest } from "./ai";
import { braveSearch, type SearchItem } from "./brave";
import {
  AI_TASKS, dailyNeuronLimit, errorMessage, neuronsUsedToday, recordUsage,
  type AiTask, type AiTaskConfig, type ClaudeUsage, type UsageSubject,
} from "./ai-models";

const SEARCH_RESULTS = 5;
// Some providers return descriptions of several thousand characters; trim each so a
// search adds a few kilobytes to the prompt, not tens
const DESCRIPTION_CHARS = 600;
const QUERY_CHARS = 1024;

const SEARCH_TOOL = {
  type: "function",
  function: {
    name: "web_search",
    description: "Search the web. Returns a numbered list of results, each with a title, URL and short description.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", description: "The search query" } },
      required: ["query"],
    },
  },
};

interface ToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: unknown };
}

interface ChatMessage {
  role: "user" | "assistant" | "tool";
  content: string;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

interface ChatOutput {
  choices?: { message?: { content?: string | null; tool_calls?: ToolCall[] }; finish_reason?: string }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
}

export async function callWorkersAi(
  env: AiEnv,
  task: AiTask,
  config: AiTaskConfig,
  request: AiRequest,
  subject: UsageSubject = {},
): Promise<string> {
  if (!env.AI) throw new Error("No Workers AI binding (add AI: bindings.ai({}) to cloudflare.config.ts)");
  const limit = dailyNeuronLimit(env);
  const used = await neuronsUsedToday(env);
  if (used >= limit) {
    throw new Error(`Workers AI daily limit reached (${Math.round(used)} of ${limit} neurons); retry after 00:00 UTC`);
  }

  const searches = AI_TASKS[task].webSearch ? request.webSearchMaxUses ?? 3 : 0;
  const messages: ChatMessage[] = request.messages.map((m) => ({ ...m }));
  // Summed over every round, in the shape recordUsage takes
  const usage: Required<Pick<ClaudeUsage, "input_tokens" | "output_tokens" | "cache_read_input_tokens">> & { server_tool_use: { web_search_requests: number } } =
    { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, server_tool_use: { web_search_requests: 0 } };
  let rounds = 0;
  let error: string | null = null;

  try {
    const first = searches > 0 ? request.firstSearch?.trim() : "";
    if (first) {
      const results = await runSearch(env, task, config, first, usage);
      const last = messages.map((m) => m.role).lastIndexOf("user");
      if (last >= 0) messages[last] = { ...messages[last], content: `${messages[last].content}\n\nWeb search results, run for you:\n\n${results}` };
    }
    // Each round with tool calls spends at least one search (or the last one is spent),
    // so this ends within searches + 1 model calls; the cap is a backstop
    for (let round = 0; round <= searches + 1; round++) {
      const canSearch = usage.server_tool_use.web_search_requests < searches;
      const out = await env.AI.run(config.model.id, {
        messages,
        max_tokens: request.max_tokens,
        ...(canSearch ? { tools: [SEARCH_TOOL] } : {}),
        // Models without a thinking switch ignore it
        ...(AI_TASKS[task].thinking ? {} : { chat_template_kwargs: { enable_thinking: false } }),
      }) as ChatOutput;
      rounds++;
      addUsage(usage, out.usage);

      const choice = out.choices?.[0];
      const calls = canSearch ? choice?.message?.tool_calls ?? [] : [];
      if (calls.length) {
        messages.push({ role: "assistant", content: choice?.message?.content ?? "", tool_calls: calls });
        for (const call of calls) {
          messages.push({ role: "tool", tool_call_id: call.id, content: await runToolCall(env, task, config, call, usage, searches) });
        }
        continue;
      }
      // A cut-off answer can still parse as "nothing found"; throwing leaves the item to be retried
      if (choice?.finish_reason === "length") throw new Error(`Workers AI ran out of tokens (${config.model.id})`);
      return stripThinking(choice?.message?.content ?? "");
    }
    throw new Error(`Workers AI kept searching without answering (${config.model.id})`);
  } catch (err) {
    error = errorMessage(err);
    throw err;
  } finally {
    // Rounds that ran are billed even if a later one failed; a failure is recorded either way
    if (rounds > 0 || error) await recordUsage(env, task, config, usage, subject, error);
  }
}

async function runToolCall(
  env: AiEnv, task: AiTask, config: AiTaskConfig, call: ToolCall, usage: { server_tool_use: { web_search_requests: number } }, searches: number,
): Promise<string> {
  if (call.function?.name !== "web_search") return `Unknown tool ${call.function?.name ?? ""}; only web_search is available.`;
  const query = searchQuery(call.function.arguments);
  if (!query) return "The search needs a query.";
  if (usage.server_tool_use.web_search_requests >= searches) return "No searches left; answer with what you have found.";
  return runSearch(env, task, config, query, usage);
}

async function runSearch(
  env: AiEnv, task: AiTask, config: AiTaskConfig, query: string, usage: { server_tool_use: { web_search_requests: number } },
): Promise<string> {
  let items: SearchItem[];
  if (config.model.web_search_tool === "brave") {
    // Counted once Brave answers, so a search refused at a monthly cap isn't counted against it
    items = await braveSearch(env, query.slice(0, QUERY_CHARS), SEARCH_RESULTS, task);
    usage.server_tool_use.web_search_requests++;
  } else {
    usage.server_tool_use.web_search_requests++;
    items = await cloudflareSearch(env, config, query);
  }
  return renderResults(query, items);
}

async function cloudflareSearch(env: AiEnv, config: AiTaskConfig, query: string): Promise<SearchItem[]> {
  const res = await env.AI!.websearch({
    gatewayId: env.AI_GATEWAY_ID || "default",
    query: query.slice(0, QUERY_CHARS),
    limit: SEARCH_RESULTS,
    provider: config.model.web_search_tool,
  });
  if (!res.ok) {
    // Most often no AI Gateway credits; failing leaves the item to be retried
    const detail = (await res.text().catch(() => "")).slice(0, 200);
    throw new Error(`Workers AI web search error: ${res.status}${detail ? ` ${detail}` : ""}`);
  }
  const data = await res.json() as { items?: SearchItem[] };
  return data.items ?? [];
}

// Tool arguments arrive as a JSON string from most models, as an object from some
export function searchQuery(args: unknown): string | null {
  let parsed = args;
  if (typeof args === "string") {
    try {
      parsed = JSON.parse(args);
    } catch {
      return args.trim() || null;
    }
  }
  const query = (parsed as { query?: unknown } | null)?.query;
  return typeof query === "string" && query.trim() ? query.trim() : null;
}

export function renderResults(query: string, items: SearchItem[]): string {
  const results = items.filter((r) => r.url);
  if (!results.length) return `No results for "${query}".`;
  const lines = results.map((r, i) => {
    const description = trimAtWord(r.description?.trim() ?? "", DESCRIPTION_CHARS);
    return `${i + 1}. ${r.title?.trim() || r.url}\n${r.url}${description ? `\n${description}` : ""}`;
  });
  return `${results.length} result${results.length === 1 ? "" : "s"} for "${query}":\n\n${lines.join("\n\n")}`;
}

function trimAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function addUsage(total: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number }, u: ChatOutput["usage"]) {
  const cached = u?.prompt_tokens_details?.cached_tokens ?? 0;
  // prompt_tokens includes cached ones; keep them apart, as Claude's usage block does
  total.input_tokens += Math.max((u?.prompt_tokens ?? 0) - cached, 0);
  total.cache_read_input_tokens += cached;
  total.output_tokens += u?.completion_tokens ?? 0;
}

// Reasoning models may leave their thinking in the answer text
export function stripThinking(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
}

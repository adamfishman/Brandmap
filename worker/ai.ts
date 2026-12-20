import type { Env } from "./index";
import { getTaskConfig, modelProvider, type AiTask, type UsageSubject } from "./ai-models";
import { callClaude } from "./claude";
import { callWorkersAi } from "./workers-ai";

// What an AI call needs from the environment. AI is only used by tasks on a Workers AI model.
export type AiEnv = Pick<Env, "DB" | "ANTHROPIC_API_KEY"> & Partial<Pick<Env, "AI" | "AI_GATEWAY_ID" | "WORKERS_AI_DAILY_NEURONS" | "BRAVE_SEARCH_API_KEY" | "BRAVE_MONTHLY_SEARCHES" | "BRAVE_TASK_SEARCHES">>;

export interface AiRequest {
  max_tokens: number;
  messages: { role: "user" | "assistant"; content: string }[];
  // Web search uses on tasks that search (AI_TASKS[task].webSearch)
  webSearchMaxUses?: number;
  // Workers AI only: a search we run before the model's first turn, its results added to the
  // prompt, so a model that skips searching still answers from what the web says. It counts as
  // one of webSearchMaxUses. Claude searches reliably on its own, so it's ignored there.
  firstSearch?: string;
}

// Runs a task's prompt on the model set for it (worker/ai-models.ts) and returns the answer
// text. The call's usage is recorded either way.
export async function callAi(env: AiEnv, task: AiTask, request: AiRequest, subject: UsageSubject = {}): Promise<string> {
  const config = await getTaskConfig(env, task);
  return modelProvider(config.model) === "workers_ai"
    ? callWorkersAi(env, task, config, request, subject)
    : callClaude(env, task, config, request, subject);
}

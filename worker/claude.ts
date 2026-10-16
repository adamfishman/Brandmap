import type { AiEnv, AiRequest } from "./ai";
import { AI_TASKS, recordUsage, type AiTask, type AiTaskConfig, type UsageSubject } from "./ai-models";

// Minimal Messages API call over fetch; returns the final text block. Called by callAi
// (worker/ai.ts) for tasks on a Claude model.
export async function callClaude(
  env: AiEnv,
  task: AiTask,
  config: AiTaskConfig,
  request: AiRequest,
  subject: UsageSubject = {},
): Promise<string> {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: config.model.id,
      max_tokens: request.max_tokens,
      ...(config.effort ? { output_config: { effort: config.effort } } : {}),
      ...(AI_TASKS[task].webSearch
        ? { tools: [{ type: config.model.web_search_tool, name: "web_search", max_uses: request.webSearchMaxUses ?? 3 }] }
        : {}),
      messages: request.messages,
    }),
  });
  if (!res.ok) throw new Error(`Claude API error: ${res.status}`);

  const data = await res.json() as any;
  // Refusals and cut-off answers are billed too, so record before throwing
  await recordUsage(env, task, config, data.usage, subject);
  if (data.stop_reason === "refusal") throw new Error("Claude declined to process this request");
  // A cut-off answer can still parse as "nothing found", which callers would save as done.
  // Throwing leaves the item to be retried; raise max_tokens or lower effort if this repeats.
  if (data.stop_reason === "max_tokens") {
    throw new Error(`Claude ran out of tokens (${config.model.id}, ${config.effort ?? "no"} effort)`);
  }
  // Thinking and tool blocks may precede the answer; the last text block holds it
  const texts = (data.content ?? []).filter((b: any) => b.type === "text");
  return texts.map((b: any) => b.text).join("").trim();
}

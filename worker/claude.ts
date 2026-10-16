import type { AiEnv, AiRequest } from "./ai";
import { AI_TASKS, errorMessage, recordUsage, type AiTask, type AiTaskConfig, type UsageSubject } from "./ai-models";

// Minimal Messages API call over fetch; returns the final text block. Called by callAi
// (worker/ai.ts) for tasks on a Claude model. Every call is recorded, failed ones with their error.
export async function callClaude(
  env: AiEnv,
  task: AiTask,
  config: AiTaskConfig,
  request: AiRequest,
  subject: UsageSubject = {},
): Promise<string> {
  let res: Response;
  try {
    res = await fetch("https://api.anthropic.com/v1/messages", {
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
  } catch (err) {
    await recordUsage(env, task, config, undefined, subject, `Request failed: ${errorMessage(err)}`);
    throw err;
  }
  if (!res.ok) {
    // e.g. 400 "Your credit balance is too low", 401 for a bad key, 529 overloaded
    const error = `Claude API error: ${res.status}${await apiErrorDetail(res)}`;
    await recordUsage(env, task, config, undefined, subject, error);
    throw new Error(error);
  }

  const data = await res.json() as any;
  // Refusals and cut-off answers are billed too, so record before throwing
  if (data.stop_reason === "refusal") {
    const error = "Claude declined to process this request";
    await recordUsage(env, task, config, data.usage, subject, error);
    throw new Error(error);
  }
  // A cut-off answer can still parse as "nothing found", which callers would save as done.
  // Throwing leaves the item to be retried; raise max_tokens or lower effort if this repeats.
  if (data.stop_reason === "max_tokens") {
    const error = `Claude ran out of tokens (${config.model.id}, ${config.effort ?? "no"} effort)`;
    await recordUsage(env, task, config, data.usage, subject, error);
    throw new Error(error);
  }
  await recordUsage(env, task, config, data.usage, subject);
  // Thinking and tool blocks may precede the answer; the last text block holds it
  const texts = (data.content ?? []).filter((b: any) => b.type === "text");
  return texts.map((b: any) => b.text).join("").trim();
}

// The API's error message ({"error": {"message": ...}}), or the start of the body
async function apiErrorDetail(res: Response): Promise<string> {
  const body = await res.text().catch(() => "");
  let message = body;
  try {
    message = JSON.parse(body)?.error?.message ?? body;
  } catch {}
  message = String(message).trim().slice(0, 300);
  return message ? ` ${message}` : "";
}

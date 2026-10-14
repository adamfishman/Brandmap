import type { Env } from "./index";

// Minimal Messages API call over fetch; returns the final text block.
export async function callClaude(
  env: Pick<Env, "ANTHROPIC_API_KEY">,
  body: Record<string, unknown>,
  betas: string[] = [],
): Promise<string> {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      ...(betas.length ? { "anthropic-beta": betas.join(",") } : {}),
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Claude API error: ${res.status}`);

  const data = await res.json() as any;
  if (data.stop_reason === "refusal") throw new Error("Claude declined to process this request");
  // Thinking and tool blocks may precede the answer; the last text block holds it
  const texts = (data.content ?? []).filter((b: any) => b.type === "text");
  return texts.map((b: any) => b.text).join("").trim();
}

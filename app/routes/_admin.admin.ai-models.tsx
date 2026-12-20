import { useEffect, useState } from "react";

import { Form, Link, useActionData, useLoaderData, useNavigation } from "react-router";
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "react-router";
import { adminEmail, requireAdmin } from "~/lib/auth.server";
import {
  getAiModel, getAiModels, getAiSettingChanges, getTaskSettings, insertAiModel, parseModelForm, saveTaskSetting,
  updateAiModel, type TaskSettingRow,
} from "~/lib/ai.server";
import { getEnv } from "~/load-context";
import {
  AI_PROVIDERS, AI_TASKS, DEFAULT_EFFORT, DEFAULT_MODEL, WORKERS_AI_SEARCH_PROVIDERS, defaultWebSearchTool, getAnthropicModel,
  getWorkersAiModel, isAiTask, listAnthropicModels, listWorkersAiModels, modelEfforts, modelProvider, webSearchOptions,
  type AiModel, type AiProvider, type AnthropicModel, type WorkersAiModel,
} from "../../worker/ai-models";

export const meta: MetaFunction = () => [{ title: "AI Models — Admin" }];

export async function loader({ context, request }: LoaderFunctionArgs) {
  await requireAdmin(request, context);
  const env = getEnv(context);
  // Both lists only feed the "Add model" picker, so the page still works without them
  const settle = <T,>(p: Promise<T[]>) => p.then(
    (list) => ({ list, error: null as string | null }),
    (err) => ({ list: [] as T[], error: err instanceof Error ? err.message : String(err) }),
  );
  const [models, changes, anthropic, workersAi] = await Promise.all([
    getAiModels(context),
    getAiSettingChanges(context),
    settle(listAnthropicModels(env)),
    settle(listWorkersAiModels(env)),
  ]);
  const have = new Set(models.map((m) => m.id));
  return {
    models,
    tasks: await getTaskSettings(context, models),
    changes,
    available: {
      anthropic: { list: anthropic.list.filter((m) => !have.has(m.id)), error: anthropic.error },
      workers_ai: { list: workersAi.list.filter((m) => !have.has(m.id)), error: workersAi.error },
    },
  };
}

const API_UNREACHABLE = "Couldn't reach Anthropic's Models API to check the model. Try again in a minute.";
const CATALOG_UNREACHABLE = "Couldn't read the Workers AI model catalog to check the model. Try again in a minute.";

export async function action({ request, context }: ActionFunctionArgs) {
  await requireAdmin(request, context);
  const form = await request.formData();
  const by = adminEmail(request);
  const env = getEnv(context);

  switch (form.get("_action")) {
    case "save_task": {
      const task = form.get("task");
      if (!isAiTask(task)) return { error: "Unknown AI task." };
      const models = await getAiModels(context);
      const model = models.find((m) => m.id === form.get("model") && m.active);
      if (!model) return { error: "Pick an active model." };
      const supported = modelEfforts(model);
      const wanted = String(form.get("effort") ?? "");
      const effort = supported.find((e) => e === wanted) ?? null;
      if (supported.length && !effort) return { error: `${model.label} doesn't take that effort level.` };

      const current = (await getTaskSettings(context, models)).find((t) => t.task === task)!;
      if (current.configured && current.configured.model === model.id && current.configured.effort === effort) {
        return { notice: `${AI_TASKS[task].label} already uses ${model.label}${atEffort(effort)}.` };
      }
      const label = (id: string) => models.find((m) => m.id === id)?.label ?? id;
      const from = current.configured
        ? `${label(current.configured.model)} (${current.configured.effort ?? "no effort"})`
        : `default ${label(DEFAULT_MODEL)} (${DEFAULT_EFFORT})`;
      await saveTaskSetting(context, task, model.id, effort, by,
        `${AI_TASKS[task].label}: ${from} → ${model.label} (${effort ?? "no effort"})`);
      return { notice: `${AI_TASKS[task].label} now uses ${model.label}${atEffort(effort)}.` };
    }
    case "add_model": {
      const parsed = parseModelForm(form);
      if ("error" in parsed) return { error: parsed.error };
      const m = parsed.model;
      let efforts: string;
      if (m.provider === "workers_ai") {
        let found: WorkersAiModel | null;
        try {
          found = await getWorkersAiModel(env, m.id);
        } catch {
          return { error: CATALOG_UNREACHABLE };
        }
        if (!found) return { error: `Workers AI doesn't offer ${m.id}.` };
        efforts = "[]";
      } else {
        let api: AnthropicModel | null;
        try {
          api = await getAnthropicModel(env, m.id);
        } catch {
          return { error: API_UNREACHABLE };
        }
        if (!api) return { error: `Anthropic's API doesn't offer ${m.id} to this API key.` };
        efforts = JSON.stringify(api.efforts);
      }
      if (!(await insertAiModel(context, { ...m, efforts }, by))) {
        return { error: `${m.id} is already in the list; edit it instead.` };
      }
      return { notice: `Added ${m.label}.`, saved: m.id };
    }
    case "update_model": {
      const parsed = parseModelForm(form);
      if ("error" in parsed) return { error: parsed.error };
      const m = parsed.model;
      if (m.id === DEFAULT_MODEL && !m.active) return { error: `${m.label} is the default model and can't be deactivated.` };
      const existing = await getAiModel(context, m.id);
      if (!existing) return { error: `No model ${m.id}.` };
      if (modelProvider(existing) !== m.provider) return { error: `${m.id} is a ${AI_PROVIDERS[modelProvider(existing)].label} model.` };
      // Refresh Claude effort levels from the API; keep what we have if it's unreachable or no longer
      // lists the model. Workers AI models take no effort setting.
      const api = m.provider === "anthropic" ? await getAnthropicModel(env, m.id).catch(() => null) : null;
      await updateAiModel(context, { ...m, efforts: api ? JSON.stringify(api.efforts) : existing.efforts }, by);
      return { notice: `Saved ${m.label}.`, saved: m.id };
    }
    default:
      throw new Response("Bad Request", { status: 400 });
  }
}

const atEffort = (effort: string | null) => (effort ? ` at ${effort} effort` : "");
const money = (n: number) => `$${n}`;

export default function AdminAiModelsPage() {
  const { models, tasks, changes, available } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const [editing, setEditing] = useState<AiModel | "new" | null>(null);
  const activeModels = models.filter((m) => m.active);
  const label = (id: string) => models.find((m) => m.id === id)?.label ?? id;

  // Close the model form once its save succeeds
  useEffect(() => {
    if (actionData && "saved" in actionData) setEditing(null);
  }, [actionData]);

  return (
    <div>
      <h1 style={{ marginBottom: "0.5rem" }}>AI Models</h1>
      <p style={{ color: "var(--text-muted)", fontSize: "0.85rem", marginBottom: "1.5rem" }}>
        Choose the model and effort each AI task uses: a Claude model, or a Cloudflare Workers AI model. Changes
        apply to the next call, with no deploy. Check a few results before moving a task to a model it hasn't used.{" "}
        <Link to="/admin/ai-usage" className="admin-link">See usage and cost →</Link>
      </p>

      {actionData && "error" in actionData && (
        <p role="alert" style={{ color: "var(--danger)", marginBottom: "1rem" }}>{actionData.error}</p>
      )}
      {actionData && "notice" in actionData && (
        <p role="status" style={{ color: "var(--success)", marginBottom: "1rem" }}>{actionData.notice}</p>
      )}

      <h2 style={{ marginBottom: "0.75rem" }}>Tasks</h2>
      <div className="admin-table-wrap" style={{ marginBottom: "3rem" }}>
        <table className="admin-table">
          <thead>
            <tr><th>Task</th><th>Model and effort</th><th>Last changed</th></tr>
          </thead>
          <tbody>
            {tasks.map((t) => (
              <tr key={t.task}>
                <td>
                  <div>{t.label}</div>
                  <div style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>{t.help}</div>
                </td>
                <td>
                  <TaskForm key={`${t.model}|${t.effort}`} task={t} models={activeModels} />
                  {t.fallback && (
                    <div style={{ fontSize: "0.75rem", color: "var(--danger)", marginTop: "0.35rem" }}>
                      Set to {label(t.configured!.model)}, which is inactive, so it runs on the default.
                    </div>
                  )}
                </td>
                <td style={{ fontSize: "0.8rem", whiteSpace: "nowrap" }}>
                  {t.configured ? (
                    <>
                      <span className="mono">{t.configured.updated_at.slice(0, 16)} UTC</span>
                      {t.configured.updated_by && <div style={{ color: "var(--text-muted)" }}>{t.configured.updated_by}</div>}
                    </>
                  ) : (
                    <span className="status-badge status-badge--active">Default</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: "1rem", flexWrap: "wrap", marginBottom: "0.5rem" }}>
        <h2>Models</h2>
        <button type="button" className="btn btn--outline btn--small" onClick={() => setEditing("new")}>+ Add model</button>
      </div>
      <p style={{ color: "var(--text-muted)", fontSize: "0.85rem", marginBottom: "0.75rem" }}>
        When Anthropic releases a model, add it here: the list comes from Anthropic's Models API, which also says
        which effort levels it takes. Enter its prices from{" "}
        <a href="https://www.anthropic.com/pricing#api" target="_blank" rel="noopener noreferrer">anthropic.com/pricing</a>;
        they're USD per million tokens and only drive the cost estimates. Deactivating a model hides it from the
        task picker; tasks set to it fall back to the default.
      </p>
      <p style={{ color: "var(--text-muted)", fontSize: "0.85rem", marginBottom: "1rem" }}>
        Workers AI models come from Cloudflare's model catalog; prices are on{" "}
        <a href="https://developers.cloudflare.com/workers-ai/platform/pricing/" target="_blank" rel="noopener noreferrer">its pricing page</a>.
        The Workers Free plan includes 10,000 neurons a day, and Workers AI calls stop for the day at the
        WORKERS_AI_DAILY_NEURONS limit. Pick a model that supports function calling for tasks that search. The
        brave search provider uses the BRAVE_SEARCH_API_KEY secret and stops at BRAVE_MONTHLY_SEARCHES a month, inside
        Brave's free monthly credit, with each task held to its share in BRAVE_TASK_SEARCHES; ceramic, linkup and exa use Cloudflare's Web Search API, which needs credits on the
        AI Gateway.
      </p>

      {editing !== null && (
        <ModelForm
          key={editing === "new" ? "new" : editing.id}
          model={editing === "new" ? null : editing}
          available={available}
          busy={navigation.state !== "idle"}
          onCancel={() => setEditing(null)}
        />
      )}

      <div className="admin-table-wrap" style={{ marginBottom: "3rem" }}>
        <table className="admin-table">
          <thead>
            <tr>
              <th>Model</th><th>Provider</th><th>Input</th><th>Output</th><th>Cache write</th><th>Cache read</th><th>Web search</th><th>Effort levels</th><th>Status</th><th></th>
            </tr>
          </thead>
          <tbody>
            {models.map((m) => (
              <tr key={m.id}>
                <td>
                  <div>{m.label}</div>
                  <div className="mono" style={{ fontSize: "0.7rem", color: "var(--text-muted)" }}>{m.id}</div>
                </td>
                <td style={{ fontSize: "0.8rem" }}>{AI_PROVIDERS[modelProvider(m)].label}</td>
                <td className="mono">{money(m.input_price)}</td>
                <td className="mono">{money(m.output_price)}</td>
                <td className="mono">{modelProvider(m) === "workers_ai" ? "—" : money(m.cache_write_price)}</td>
                <td className="mono">{money(m.cache_read_price)}</td>
                <td className="mono" style={{ fontSize: "0.75rem" }}>{m.web_search_tool}</td>
                <td className="mono" style={{ fontSize: "0.75rem" }}>{modelEfforts(m).join(", ") || "none"}</td>
                <td>
                  <span className={`status-badge status-badge--${m.active ? "active" : "inactive"}`}>{m.active ? "Active" : "Inactive"}</span>
                </td>
                <td>
                  <button type="button" className="btn btn--outline btn--small" onClick={() => setEditing(m)}>Edit</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <h2 style={{ marginBottom: "0.75rem" }}>Change history</h2>
      {changes.length === 0 ? (
        <p style={{ color: "var(--text-muted)" }}>No changes yet. Every task is on its default model.</p>
      ) : (
        <ul className="admin-change-list">
          {changes.map((c) => (
            <li key={c.id}>
              {c.change}
              <div style={{ color: "var(--text-muted)", fontSize: "0.75rem" }}>
                {c.changed_by ?? "unknown"}, <span className="mono">{c.changed_at.slice(0, 16)} UTC</span>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// Model and effort for one task; the effort list follows the model picked
function TaskForm({ task, models }: { task: TaskSettingRow; models: AiModel[] }) {
  const [modelId, setModelId] = useState(task.model);
  const efforts = modelEfforts(models.find((m) => m.id === modelId) ?? { efforts: "[]" });
  const [effort, setEffort] = useState<string>(task.effort ?? "");
  const shownEffort = efforts.find((e) => e === effort) ?? (efforts.find((e) => e === DEFAULT_EFFORT) ?? efforts[0] ?? "");

  return (
    <Form method="post" className="admin-inline-form">
      <input type="hidden" name="_action" value="save_task" />
      <input type="hidden" name="task" value={task.task} />
      <select name="model" value={modelId} onChange={(e) => setModelId(e.target.value)} aria-label={`Model for ${task.label}`}>
        {(Object.keys(AI_PROVIDERS) as AiProvider[]).map((provider) => {
          const group = models.filter((m) => modelProvider(m) === provider);
          return group.length > 0 && (
            <optgroup key={provider} label={AI_PROVIDERS[provider].label}>
              {group.map((m) => (
                <option key={m.id} value={m.id}>{m.label}{m.id === DEFAULT_MODEL ? " (default)" : ""}</option>
              ))}
            </optgroup>
          );
        })}
      </select>
      {efforts.length > 0 ? (
        <select name="effort" value={shownEffort} onChange={(e) => setEffort(e.target.value)} aria-label={`Effort for ${task.label}`}>
          {efforts.map((e) => <option key={e} value={e}>{e}{e === DEFAULT_EFFORT ? " (default)" : ""}</option>)}
        </select>
      ) : (
        <span style={{ fontSize: "0.75rem", color: "var(--text-muted)" }}>No effort setting</span>
      )}
      <button type="submit" className="btn btn--outline btn--small">Save</button>
    </Form>
  );
}

type Available = {
  anthropic: { list: AnthropicModel[]; error: string | null };
  workers_ai: { list: WorkersAiModel[]; error: string | null };
};

const SEARCH_HELP: Record<AiProvider, string> = {
  anthropic: "The newer version needs a current Sonnet or Opus; Haiku models take web_search_20250305.",
  workers_ai: `Web Search API provider, per 1,000 searches: ${Object.entries(WORKERS_AI_SEARCH_PROVIDERS)
    .map(([name, price]) => `${name} $${+(price * 1000).toFixed(2)}`).join(", ")}.`,
};

function ModelForm({ model, available, busy, onCancel }: {
  model: AiModel | null; available: Available; busy: boolean; onCancel: () => void;
}) {
  const isNew = model === null;
  const [provider, setProvider] = useState<AiProvider>(model ? modelProvider(model) : "anthropic");
  const [pickedId, setPickedId] = useState("");
  const { list, error } = available[provider];
  const anthropicPick = provider === "anthropic" ? available.anthropic.list.find((m) => m.id === pickedId) ?? null : null;
  const workersAiPick = provider === "workers_ai" ? available.workers_ai.list.find((m) => m.id === pickedId) ?? null : null;
  const [label, setLabel] = useState(model?.label ?? "");
  const [webSearchTool, setWebSearchTool] = useState(model?.web_search_tool ?? webSearchOptions(provider)[0]);
  const isWorkersAi = provider === "workers_ai";

  function switchProvider(next: AiProvider) {
    setProvider(next);
    setPickedId("");
    setLabel("");
    setWebSearchTool(webSearchOptions(next)[0]);
  }

  function pick(id: string) {
    setPickedId(id);
    if (provider === "anthropic") {
      const m = available.anthropic.list.find((a) => a.id === id);
      if (m) {
        setLabel(m.display_name);
        setWebSearchTool(defaultWebSearchTool(m.id));
      }
    } else {
      setLabel(`${id.split("/").pop()} (Workers AI)`.slice(0, 60));
    }
  }

  const unavailable = isNew && (error || list.length === 0);

  return (
    <Form method="post" className="admin-panel" style={{ marginBottom: "1.5rem" }}>
      <input type="hidden" name="_action" value={isNew ? "add_model" : "update_model"} />
      <input type="hidden" name="provider" value={provider} />
      <h3 style={{ marginBottom: "1rem" }}>{isNew ? "Add a model" : `Edit ${model.label}`}</h3>
      {isNew && (
        <div className="admin-inline-form" role="radiogroup" aria-label="Provider" style={{ marginBottom: "1rem" }}>
          {(Object.keys(AI_PROVIDERS) as AiProvider[]).map((p) => (
            <label key={p} style={{ display: "flex", gap: "0.4rem", alignItems: "center" }}>
              <input type="radio" name="provider_choice" value={p} checked={provider === p} onChange={() => switchProvider(p)} />
              {AI_PROVIDERS[p].label}
            </label>
          ))}
        </div>
      )}

      {unavailable ? (
        <>
          <p style={{ color: error ? "var(--danger)" : undefined, marginBottom: "1rem" }}>
            {error
              ? isWorkersAi
                ? `Couldn't load the Workers AI model catalog (${error}). Try again in a minute; check the AI binding in cloudflare.config.ts if it keeps failing.`
                : `Couldn't load models from Anthropic's API (${error}). Try again in a minute; if it keeps failing, check the ANTHROPIC_API_KEY secret.`
              : isWorkersAi
                ? "Every Workers AI text model is already in the list."
                : "Every model your API key can use is already in the list."}
          </p>
          <button type="button" className="btn btn--outline" onClick={onCancel}>Close</button>
        </>
      ) : (
        <>
          <div className="form-grid">
            <div className="form-field">
              <label htmlFor="ai-model-id">Model</label>
              {isNew ? (
                <select id="ai-model-id" name="id" required value={pickedId} onChange={(e) => pick(e.target.value)}>
                  <option value="" disabled>Choose a model…</option>
                  {provider === "anthropic"
                    ? available.anthropic.list.map((m) => <option key={m.id} value={m.id}>{m.display_name} ({m.id})</option>)
                    : available.workers_ai.list.map((m) => (
                      <option key={m.id} value={m.id}>{m.id}{m.functionCalling ? " · function calling" : ""}</option>
                    ))}
                </select>
              ) : (
                <>
                  <input type="hidden" name="id" value={model.id} />
                  <span className="mono" style={{ padding: "0.65rem 0" }}>{model.id}</span>
                </>
              )}
              {anthropicPick && (
                <small style={{ color: "var(--text-muted)" }}>
                  Effort levels: {anthropicPick.efforts.join(", ") || "none"}
                </small>
              )}
              {workersAiPick && (
                <small style={{ color: workersAiPick.functionCalling ? "var(--text-muted)" : "var(--danger)" }}>
                  {workersAiPick.functionCalling
                    ? workersAiPick.description
                    : "No function calling, so it can't search: use it only for tasks that read pages."}
                </small>
              )}
            </div>
            <div className="form-field">
              <label htmlFor="ai-model-label">Label</label>
              <input id="ai-model-label" name="label" className="input" required maxLength={60}
                value={label} onChange={(e) => setLabel(e.target.value)} />
            </div>
            {([
              ["input_price", "Input $/MTok"], ["output_price", "Output $/MTok"],
              ["cache_write_price", "Cache write $/MTok (5 min)"], ["cache_read_price", isWorkersAi ? "Cached input $/MTok" : "Cache read $/MTok"],
            ] as const).filter(([name]) => !(isWorkersAi && name === "cache_write_price")).map(([name, title]) => (
              <div className="form-field" key={`${provider}-${name}`}>
                <label htmlFor={`ai-model-${name}`}>{title}</label>
                <input id={`ai-model-${name}`} name={name} className="input mono" type="number" min="0" step="any" required
                  defaultValue={model?.[name] ?? (isWorkersAi && name === "cache_read_price" ? 0 : undefined)} />
              </div>
            ))}
            <div className="form-field">
              <label htmlFor="ai-model-web-search">{isWorkersAi ? "Web search provider" : "Web search tool"}</label>
              <select id="ai-model-web-search" name="web_search_tool" value={webSearchTool} onChange={(e) => setWebSearchTool(e.target.value)}>
                {webSearchOptions(provider).map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
              <small style={{ color: "var(--text-muted)" }}>{SEARCH_HELP[provider]}</small>
            </div>
            <div className="form-field" style={{ justifyContent: "center" }}>
              <label style={{ display: "flex", gap: "0.5rem", alignItems: "center" }}>
                <input type="checkbox" name="active" defaultChecked={model ? Boolean(model.active) : true} /> Active
              </label>
            </div>
          </div>
          <div className="form-actions">
            <button type="submit" className="btn" disabled={busy}>{busy ? "Saving…" : isNew ? "Add model" : "Save model"}</button>
            <button type="button" className="btn btn--outline" onClick={onCancel}>Cancel</button>
          </div>
        </>
      )}
    </Form>
  );
}

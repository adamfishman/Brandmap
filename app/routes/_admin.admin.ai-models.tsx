import { useEffect, useState } from "react";

import { Form, Link, useActionData, useLoaderData, useNavigation } from "react-router";
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "react-router";
import { adminEmail, requireAdmin } from "~/lib/auth.server";
import {
  getAiModels, getAiSettingChanges, getTaskSettings, insertAiModel, parseModelForm, saveTaskSetting, updateAiModel,
} from "~/lib/ai.server";
import { AI_TASKS, DEFAULT_EFFORT, DEFAULT_MODEL, EFFORTS, isAiTask, isEffort, type AiModel } from "../../worker/ai-models";

export const meta: MetaFunction = () => [{ title: "AI Models — Admin" }];

export async function loader({ context, request }: LoaderFunctionArgs) {
  await requireAdmin(request, context);
  const models = await getAiModels(context);
  const [tasks, changes] = await Promise.all([getTaskSettings(context, models), getAiSettingChanges(context)]);
  return { models, tasks, changes };
}

export async function action({ request, context }: ActionFunctionArgs) {
  await requireAdmin(request, context);
  const form = await request.formData();
  const by = adminEmail(request);

  switch (form.get("_action")) {
    case "save_task": {
      const task = form.get("task");
      const modelId = form.get("model");
      const effort = form.get("effort");
      if (!isAiTask(task)) return { error: "Unknown AI task." };
      if (!isEffort(effort)) return { error: "Unknown effort level." };
      const models = await getAiModels(context);
      const model = models.find((m) => m.id === modelId && m.active);
      if (!model) return { error: "Pick an active model." };

      const current = (await getTaskSettings(context, models)).find((t) => t.task === task)!;
      if (current.configured && current.configured.model === model.id && current.configured.effort === effort) {
        return { notice: `${AI_TASKS[task].label} already uses ${model.label} at ${effort} effort.` };
      }
      const label = (id: string) => models.find((m) => m.id === id)?.label ?? id;
      const from = current.configured
        ? `${label(current.configured.model)} (${current.configured.effort})`
        : `default ${label(DEFAULT_MODEL)} (${DEFAULT_EFFORT})`;
      await saveTaskSetting(context, task, model.id, effort, by,
        `${AI_TASKS[task].label}: ${from} → ${model.label} (${effort})`);
      return { notice: `${AI_TASKS[task].label} now uses ${model.label} at ${effort} effort.` };
    }
    case "add_model":
    case "update_model": {
      const parsed = parseModelForm(form);
      if ("error" in parsed) return { error: parsed.error };
      const m = parsed.model;
      if (form.get("_action") === "add_model") {
        if (!(await insertAiModel(context, m, by))) return { error: `${m.id} is already in the list; edit it instead.` };
        return { notice: `Added ${m.label}.`, saved: m.id };
      }
      if (m.id === DEFAULT_MODEL && !m.active) return { error: `${m.label} is the default model and can't be deactivated.` };
      if (!(await updateAiModel(context, m, by))) return { error: `No model ${m.id}.` };
      return { notice: `Saved ${m.label}.`, saved: m.id };
    }
    default:
      throw new Response("Bad Request", { status: 400 });
  }
}

const money = (n: number) => `$${n}`;

export default function AdminAiModelsPage() {
  const { models, tasks, changes } = useLoaderData<typeof loader>();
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
        Choose the Claude model and effort each AI task uses. Changes apply to the next call, with no deploy.
        Check a few results before moving a task to a model it hasn't used.{" "}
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
                  <Form method="post" className="admin-inline-form">
                    <input type="hidden" name="_action" value="save_task" />
                    <input type="hidden" name="task" value={t.task} />
                    <select name="model" defaultValue={t.model} aria-label={`Model for ${t.label}`} key={`m-${t.model}`}>
                      {activeModels.map((m) => (
                        <option key={m.id} value={m.id}>{m.label}{m.id === DEFAULT_MODEL ? " (default)" : ""}</option>
                      ))}
                    </select>
                    <select name="effort" defaultValue={t.effort} aria-label={`Effort for ${t.label}`} key={`e-${t.effort}`}>
                      {EFFORTS.map((e) => <option key={e} value={e}>{e}{e === DEFAULT_EFFORT ? " (default)" : ""}</option>)}
                    </select>
                    <button type="submit" className="btn btn--outline btn--small">Save</button>
                  </Form>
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
      <p style={{ color: "var(--text-muted)", fontSize: "0.85rem", marginBottom: "1rem" }}>
        When Anthropic releases a model, add it here with its API ID and prices from{" "}
        <a href="https://www.anthropic.com/pricing#api" target="_blank" rel="noopener noreferrer">anthropic.com/pricing</a>.
        Prices are USD per million tokens and only drive the cost estimates. Deactivating a model hides it from
        the task picker; tasks set to it fall back to the default.
      </p>

      {editing !== null && (
        <ModelForm
          key={editing === "new" ? "new" : editing.id}
          model={editing === "new" ? null : editing}
          busy={navigation.state !== "idle"}
          onCancel={() => setEditing(null)}
        />
      )}

      <div className="admin-table-wrap" style={{ marginBottom: "3rem" }}>
        <table className="admin-table">
          <thead>
            <tr>
              <th>Model</th><th>Input</th><th>Output</th><th>Cache write</th><th>Cache read</th><th>Web search tool</th><th>Status</th><th></th>
            </tr>
          </thead>
          <tbody>
            {models.map((m) => (
              <tr key={m.id}>
                <td>
                  <div>{m.label}</div>
                  <div className="mono" style={{ fontSize: "0.7rem", color: "var(--text-muted)" }}>{m.id}</div>
                </td>
                <td className="mono">{money(m.input_price)}</td>
                <td className="mono">{money(m.output_price)}</td>
                <td className="mono">{money(m.cache_write_price)}</td>
                <td className="mono">{money(m.cache_read_price)}</td>
                <td className="mono" style={{ fontSize: "0.75rem" }}>{m.web_search_tool}</td>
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

function ModelForm({ model, busy, onCancel }: { model: AiModel | null; busy: boolean; onCancel: () => void }) {
  const isNew = model === null;
  return (
    <Form method="post" className="admin-panel" style={{ marginBottom: "1.5rem" }}>
      <input type="hidden" name="_action" value={isNew ? "add_model" : "update_model"} />
      <h3 style={{ marginBottom: "1rem" }}>{isNew ? "Add a model" : `Edit ${model.label}`}</h3>
      <div className="form-grid">
        <div className="form-field">
          <label htmlFor="ai-model-id">API model ID</label>
          <input id="ai-model-id" name="id" className="input mono" required defaultValue={model?.id}
            readOnly={!isNew} placeholder="claude-sonnet-5-5" autoComplete="off" spellCheck={false} />
        </div>
        <div className="form-field">
          <label htmlFor="ai-model-label">Label</label>
          <input id="ai-model-label" name="label" className="input" required maxLength={60} defaultValue={model?.label} placeholder="Claude Sonnet 5.5" />
        </div>
        {([
          ["input_price", "Input $/MTok"], ["output_price", "Output $/MTok"],
          ["cache_write_price", "Cache write $/MTok (5 min)"], ["cache_read_price", "Cache read $/MTok"],
        ] as const).map(([name, title]) => (
          <div className="form-field" key={name}>
            <label htmlFor={`ai-model-${name}`}>{title}</label>
            <input id={`ai-model-${name}`} name={name} className="input mono" type="number" min="0" step="any" required
              defaultValue={model?.[name]} />
          </div>
        ))}
        <div className="form-field">
          <label htmlFor="ai-model-web-search">Web search tool</label>
          <input id="ai-model-web-search" name="web_search_tool" className="input mono" required list="web-search-tools"
            defaultValue={model?.web_search_tool ?? "web_search_20260209"} spellCheck={false} />
          <datalist id="web-search-tools">
            <option value="web_search_20260209" />
            <option value="web_search_20250305" />
          </datalist>
          <small style={{ color: "var(--text-muted)" }}>
            The newest version the model supports; Haiku models take web_search_20250305.
          </small>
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
    </Form>
  );
}

import { Form, Link, useLoaderData } from "react-router";
import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import { requireAdmin } from "~/lib/auth.server";
import { getAiModels, getUsageReport, usageRange, USAGE_PRESETS, type UsageRow } from "~/lib/ai.server";
import { AI_TASKS, isAiTask } from "../../worker/ai-models";

export const meta: MetaFunction = () => [{ title: "AI Usage — Admin" }];

export async function loader({ context, request, url }: LoaderFunctionArgs) {
  await requireAdmin(request, context);
  const range = usageRange(url.searchParams);
  const [report, models] = await Promise.all([getUsageReport(context, range), getAiModels(context)]);
  return {
    range, report, presets: Object.keys(USAGE_PRESETS),
    modelLabels: Object.fromEntries(models.map((m) => [m.id, m.label])) as Record<string, string>,
  };
}

const taskLabel = (task: string) => (isAiTask(task) ? AI_TASKS[task].label : task);

function tokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(n);
}

function usd(n: number | null): string {
  if (n === null) return "—";
  return `$${n.toFixed(n < 1 ? 4 : 2)}`;
}

function neurons(n: number): string {
  return Math.round(n).toLocaleString();
}

function percent(n: number | null): string {
  return n === null ? "—" : `${(n * 100).toFixed(1)}%`;
}

export default function AdminAiUsagePage() {
  const { range, report, presets, modelLabels } = useLoaderData<typeof loader>();
  const { totals, workersAiToday } = report;
  const modelLabel = (id: string) => modelLabels[id] ?? id;

  return (
    <div>
      <h1 style={{ marginBottom: "0.5rem" }}>AI Usage</h1>
      <p style={{ color: "var(--text-muted)", fontSize: "0.85rem", marginBottom: "1.5rem" }}>
        Tokens, web searches and estimated cost of every AI call, by task and model, including calls that
        failed (with the provider's error). Costs use the prices on
        the AI Models page when each call was made, plus each search's price ($10 per 1,000 for Claude; the Web
        Search API provider's price for Workers AI); they're estimates, not an invoice. Workers AI calls also
        show neurons, the unit of its free daily allowance. Times are UTC.{" "}
        <Link to="/admin/ai-models" className="admin-link">Change models →</Link>
      </p>

      <div style={{ display: "flex", flexWrap: "wrap", gap: "1rem 2rem", alignItems: "flex-end", marginBottom: "2rem" }}>
        <nav aria-label="Date range" style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem" }}>
          {presets.map((preset) => (
            <Link
              key={preset}
              to={`?range=${preset}`}
              className={`btn btn--small ${range.preset === preset ? "" : "btn--outline"}`}
              aria-current={range.preset === preset ? "page" : undefined}
            >
              Last {preset.replace("d", "")} days
            </Link>
          ))}
        </nav>
        <Form method="get" className="admin-inline-form">
          <label>From <input type="date" name="from" defaultValue={range.from} key={`f-${range.from}`} /></label>
          <label>To <input type="date" name="to" defaultValue={range.to} key={`t-${range.to}`} /></label>
          <button type="submit" className="btn btn--outline btn--small">Apply</button>
        </Form>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: "1rem", marginBottom: "2.5rem" }}>
        {[
          ["Calls", totals.calls.toLocaleString()],
          ["Failed calls", totals.failedCalls.toLocaleString()],
          ["Input / output tokens", `${tokens(totals.inputTokens)} / ${tokens(totals.outputTokens)}`],
          ["Web searches", totals.webSearches.toLocaleString()],
          ["Cache hit rate", percent(totals.cacheHitRate)],
          ["Estimated cost", usd(totals.costUsd)],
          ["Workers AI neurons", neurons(totals.neurons)],
        ].map(([label, value]) => (
          <div className="admin-stat" key={label}>
            <div className="admin-stat__value" style={{ fontSize: "1.75rem" }}>{value}</div>
            <div className="admin-stat__label" style={{ marginBottom: 0 }}>{label}</div>
          </div>
        ))}
      </div>

      <p style={{ color: "var(--text-muted)", fontSize: "0.85rem", marginTop: "-1.5rem", marginBottom: "2rem" }}>
        Workers AI today: {neurons(workersAiToday.neurons)} of {workersAiToday.limit.toLocaleString()} neurons
        (calls stop at the limit until 00:00 UTC; 10,000 a day are free).
      </p>

      {totals.unpricedCalls > 0 && (
        <p style={{ color: "var(--danger)", fontSize: "0.85rem", marginBottom: "1.5rem" }}>
          {totals.unpricedCalls} calls had no price and are left out of the cost.
        </p>
      )}

      {totals.calls === 0 ? (
        <p style={{ color: "var(--text-muted)" }}>No AI calls from {range.from} to {range.to}.</p>
      ) : (
        <>
          <h2 style={{ marginBottom: "0.75rem" }}>By task and model</h2>
          <UsageTable rows={report.byTaskModel} modelLabel={modelLabel} />

          <h2 style={{ marginBottom: "0.75rem" }}>By {range.interval}</h2>
          <UsageTable rows={report.byPeriod} modelLabel={modelLabel} period />

          <h2 style={{ marginBottom: "0.75rem" }}>Latest calls</h2>
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Time</th><th>Task</th><th>Model</th><th>For</th>
                  <th>Input</th><th>Output</th><th>Cache read</th><th>Searches</th><th>Cost</th><th>Neurons</th><th>Result</th>
                </tr>
              </thead>
              <tbody>
                {report.recent.map((e) => (
                  <tr key={e.id}>
                    <td className="mono" style={{ fontSize: "0.75rem", whiteSpace: "nowrap" }}>{e.created_at.slice(0, 16)}</td>
                    <td style={{ fontSize: "0.8rem" }}>{taskLabel(e.task)}</td>
                    <td style={{ fontSize: "0.8rem" }}>
                      {modelLabel(e.model)}
                      {e.effort && <span style={{ color: "var(--text-muted)" }}> · {e.effort}</span>}
                    </td>
                    <td style={{ fontSize: "0.8rem" }}>
                      {e.brand_id && e.brand_name ? <Link to={`/admin/brands/${e.brand_id}`} className="admin-link">{e.brand_name}</Link>
                        : e.store_id && e.store_name ? <Link to={`/admin/stores/${e.store_id}`} className="admin-link">{e.store_name}</Link>
                        : "—"}
                    </td>
                    <td className="mono">{tokens(e.input_tokens + e.cache_creation_input_tokens + e.cache_read_input_tokens)}</td>
                    <td className="mono">{tokens(e.output_tokens)}</td>
                    <td className="mono">{tokens(e.cache_read_input_tokens)}</td>
                    <td className="mono">{e.web_search_requests}</td>
                    <td className="mono">{usd(e.cost_usd)}</td>
                    <td className="mono">{e.neurons === null ? "—" : neurons(e.neurons)}</td>
                    <td style={{ fontSize: "0.75rem", maxWidth: 320 }}>
                      {e.error
                        ? <span style={{ color: "var(--danger)" }}>{e.error}</span>
                        : <span style={{ color: "var(--text-muted)" }}>OK</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

function UsageTable({ rows, modelLabel, period = false }: {
  rows: UsageRow[]; modelLabel: (id: string) => string; period?: boolean;
}) {
  return (
    <div className="admin-table-wrap" style={{ marginBottom: "2.5rem" }}>
      <table className="admin-table">
        <thead>
          <tr>
            {period && <th>Period</th>}
            <th>Task</th><th>Model</th><th>Calls</th><th>Failed</th><th>Input</th><th>Output</th>
            <th>Cache hit</th><th>Searches</th><th>Est. cost</th><th>Neurons</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const billedInput = r.input_tokens + r.cache_creation_input_tokens + r.cache_read_input_tokens;
            return (
              <tr key={`${r.period ?? ""}|${r.task}|${r.model}`}>
                {period && <td className="mono" style={{ whiteSpace: "nowrap" }}>{r.period}</td>}
                <td>{taskLabel(r.task)}</td>
                <td>{modelLabel(r.model)}</td>
                <td className="mono">{r.calls.toLocaleString()}</td>
                <td className="mono" style={r.failed_calls ? { color: "var(--danger)" } : undefined}>{r.failed_calls.toLocaleString()}</td>
                <td className="mono">{tokens(billedInput)}</td>
                <td className="mono">{tokens(r.output_tokens)}</td>
                <td className="mono">{percent(billedInput ? r.cache_read_input_tokens / billedInput : null)}</td>
                <td className="mono">{r.web_search_requests.toLocaleString()}</td>
                <td className="mono">{usd(r.cost_usd)}</td>
                <td className="mono">{r.neurons ? neurons(r.neurons) : "—"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

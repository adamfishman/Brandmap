import { useLoaderData } from "react-router";
import { requireAdmin } from "~/lib/auth.server";
import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import { getRecentScrapeLogs } from "~/lib/db.server";

export const meta: MetaFunction = () => [{ title: "Scrape Logs — Admin" }];

export async function loader({ context, request }: LoaderFunctionArgs) {
  await requireAdmin(request, context);
  const logs = await getRecentScrapeLogs(context, 50);
  return { logs: logs.results };
}

const BADGE: Record<string, string> = { success: "active", running: "running", queued: "queued" };

// ran_at and finished_at are UTC 'YYYY-MM-DD HH:MM:SS'
const utc = (s: string) => new Date(`${s.replace(" ", "T")}Z`);

function duration(from: string, to: string): string {
  const seconds = Math.max(0, Math.round((utc(to).getTime() - utc(from).getTime()) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

const logName = (log: any) => log.brand_name ?? log.store_name ?? "—";

export default function AdminLogsPage() {
  const { logs } = useLoaderData<typeof loader>();
  const running = (logs as any[]).filter((log) => log.status === "running");
  const queued = (logs as any[]).filter((log) => log.status === "queued");

  return (
    <div>
      <h1 style={{ marginBottom: "1.5rem" }}>Scrape Logs</h1>

      <p role="status" style={{ marginBottom: "1.5rem", color: running.length ? undefined : "var(--text-muted)" }}>
        {running.length
          ? <>Running now: {running.map((log) => `${logName(log)} (since ${utc(log.ran_at).toLocaleTimeString()})`).join(", ")}. Reload to update.</>
          : "Nothing running now."}
        {queued.length > 0 && <> {queued.length} more queued; they run one at a time.</>}
      </p>

      {logs.length === 0 ? (
        <p style={{ color: "var(--text-muted)" }}>No scrape logs yet. Logs appear after the weekly cron runs.</p>
      ) : (
        <div className="admin-table-wrap">
          <table className="admin-table">
            <thead>
              <tr>
                <th>Brand / Store</th>
                <th>Status</th>
                <th>Found</th>
                <th>Added</th>
                <th>Updated</th>
                <th>Message</th>
                <th>Started / queued</th>
                <th>Took</th>
              </tr>
            </thead>
            <tbody>
              {(logs as any[]).map((log) => (
                <tr key={log.id}>
                  <td>
                    {log.brand_name
                      ?? (log.store_name && <>{log.store_name} <small style={{ color: "var(--text-muted)" }}>(store site)</small></>)
                      ?? <em style={{ color: "var(--text-muted)" }}>—</em>}
                  </td>
                  <td>
                    <span className={`status-badge status-badge--${BADGE[log.status] ?? "inactive"}`}>
                      {log.status === "timeout" ? "timed out" : log.status}
                    </span>
                  </td>
                  <td className="mono">{log.stores_found}</td>
                  <td className="mono">{log.stores_added}</td>
                  <td className="mono">{log.stores_updated}</td>
                  <td style={{ fontSize: "0.8rem", maxWidth: 240, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {log.message || "—"}
                  </td>
                  <td className="mono" style={{ fontSize: "0.75rem", whiteSpace: "nowrap" }}>
                    {utc(log.ran_at).toLocaleString()}
                  </td>
                  <td className="mono" style={{ fontSize: "0.75rem", whiteSpace: "nowrap" }}>
                    {log.finished_at ? duration(log.ran_at, log.finished_at) : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

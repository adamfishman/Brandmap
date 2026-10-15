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

export default function AdminLogsPage() {
  const { logs } = useLoaderData<typeof loader>();

  return (
    <div>
      <h1 style={{ marginBottom: "1.5rem" }}>Scrape Logs</h1>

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
                <th>Ran At</th>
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
                    <span className={`status-badge status-badge--${log.status === "success" ? "active" : "inactive"}`}>
                      {log.status}
                    </span>
                  </td>
                  <td className="mono">{log.stores_found}</td>
                  <td className="mono">{log.stores_added}</td>
                  <td className="mono">{log.stores_updated}</td>
                  <td style={{ fontSize: "0.8rem", maxWidth: 240, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {log.message || "—"}
                  </td>
                  <td className="mono" style={{ fontSize: "0.75rem", whiteSpace: "nowrap" }}>
                    {new Date(log.ran_at).toLocaleString()}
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

import { json } from "@remix-run/cloudflare";
import { Form, Link, useActionData, useLoaderData, useNavigation } from "@remix-run/react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/cloudflare";
import { runAllScrapers } from "../../worker/scraper";

export async function action({ context }: ActionFunctionArgs) {
  const env = (context.cloudflare as any).env;
  const ctx = (context.cloudflare as any).ctx as ExecutionContext;
  ctx.waitUntil(runAllScrapers(env));
  return json({ started: true });
}

export async function loader({ context }: LoaderFunctionArgs) {
  const db = (context.cloudflare as any).env.DB as D1Database;

  const [brandsRow, storesRow, logsRow] = await Promise.all([
    db.prepare(`SELECT COUNT(*) as count FROM brands WHERE active = 1`).first<{ count: number }>(),
    db.prepare(`SELECT COUNT(*) as count FROM stores WHERE active = 1`).first<{ count: number }>(),
    db.prepare(`SELECT ran_at, status FROM scrape_logs ORDER BY ran_at DESC LIMIT 1`).first<{ ran_at: string; status: string }>(),
  ]);

  return json({
    brandCount: brandsRow?.count ?? 0,
    storeCount: storesRow?.count ?? 0,
    lastScrape: logsRow ?? null,
  });
}

export default function AdminDashboard() {
  const { brandCount, storeCount, lastScrape } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const isScraping = navigation.state === "submitting";

  return (
    <div>
      <h1 style={{ marginBottom: "2rem" }}>Dashboard</h1>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "1.5rem", marginBottom: "3rem" }}>
        <div className="admin-stat">
          <div className="admin-stat__value">{brandCount}</div>
          <div className="admin-stat__label">Active Brands</div>
          <Link to="/admin/brands" className="admin-stat__link">Manage →</Link>
        </div>
        <div className="admin-stat">
          <div className="admin-stat__value">{storeCount}</div>
          <div className="admin-stat__label">Active Stores</div>
          <Link to="/admin/stores" className="admin-stat__link">Manage →</Link>
        </div>
        <div className="admin-stat">
          <div className="admin-stat__value" style={{ fontSize: "1rem" }}>
            {lastScrape
              ? new Date(lastScrape.ran_at).toLocaleDateString()
              : "Never"}
          </div>
          <div className="admin-stat__label">Last Scrape</div>
          <Link to="/admin/logs" className="admin-stat__link">View logs →</Link>
        </div>
      </div>

      <div style={{ display: "flex", gap: "1rem", flexWrap: "wrap", alignItems: "center" }}>
        <Link to="/admin/brands/new" className="btn">+ New Brand</Link>
        <Link to="/admin/stores/new" className="btn btn--outline">+ New Store</Link>
        <Form method="post">
          <button type="submit" className="btn btn--outline" disabled={isScraping}>
            {isScraping ? "Starting…" : "Run Scrape Now"}
          </button>
        </Form>
      </div>

      {actionData?.started && (
        <p style={{ marginTop: "1rem", fontFamily: "var(--font-mono)", fontSize: "0.8rem", color: "var(--sage)" }}>
          Scrape started in the background.{" "}
          <Link to="/admin/logs" style={{ color: "var(--indigo)" }}>Check logs →</Link>
        </p>
      )}
    </div>
  );
}

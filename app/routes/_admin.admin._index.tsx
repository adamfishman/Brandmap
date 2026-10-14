import { useState } from "react";
import { json } from "@remix-run/cloudflare";
import { requireAdmin } from "~/lib/auth.server";
import { Link, useLoaderData } from "@remix-run/react";
import type { LoaderFunctionArgs } from "@remix-run/cloudflare";
import { getScrapableBrands } from "../../worker/scraper";

// Matches the gap runAllScrapers leaves between brands
const BRAND_GAP_MS = 5000;

type ScrapeRow = { id: number; name: string; state: "pending" | "running" | "done" | "failed"; detail?: string };

export async function loader({ context, request }: LoaderFunctionArgs) {
  await requireAdmin(request, context);
  const db = (context.cloudflare as any).env.DB as D1Database;

  const [brandsRow, storesRow, logsRow, scrapable] = await Promise.all([
    db.prepare(`SELECT COUNT(*) as count FROM brands WHERE active = 1`).first<{ count: number }>(),
    db.prepare(`SELECT COUNT(*) as count FROM stores WHERE active = 1`).first<{ count: number }>(),
    db.prepare(`SELECT ran_at, status FROM scrape_logs ORDER BY ran_at DESC LIMIT 1`).first<{ ran_at: string; status: string }>(),
    getScrapableBrands({ DB: db }),
  ]);

  return json({
    brandCount: brandsRow?.count ?? 0,
    storeCount: storesRow?.count ?? 0,
    lastScrape: logsRow ?? null,
    scrapableBrands: scrapable.map((b) => ({ id: b.id, name: b.name })),
  });
}

export default function AdminDashboard() {
  const { brandCount, storeCount, lastScrape, scrapableBrands } = useLoaderData<typeof loader>();
  const [rows, setRows] = useState<ScrapeRow[]>([]);
  const [isScraping, setIsScraping] = useState(false);

  const update = (id: number, patch: Partial<ScrapeRow>) =>
    setRows((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));

  async function runAll() {
    setIsScraping(true);
    setRows(scrapableBrands.map((b) => ({ ...b, state: "pending" })));

    for (const [i, brand] of scrapableBrands.entries()) {
      if (i > 0) await new Promise((r) => setTimeout(r, BRAND_GAP_MS));
      update(brand.id, { state: "running" });
      try {
        const res = await fetch(`/admin/scrape/${brand.id}`, { method: "POST" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const result = await res.json() as { status?: string; stores_found?: number; stores_added?: number; message?: string };
        update(brand.id, result.status === "success"
          ? { state: "done", detail: `${result.stores_found} found, ${result.stores_added} new` }
          : { state: "failed", detail: result.message ?? result.status });
      } catch (err) {
        // A 401 or a redirect to the Access login means the session expired; later brands would fail too
        update(brand.id, { state: "failed", detail: err instanceof Error ? err.message : String(err) });
        setRows((prev) => prev.map((r) => (r.state === "pending" ? { ...r, state: "failed", detail: "Skipped" } : r)));
        break;
      }
    }
    setIsScraping(false);
  }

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
        <button type="button" className="btn btn--outline" disabled={isScraping || scrapableBrands.length === 0} onClick={runAll}>
          {isScraping ? "Scraping…" : "Run Scrape Now"}
        </button>
      </div>

      {rows.length > 0 && (
        <ul style={{ marginTop: "1rem", listStyle: "none", padding: 0, fontFamily: "var(--font-mono)", fontSize: "0.8rem" }}>
          {rows.map((r) => (
            <li key={r.id} style={{ color: r.state === "failed" ? "var(--rust)" : r.state === "done" ? "var(--sage)" : undefined }}>
              {r.name}: {r.state === "running" ? "scraping…" : r.state}{r.detail ? ` — ${r.detail}` : ""}
            </li>
          ))}
          {!isScraping && (
            <li style={{ marginTop: "0.5rem" }}>
              <Link to="/admin/logs" style={{ color: "var(--indigo)" }}>Check logs →</Link>
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

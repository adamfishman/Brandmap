import { useRef, useState } from "react";

import { Link, useLoaderData } from "react-router";
import { requireAdmin } from "~/lib/auth.server";
import type { LoaderFunctionArgs } from "react-router";
import { getScrapableBrands } from "../../worker/scraper";
import { countPending, type BatchResult, type MaintenanceTask } from "../../worker/maintenance";
import { scrapeLogStatusSql } from "../../worker/scrape-log";
import { getEnv } from "~/load-context";

// Matches the gap runAllScrapers leaves between brands
const BRAND_GAP_MS = 5000;

type ScrapeRow = { id: number; name: string; state: "pending" | "running" | "done" | "failed"; detail?: string };

export async function loader({ context, request }: LoaderFunctionArgs) {
  await requireAdmin(request, context);
  const db = getEnv(context).DB;

  const env = { DB: db };
  const [brandsRow, storesRow, logsRow, runningRow, scrapable, mapped, review, geocode, websites, storeBrands, enrich] = await Promise.all([
    db.prepare(`SELECT COUNT(*) as count FROM brands WHERE active = 1`).first<{ count: number }>(),
    db.prepare(`SELECT COUNT(*) as count FROM stores WHERE active = 1`).first<{ count: number }>(),
    db.prepare(`SELECT ran_at, ${scrapeLogStatusSql("l")} AS status FROM scrape_logs l ORDER BY ran_at DESC, id DESC LIMIT 1`)
      .first<{ ran_at: string; status: string }>(),
    db.prepare(`SELECT COUNT(*) AS n FROM scrape_logs l WHERE ${scrapeLogStatusSql("l")} = 'running'`).first<{ n: number }>(),
    getScrapableBrands(env),
    db.prepare(`SELECT COUNT(*) as count FROM stores WHERE active = 1 AND lat IS NOT NULL AND lng IS NOT NULL`).first<{ count: number }>(),
    db.prepare(
      `SELECT COUNT(*) AS websites FROM stores WHERE active = 1 AND suggested_website_url IS NOT NULL`
    ).first<{ websites: number }>(),
    countPending(env, "geocode"),
    countPending(env, "websites"),
    countPending(env, "store_brands"),
    countPending(env, "enrich_brands"),
  ]);

  return {
    brandCount: brandsRow?.count ?? 0,
    storeCount: storesRow?.count ?? 0,
    mappedCount: mapped?.count ?? 0,
    reviewCount: review?.websites ?? 0,
    lastScrape: logsRow ?? null,
    runningScrapes: runningRow?.n ?? 0,
    scrapableBrands: scrapable.map((b) => ({ id: b.id, name: b.name })),
    pending: { geocode, websites, store_brands: storeBrands, enrich_brands: enrich } as Record<MaintenanceTask, number>,
  };
}

const MAINTENANCE: { task: MaintenanceTask; label: string; help: string }[] = [
  { task: "geocode", label: "Geocode stores", help: "stores without map coordinates (OpenStreetMap, ~1/sec)" },
  { task: "websites", label: "Find websites", help: "stores without a website (web search; results go to Review)" },
  { task: "store_brands", label: "Scrape store sites", help: "store websites not scraped for brands in 30 days" },
  { task: "enrich_brands", label: "Enrich brands", help: "brands to fill in by web search (new ones publish or get rejected for fit)" },
];

export default function AdminDashboard() {
  const { brandCount, storeCount, mappedCount, reviewCount, lastScrape, runningScrapes, scrapableBrands, pending } = useLoaderData<typeof loader>();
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
          <div className="admin-stat__value">{mappedCount}</div>
          <div className="admin-stat__label">On the Map</div>
          <Link to="/map" className="admin-stat__link">View map →</Link>
        </div>
        <div className="admin-stat">
          <div className="admin-stat__value">{reviewCount}</div>
          <div className="admin-stat__label">Awaiting Review</div>
          <Link to="/admin/review" className="admin-stat__link">Review →</Link>
        </div>
        <div className="admin-stat">
          <div className="admin-stat__value" style={{ fontSize: "1rem" }}>
            {runningScrapes > 0
              ? `${runningScrapes} running now`
              : lastScrape
                ? new Date(`${lastScrape.ran_at.replace(" ", "T")}Z`).toLocaleDateString()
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
            <li key={r.id} style={{ color: r.state === "failed" ? "var(--danger)" : r.state === "done" ? "var(--success)" : undefined }}>
              {r.name}: {r.state === "running" ? "scraping…" : r.state}{r.detail ? ` — ${r.detail}` : ""}
            </li>
          ))}
          {!isScraping && (
            <li style={{ marginTop: "0.5rem" }}>
              <Link to="/admin/logs" style={{ color: "var(--link)" }}>Check logs →</Link>
            </li>
          )}
        </ul>
      )}

      <h2 style={{ marginTop: "3rem", marginBottom: "0.5rem" }}>Store data</h2>
      <p style={{ color: "var(--text-muted)", fontSize: "0.85rem", marginBottom: "1rem" }}>
        These also run daily at 4am UTC. Running one here keeps going in small batches until the backlog is empty or you leave the page.
      </p>
      {MAINTENANCE.map((m) => <MaintenanceRunner key={m.task} {...m} initialPending={pending[m.task]} />)}
    </div>
  );
}

function MaintenanceRunner({ task, label, help, initialPending }: {
  task: MaintenanceTask; label: string; help: string; initialPending: number;
}) {
  const [remaining, setRemaining] = useState(initialPending);
  const [running, setRunning] = useState(false);
  const [log, setLog] = useState<BatchResult["items"]>([]);
  const [error, setError] = useState<string | null>(null);
  const stop = useRef(false);

  async function run() {
    setRunning(true);
    setError(null);
    stop.current = false;
    try {
      while (!stop.current) {
        const res = await fetch(`/admin/maintenance/${task}`, { method: "POST" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const batch = await res.json() as BatchResult;
        setRemaining(batch.remaining);
        setLog((prev) => [...batch.items, ...prev].slice(0, 50));
        if (batch.processed === 0 || batch.remaining === 0) break;
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    setRunning(false);
  }

  return (
    <div style={{ marginBottom: "1.5rem" }}>
      <div style={{ display: "flex", gap: "1rem", alignItems: "center", flexWrap: "wrap" }}>
        <button type="button" className="btn btn--outline" disabled={!running && remaining === 0}
          onClick={running ? () => { stop.current = true; } : run}>
          {running ? "Stop" : label}
        </button>
        <span style={{ fontSize: "0.85rem" }}>
          <strong className="mono">{remaining}</strong> {help}
        </span>
      </div>
      {error && <p style={{ color: "var(--danger)", fontSize: "0.8rem", marginTop: "0.5rem" }}>{error}</p>}
      {log.length > 0 && (
        <ul style={{ marginTop: "0.5rem", listStyle: "none", padding: 0, fontFamily: "var(--font-mono)", fontSize: "0.75rem", maxHeight: 200, overflowY: "auto" }}>
          {log.map((item, i) => (
            <li key={`${item.id}-${i}`} style={{ color: item.ok ? "var(--success)" : "var(--danger)" }}>
              <Link to={`/admin/${item.kind}/${item.id}`}>{item.name}</Link>: {item.detail}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

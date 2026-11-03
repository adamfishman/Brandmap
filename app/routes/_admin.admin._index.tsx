import { useRef, useState } from "react";

import { Link, useFetcher, useLoaderData } from "react-router";
import { requireAdmin } from "~/lib/auth.server";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { getScrapableBrands } from "../../worker/scraper";
import { queueBrandScrapes } from "../../worker/scrape-queue";
import { MAINTENANCE_TASKS, pendingCountColumns, type BatchResult, type MaintenanceTask } from "../../worker/maintenance";
import { scrapeLogStatusSql } from "../../worker/scrape-log";
import { getEnv } from "~/load-context";

export async function loader({ context, request }: LoaderFunctionArgs) {
  await requireAdmin(request, context);
  const db = getEnv(context).DB;

  const env = { DB: db };
  // Every stores count in one scan and every brands count in another, rather than one each
  type Pending = { [K in MaintenanceTask as `pending_${K}`]?: number };
  const [storesRow, brandsRow, logsRow, runningRow, scrapable] = await Promise.all([
    db.prepare(`
      SELECT COALESCE(SUM(active = 1), 0) AS stores,
        COALESCE(SUM(active = 1 AND lat IS NOT NULL AND lng IS NOT NULL), 0) AS mapped,
        COALESCE(SUM(active = 1 AND suggested_website_url IS NOT NULL), 0) AS review,
        COALESCE(SUM(active = 1 AND created_at >= datetime('now', '-7 days')), 0) AS new_week,
        ${pendingCountColumns("stores")}
      FROM stores
    `).first<{ stores: number; mapped: number; review: number; new_week: number } & Pending>(),
    db.prepare(`
      SELECT COALESCE(SUM(active = 1), 0) AS brands,
        COALESCE(SUM((active = 1 OR review_status = 'pending') AND created_at >= datetime('now', '-7 days')), 0) AS new_week,
        ${pendingCountColumns("brands")}
      FROM brands
    `).first<{ brands: number; new_week: number } & Pending>(),
    db.prepare(`SELECT ran_at, ${scrapeLogStatusSql("l")} AS status FROM scrape_logs l ORDER BY ran_at DESC, id DESC LIMIT 1`)
      .first<{ ran_at: string; status: string }>(),
    db.prepare(`
      SELECT SUM(${scrapeLogStatusSql("l")} = 'running') AS running, SUM(${scrapeLogStatusSql("l")} = 'queued') AS queued
      FROM scrape_logs l WHERE l.status IN ('running', 'queued')
    `).first<{ running: number | null; queued: number | null }>(),
    getScrapableBrands(env),
  ]);
  const pending = { ...storesRow, ...brandsRow } as Pending;

  return {
    brandCount: brandsRow?.brands ?? 0,
    storeCount: storesRow?.stores ?? 0,
    mappedCount: storesRow?.mapped ?? 0,
    reviewCount: storesRow?.review ?? 0,
    newStoresWeek: storesRow?.new_week ?? 0,
    newBrandsWeek: brandsRow?.new_week ?? 0,
    lastScrape: logsRow ?? null,
    runningScrapes: runningRow?.running ?? 0,
    queuedScrapes: runningRow?.queued ?? 0,
    scrapableBrands: scrapable.map((b) => ({ id: b.id, name: b.name })),
    pending: Object.fromEntries(MAINTENANCE_TASKS.map((t) => [t, pending[`pending_${t}`] ?? 0])) as Record<MaintenanceTask, number>,
  };
}

// Scrape all: sends every scrapable brand to the scrape queue and returns at once
export async function action({ context, request }: ActionFunctionArgs) {
  await requireAdmin(request, context);
  const env = getEnv(context);
  return queueBrandScrapes(env, await getScrapableBrands(env));
}

const MAINTENANCE: { task: MaintenanceTask; label: string; help: string }[] = [
  { task: "geocode", label: "Geocode stores", help: "stores without map coordinates (OpenStreetMap, ~1/sec)" },
  { task: "websites", label: "Find websites", help: "stores without a website (web search; results go to Review)" },
  { task: "store_brands", label: "Scrape store sites", help: "store websites not scraped for brands in 30 days (queued; each runs in the background, see the scrape logs)" },
  { task: "enrich_brands", label: "Enrich brands", help: "curated brands with blank fields to fill in by web search" },
];

export default function AdminDashboard() {
  const { brandCount, storeCount, mappedCount, reviewCount, newStoresWeek, newBrandsWeek, lastScrape, runningScrapes, queuedScrapes, scrapableBrands, pending } = useLoaderData<typeof loader>();
  const scrapeAll = useFetcher<typeof action>();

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
          <div className="admin-stat__value">+{newStoresWeek}</div>
          <div className="admin-stat__label">New stores this week · +{newBrandsWeek} brands</div>
          <Link to="/admin/stats" className="admin-stat__link">Stats →</Link>
        </div>
        <div className="admin-stat">
          <div className="admin-stat__value" style={{ fontSize: "1rem" }}>
            {runningScrapes + queuedScrapes > 0
              ? [runningScrapes && `${runningScrapes} running`, queuedScrapes && `${queuedScrapes} queued`].filter(Boolean).join(", ")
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
        <scrapeAll.Form method="post">
          <button type="submit" className="btn btn--outline" disabled={scrapeAll.state !== "idle" || scrapableBrands.length === 0}>
            {scrapeAll.state !== "idle" ? "Queuing…" : "Run Scrape Now"}
          </button>
        </scrapeAll.Form>
      </div>

      {scrapeAll.data && (
        <p role="status" style={{ marginTop: "1rem", fontFamily: "var(--font-mono)", fontSize: "0.8rem" }}>
          Queued {scrapeAll.data.queued} brand scrape{scrapeAll.data.queued === 1 ? "" : "s"}
          {scrapeAll.data.alreadyQueued > 0 && ` (${scrapeAll.data.alreadyQueued} already queued or running)`}.
          They run one at a time in the background, so you can leave this page.{" "}
          <Link to="/admin/logs" style={{ color: "var(--link)" }}>Follow them in the logs →</Link>
        </p>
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
        // Every later item would fail the same way (e.g. out of AI credits)
        if (batch.stopped) {
          setError(`Stopped: ${batch.stopped}`);
          break;
        }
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

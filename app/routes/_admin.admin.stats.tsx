import { Form, Link, useLoaderData, useNavigation } from "react-router";
import type { ActionFunctionArgs, LoaderFunctionArgs, MetaFunction } from "react-router";
import { requireAdmin } from "~/lib/auth.server";
import { getEnv } from "~/load-context";
import { getCachedStats, parseRange, timeAgo } from "~/lib/stats.server";
import { RANGES, type BrandKind } from "~/lib/stats";
import { AreaChart, BarList, bucketLabel, ColumnChart, formatCount, Legend, Meter, type Series } from "~/components/charts";

export const meta: MetaFunction = () => [{ title: "Stats · Brandmap Admin" }];

export async function loader({ request, context }: LoaderFunctionArgs) {
  await requireAdmin(request, context);
  const range = parseRange(new URL(request.url).searchParams.get("range"));
  const now = new Date();
  // Saved for a day (STATS_MAX_AGE): one build reads a few hundred thousand D1 rows
  const stats = await getCachedStats(getEnv(context).DB, range, now);
  return {
    ...stats,
    builtAgo: timeAgo(stats.builtAt.replace("T", " ").slice(0, 19), now),
    recentStores: stats.recentStores.map((s) => ({ ...s, ago: timeAgo(s.created_at, now) })),
    recentBrands: stats.recentBrands.map((b) => ({ ...b, ago: timeAgo(b.created_at, now) })),
  };
}

// Refresh: rebuild the saved figures now instead of waiting for them to turn a day old
export async function action({ request, context }: ActionFunctionArgs) {
  await requireAdmin(request, context);
  await getCachedStats(getEnv(context).DB, "90d", new Date(), true);
  return { ok: true };
}

const BRAND_KINDS: { key: BrandKind; label: string; color: string }[] = [
  { key: "curated", label: "Curated", color: "var(--viz-1)" },
  { key: "discovered", label: "Found by crawl, live", color: "var(--viz-2)" },
  { key: "pending", label: "Found by crawl, pending", color: "var(--viz-3)" },
];

const KIND_LABEL: Record<BrandKind, string> = { curated: "Curated", discovered: "Crawled", pending: "Pending" };

const PER: Record<string, string> = { day: "day", week: "week", month: "month" };

export default function AdminStats() {
  const data = useLoaderData<typeof loader>();
  const refreshing = useNavigation().state === "submitting";
  const { timeline, growth, totals, crawl, coverage, brandCoverage, duplicates, top, trivia, pairs, brandsPerStore } = data;
  const { dates, granularity } = timeline;

  const brandSeries: Series[] = BRAND_KINDS.map((k) => ({ ...k, values: growth.brands[k.key] }));
  const crawlSeries: Series[] = [
    { key: "success", label: "Succeeded", color: "var(--success)", values: crawl.success },
    { key: "skipped", label: "Skipped", color: "var(--fade)", values: crawl.skipped },
    { key: "error", label: "Failed", color: "var(--danger)", values: crawl.error },
  ];
  const columnLabels = dates.map((d) => bucketLabel(d, granularity));
  const columnTitles = dates.map((d) => bucketLabel(d, granularity, true));
  const crawlTotal = crawl.success.reduce((s, n, i) => s + n + crawl.error[i] + crawl.skipped[i], 0);
  const crawlOk = crawl.success.reduce((s, n) => s + n, 0);
  const storesAddedInRange = growth.storesAdded.reduce((s, n) => s + n, 0);
  const physical = coverage.total - coverage.online;

  return (
    <div className="stats">
      <div className="stats-header">
        <h1>Stats</h1>
        <nav className="stats-range" aria-label="Time range">
          {RANGES.map((r) => (
            <Link key={r.value} to={`?range=${r.value}`} preventScrollReset
              className={r.value === data.range ? "active" : undefined} aria-current={r.value === data.range ? "page" : undefined}>
              {r.label}
            </Link>
          ))}
        </nav>
        <Form method="post" className="stats-built">
          <span>Figures from {data.builtAgo}</span>
          <button type="submit" className="btn btn--outline" disabled={refreshing}>{refreshing ? "Refreshing…" : "Refresh"}</button>
        </Form>
      </div>

      <div className="stats-tiles">
        <Tile value={totals.stores} label="Active stores" delta={totals.storesThisWeek} />
        <Tile value={totals.brands} label="Active brands" delta={totals.brandsThisWeek} deltaNote="incl. pending" />
        <Tile value={totals.links} label="Brand–store links" delta={totals.linksThisWeek} />
        <Tile value={coverage.countries} label="Countries" sub={`${formatCount(coverage.cities)} cities`} />
      </div>

      <section className="stats-section">
        <h2>Growth</h2>
        <p className="stats-note">Running totals by the date each row was added. Counts what is live now, so a store deactivated later leaves the whole curve.</p>
        <div className="stats-grid stats-grid--2">
          <Card title="Stores">
            <AreaChart dates={dates} granularity={granularity} label="Active stores over time"
              series={[{ key: "stores", label: "Stores", color: "var(--viz-accent)", values: growth.stores }]} />
          </Card>
          <Card title="Brands">
            <Legend series={brandSeries} />
            <AreaChart dates={dates} granularity={granularity} stacked label="Brands over time, stacked by how they were added"
              series={brandSeries} />
          </Card>
          <Card title="Brand–store links">
            <AreaChart dates={dates} granularity={granularity} label="Live brand–store links over time"
              series={[{ key: "links", label: "Links", color: "var(--viz-accent)", values: growth.links }]} />
          </Card>
          <Card title={`New stores per ${PER[granularity]}`} aside={`${formatCount(storesAddedInRange)} in range`}>
            <ColumnChart labels={columnLabels} tooltipTitles={columnTitles} label="New stores per period"
              series={[{ key: "added", label: "New stores", color: "var(--viz-accent)", values: growth.storesAdded }]} />
          </Card>
        </div>
        <details className="stats-table-toggle">
          <summary>Show as table</summary>
          <div className="admin-table-wrap">
            <table className="admin-table">
              <thead>
                <tr><th>{PER[granularity]}</th><th>Stores</th><th>New</th><th>Curated</th><th>Crawled</th><th>Pending</th><th>Links</th></tr>
              </thead>
              <tbody>
                {dates.map((d, i) => (
                  <tr key={d}>
                    <td>{columnTitles[i]}</td>
                    <td className="mono">{formatCount(growth.stores[i])}</td>
                    <td className="mono">{formatCount(growth.storesAdded[i])}</td>
                    <td className="mono">{formatCount(growth.brands.curated[i])}</td>
                    <td className="mono">{formatCount(growth.brands.discovered[i])}</td>
                    <td className="mono">{formatCount(growth.brands.pending[i])}</td>
                    <td className="mono">{formatCount(growth.links[i])}</td>
                  </tr>
                )).reverse()}
              </tbody>
            </table>
          </div>
        </details>
      </section>

      <section className="stats-section">
        <h2>Recently added</h2>
        <div className="stats-grid stats-grid--2">
          <Card title="Stores">
            {data.recentStores.length === 0 ? <p className="viz-empty">No stores yet.</p> : (
              <ul className="stats-recent">
                {data.recentStores.map((s) => (
                  <li key={s.id}>
                    <div>
                      <Link to={`/admin/stores/${s.id}`}>{s.name}</Link>
                      <span className="stats-recent__meta">
                        {[s.city, s.country].filter(Boolean).join(", ")}
                        {s.via && <> · via {s.via}</>}
                        {" · "}{s.brands} brand{s.brands === 1 ? "" : "s"}
                      </span>
                    </div>
                    <time dateTime={s.created_at.replace(" ", "T") + "Z"}>{s.ago}</time>
                  </li>
                ))}
              </ul>
            )}
          </Card>
          <Card title="Brands">
            {data.recentBrands.length === 0 ? <p className="viz-empty">No brands yet.</p> : (
              <ul className="stats-recent">
                {data.recentBrands.map((b) => (
                  <li key={b.id}>
                    <div>
                      <Link to={`/admin/brands/${b.id}`}>{b.name}</Link>
                      <span className="stats-recent__meta">
                        <span className={`stats-kind stats-kind--${b.kind}`}>{KIND_LABEL[b.kind]}</span>
                        {b.via && <> found at {b.via}</>}
                        {" · "}{b.stores} store{b.stores === 1 ? "" : "s"}
                      </span>
                    </div>
                    <time dateTime={b.created_at.replace(" ", "T") + "Z"}>{b.ago}</time>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      </section>

      <section className="stats-section">
        <h2>Crawl activity</h2>
        <Card title={`Scrapes per ${PER[granularity]}`}
          aside={crawlTotal ? `${formatCount(crawlTotal)} runs · ${Math.round((crawlOk / crawlTotal) * 100)}% succeeded` : "No scrapes in range"}>
          <Legend series={crawlSeries} />
          <ColumnChart labels={columnLabels} tooltipTitles={columnTitles} series={crawlSeries} label="Scrape runs per period by outcome" />
        </Card>
      </section>

      <section className="stats-section">
        <h2>Coverage &amp; quality</h2>
        <div className="stats-grid stats-grid--3">
          <Meter label="Stores on the map" value={coverage.geocoded} total={physical} note="physical stores" />
          <Meter label="Stores with a website" value={coverage.website} total={coverage.total} />
          <Meter label="Store sites scraped for brands" value={coverage.scraped} total={coverage.total} />
          <Meter label="Stores carrying a live brand" value={coverage.total - coverage.unlinked} total={coverage.total} />
          <Meter label="Brands with a website" value={brandCoverage.website} total={brandCoverage.active} />
          <Meter label="Brands with a store locator" value={brandCoverage.locator} total={brandCoverage.active} />
          <Meter label="Brands in at least one store" value={brandCoverage.active - brandCoverage.orphans} total={brandCoverage.active} />
        </div>
        <p className="stats-note" style={{ marginTop: "1rem" }}>
          {formatCount(brandCoverage.orphans)} orphan brand{brandCoverage.orphans === 1 ? "" : "s"} with no live store
          {" · "}{formatCount(coverage.online)} online-only store{coverage.online === 1 ? "" : "s"}
          {" · "}<Link to="/admin/review">{formatCount(brandCoverage.pending)} pending, {formatCount(brandCoverage.rejected)} auto-rejected brands →</Link>
        </p>
        <p className="stats-note">
          Possible duplicates: {formatCount(duplicates.store_extra)} extra store row{duplicates.store_extra === 1 ? "" : "s"} in{" "}
          {formatCount(duplicates.store_groups)} group{duplicates.store_groups === 1 ? "" : "s"}
          {" · "}{formatCount(duplicates.brand_extra)} extra brand row{duplicates.brand_extra === 1 ? "" : "s"} in{" "}
          {formatCount(duplicates.brand_groups)} group{duplicates.brand_groups === 1 ? "" : "s"}
          {" · "}{formatCount(duplicates.ambiguous)} new store{duplicates.ambiguous === 1 ? "" : "s"} that may match an existing one
          {duplicates.unkeyed > 0 && <>{" · "}{formatCount(duplicates.unkeyed)} row{duplicates.unkeyed === 1 ? "" : "s"} not checked yet (keys still being filled in)</>}
        </p>
      </section>

      <section className="stats-section">
        <h2>Top lists</h2>
        <div className="stats-grid stats-grid--2">
          <Card title="Most-stocked brands">
            <BarList unit="stores" items={top.brands.map((b) => ({ ...b, href: `/admin/brands/${b.id}` }))} />
          </Card>
          <Card title="Stores carrying the most brands">
            <BarList unit="brands" items={top.stores.map((s) => ({ ...s, href: `/admin/stores/${s.id}` }))} />
          </Card>
          <Card title="Countries">
            <BarList unit="stores" items={top.countries} />
          </Card>
          <Card title="Cities">
            <BarList unit="stores" items={top.cities} />
          </Card>
        </div>
      </section>

      <section className="stats-section">
        <h2>Network trivia</h2>
        <div className="stats-grid stats-grid--2">
          <Card title="Brands per store"
            aside={`mean ${brandsPerStore.mean.toFixed(1)} · median ${brandsPerStore.median} · ${trivia.storesPerBrand.toFixed(1)} stores per brand`}>
            <ColumnChart labels={brandsPerStore.bins.map((b) => b.label)}
              tooltipTitles={brandsPerStore.bins.map((b) => `${b.label} brand${b.label === "1" ? "" : "s"}`)}
              label="How many stores carry a given number of brands"
              series={[{ key: "stores", label: "Stores", color: "var(--viz-1)", values: brandsPerStore.bins.map((b) => b.stores) }]} />
          </Card>
          <Card title="Often carried together">
            {pairs.length === 0 ? <p className="viz-empty">No store carries two live brands yet.</p> : (
              <BarList unit="stores" color="var(--viz-1)" items={pairs.map((p) => ({
                id: `${p.a_id}-${p.b_id}`, name: `${p.a_name} + ${p.b_name}`, n: p.n,
              }))} />
            )}
          </Card>
        </div>
        <div className="stats-facts">
          {trivia.isolated && (
            <Fact label="Most remote store">
              <Link to={`/admin/stores/${trivia.isolated.id}`}>{trivia.isolated.name}</Link> in {trivia.isolated.where},{" "}
              {formatCount(trivia.isolated.km)} km from its nearest neighbour,{" "}
              <Link to={`/admin/stores/${trivia.isolated.nearest.id}`}>{trivia.isolated.nearest.name}</Link>
            </Fact>
          )}
          {trivia.northernmost && (
            <Fact label="Northernmost">
              <Link to={`/admin/stores/${trivia.northernmost.id}`}>{trivia.northernmost.name}</Link> in {trivia.northernmost.where}
            </Fact>
          )}
          {trivia.southernmost && (
            <Fact label="Southernmost">
              <Link to={`/admin/stores/${trivia.southernmost.id}`}>{trivia.southernmost.name}</Link> in {trivia.southernmost.where}
            </Fact>
          )}
          {trivia.biggestDay && (
            <Fact label="Biggest day">
              {formatCount(trivia.biggestDay.n)} stores added on {bucketLabel(trivia.biggestDay.d, "day", true)}
            </Fact>
          )}
        </div>
      </section>
    </div>
  );
}

function Tile({ value, label, delta, deltaNote, sub }: { value: number; label: string; delta?: number; deltaNote?: string; sub?: string }) {
  return (
    <div className="admin-stat">
      <div className="admin-stat__value">{formatCount(value)}</div>
      <div className="admin-stat__label">{label}</div>
      {delta !== undefined && (
        <div className="stats-delta">{delta > 0 ? `+${formatCount(delta)}` : "No new"} in the last 7 days{deltaNote ? ` (${deltaNote})` : ""}</div>
      )}
      {sub && <div className="stats-delta">{sub}</div>}
    </div>
  );
}

function Card({ title, aside, children }: { title: string; aside?: string; children: React.ReactNode }) {
  return (
    <div className="stats-card">
      <div className="stats-card__head">
        <h3>{title}</h3>
        {aside && <span>{aside}</span>}
      </div>
      {children}
    </div>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="stats-fact">
      <div className="admin-stat__label">{label}</div>
      <p>{children}</p>
    </div>
  );
}

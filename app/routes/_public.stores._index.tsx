import { useState } from "react";
import { Link, useLoaderData, useSearchParams } from "react-router";
import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import { getAllStores, type StoreListItem } from "~/lib/db.server";
import {
  filterStores,
  isStoreKind,
  skipRevalidateOnFilterChange,
  storeCountryOptions,
  storeRegionOptions,
} from "~/lib/filters";
import { useSearchQuery } from "~/lib/useSearchQuery";

export const meta: MetaFunction = () => [
  { title: "All Stores — Brandmap" },
];

export const shouldRevalidate = skipRevalidateOnFilterChange;

// Rows drawn at first and per "Show more": drawing all 2,000+ stores took most of
// the page's server CPU, and filters still search every store in the browser
export const STORES_PER_PAGE = 200;

export async function loader({ context }: LoaderFunctionArgs) {
  const stores = await getAllStores(context);
  return { stores };
}

export default function StoresIndexPage() {
  const { stores } = useLoaderData<typeof loader>();
  const [searchParams, setSearchParams] = useSearchParams();

  const countries = storeCountryOptions(stores);
  const [q, setQ] = useSearchQuery();
  const countryParam = searchParams.get("country");
  const country = countries.some((c) => c.code === countryParam) ? countryParam : null;
  const regions = storeRegionOptions(stores, country);
  const regionParam = searchParams.get("region");
  const region = regions.some((r) => r.code === regionParam) ? regionParam : null;
  const kindParam = searchParams.get("kind");
  const kind = isStoreKind(kindParam) ? kindParam : null;
  const hasFilters = Boolean(q || country || kind);

  const filtered = filterStores(stores, { q, country, region, kind });
  // Back to the first rows whenever the filters change
  const filterKey = [q, country, region, kind].join("|");
  const [shown, setShown] = useState({ key: filterKey, count: STORES_PER_PAGE });
  const shownCount = shown.key === filterKey ? shown.count : STORES_PER_PAGE;
  const visible = filtered.slice(0, shownCount);
  const countryCount = new Set(stores.map((s) => s.country)).size;

  // Update params, keeping the others
  function setParams(updates: Record<string, string | null>) {
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const [key, value] of Object.entries(updates)) {
          if (value) next.set(key, value);
          else next.delete(key);
        }
        return next;
      },
      { preventScrollReset: true },
    );
  }

  // Group by country, then state_region, alphabetically by display name
  const grouped: Record<string, Record<string, StoreListItem[]>> = {};
  for (const store of visible) {
    const country = store.country_label || store.country || "Other";
    const state = store.region_label || store.state_region || "—";
    if (!grouped[country]) grouped[country] = {};
    if (!grouped[country][state]) grouped[country][state] = [];
    grouped[country][state].push(store);
  }
  const byName = ([a]: [string, unknown], [b]: [string, unknown]) =>
    a === "—" ? 1 : b === "—" ? -1 : a.localeCompare(b);

  return (
    <div className="container" style={{ paddingBottom: "4rem" }}>
      <div className="page-header">
        <p className="page-header__eyebrow">Browse</p>
        <h1 className="page-header__title">All Stores</h1>
        <p className="page-header__subtitle">
          {stores.length} location{stores.length !== 1 ? "s" : ""} across{" "}
          {countryCount} countr{countryCount !== 1 ? "ies" : "y"}
        </p>
      </div>

      <div className="list-filters">
        <input
          type="search"
          className="input"
          placeholder="Search by name, city or address"
          aria-label="Search stores"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <select
          className="input"
          aria-label="Country"
          value={country ?? ""}
          onChange={(e) => setParams({ country: e.target.value || null, region: null })}
        >
          <option value="">All countries</option>
          {countries.map((c) => (
            <option key={c.code} value={c.code}>{c.name}</option>
          ))}
        </select>
        <select
          className="input"
          aria-label="State or region"
          value={region ?? ""}
          disabled={regions.length === 0}
          onChange={(e) => setParams({ region: e.target.value || null })}
        >
          <option value="">{country ? "All regions" : "Pick a country first"}</option>
          {regions.map((r) => (
            <option key={r.code} value={r.code}>{r.name}</option>
          ))}
        </select>
        <select
          className="input"
          aria-label="Store type"
          value={kind ?? ""}
          onChange={(e) => setParams({ kind: e.target.value || null })}
        >
          <option value="">All stores</option>
          <option value="physical">Physical stores</option>
          <option value="online">Online only</option>
        </select>
      </div>

      {hasFilters && (
        <p className="list-filters__count">
          {filtered.length} of {stores.length} location{stores.length !== 1 ? "s" : ""}
          {" · "}
          <button type="button" className="list-filters__clear" onClick={() => setSearchParams({}, { preventScrollReset: true })}>
            Clear filters
          </button>
        </p>
      )}

      {filtered.length === 0 && (
        <p className="list-filters__empty">No stores match your filters.</p>
      )}

      {Object.entries(grouped).sort(byName).map(([country, byState]) => (
        <div key={country} style={{ marginBottom: "2.5rem" }}>
          <h2
            style={{
              fontFamily: "var(--font-mono)",
              fontSize: "0.75rem",
              letterSpacing: "0.12em",
              textTransform: "uppercase",
              color: "var(--text-muted)",
              marginBottom: "1rem",
              paddingBottom: "0.5rem",
              borderBottom: "1px solid var(--line)",
            }}
          >
            {country}
          </h2>
          {Object.entries(byState).sort(byName).map(([state, stateStores]) => (
            <div key={state} style={{ marginBottom: "1.5rem" }}>
              {state !== "—" && (
                <p
                  style={{
                    fontFamily: "var(--font-mono)",
                    fontSize: "0.7rem",
                    color: "var(--accent)",
                    marginBottom: "0.5rem",
                    letterSpacing: "0.08em",
                    textTransform: "uppercase",
                  }}
                >
                  {state}
                </p>
              )}
              <div className="stores-list">
                {stateStores.map((store) => (
                  <Link
                    key={store.id}
                    to={`/stores/${store.slug}`}
                    className="store-row"
                  >
                    <div>
                      <div className="store-row__name">{store.name}</div>
                      <div className="store-row__location">
                        {[store.address, store.city, store.region_label ?? store.state_region]
                          .filter(Boolean)
                          .join(", ")}
                      </div>
                    </div>
                    <div className="store-row__brands">
                      {store.phone && (
                        <span style={{ display: "block", marginBottom: "0.2rem" }}>
                          {store.phone}
                        </span>
                      )}
                      <span>→</span>
                    </div>
                  </Link>
                ))}
              </div>
            </div>
          ))}
        </div>
      ))}

      {visible.length < filtered.length && (
        <p className="list-filters__count" style={{ textAlign: "center" }}>
          Showing {visible.length} of {filtered.length}
          {" · "}
          <button
            type="button"
            className="list-filters__clear"
            onClick={() => setShown({ key: filterKey, count: shownCount + STORES_PER_PAGE })}
          >
            Show {Math.min(STORES_PER_PAGE, filtered.length - visible.length)} more
          </button>
        </p>
      )}
    </div>
  );
}

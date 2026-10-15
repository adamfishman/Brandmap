import { Link, useLoaderData } from "react-router";
import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import { getAllStores } from "~/lib/db.server";
import type { StoreWithBrands } from "~/lib/types";

export const meta: MetaFunction = () => [
  { title: "All Stores — Brandmap" },
];

export async function loader({ context }: LoaderFunctionArgs) {
  const stores = await getAllStores(context);
  return { stores };
}

export default function StoresIndexPage() {
  const { stores } = useLoaderData<typeof loader>();

  // Group by country, then state_region, alphabetically by display name
  const grouped: Record<string, Record<string, StoreWithBrands[]>> = {};
  for (const store of stores) {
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
          {Object.keys(grouped).length} countr{Object.keys(grouped).length !== 1 ? "ies" : "y"}
        </p>
      </div>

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
    </div>
  );
}

import { useState } from "react";
import { Link, redirect, useLoaderData } from "react-router";
import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import { getBrandBySlug, getMergedSlug } from "~/lib/db.server";
import { safeHttpUrl } from "~/lib/url";
import { parseHours } from "~/lib/types";
import StoreMap from "~/components/StoreMap";
import type { AdminHandle } from "~/components/AdminBar";

export const handle: AdminHandle = {
  admin: ({ brand }: { brand: { id: number; scrape_strategy: string } }) => ({
    editHref: `/admin/brands/${brand.id}`,
    rescrapeAction: brand.scrape_strategy !== "manual" ? `/admin/brands/${brand.id}` : undefined,
  }),
};

export const meta: MetaFunction<typeof loader> = ({ loaderData }) => [
  { title: loaderData ? `${loaderData.brand.name} — Brandmap` : "Brand — Brandmap" },
];

export async function loader({ params, context }: LoaderFunctionArgs) {
  const brand = await getBrandBySlug(context, params.slug!);
  if (!brand) {
    // Merged into another brand: send the old URL there
    const moved = await getMergedSlug(context, "brands", params.slug!);
    if (moved) throw redirect(`/brands/${moved}`, 301);
    throw new Response("Not Found", { status: 404 });
  }
  return { brand };
}

export default function BrandPage() {
  const { brand } = useLoaderData<typeof loader>();
  // Stores carrying only collabs still count as stockists, but can be filtered out
  const [mainlineOnly, setMainlineOnly] = useState(false);
  const physicalStores = brand.stores.filter(s => !s.is_online_only);
  const collabOnlyCount = physicalStores.filter(s => s.mainline === 0).length;
  const shownStores = mainlineOnly ? physicalStores.filter(s => s.mainline !== 0) : physicalStores;
  const storesWithCoords = shownStores.filter(s => s.lat && s.lng);
  const partnerCollabs = brand.partnerCollabs ?? [];

  return (
    <div className="container" style={{ paddingBottom: "4rem" }}>
      <div style={{ padding: "3rem 0 2rem" }}>
        <Link
          to="/brands"
          className="mono"
          style={{ fontSize: "0.75rem", color: "var(--text-muted)", marginBottom: "1.5rem", display: "block" }}
        >
          ← All brands
        </Link>

        <div style={{ display: "flex", alignItems: "flex-start", gap: "1rem", flexWrap: "wrap" }}>
          <h1>{brand.name}</h1>
          {safeHttpUrl(brand.website_url) && (
            <a
              href={safeHttpUrl(brand.website_url)!}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn--outline btn--small"
              style={{ marginTop: "0.5rem" }}
            >
              Visit site ↗
            </a>
          )}
        </div>

        <div className="tags" style={{ marginTop: "1rem" }}>
          {brand.parsedTags.map((tag: string) => (
            <Link key={tag} to={`/brands?tag=${tag}`} className="tag">{tag}</Link>
          ))}
        </div>
      </div>

      <div className="brand-detail">
        <div>
          {brand.sustainability_notes && (
            <div className="sustainability-block">
              <div className="sustainability-block__label">Sustainability</div>
              <p style={{ fontSize: "0.95rem", lineHeight: 1.7 }}>
                {brand.sustainability_notes}
              </p>
            </div>
          )}

          {storesWithCoords.length > 0 && (
            <>
              <h2 style={{ marginBottom: "1rem", marginTop: "2rem" }}>
                Where to find it
              </h2>
              <StoreMap stores={storesWithCoords} />
            </>
          )}

          {physicalStores.length > 0 && (
            <>
              <div style={{ marginTop: "2rem", marginBottom: "1rem", display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: "1rem", flexWrap: "wrap" }}>
                <h3 style={{ fontFamily: "var(--font-mono)", fontSize: "0.75rem", letterSpacing: "0.1em", textTransform: "uppercase", color: "var(--text-muted)" }}>
                  All stockists ({physicalStores.length})
                </h3>
                {collabOnlyCount > 0 && (
                  <label className="mono" style={{ fontSize: "0.75rem", color: "var(--text-muted)", display: "flex", gap: "0.4rem", alignItems: "center", cursor: "pointer" }}>
                    <input type="checkbox" checked={mainlineOnly} onChange={e => setMainlineOnly(e.target.checked)} />
                    Main line only (hides {collabOnlyCount} collab-only)
                  </label>
                )}
              </div>
              <div className="stores-list">
                {shownStores.map(store => {
                  const hours = parseHours(store.hours);
                  return (
                    <Link
                      key={store.id}
                      to={`/stores/${store.slug}`}
                      className="store-row"
                    >
                      <div>
                        <div className="store-row__name">
                          {store.name}
                          {store.relationship === "own" && (
                            <span className="badge badge--manual" style={{ marginLeft: "0.5rem" }}>Brand store</span>
                          )}
                          {store.mainline === 0 && (
                            <span className="badge badge--skipped" style={{ marginLeft: "0.5rem" }}>Collabs only</span>
                          )}
                        </div>
                        <div className="store-row__location">
                          {[store.city, store.region_label ?? store.state_region, store.country !== "US" ? store.country_label ?? store.country : null]
                            .filter(Boolean).join(", ")}
                        </div>
                      </div>
                      {store.website_url && (
                        <span className="brand-card__store-count">↗</span>
                      )}
                    </Link>
                  );
                })}
              </div>
            </>
          )}

          {partnerCollabs.length > 0 && (
            <>
              <h3 style={{ marginTop: "2rem", marginBottom: "1rem", fontFamily: "var(--font-mono)", fontSize: "0.75rem", letterSpacing: "0.1em", textTransform: "uppercase", color: "var(--text-muted)" }}>
                Collabs with other brands ({partnerCollabs.length})
              </h3>
              <ul className="collab-list">
                {partnerCollabs.map(c => (
                  <li key={c.id}>
                    {c.owner_slug ? <Link to={`/brands/${c.owner_slug}`}>{c.owner_name}</Link> : c.owner_name}
                    {" x "}{brand.name} at <Link to={`/stores/${c.store_slug}`}>{c.store_name}</Link>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>

        <div className="brand-detail__sidebar">
          <h3>Links</h3>
          {safeHttpUrl(brand.website_url) && (
            <a href={safeHttpUrl(brand.website_url)!} target="_blank" rel="noopener noreferrer" className="sidebar-link">
              Official site ↗
            </a>
          )}
          {safeHttpUrl(brand.store_locator_url) && (
            <a href={safeHttpUrl(brand.store_locator_url)!} target="_blank" rel="noopener noreferrer" className="sidebar-link">
              Store locator ↗
            </a>
          )}
          {brand.instagram_url && (
            <a href={brand.instagram_url} target="_blank" rel="noopener noreferrer" className="sidebar-link">
              Instagram ↗
            </a>
          )}

          <div style={{ marginTop: "1.5rem" }}>
            <h3>Data source</h3>
            <p className={`strategy strategy--${brand.scrape_strategy === "html_static" ? "html" : brand.scrape_strategy === "stockist_api" ? "api" : "manual"}`}
              style={{ fontSize: "0.8rem", marginTop: "0.4rem" }}>
              {brand.scrape_strategy === "html_static" && "Auto-synced via HTML scrape"}
              {brand.scrape_strategy === "stockist_api" && "Auto-synced via Stockist API"}
              {brand.scrape_strategy === "manual" && "Manually curated"}
            </p>
            {brand.last_scraped_at && (
              <p style={{ fontFamily: "var(--font-mono)", fontSize: "0.65rem", color: "var(--text-muted)", marginTop: "0.4rem" }}>
                Last synced: {new Date(brand.last_scraped_at).toLocaleDateString()}
              </p>
            )}
          </div>

          <div style={{ marginTop: "1.5rem" }}>
            <h3>Stores tracked</h3>
            <p style={{ fontFamily: "var(--font-display)", fontSize: "2.4rem", fontWeight: 800, color: "var(--accent)", marginTop: "0.25rem" }}>
              {physicalStores.length}
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}

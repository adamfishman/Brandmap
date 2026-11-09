import { Link, redirect, useLoaderData } from "react-router";
import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import { getStoreBySlug, getMergedSlug } from "~/lib/db.server";
import { safeHttpUrl } from "~/lib/url";
import StoreMap from "~/components/StoreMap";
import type { AdminHandle } from "~/components/AdminBar";

export const handle: AdminHandle = {
  admin: ({ store }: { store: { id: number } }) => ({ editHref: `/admin/stores/${store.id}` }),
};

export const meta: MetaFunction<typeof loader> = ({ loaderData }) => [
  { title: loaderData ? `${loaderData.store.name} — Brandmap` : "Store — Brandmap" },
];

export async function loader({ params, context }: LoaderFunctionArgs) {
  const store = await getStoreBySlug(context, params.slug!);
  if (!store) {
    // Merged into another store: send the old URL there
    const moved = await getMergedSlug(context, "stores", params.slug!);
    if (moved) throw redirect(`/stores/${moved}`, 301);
    throw new Response("Not Found", { status: 404 });
  }
  return { store };
}

export default function StoreDetailPage() {
  const { store } = useLoaderData<typeof loader>();
  const hasCoords = store.lat != null && store.lng != null;

  return (
    <div className="container" style={{ paddingBottom: "4rem" }}>
      <div style={{ padding: "3rem 0 2rem" }}>
        <Link
          to="/stores"
          className="mono"
          style={{
            fontSize: "0.75rem",
            color: "var(--text-muted)",
            marginBottom: "1.5rem",
            display: "block",
          }}
        >
          ← All stores
        </Link>

        <h1>{store.name}</h1>

        <div
          style={{
            marginTop: "1rem",
            fontFamily: "var(--font-mono)",
            fontSize: "0.8rem",
            color: "var(--text-muted)",
            lineHeight: 1.7,
          }}
        >
          {store.address && <div>{store.address}</div>}
          <div>
            {[store.city, store.region_label ?? store.state_region, store.postal_code]
              .filter(Boolean)
              .join(", ")}
          </div>
          {store.country && store.country !== "US" && (
            <div>{store.country_label ?? store.country}</div>
          )}
        </div>

        <div style={{ marginTop: "1rem", display: "flex", gap: "1rem", flexWrap: "wrap" }}>
          {safeHttpUrl(store.website_url) && (
            <a
              href={safeHttpUrl(store.website_url)!}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn--outline btn--small"
            >
              Visit site ↗
            </a>
          )}
          {store.instagram_url && (
            <a
              href={store.instagram_url}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn--outline btn--small"
            >
              Instagram ↗
            </a>
          )}
          {store.google_place_id && (
            <a
              href={`https://www.google.com/maps/place/?q=place_id:${store.google_place_id}`}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn--outline btn--small"
            >
              Google Maps ↗
            </a>
          )}
          {store.phone && (
            <a href={`tel:${store.phone}`} className="btn btn--outline btn--small">
              {store.phone}
            </a>
          )}
        </div>
      </div>

      {hasCoords && (
        <div style={{ marginBottom: "2rem" }}>
          <StoreMap stores={[store]} />
        </div>
      )}

      {store.brands.length > 0 && (
        <div style={{ marginTop: "2rem" }}>
          <h3
            style={{
              fontFamily: "var(--font-mono)",
              fontSize: "0.75rem",
              letterSpacing: "0.1em",
              textTransform: "uppercase",
              color: "var(--text-muted)",
              marginBottom: "1rem",
            }}
          >
            Brands carried ({store.brands.length})
          </h3>
          <div className="brands-grid">
            {store.brands.map((brand) => (
              // A div, not a Link, so partner names can link to their own brand pages;
              // the name link stretches over the whole card
              <div key={brand.id} className="brand-card">
                <div className="brand-card__name">
                  <Link to={`/brands/${brand.slug}`} className="brand-card__link">{brand.name}</Link>
                  {brand.relationship === "own" && (
                    <span className="badge badge--manual" style={{ marginLeft: "0.5rem" }}>Brand store</span>
                  )}
                  {brand.mainline === 0 && (
                    <span className="badge badge--skipped" style={{ marginLeft: "0.5rem" }}>Collabs only</span>
                  )}
                </div>
                {brand.collabs && brand.collabs.length > 0 && (
                  <p className="brand-card__collabs">
                    {brand.mainline === 0 ? "" : "also: "}
                    {brand.collabs.map((c, i) => (
                      <span key={c.id}>
                        {i > 0 && ", "}
                        {c.store_exclusive
                          ? "store exclusive"
                          : c.partner_slug
                            ? <>x <Link to={`/brands/${c.partner_slug}`}>{c.partner_name}</Link></>
                            : `x ${c.partner_name}`}
                      </span>
                    ))}
                  </p>
                )}
                {brand.sustainability_notes && (
                  <p className="brand-card__notes">{brand.sustainability_notes}</p>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

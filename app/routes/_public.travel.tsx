import { json } from "@remix-run/cloudflare";
import { Form, useLoaderData } from "@remix-run/react";
import type { LoaderFunctionArgs, MetaFunction } from "@remix-run/cloudflare";
import { getAllStores } from "~/lib/db.server";
import type { StoreWithBrands } from "~/lib/types";
import StoreMap from "~/components/StoreMap";
import { Link } from "@remix-run/react";

export const meta: MetaFunction = () => [
  { title: "Travel — Brandmap" },
];

export async function loader({ request, context }: LoaderFunctionArgs) {
  const url = new URL(request.url);
  const city = url.searchParams.get("city")?.trim() ?? "";

  if (!city) return json({ stores: [], city: "" });

  // Load all stores then filter by city/state match
  const allStores = await getAllStores(context);

  const matched = allStores.filter(s => {
    const q = city.toLowerCase();
    return (
      s.city?.toLowerCase().includes(q) ||
      s.state_region?.toLowerCase() === q ||
      s.state_region?.toLowerCase().includes(q)
    );
  });

  return json({ stores: matched, city });
}

export default function TravelPage() {
  const { stores, city } = useLoaderData<typeof loader>();
  const storesWithCoords = stores.filter((s: StoreWithBrands) => s.lat && s.lng);

  return (
    <div className="container">
      <div className="page-header">
        <p className="page-header__eyebrow">Plan ahead</p>
        <h1 className="page-header__title">Travel</h1>
        <p className="page-header__subtitle">
          Find stores carrying your brands near any destination
        </p>
      </div>

      <div className="travel-search">
        <Form method="get">
          <div className="search-row">
            <input
              className="input"
              name="city"
              defaultValue={city}
              placeholder="City, state, or region (e.g. Chicago, TX, Portland)"
              autoComplete="off"
            />
            <button type="submit" className="btn">Search</button>
          </div>
        </Form>
      </div>

      {city && (
        <>
          <p style={{ fontFamily: "var(--font-mono)", fontSize: "0.8rem", color: "var(--slate)", marginBottom: "1.5rem" }}>
            {stores.length === 0
              ? `No stores found near "${city}"`
              : `${stores.length} store${stores.length !== 1 ? "s" : ""} near "${city}"`}
          </p>

          {storesWithCoords.length > 0 && (
            <StoreMap stores={storesWithCoords} />
          )}

          {stores.length > 0 && (
            <div className="stores-list">
              {stores.map((store: StoreWithBrands) => (
                <Link
                  key={store.id}
                  to={`/stores/${store.slug}`}
                  className="store-row"
                >
                  <div>
                    <div className="store-row__name">{store.name}</div>
                    <div className="store-row__location">
                      {store.address && `${store.address}, `}
                      {[store.city, store.state_region].filter(Boolean).join(", ")}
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
          )}
        </>
      )}

      {!city && (
        <div style={{ paddingBottom: "4rem" }}>
          <p style={{ color: "var(--slate)", marginBottom: "2rem" }}>
            Try searching for cities like <strong>Chicago</strong>, <strong>Austin</strong>,{" "}
            <strong>Berkeley</strong>, or states like <strong>CA</strong>, <strong>OH</strong>.
          </p>
          <h3 style={{ marginBottom: "1rem", fontFamily: "var(--font-mono)", fontSize: "0.75rem", letterSpacing: "0.1em", textTransform: "uppercase", color: "var(--slate)" }}>
            All tracked locations
          </h3>
          <Link to="/stores" className="btn btn--outline">Browse all stores</Link>
        </div>
      )}
    </div>
  );
}

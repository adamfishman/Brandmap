import { Form, useLoaderData, Link } from "react-router";
import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import { searchTravel, type TravelStore } from "~/lib/travel.server";
import StoreMap from "~/components/StoreMap";

export const meta: MetaFunction = () => [
  { title: "Travel — Brandmap" },
];

export async function loader({ url, context }: LoaderFunctionArgs) {
  const city = url.searchParams.get("city")?.trim() ?? "";

  if (!city) return { stores: [], city: "", place: null, corrected: false, radiusKm: null };

  return { ...await searchTravel(context, city), city };
}

const KM_PER_MILE = 1.609;

function distanceLabel(km: number): string {
  return km < 1 ? "under 1 km" : `${Math.round(km)} km`;
}

export default function TravelPage() {
  const { stores, city, place, corrected, radiusKm } = useLoaderData<typeof loader>();
  const storesWithCoords = stores.filter((s: TravelStore) => s.lat && s.lng);
  const where = place ?? `"${city}"`;
  const reach = radiusKm ? `within ${radiusKm} km (${Math.round(radiusKm / KM_PER_MILE)} mi) of` : "near";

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
              placeholder="City or state (e.g. Ithaca, NY or Tokyo)"
              autoComplete="off"
            />
            <button type="submit" className="btn">Search</button>
          </div>
        </Form>
      </div>

      {city && (
        <>
          <p style={{ fontFamily: "var(--font-mono)", fontSize: "0.8rem", color: "var(--text-muted)", marginBottom: "1.5rem" }}>
            {corrected && `No city called "${city}" here; showing ${place ?? "the closest matches"}. `}
            {stores.length === 0
              ? `No stores found ${reach} ${where}`
              : `${stores.length} store${stores.length !== 1 ? "s" : ""} ${reach} ${where}`}
          </p>

          {storesWithCoords.length > 0 && (
            <StoreMap stores={storesWithCoords} />
          )}

          {stores.length > 0 && (
            <div className="stores-list">
              {stores.map((store: TravelStore) => (
                <Link
                  key={store.id}
                  to={`/stores/${store.slug}`}
                  className="store-row"
                >
                  <div>
                    <div className="store-row__name">{store.name}</div>
                    <div className="store-row__location">
                      {store.address && `${store.address}, `}
                      {[store.city, store.region_label ?? store.state_region].filter(Boolean).join(", ")}
                    </div>
                  </div>
                  <div className="store-row__brands">
                    {store.phone && (
                      <span style={{ display: "block", marginBottom: "0.2rem" }}>
                        {store.phone}
                      </span>
                    )}
                    <span>{store.distance_km != null && `${distanceLabel(store.distance_km)} `}→</span>
                  </div>
                </Link>
              ))}
            </div>
          )}
        </>
      )}

      {!city && (
        <div style={{ paddingBottom: "4rem" }}>
          <p style={{ color: "var(--text-muted)", marginBottom: "2rem" }}>
            Try searching for cities like <strong>Chicago</strong>, <strong>Austin</strong>,{" "}
            <strong>Berkeley</strong>, or states like <strong>CA</strong>, <strong>OH</strong>.
          </p>
          <h3 style={{ marginBottom: "1rem", fontFamily: "var(--font-mono)", fontSize: "0.75rem", letterSpacing: "0.1em", textTransform: "uppercase", color: "var(--text-muted)" }}>
            All tracked locations
          </h3>
          <Link to="/stores" className="btn btn--outline">Browse all stores</Link>
        </div>
      )}
    </div>
  );
}

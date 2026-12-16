import { useState } from "react";
import { Form, useLoaderData, useNavigate, useNavigation, Link } from "react-router";
import type { LoaderFunctionArgs, MetaFunction } from "react-router";
import { searchTravel, searchNear, parseNear, type TravelStore } from "~/lib/travel.server";
import StoreMap from "~/components/StoreMap";

export const meta: MetaFunction = () => [
  { title: "Travel — Brandmap" },
];

export async function loader({ url, context }: LoaderFunctionArgs) {
  const city = url.searchParams.get("city")?.trim() ?? "";
  const near = city ? null : parseNear(url.searchParams.get("near"));

  if (near) return { ...await searchNear(context, near), city: "", near: true };
  if (!city) return { stores: [], city: "", place: null, corrected: false, radiusKm: null, near: false };

  return { ...await searchTravel(context, city), city, near: false };
}

// Asks the browser where the visitor is, then searches around it. The position goes in the
// URL rounded to about 100 m, enough for a 100 km search without pinpointing anyone.
function NearMeButton() {
  const navigate = useNavigate();
  const navigation = useNavigation();
  const [locating, setLocating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = locating || navigation.state === "loading";

  const locate = () => {
    if (!("geolocation" in navigator)) {
      setError("Your browser can't share its location.");
      return;
    }
    setLocating(true);
    setError(null);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLocating(false);
        navigate(`/travel?near=${pos.coords.latitude.toFixed(3)},${pos.coords.longitude.toFixed(3)}`);
      },
      (err) => {
        setLocating(false);
        setError(err.code === err.PERMISSION_DENIED
          ? "Location access was blocked. Allow it in your browser to search near you."
          : "Couldn't find your location. Try again, or type a city or ZIP.");
      },
      { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 },
    );
  };

  return (
    <div className="near-me">
      <button type="button" className="btn btn--outline" onClick={locate} disabled={busy}>
        {busy ? "Locating…" : "◎ Use my location"}
      </button>
      {error && <p className="near-me__error">{error}</p>}
    </div>
  );
}

const KM_PER_MILE = 1.609;

function distanceLabel(km: number): string {
  return km < 1 ? "under 1 km" : `${Math.round(km)} km`;
}

export default function TravelPage() {
  const { stores, city, place, corrected, radiusKm, near } = useLoaderData<typeof loader>();
  const storesWithCoords = stores.filter((s: TravelStore) => s.lat && s.lng);
  const where = near ? "your location" : place ?? `"${city}"`;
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
              placeholder="City, state or ZIP (e.g. Ithaca, NY or 44107)"
              autoComplete="off"
            />
            <button type="submit" className="btn">Search</button>
          </div>
        </Form>
        <NearMeButton />
      </div>

      {(city || near) && (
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

      {!city && !near && (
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

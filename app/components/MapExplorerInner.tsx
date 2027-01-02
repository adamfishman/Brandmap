import { useState, useMemo, useEffect, useRef } from "react";
import { MapContainer, TileLayer, Marker, CircleMarker, Popup, useMap } from "react-leaflet";
import L from "leaflet";
import type { MapBrand, MapStore } from "~/lib/types";
import type { LinkReview } from "./MapExplorer";
import { locateVisitor } from "~/lib/locate";
import { TILE_ATTRIBUTION, TILE_URL, approxPathOptions, rivetIcon } from "./mapStyle";

// Refits only when the brand filter changes, so it doesn't undo a zoom to "near me" or move
// the map when a reviewed store drops off it
function FitBounds({ stores, filter }: { stores: MapStore[]; filter: Set<number> }) {
  const map = useMap();
  useEffect(() => {
    if (stores.length > 0) {
      const bounds = L.latLngBounds(stores.map(s => [s.lat, s.lng]));
      map.fitBounds(bounds, { padding: [40, 40], maxZoom: 12 });
    }
  }, [map, filter]);
  return null;
}

// Zooms to the visitor's location, which the browser asks permission for on the first click
function LocateControl() {
  const map = useMap();
  const [here, setHere] = useState<[number, number] | null>(null);
  const [locating, setLocating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Clicks on the button shouldn't reach the map (a double click would zoom it)
  const control = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (control.current) L.DomEvent.disableClickPropagation(control.current);
  }, []);

  const locate = () => {
    setLocating(true);
    setError(null);
    locateVisitor()
      .then(({ lat, lng }) => {
        setHere([lat, lng]);
        map.flyTo([lat, lng], 10);
      })
      .catch((err: Error) => setError(err.message))
      .finally(() => setLocating(false));
  };

  return (
    <>
      <div className="leaflet-top leaflet-right">
        <div className="leaflet-control" ref={control}>
          <button type="button" className="map-locate" onClick={locate} disabled={locating}>
            {locating ? "Locating…" : "◎ Near me"}
          </button>
          {error && <div className="map-locate__error">{error}</div>}
        </div>
      </div>
      {here && (
        <CircleMarker center={here} radius={8} pathOptions={{ color: "#fff", weight: 2, fillColor: "#3b82f6", fillOpacity: 1 }}>
          <Popup>You are here</Popup>
        </CircleMarker>
      )}
    </>
  );
}

// City-level pins all land on the same city centre; fan them out on a small spiral
// (by store id, so positions are stable) so each one can be clicked.
function displayPosition(store: MapStore): [number, number] {
  if (store.geocode_status !== "approx") return [store.lat, store.lng];
  const angle = store.id * 2.39996; // golden angle
  const r = 0.004 * Math.sqrt((store.id % 25) + 1);
  return [store.lat + r * Math.sin(angle), store.lng + r * Math.cos(angle)];
}

// A store's unconfirmed brands, each with its own confirm and remove
function ReviewList({ store, brandNames, review }: {
  store: MapStore; brandNames: Map<number, string>; review: LinkReview;
}) {
  return (
    <>
      <div className="map-popup__address">Unconfirmed brands:</div>
      <ul className="map-popup__review">
        {store.brandIds.map(id => {
          const name = brandNames.get(id);
          return (
            <li key={id}>
              <span>{name}</span>
              <button type="button" disabled={review.busy} aria-label={`Confirm ${name}`} title="Confirm"
                onClick={() => review.decide([[id, store.id]], "confirmed")}>✓</button>
              <button type="button" disabled={review.busy} aria-label={`Remove ${name}`} title="Remove"
                onClick={() => {
                  if (confirm(`Remove ${name} from ${store.name}? Scrapes won't add it back.`)) review.decide([[id, store.id]], "removed");
                }}>✕</button>
            </li>
          );
        })}
      </ul>
      {store.brandIds.length > 1 && (
        <button type="button" className="map-popup__confirm-all" disabled={review.busy}
          onClick={() => review.decide(store.brandIds.map(id => [id, store.id]), "confirmed")}>
          Confirm all {store.brandIds.length}
        </button>
      )}
    </>
  );
}

interface Props {
  stores: MapStore[];
  brands: MapBrand[];
  review?: LinkReview;
}

export default function MapExplorerInner({ stores, brands, review }: Props) {
  const [selectedBrands, setSelectedBrands] = useState<Set<number>>(new Set());
  const [panelOpen, setPanelOpen] = useState(true);
  const [search, setSearch] = useState("");

  const toggleBrand = (id: number) => {
    setSelectedBrands(prev => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  };

  const clearFilters = () => setSelectedBrands(new Set());

  const filteredStores = useMemo(() => {
    if (selectedBrands.size === 0) return stores;
    return stores.filter(s =>
      s.brandIds.some(id => selectedBrands.has(id))
    );
  }, [stores, selectedBrands]);

  // Stores carry brand ids only; look names up here
  const brandNames = useMemo(() => new Map(brands.map(b => [b.id, b.name])), [brands]);

  const onlyBrand = selectedBrands.size === 1 ? brands.find(b => selectedBrands.has(b.id)) : undefined;

  const filteredBrands = useMemo(() => {
    const q = search.toLowerCase();
    return q ? brands.filter(b => b.name.toLowerCase().includes(q)) : brands;
  }, [brands, search]);

  const approxCount = useMemo(
    () => filteredStores.filter(s => s.geocode_status === "approx").length,
    [filteredStores],
  );

  const center: [number, number] = [39, -98]; // US center fallback

  return (
    <div className="map-explorer">
      {/* Filter Panel */}
      <div className={`map-explorer__panel ${panelOpen ? "" : "map-explorer__panel--collapsed"}`}>
        <div className="map-explorer__panel-header">
          <span className="map-explorer__panel-title">Filter by Brand</span>
          <button
            className="map-explorer__panel-toggle"
            onClick={() => setPanelOpen(p => !p)}
            aria-label={panelOpen ? "Collapse filters" : "Expand filters"}
          >
            {panelOpen ? "←" : "→"}
          </button>
        </div>

        {panelOpen && (
          <>
            <div className="map-explorer__count">
              <span>
                {filteredStores.length} store{filteredStores.length !== 1 ? "s" : ""}
                {approxCount > 0 && (
                  <span className="map-explorer__approx-note" title="Placed at the city centre because the exact address isn't known">
                    {" "}({approxCount} approx.)
                  </span>
                )}
              </span>
              {selectedBrands.size > 0 && (
                <button className="map-explorer__clear" onClick={clearFilters}>
                  Clear ({selectedBrands.size})
                </button>
              )}
            </div>

            {review && onlyBrand && filteredStores.length > 0 && (
              <button
                type="button"
                className="btn btn--outline map-explorer__confirm"
                disabled={review.busy}
                onClick={() => {
                  if (confirm(`Confirm ${onlyBrand.name} at all ${filteredStores.length} shops on this map?`)) {
                    review.decide(filteredStores.map(s => [onlyBrand.id, s.id]), "confirmed");
                  }
                }}
              >
                Confirm all {filteredStores.length} for {onlyBrand.name}
              </button>
            )}

            <input
              className="map-explorer__search input"
              type="text"
              placeholder="Search brands…"
              value={search}
              onChange={e => setSearch(e.target.value)}
            />

            <ul className="map-explorer__brand-list">
              {filteredBrands.map(brand => (
                <li key={brand.id}>
                  <label className="map-explorer__brand-item">
                    <input
                      type="checkbox"
                      checked={selectedBrands.has(brand.id)}
                      onChange={() => toggleBrand(brand.id)}
                    />
                    <span>{brand.name}</span>
                  </label>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>

      {/* Map */}
      <div className="map-explorer__map">
        <MapContainer center={center} zoom={4} style={{ height: "100%", width: "100%" }}>
          <TileLayer
            attribution={TILE_ATTRIBUTION}
            url={TILE_URL}
          />
          <FitBounds stores={filteredStores} filter={selectedBrands} />
          <LocateControl />
          {filteredStores.map(store => {
            const popup = (
              <Popup>
                <div className="map-popup">
                  <strong className="map-popup__name">{store.name}</strong>
                  <div className="map-popup__location">
                    {[store.city, store.region_label ?? store.state_region, store.country_label ?? store.country].filter(Boolean).join(", ")}
                  </div>
                  {store.address && (
                    <div className="map-popup__address">{store.address}</div>
                  )}
                  {store.geocode_status === "approx" && (
                    <div className="map-popup__approx">Approximate location — pinned to the city</div>
                  )}
                  {review && (
                    <ReviewList store={store} brandNames={brandNames} review={review} />
                  )}
                  {!review && store.brandIds.length > 0 && (
                    <div className="map-popup__brands">
                      {store.brandIds.map(id => (
                        <span key={id} className="map-popup__brand-tag">{brandNames.get(id)}</span>
                      ))}
                    </div>
                  )}
                  <a href={review ? `/admin/stores/${store.id}` : `/stores/${store.slug}`} className="map-popup__link">
                    {review ? "Edit store →" : "View store →"}
                  </a>
                </div>
              </Popup>
            );
            return store.geocode_status === "approx" ? (
              <CircleMarker
                key={store.id}
                center={displayPosition(store)}
                radius={7}
                pathOptions={approxPathOptions}
              >
                {popup}
              </CircleMarker>
            ) : (
              <Marker key={store.id} position={displayPosition(store)} icon={rivetIcon}>
                {popup}
              </Marker>
            );
          })}
        </MapContainer>
      </div>
    </div>
  );
}

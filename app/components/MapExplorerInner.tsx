import { useState, useMemo } from "react";
import { MapContainer, TileLayer, Marker, CircleMarker, Popup, useMap } from "react-leaflet";
import L from "leaflet";
import type { Brand, StoreWithBrands } from "~/lib/types";

delete (L.Icon.Default.prototype as any)._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon-2x.png",
  iconUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png",
  shadowUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png",
});

function FitBounds({ stores }: { stores: StoreWithBrands[] }) {
  const map = useMap();
  const valid = stores.filter(s => s.lat != null && s.lng != null);
  if (valid.length > 0) {
    const bounds = L.latLngBounds(valid.map(s => [s.lat!, s.lng!]));
    map.fitBounds(bounds, { padding: [40, 40], maxZoom: 12 });
  }
  return null;
}

// City-level pins all land on the same city centre; fan them out on a small spiral
// (by store id, so positions are stable) so each one can be clicked.
function displayPosition(store: StoreWithBrands): [number, number] {
  if (store.geocode_status !== "approx") return [store.lat!, store.lng!];
  const angle = store.id * 2.39996; // golden angle
  const r = 0.004 * Math.sqrt((store.id % 25) + 1);
  return [store.lat! + r * Math.sin(angle), store.lng! + r * Math.cos(angle)];
}

interface Props {
  stores: StoreWithBrands[];
  brands: Brand[];
}

export default function MapExplorerInner({ stores, brands }: Props) {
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
      s.brands.some(b => selectedBrands.has(b.id))
    );
  }, [stores, selectedBrands]);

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
            attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
            url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
          />
          <FitBounds stores={filteredStores} />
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
                  {store.brands.length > 0 && (
                    <div className="map-popup__brands">
                      {store.brands.map(b => (
                        <span key={b.id} className="map-popup__brand-tag">{b.name}</span>
                      ))}
                    </div>
                  )}
                  <a href={`/stores/${store.slug}`} className="map-popup__link">
                    View store →
                  </a>
                </div>
              </Popup>
            );
            return store.geocode_status === "approx" ? (
              <CircleMarker
                key={store.id}
                center={displayPosition(store)}
                radius={7}
                pathOptions={{ color: "#2B3A5C", weight: 2, dashArray: "3 3", fillColor: "#FDFAF5", fillOpacity: 0.9 }}
              >
                {popup}
              </CircleMarker>
            ) : (
              <Marker key={store.id} position={displayPosition(store)}>
                {popup}
              </Marker>
            );
          })}
        </MapContainer>
      </div>
    </div>
  );
}

import { MapContainer, TileLayer, Marker, Popup } from "react-leaflet";
import L from "leaflet";
import type { Store } from "~/lib/types";

// Fix Leaflet's broken default icon URLs when bundled with Vite
delete (L.Icon.Default.prototype as any)._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl:
    "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon-2x.png",
  iconUrl: "https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png",
  shadowUrl:
    "https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png",
});

interface Props {
  stores: Array<
    Pick<Store, "id" | "name" | "lat" | "lng" | "address" | "city" | "state_region" | "region_label" | "slug">
  >;
}

export default function StoreMapInner({ stores }: Props) {
  const validStores = stores.filter((s) => s.lat != null && s.lng != null);
  if (validStores.length === 0) return null;

  const center: [number, number] = [validStores[0].lat!, validStores[0].lng!];
  const zoom = validStores.length === 1 ? 13 : 5;

  return (
    <div className="map-container">
      <MapContainer center={center} zoom={zoom} style={{ height: "100%", width: "100%" }}>
        <TileLayer
          attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'
          url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
        />
        {validStores.map((store) => (
          <Marker key={store.id} position={[store.lat!, store.lng!]}>
            <Popup>
              <strong>{store.name}</strong>
              <br />
              {[store.city, store.region_label ?? store.state_region].filter(Boolean).join(", ")}
              {store.address && (
                <>
                  <br />
                  <span style={{ fontSize: "0.85em", color: "#555" }}>
                    {store.address}
                  </span>
                </>
              )}
              <br />
              <a href={`/stores/${store.slug}`} style={{ fontSize: "0.85em" }}>
                View store →
              </a>
            </Popup>
          </Marker>
        ))}
      </MapContainer>
    </div>
  );
}

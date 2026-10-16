import { MapContainer, TileLayer, Marker, Popup } from "react-leaflet";
import { TILE_ATTRIBUTION, TILE_URL, mutedRivetIcon, rivetIcon } from "./mapStyle";
import type { Store } from "~/lib/types";

interface Props {
  stores: Array<
    Pick<Store, "id" | "name" | "lat" | "lng" | "address" | "city" | "state_region" | "region_label" | "slug">
      // 0 = the store only carries collabs involving the brand; drawn as a muted pin
      & { mainline?: number }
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
          attribution={TILE_ATTRIBUTION}
          url={TILE_URL}
        />
        {validStores.map((store) => (
          <Marker key={store.id} position={[store.lat!, store.lng!]} icon={store.mainline === 0 ? mutedRivetIcon : rivetIcon}>
            <Popup>
              <div className="map-popup">
                <strong className="map-popup__name">{store.name}</strong>
                <div className="map-popup__location">
                  {[store.city, store.region_label ?? store.state_region].filter(Boolean).join(", ")}
                </div>
                {store.address && <div className="map-popup__address">{store.address}</div>}
                {store.mainline === 0 && <div className="map-popup__location">Collabs only</div>}
                <a href={`/stores/${store.slug}`} className="map-popup__link">
                  View store →
                </a>
              </div>
            </Popup>
          </Marker>
        ))}
      </MapContainer>
    </div>
  );
}

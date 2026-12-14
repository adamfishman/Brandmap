import { useEffect } from "react";
import { MapContainer, TileLayer, CircleMarker, Tooltip, useMap } from "react-leaflet";
import type { HomeCity } from "~/lib/db.server";
import { TILE_ATTRIBUTION, TILE_URL } from "./mapStyle";

interface Props {
  cities: HomeCity[];
  selected: HomeCity | null;
  onSelect: (city: HomeCity) => void;
}

// Bigger cities get bigger dots, but not so big that Japan turns into one blob
function radius(count: number) {
  return Math.min(18, 4 + Math.sqrt(count) * 1.1);
}

const sameCity = (a: HomeCity | null, b: HomeCity) => a !== null && a.city === b.city && a.country === b.country;

function FlyToSelected({ selected }: { selected: HomeCity | null }) {
  const map = useMap();
  useEffect(() => {
    if (!selected) return;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    map.flyTo([selected.lat, selected.lng], Math.max(map.getZoom(), 5), { animate: !reduce, duration: 0.8 });
  }, [map, selected?.city, selected?.country]);
  return null;
}

export default function HomeMapInner({ cities, selected, onSelect }: Props) {
  return (
    <div className="home-map__canvas">
      <MapContainer
        center={[30, 20]}
        zoom={2}
        minZoom={2}
        worldCopyJump
        scrollWheelZoom={false}
        style={{ height: "100%", width: "100%" }}
      >
        <TileLayer attribution={TILE_ATTRIBUTION} url={TILE_URL} />
        <FlyToSelected selected={selected} />
        {cities.map((c) => {
          const on = sameCity(selected, c);
          return (
            <CircleMarker
              key={`${c.country}:${c.city}`}
              center={[c.lat, c.lng]}
              radius={radius(c.count)}
              pathOptions={on
                ? { color: "#ECE6D8", weight: 3, fillColor: "#B5262F", fillOpacity: 1 }
                : { color: "#18233A", weight: 1.5, fillColor: "#D49A3A", fillOpacity: 0.85 }}
              eventHandlers={{ click: () => onSelect(c) }}
            >
              <Tooltip direction="top">{c.city}: {c.count.toLocaleString()} {c.count === 1 ? "shop" : "shops"}</Tooltip>
            </CircleMarker>
          );
        })}
      </MapContainer>
    </div>
  );
}

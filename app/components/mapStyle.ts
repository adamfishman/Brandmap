import L from "leaflet";

// Standard OpenStreetMap tiles (no API key), turned dark and tinted toward
// raw indigo in global.css (.leaflet-tile-pane).
export const TILE_URL = "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png";
export const TILE_ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';

// Copper rivet pin, drawn entirely in CSS (.rivet-pin)
export const rivetIcon = L.divIcon({
  className: "rivet-pin",
  iconSize: [18, 18],
  iconAnchor: [9, 9],
  popupAnchor: [0, -10],
});

// Store that only carries collabs involving the brand: dimmed rivet
export const mutedRivetIcon = L.divIcon({
  className: "rivet-pin rivet-pin--muted",
  iconSize: [14, 14],
  iconAnchor: [7, 7],
  popupAnchor: [0, -8],
});

// City-level (approximate) stores: dashed gold-thread ring
export const approxPathOptions: L.PathOptions = {
  color: "#D49A3A",
  weight: 2,
  dashArray: "3 3",
  fillColor: "#18233A",
  fillOpacity: 0.9,
};

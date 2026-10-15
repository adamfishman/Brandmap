import L from "leaflet";

// Dark basemap, tinted toward raw indigo in global.css (.leaflet-tile-pane).
export const TILE_URL = "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png";
export const TILE_ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/attributions">CARTO</a>';

// Copper rivet pin, drawn entirely in CSS (.rivet-pin)
export const rivetIcon = L.divIcon({
  className: "rivet-pin",
  iconSize: [18, 18],
  iconAnchor: [9, 9],
  popupAnchor: [0, -10],
});

// City-level (approximate) stores: dashed gold-thread ring
export const approxPathOptions: L.PathOptions = {
  color: "#D49A3A",
  weight: 2,
  dashArray: "3 3",
  fillColor: "#18233A",
  fillOpacity: 0.9,
};

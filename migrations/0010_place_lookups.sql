-- Destinations typed into the travel search that matched no city we have stores in, and where
-- OpenStreetMap says they are, so each is only looked up once (Nominatim's usage policy asks
-- for results to be cached). lat/lng are NULL when the lookup found nothing.
CREATE TABLE IF NOT EXISTS place_lookups (
  query_key    TEXT PRIMARY KEY,          -- the search as typed, lowercased, spaces collapsed
  lat          REAL,
  lng          REAL,
  label        TEXT,                      -- "Cortland, New York, United States"
  looked_up_at TEXT NOT NULL DEFAULT (datetime('now'))
);

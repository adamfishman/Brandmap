-- OpenStreetMap ids on stores (worker/geocode.ts, worker/duplicates.ts).
--   stores.osm_id: the shop's own OSM object, as "node/123", "way/456" or "relation/789".
-- Set when the nightly geocoder or the store website search finds the shop itself on
-- OpenStreetMap (a shop-like place whose name matches the store's); a search that only lands
-- on a street or a town leaves it NULL. Two live stores with the same id are offered on
-- /admin/duplicates as a review pair (R-osm).
-- No backfill and no index: adding a nullable column rewrites no rows, nothing looks stores up
-- by this id, and the duplicates check reads it with the active stores it already reads.
ALTER TABLE stores ADD COLUMN osm_id TEXT;

-- Add instagram_url to brands
ALTER TABLE brands ADD COLUMN instagram_url TEXT;

-- Add instagram_url and google_place_id to stores
ALTER TABLE stores ADD COLUMN instagram_url TEXT;
ALTER TABLE stores ADD COLUMN google_place_id TEXT;

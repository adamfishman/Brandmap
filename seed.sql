-- Brandmap Seed Data
-- Run after migrations: wrangler d1 execute brandmap --local --file=seed.sql

-- ─────────────────────────────────────────
-- BRANDS
-- ─────────────────────────────────────────
INSERT OR IGNORE INTO brands (name, slug, website_url, store_locator_url, scrape_strategy, sustainability_notes, tags) VALUES
(
  'Yuketen',
  'yuketen',
  'https://www.yuketen.com',
  'https://www.yuketen.com/stockists',
  'html_static',
  'Handcrafted footwear using vegetable-tanned leathers from the US, Italy, and Mexico. Each pair made by skilled artisans. Tanneries use natural and traditional methods.',
  '["footwear","heritage-american","handmade"]'
),
(
  'orSlow',
  'orslow',
  'https://orslow.jp',
  'https://orslow.jp/store/',
  'html_static',
  'Founded on slow fashion principles — garments made deliberately and slowly in Japan on vintage shuttle looms. Prioritizes durability and longevity over trends.',
  '["workwear","denim","japanese","slow-fashion"]'
),
(
  'Gitman Vintage',
  'gitman-vintage',
  'https://gitmanvintage.com',
  'https://gitmanvintage.com/pages/stockists',
  'html_static',
  'Made in the USA at a family-owned factory in Lafayette, TN. Heritage American shirting with generational craft.',
  '["shirting","heritage-american","made-in-usa"]'
),
(
  'Naked & Famous Denim',
  'naked-and-famous',
  'https://nakedandfamousdenim.com',
  'https://nakedandfamousdenim.com/pages/store-locator',
  'stockist_api',
  'Raw Japanese selvedge denim cut and sewn in Montreal. Uses fabric from Japan''s most renowned mills. No distressing — built to fade naturally.',
  '["denim","japanese-fabric","made-in-canada"]'
),
(
  'UES',
  'ues',
  'https://ues-mfg.com',
  NULL,
  'manual',
  'Japanese reproduction workwear and denim made in small batches using authentic vintage techniques. Extremely limited international distribution.',
  '["workwear","denim","japanese","repro"]'
),
(
  'Merz b. Schwanen',
  'merz-b-schwanen',
  'https://www.merzbschwanen.com',
  'https://www.merzbschwanen.com/pages/store-locator',
  'manual',
  'Revived German knitwear brand using 1920s–1950s circular loopwheel knitting machines. Organic cotton. Sustainable fabric blends. Family-run since revival.',
  '["knitwear","basics","german","loopwheel","sustainable"]'
),
(
  'Dehen 1920',
  'dehen-1920',
  'https://dehen1920.com',
  'https://dehen1920.com/pages/stockists',
  'html_static',
  'Portland, Oregon varsity and athletic jacket maker since 1920. Made in USA with domestic wool and leather. Century-old craft still operating.',
  '["outerwear","made-in-usa","heritage-american","varsity"]'
),
(
  'Hiroshi Kato',
  'hiroshi-kato',
  'https://hiroshikato.com',
  NULL,
  'manual',
  'Japanese-American denim brand using premium Japanese fabrics with thoughtful construction. Sustainability focus on fabric sourcing.',
  '["denim","japanese-fabric","contemporary"]'
),
(
  'Feit',
  'feit',
  'https://www.feitdirect.com',
  'https://support.feitdirect.com/hc/en-us/articles/202981075-Stockists',
  'html_static',
  'Handmade limited edition shoes using vegetable-tanned leather. Direct-to-consumer focused. Each pair sewn by hand.',
  '["footwear","handmade","vegetable-tanned","minimal"]'
),
(
  'Hender Scheme',
  'hender-scheme',
  'https://henderscheme.com',
  NULL,
  'manual',
  'Tokyo-based leather goods and footwear brand. Handmade in Asakusa, Tokyo''s historic leather district. Uses vegetable-tanned leather designed to age and patina. Sustainable off-cut leather program.',
  '["footwear","leather-goods","japanese","handmade","sustainable"]'
),
(
  'ONI Denim',
  'oni-denim',
  NULL,
  NULL,
  'manual',
  'Okayama denim house founded by Masao Oishi, a Japanese denim veteran since the Levi''s Japan era. Known for slubby, irregular fabrics woven slowly on vintage shuttle looms. Small runs; limited distribution via select retailers.',
  '["denim","japanese","okayama","selvedge"]'
),
(
  'Sugar Cane',
  'sugar-cane',
  'https://www.sugarcane.jp',
  'https://www.toyo-enterprise.co.jp/shoplist/',
  'html_static',
  'Flagship denim label of Toyo Enterprise (Tokyo, est. 1965), launched for the Japanese market in the 1970s. Known for blending sugar cane fiber with cotton in its denim. Vintage reproduction workwear made in Japan on shuttle looms.',
  '["denim","workwear","japanese","repro"]'
),
(
  'Studio D''Artisan',
  'studio-dartisan',
  'http://www.dartisan.co.jp',
  'http://www.dartisan.co.jp/shop/',
  'html_static',
  'Founded in Osaka in 1979 by Shigeharu Tagaki; the first of the "Osaka Five" denim brands. Reproduces vintage denim on old shuttle looms in Okayama with natural indigo dyeing.',
  '["denim","japanese","selvedge","osaka-five","natural-indigo"]'
);

-- ─────────────────────────────────────────
-- STORES
-- ─────────────────────────────────────────
INSERT OR IGNORE INTO stores (name, slug, address, city, state_region, country, postal_code, lat, lng, website_url, phone, hours, is_online_only) VALUES
(
  'Standard & Strange',
  'standard-and-strange',
  '755 Hearst Ave',
  'Berkeley',
  'CA',
  'US',
  '94710',
  37.8690670,
  -122.2999620,
  'https://www.standardandstrange.com',
  '+1 510-373-9696',
  '{"monday":"12:00–6:00 PM","tuesday":"12:00–6:00 PM","wednesday":"12:00–6:00 PM","thursday":"12:00–6:00 PM","friday":"12:00–6:00 PM","saturday":"12:00–6:00 PM","sunday":"12:00–6:00 PM"}',
  0
),
(
  'Independence',
  'independence-chicago',
  '1909 W Division St',
  'Chicago',
  'IL',
  'US',
  '60622',
  41.9029843,
  -87.6752728,
  'https://www.independencechicago.com',
  '+1 312-675-2105',
  '{"monday":"11:00 AM–6:00 PM","tuesday":"11:00 AM–6:00 PM","wednesday":"11:00 AM–6:00 PM","thursday":"11:00 AM–7:00 PM","friday":"11:00 AM–7:00 PM","saturday":"11:00 AM–7:00 PM","sunday":"11:00 AM–6:00 PM"}',
  0
),
(
  'Butterscotch LBC',
  'butterscotch-lbc',
  '132 Linden Ave',
  'Long Beach',
  'CA',
  'US',
  '90802',
  33.7687262,
  -118.1859116,
  'https://www.butterscotchlbc.com',
  '+1 562-432-9196',
  '{"monday":"Closed","tuesday":"12:00–7:00 PM","wednesday":"12:00–7:00 PM","thursday":"12:00–7:00 PM","friday":"12:00–7:00 PM","saturday":"12:00–7:00 PM","sunday":"1:00–5:00 PM"}',
  0
),
(
  'Snake Oil Provisions',
  'snake-oil-provisions',
  '5711 N Figueroa St',
  'Los Angeles',
  'CA',
  'US',
  '90042',
  34.1098916,
  -118.1925853,
  'https://www.snakoilprovisions.com',
  '+1 562-343-5139',
  '{"monday":"Closed","tuesday":"12:00–5:00 PM","wednesday":"12:00–5:00 PM","thursday":"12:00–5:00 PM","friday":"12:00–5:00 PM","saturday":"12:00–7:00 PM","sunday":"Closed"}',
  0
),
(
  'Milworks',
  'milworks',
  '143 N Broadway',
  'Milwaukee',
  'WI',
  'US',
  '53202',
  43.0312346,
  -87.9073077,
  'https://www.milworks.co',
  '+1 414-585-9496',
  '{"monday":"11:00 AM–5:00 PM","tuesday":"11:00 AM–5:00 PM","wednesday":"11:00 AM–5:00 PM","thursday":"11:00 AM–5:00 PM","friday":"11:00 AM–5:00 PM","saturday":"11:00 AM–5:00 PM","sunday":"11:00 AM–4:00 PM"}',
  0
),
(
  'FERA',
  'fera-columbus',
  '682 N High St',
  'Columbus',
  'OH',
  'US',
  '43215',
  39.9763107,
  -83.0031964,
  'https://www.fera.co',
  '+1 614-927-2393',
  '{"monday":"Closed","tuesday":"11:00 AM–6:00 PM","wednesday":"11:00 AM–6:00 PM","thursday":"11:00 AM–6:00 PM","friday":"11:00 AM–6:00 PM","saturday":"11:00 AM–6:00 PM","sunday":"11:00 AM–4:00 PM"}',
  0
),
(
  'Today Clothing',
  'today-clothing',
  '215 S 4th Ave',
  'Ann Arbor',
  'MI',
  'US',
  '48104',
  42.2799095,
  -83.7471960,
  'https://www.todayclothing.com',
  '+1 734-548-8301',
  '{"monday":"12:00–7:00 PM","tuesday":"12:00–7:00 PM","wednesday":"12:00–7:00 PM","thursday":"12:00–7:00 PM","friday":"12:00–7:00 PM","saturday":"12:00–7:00 PM","sunday":"12:00–7:00 PM"}',
  0
),
(
  'Iron Shop Provisions',
  'iron-shop-provisions',
  '625 Broad St',
  'Lake Charles',
  'LA',
  'US',
  '70601',
  30.2287076,
  -93.2116758,
  'https://www.ironshopprovisions.com',
  '+1 337-540-2265',
  '{"monday":"10:00 AM–3:30 PM","tuesday":"10:00 AM–5:00 PM","wednesday":"10:00 AM–5:00 PM","thursday":"10:00 AM–5:00 PM","friday":"10:00 AM–5:00 PM","saturday":"Closed","sunday":"Closed"}',
  0
),
(
  'Stag Provisions',
  'stag-provisions-austin',
  '1423 S Congress Ave',
  'Austin',
  'TX',
  'US',
  '78704',
  30.2489584,
  -97.7496467,
  'https://www.stagprovisions.com',
  '+1 512-373-7824',
  '{"monday":"10:00 AM–7:00 PM","tuesday":"10:00 AM–7:00 PM","wednesday":"10:00 AM–7:00 PM","thursday":"10:00 AM–7:00 PM","friday":"10:00 AM–8:00 PM","saturday":"10:00 AM–8:00 PM","sunday":"10:00 AM–6:00 PM"}',
  0
);

-- ─────────────────────────────────────────
-- BRAND <-> STORE LINKS
-- Based on confirmed stockist pages and reviews
-- ─────────────────────────────────────────

-- Standard & Strange (Berkeley) — known for Japanese/heritage
INSERT OR IGNORE INTO brand_stores (brand_id, store_id, confirmed, source)
SELECT b.id, s.id, 1, 'seed'
FROM brands b, stores s
WHERE b.slug IN ('yuketen','orslow','naked-and-famous','merz-b-schwanen','hiroshi-kato','hender-scheme')
  AND s.slug = 'standard-and-strange';

-- Independence (Chicago) — confirmed Dehen, heritage focus
INSERT OR IGNORE INTO brand_stores (brand_id, store_id, confirmed, source)
SELECT b.id, s.id, 1, 'seed'
FROM brands b, stores s
WHERE b.slug IN ('dehen-1920','orslow','gitman-vintage','merz-b-schwanen','naked-and-famous')
  AND s.slug = 'independence-chicago';

-- Butterscotch LBC — selvedge denim focus
INSERT OR IGNORE INTO brand_stores (brand_id, store_id, confirmed, source)
SELECT b.id, s.id, 1, 'seed'
FROM brands b, stores s
WHERE b.slug IN ('naked-and-famous','hiroshi-kato','ues')
  AND s.slug = 'butterscotch-lbc';

-- Snake Oil Provisions — Japanese denim, Alden-adjacent footwear
INSERT OR IGNORE INTO brand_stores (brand_id, store_id, confirmed, source)
SELECT b.id, s.id, 1, 'seed'
FROM brands b, stores s
WHERE b.slug IN ('yuketen','orslow','naked-and-famous','ues')
  AND s.slug = 'snake-oil-provisions';

-- Milworks — heritage menswear
INSERT OR IGNORE INTO brand_stores (brand_id, store_id, confirmed, source)
SELECT b.id, s.id, 1, 'seed'
FROM brands b, stores s
WHERE b.slug IN ('dehen-1920','gitman-vintage','merz-b-schwanen','naked-and-famous')
  AND s.slug = 'milworks';

-- FERA Columbus — denim specialist, sustainability-focused
INSERT OR IGNORE INTO brand_stores (brand_id, store_id, confirmed, source)
SELECT b.id, s.id, 1, 'seed'
FROM brands b, stores s
WHERE b.slug IN ('naked-and-famous','hiroshi-kato','orslow','ues','merz-b-schwanen')
  AND s.slug = 'fera-columbus';

-- Today Clothing Ann Arbor — confirmed orSlow per reviews
INSERT OR IGNORE INTO brand_stores (brand_id, store_id, confirmed, source)
SELECT b.id, s.id, 1, 'seed'
FROM brands b, stores s
WHERE b.slug IN ('orslow','merz-b-schwanen','hender-scheme','hiroshi-kato')
  AND s.slug = 'today-clothing';

-- Iron Shop Provisions — Japanese denim specialist per Dehen stockist page
INSERT OR IGNORE INTO brand_stores (brand_id, store_id, confirmed, source)
SELECT b.id, s.id, 1, 'seed'
FROM brands b, stores s
WHERE b.slug IN ('dehen-1920','naked-and-famous','ues','merz-b-schwanen','gitman-vintage')
  AND s.slug = 'iron-shop-provisions';

-- Stag Provisions Austin — curated menswear
INSERT OR IGNORE INTO brand_stores (brand_id, store_id, confirmed, source)
SELECT b.id, s.id, 1, 'seed'
FROM brands b, stores s
WHERE b.slug IN ('dehen-1920','gitman-vintage','merz-b-schwanen','yuketen')
  AND s.slug = 'stag-provisions-austin';

-- ─────────────────────────────────────────
-- ONI Denim / Sugar Cane retailers
-- ─────────────────────────────────────────
INSERT OR IGNORE INTO stores (name, slug, address, city, state_region, country, postal_code, lat, lng, website_url, phone, is_online_only) VALUES
('Urahara', 'urahara-melbourne', '78 Smith St', 'Collingwood', 'VIC', 'AU', '3066', -37.8045, 144.9837, 'https://urahara-store.com', NULL, 0),
('Hinoya', 'hinoya-ueno-tokyo', '6-10-14 Ueno, Taito-ku', 'Tokyo', 'Tokyo', 'JP', '110-0005', 35.7098, 139.7742, 'https://hinoya.shop', NULL, 0),
('Self Edge', 'self-edge-new-york', '157 Orchard St', 'New York', 'NY', 'US', '10002', 40.7212, -73.9887, 'https://www.selfedge.com', '+1 212-388-0079', 0);

-- Urahara (exclusive AU stockist) and Hinoya Ueno carry ONI
INSERT OR IGNORE INTO brand_stores (brand_id, store_id, confirmed, source)
SELECT b.id, s.id, 1, 'seed'
FROM brands b, stores s
WHERE b.slug = 'oni-denim'
  AND s.slug IN ('urahara-melbourne','hinoya-ueno-tokyo');

-- Hinoya Ueno and Self Edge NYC carry Sugar Cane
INSERT OR IGNORE INTO brand_stores (brand_id, store_id, confirmed, source)
SELECT b.id, s.id, 1, 'seed'
FROM brands b, stores s
WHERE b.slug = 'sugar-cane'
  AND s.slug IN ('hinoya-ueno-tokyo','self-edge-new-york');

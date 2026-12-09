-- brandMatchKey now also drops a suffix run into the name ("Omotodenim" = "Omoto Denim",
-- app/lib/match.ts FUSED_BRAND_SUFFIXES). Brand keys that end in one of those suffixes are
-- cleared so the daily match_keys backfill (worker/maintenance.ts) recomputes them; most come
-- back unchanged. /admin/duplicates computes cleared keys itself, so it's whole meanwhile.
UPDATE brands SET match_key = NULL
WHERE match_key LIKE '%clothing' OR match_key LIKE '%apparel' OR match_key LIKE '%company'
   OR match_key LIKE '%official' OR match_key LIKE '%studio' OR match_key LIKE '%denim' OR match_key LIKE '%mfg';

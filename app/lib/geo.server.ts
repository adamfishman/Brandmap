// Country and region normalization.
//
// Stores keep `country` as an ISO 3166-1 alpha-2 code ("US", "JP") and
// `state_region` as the ISO 3166-2 subdivision code *without* the country
// prefix ("NY" for US-NY, "13" for JP-13, "IDF" for FR-IDF). Nested
// subdivisions (French departments, Italian provinces, Spanish provinces) are
// rolled up to their top-level region so grouping stays consistent.
//
// Server-only: the ISO 3166-2 table is ~350KB and must not reach the client.

import { iso31661 } from "iso-3166/1.js";
import { iso31661Alpha3ToAlpha2 } from "iso-3166/1-a3-to-1-a2.js";
import { iso31662 } from "iso-3166/2.js";

// ── Name keys ────────────────────────────────────────────────

// Words that ISO names and scraped values add or drop inconsistently
// ("Beijing Shi", "Seoul-teukbyeolsi", "Uppsala län", "Region Hovedstaden").
const NOISE_WORDS = new Set([
  "shi", "sheng", "si", "do", "teukbyeolsi", "gwangyeoksi", "teukbyeoljachisi", "teukbyeoljachido",
  "lan", "region", "prefecture", "province", "state", "county", "oblast", "kraj", "canton",
]);

function baseKey(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/['’`.]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// Name variants an input or ISO name should match under.
function nameKeys(name: string): string[] {
  const keys = new Set<string>();
  // "Madrid, Comunidad de" / "Praha, Hlavní město" / "Korea, Republic of"
  for (const part of [name, name.split(",")[0]]) {
    const k = baseKey(part);
    if (!k) continue;
    keys.add(k);
    const stripped = k.split(" ").filter((w) => !NOISE_WORDS.has(w)).join(" ");
    if (stripped) keys.add(stripped);
  }
  return [...keys];
}

// ── Countries ────────────────────────────────────────────────

const englishRegionNames = new Intl.DisplayNames(["en"], { type: "region" });

// Display overrides where Intl's English name is not what people expect
const COUNTRY_DISPLAY: Record<string, string> = {
  HK: "Hong Kong",
  MO: "Macao",
};

const COUNTRY_ALIASES: Record<string, string> = {
  "usa": "US",
  "united states of america": "US",
  "america": "US",
  "uk": "GB",
  "great britain": "GB",
  "britain": "GB",
  "england": "GB",
  "scotland": "GB",
  "wales": "GB",
  "northern ireland": "GB",
  "korea": "KR",
  "republic of korea": "KR",
  "holland": "NL",
  "the netherlands": "NL",
  "czech republic": "CZ",
  "turkey": "TR",
  "uae": "AE",
  "vietnam": "VN",
  "macau": "MO",
};

const COUNTRY_CODES = new Set(iso31661.map((c) => c.alpha2));

let countryIndex: Map<string, string> | null = null;
function getCountryIndex(): Map<string, string> {
  if (countryIndex) return countryIndex;
  const index = new Map<string, string>();
  // Shortened keys ("Korea" from "Korea, Republic of") can point at several
  // countries; only keep the ones that are unambiguous.
  const derived = new Map<string, Set<string>>();
  for (const c of iso31661) {
    for (const name of [c.name, englishRegionNames.of(c.alpha2) ?? "", COUNTRY_DISPLAY[c.alpha2] ?? ""]) {
      if (!name) continue;
      index.set(baseKey(name), c.alpha2);
      for (const k of nameKeys(name)) {
        const codes = derived.get(k) ?? new Set();
        codes.add(c.alpha2);
        derived.set(k, codes);
      }
    }
  }
  for (const [k, codes] of derived) {
    if (codes.size === 1 && !index.has(k)) index.set(k, [...codes][0]);
  }
  for (const [alias, code] of Object.entries(COUNTRY_ALIASES)) index.set(alias, code);
  return (countryIndex = index);
}

/** ISO 3166-1 alpha-2 code for a country code, alpha-3 code or name; null if unrecognized. */
export function normalizeCountry(input: string | null | undefined): string | null {
  const raw = (input ?? "").trim();
  if (!raw) return null;
  const upper = raw.toUpperCase();
  if (upper.length === 2 && COUNTRY_CODES.has(upper)) return upper;
  if (upper === "UK") return "GB";
  if (upper.length === 3 && iso31661Alpha3ToAlpha2[upper]) return iso31661Alpha3ToAlpha2[upper];
  const index = getCountryIndex();
  for (const k of nameKeys(raw)) {
    const code = index.get(k);
    if (code) return code;
  }
  return null;
}

export function countryName(code: string): string {
  if (COUNTRY_DISPLAY[code]) return COUNTRY_DISPLAY[code];
  if (!COUNTRY_CODES.has(code)) return code;
  return englishRegionNames.of(code) ?? code;
}

export function countryOptions(): { code: string; name: string }[] {
  return iso31661
    .map((c) => ({ code: c.alpha2, name: countryName(c.alpha2) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// ── Regions (ISO 3166-2) ─────────────────────────────────────

// English names for subdivisions whose ISO name is in the local language
// (Japanese prefectures use Kunrei romanization in ISO: "Aiti", "Hukuoka").
// The first name listed for a code is also its display label.
const REGION_ALIASES: Record<string, Record<string, string>> = {
  AE: { "Dubai": "DU", "Abu Dhabi": "AZ", "Sharjah": "SH" },
  AT: { "Vienna": "9", "Tyrol": "7", "Upper Austria": "4", "Lower Austria": "3", "Styria": "6", "Carinthia": "2" },
  BE: { "Brussels": "BRU", "Flanders": "VLG", "Wallonia": "WAL" },
  CH: { "Geneva": "GE", "Lucerne": "LU", "Zurich": "ZH", "Basel": "BS" },
  CN: { "Hong Kong": "HK" },
  CZ: { "Prague": "10" },
  DE: {
    "Bavaria": "BY", "Hesse": "HE", "Lower Saxony": "NI", "North Rhine-Westphalia": "NW",
    "Rhineland-Palatinate": "RP", "Saxony": "SN", "Saxony-Anhalt": "ST", "Thuringia": "TH",
  },
  DK: {
    "Capital Region": "84", "Capital Region of Denmark": "84", "Zealand": "85",
    "Southern Denmark": "83", "Central Denmark": "82", "North Denmark": "81",
  },
  ES: { "Madrid": "MD", "Catalonia": "CT", "Andalusia": "AN", "Basque Country": "PV", "Valencia": "VC" },
  FR: {
    "Brittany": "BRE", "Normandy": "NOR", "Burgundy-Franche-Comté": "BFC",
    "Provence-Alpes-Côte d'Azur": "PAC", "Corsica": "20R",
  },
  ID: { "Jakarta": "JK", "Bali": "BA" },
  IT: {
    "Lombardy": "25", "Tuscany": "52", "Piedmont": "21", "Sicily": "82", "Sardinia": "88",
    "Apulia": "75", "Aosta Valley": "23", "Trentino-South Tyrol": "32",
  },
  JP: {
    "Hokkaido": "01", "Aomori": "02", "Iwate": "03", "Miyagi": "04", "Akita": "05", "Yamagata": "06",
    "Fukushima": "07", "Ibaraki": "08", "Tochigi": "09", "Gunma": "10", "Saitama": "11", "Chiba": "12",
    "Tokyo": "13", "Kanagawa": "14", "Niigata": "15", "Toyama": "16", "Ishikawa": "17", "Fukui": "18",
    "Yamanashi": "19", "Nagano": "20", "Gifu": "21", "Shizuoka": "22", "Aichi": "23", "Mie": "24",
    "Shiga": "25", "Kyoto": "26", "Osaka": "27", "Hyogo": "28", "Nara": "29", "Wakayama": "30",
    "Tottori": "31", "Shimane": "32", "Okayama": "33", "Hiroshima": "34", "Yamaguchi": "35", "Tokushima": "36",
    "Kagawa": "37", "Ehime": "38", "Kochi": "39", "Fukuoka": "40", "Saga": "41", "Nagasaki": "42",
    "Kumamoto": "43", "Oita": "44", "Miyazaki": "45", "Kagoshima": "46", "Okinawa": "47",
  },
  MX: { "Mexico City": "CMX", "CDMX": "CMX" },
  MY: { "Johor": "01", "Johor Darul Ta'zim": "01", "Kuala Lumpur": "14" },
  NL: { "North Holland": "NH", "South Holland": "ZH", "North Brabant": "NB" },
  PH: { "Metro Manila": "00" },
  SE: { "Stockholm": "AB", "Västra Götaland": "O", "Skåne": "M", "Uppsala": "C" },
  TH: { "Bangkok": "10" },
  TW: { "Taipei": "TPE", "New Taipei": "NWT" },
};

// Countries where the subdivision code is the everyday label ("Portland, OR")
const LABEL_BY_CODE = new Set(["US", "CA", "AU"]);

interface RegionEntry {
  code: string; // suffix only, e.g. "13"
  name: string; // ISO name
  topLevel: boolean;
  parent: string; // suffix of the parent subdivision when nested
}

interface CountryRegions {
  byCode: Map<string, RegionEntry>;
  byName: Map<string, RegionEntry[]>;
}

let regionIndex: Map<string, CountryRegions> | null = null;
function getRegionIndex(): Map<string, CountryRegions> {
  if (regionIndex) return regionIndex;
  const index = new Map<string, CountryRegions>();
  const regions = (country: string) => {
    let r = index.get(country);
    if (!r) index.set(country, (r = { byCode: new Map(), byName: new Map() }));
    return r;
  };
  for (const e of iso31662) {
    const country = e.code.slice(0, 2);
    const entry: RegionEntry = {
      code: e.code.slice(3),
      name: e.name,
      topLevel: e.parent === country,
      parent: e.parent.slice(3),
    };
    const r = regions(country);
    r.byCode.set(entry.code, entry);
    for (const k of nameKeys(e.name)) {
      const list = r.byName.get(k) ?? [];
      list.push(entry);
      r.byName.set(k, list);
    }
  }
  for (const [country, aliases] of Object.entries(REGION_ALIASES)) {
    const r = regions(country);
    for (const [alias, code] of Object.entries(aliases)) {
      const entry = r.byCode.get(code);
      if (!entry) throw new Error(`REGION_ALIASES: ${country}-${code} is not an ISO 3166-2 code`);
      // Aliases are authoritative: they replace whatever the ISO names matched
      for (const k of nameKeys(alias)) r.byName.set(k, [entry]);
    }
  }
  return (regionIndex = index);
}

function rollUp(r: CountryRegions, entry: RegionEntry): RegionEntry {
  let e = entry;
  for (let i = 0; i < 3 && !e.topLevel; i++) {
    const parent = r.byCode.get(e.parent);
    if (!parent) break;
    e = parent;
  }
  return e;
}

/**
 * ISO 3166-2 subdivision code (without the country prefix) for a region code
 * or name within `country`; null if unrecognized or ambiguous.
 */
export function normalizeRegion(country: string, input: string | null | undefined): string | null {
  const raw = (input ?? "").trim();
  if (!raw) return null;
  const r = getRegionIndex().get(country);
  if (!r) return null;

  // Codes: "NY", "us-ny", "13", "JP-13"
  const upper = raw.toUpperCase().replace(/\s+/g, "");
  const code = upper.startsWith(`${country}-`) ? upper.slice(3) : upper;
  const byCode = r.byCode.get(code);
  if (byCode) return rollUp(r, byCode).code;

  for (const k of nameKeys(raw)) {
    const matches = r.byName.get(k);
    if (!matches) continue;
    const top = [...new Set(matches.map((m) => rollUp(r, m)))];
    if (top.length === 1) return top[0].code;
  }
  return null;
}

/** Human-readable label for a stored region code, e.g. "OR", "Tokyo", "Île-de-France". */
export function regionLabel(country: string, code: string | null | undefined): string | null {
  if (!code) return null;
  if (LABEL_BY_CODE.has(country)) return code;
  const english = Object.entries(REGION_ALIASES[country] ?? {}).find(([, c]) => c === code);
  if (english) return english[0];
  const entry = getRegionIndex().get(country)?.byCode.get(code);
  if (!entry) return code; // legacy free-text value
  return cleanIsoName(country, entry.name);
}

function cleanIsoName(country: string, name: string): string {
  let n = name.split(",")[0].trim();
  if (country === "KR") n = n.replace(/-(teukbyeolsi|gwangyeoksi|teukbyeoljachisi|teukbyeoljachido|do)$/, "");
  if (country === "CN") n = n.replace(/ (Shi|Sheng|Zizhiqu)$/, "");
  return n;
}

/** Full ISO 3166-2 codes ("JP-13") whose name matches a free-text search. */
export function findRegionsByName(query: string): string[] {
  const keys = nameKeys(query);
  const found = new Set<string>();
  for (const [country, r] of getRegionIndex()) {
    for (const k of keys) {
      for (const m of r.byName.get(k) ?? []) found.add(`${country}-${rollUp(r, m).code}`);
    }
  }
  return [...found];
}

// ── Whole-location normalization ─────────────────────────────

export interface NormalizedLocation {
  country: string;
  state_region: string | null;
  /** Raw inputs that could not be mapped to an ISO code */
  unresolved: { country?: string; state_region?: string };
}

/**
 * Normalize a scraped or submitted location. Unrecognized values are kept
 * (trimmed) rather than dropped, and reported in `unresolved` so callers
 * can reject them (admin forms) or log them (scraper).
 */
export function normalizeLocation(
  input: { country?: string | null; state_region?: string | null },
  defaultCountry = "US",
): NormalizedLocation {
  const unresolved: NormalizedLocation["unresolved"] = {};
  const rawCountry = (input.country ?? "").trim();
  const rawRegion = (input.state_region ?? "").trim();

  let country = normalizeCountry(rawCountry);
  if (!country) {
    if (rawCountry) unresolved.country = rawCountry;
    country = rawCountry || defaultCountry;
  }

  let state_region: string | null = null;
  if (rawRegion) {
    state_region = normalizeRegion(country, rawRegion);
    if (!state_region) {
      unresolved.state_region = rawRegion;
      state_region = rawRegion;
    }
  }

  return { country, state_region, unresolved };
}

/** Adds display labels for a store's country and region. */
export function withGeoLabels<T extends { country: string; state_region: string | null }>(
  store: T,
): T & { country_label: string; region_label: string | null } {
  return {
    ...store,
    country_label: countryName(store.country),
    region_label: regionLabel(store.country, store.state_region),
  };
}

/**
 * Validate the country and state/region fields of an admin store form.
 * Admins must pick a known country and a region that maps to an ISO code.
 */
export function parseLocationForm(
  form: FormData,
): { country: string; state_region: string | undefined } | { error: string } {
  const rawCountry = String(form.get("country") || "").trim();
  const rawRegion = String(form.get("state_region") || "").trim();
  const country = normalizeCountry(rawCountry);
  if (!country) return { error: `Unrecognized country "${rawCountry}".` };
  if (!rawRegion) return { country, state_region: undefined };
  const state_region = normalizeRegion(country, rawRegion);
  if (!state_region) {
    return {
      error: `"${rawRegion}" isn't a recognized region of ${countryName(country)}. ` +
        `Use the region's name or its ISO 3166-2 code (e.g. NY, ON, Tokyo, Bavaria).`,
    };
  }
  return { country, state_region };
}

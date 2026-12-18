// Match keys: the forms store and brand names are compared under to find duplicates.
//
// Sources spell the same shop or brand many ways: "Drake's" / "DRAKES", "Full Count" /
// "Fullcount", "Malm&ouml;" / "Malmö", "Praha 1" / "Prague". Slugs can't be used for
// this: slugify() turns an apostrophe into a word break ("drake-s"), drops accented
// letters, and the store slug embeds the city. Keys are stored on the row
// (stores.match_key, stores.city_key, brands.match_key) so lookups can use an index.

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", quot: "\"", apos: "'", nbsp: " ", lt: "<", gt: ">", rsquo: "'", lsquo: "'",
  ndash: "-", mdash: "-", hellip: "...",
};

// Combining marks for accented named entities: "&ouml;" is "o" + U+0308
const ENTITY_MARKS: Record<string, string> = {
  uml: "\u0308", acute: "\u0301", grave: "\u0300", circ: "\u0302", tilde: "\u0303", ring: "\u030A", cedil: "\u0327",
};

// "&ouml;" -> "ö", "&#246;" -> "ö", "&amp;" -> "&", in one pass so "&amp;ouml;" stays "&ouml;"
export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    const lower = e.toLowerCase();
    if (lower in NAMED_ENTITIES) return NAMED_ENTITIES[lower];
    const accented = /^([a-z])(uml|acute|grave|circ|tilde|ring|cedil)$/i.exec(e);
    if (accented) return (accented[1] + ENTITY_MARKS[accented[2].toLowerCase()]).normalize("NFC");
    if (e === "oslash") return "ø";
    if (e === "Oslash") return "Ø";
    if (lower === "szlig") return "ß";
    return m;
  });
}

// UTF-8 read as Latin-1/Windows-1252: "DRINKWATERâ€™S", "ZÃ¼rich". Punctuation is exact
// three-character sequences (escaped so they can't be mistyped); a looser "â€" would eat
// the start of a dash or ellipsis.
const MOJIBAKE: [RegExp, string][] = [
  [/\u00e2\u20ac\u2122|\u00e2\u20ac\u02dc/g, "'"],      // ’ ‘
  [/\u00e2\u20ac\u0153|\u00e2\u20ac\u009d/g, "\""],     // “ ”
  [/\u00e2\u20ac\u201c|\u00e2\u20ac\u201d/g, "-"],       // – —
  [/\u00e2\u20ac\u00a6/g, "..."],                       // …
  [/\u00e2\u20ac\u00a2/g, "\u2022"],                     // •
  [/Ã¤/g, "ä"], [/Ã¶/g, "ö"], [/Ã¼/g, "ü"], [/Ã„/g, "Ä"], [/Ã–/g, "Ö"], [/Ãœ/g, "Ü"],
  [/ÃŸ/g, "ß"], [/Ã©/g, "é"], [/Ã¨/g, "è"], [/Ã¡/g, "á"], [/Ã\u00a0/g, "à"], [/Ã³/g, "ó"],
  [/Ã±/g, "ñ"], [/Ã§/g, "ç"], [/Ã¥/g, "å"], [/Ã¸/g, "ø"], [/Ã¦/g, "æ"],
];

export function repairMojibake(s: string): string {
  if (!/[ÃÂâ]/.test(s)) return s;
  let out = s;
  for (const [re, to] of MOJIBAKE) out = out.replace(re, to);
  return out.replace(/Â(?=[\s ])/g, "");
}

// Letters NFKD doesn't split into base + mark
const LETTER_FOLDS: Record<string, string> = {
  "ß": "ss", "æ": "ae", "ø": "o", "œ": "oe", "ł": "l", "đ": "d", "ð": "d", "þ": "th", "ı": "i",
};

interface FoldOptions {
  // Dots inside a word: "drop" joins "NN.07" -> "nn07"; "space" splits "St.Petersburg"
  dots: "drop" | "space";
}

// Lowercase words, accents and entities folded, "&"/"+" read as "and". Letters of other
// scripts (kanji, hangul) are kept, so a non-Latin name still has a key.
function foldWords(input: string, { dots }: FoldOptions): string[] {
  const s = repairMojibake(decodeEntities(input))
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[ßæøœłđðþı]/g, (c) => LETTER_FOLDS[c])
    .replace(/['’‘`´]/g, "")
    .replace(/\./g, dots === "drop" ? "" : " ")
    .replace(/\s*[&+]\s*/g, " and ");
  return s.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

function isLatin(word: string): boolean {
  return /^[a-z0-9]+$/.test(word);
}

// ── Brands ───────────────────────────────────────────────────

// Trailing words brands drop inconsistently ("Naked & Famous Denim", "UES Mfg")
const BRAND_SUFFIXES = new Set([
  "denim", "clothing", "apparel", "co", "company", "mfg", "inc", "ltd", "official", "studio", "japan", "usa",
]);

// Hyphenated brand key: words kept apart so a collab or a longer name can be matched
// word by word ("mm6" is a word prefix of "mm6-maison-margiela"). Latin letters only,
// as slugs are: a name with no Latin letters has no key and isn't tracked.
export function brandWordKey(name: string): string {
  const words = foldWords(name, { dots: "drop" }).filter(isLatin);
  if (words[0] === "the" && words.length > 1) words.shift();
  if (words.length > 1 && BRAND_SUFFIXES.has(words[words.length - 1])) words.pop();
  return words.join("-").slice(0, 80);
}

// Suffixes also dropped when run into the last word ("Omotodenim" = "Omoto Denim"). Only
// long, distinctive ones: "co", "inc" or "japan" end ordinary words ("Disco", "Marco").
const FUSED_BRAND_SUFFIXES = ["clothing", "apparel", "company", "official", "studio", "denim", "mfg"];

// Brand key with the word breaks removed too: "Full Count" = "Fullcount",
// "Merz b. Schwanen" = "MerzbSchwanen". Stored as brands.match_key.
export function brandMatchKey(name: string): string | null {
  return joinBrandWords(brandWordKey(name).split("-"));
}

function joinBrandWords(words: string[]): string | null {
  const last = words[words.length - 1];
  const fused = FUSED_BRAND_SUFFIXES.find((s) => last.endsWith(s));
  // At least three letters left, so the brand's own name is still there
  if (fused && /[a-z].*[a-z].*[a-z]/.test(last.slice(0, -fused.length))) {
    words[words.length - 1] = last.slice(0, -fused.length);
  }
  return words.join("") || null;
}

// Whether two brands with the same match key are spelled the same apart from spacing,
// punctuation and a separate suffix word, so they can be merged without a look. False when
// only a suffix run into the name matched them: "MINEDENIM" and "MINE" may be different brands.
export function sameBrandSpelling(a: string, b: string): boolean {
  return brandWordKey(a).replace(/-/g, "") === brandWordKey(b).replace(/-/g, "");
}

// ── Brand lines ──────────────────────────────────────────────

// Trailing words that name a line, a range or the company rather than the brand: stores list
// "CFCL Womens", "Red Wing Shoes", "J.Press Originals", "Sugar Cane & Co." for brands we have.
// Learned words (brand_line_words, from past merges) are added to these.
export const LINE_WORDS: ReadonlySet<string> = new Set([
  "mens", "men", "womens", "women", "woman", "man", "ladies", "kids", "kid", "boys", "girls", "unisex", "homme", "femme",
  "shoes", "shoe", "boots", "footwear", "socks", "eyewear", "eyeglasses", "sunglasses", "knitwear", "knit", "knits",
  "leather", "leathers", "hats", "bags", "sportswear", "workwear", "outerwear", "accessories",
  "originals", "original", "archive", "archives", "limited", "edition", "running", "golf", "collection",
  "preorder", "preorders", "pre", "order", "orders", "sale", "sales", "event",
  "bros", "brothers", "sons", "co", "company", "ltd", "inc", "mfg", "clothing", "apparel", "woolen", "mills",
]);
const SEASON_CODE = /^(aw|ss|fw|sp|su|fa|pf|ho)\d{2,4}$/;
const YEAR = /^(18|19|20)\d{2}$/;
const NO_WORDS: ReadonlySet<string> = new Set();

// The brand a line's name belongs to, as a match key: "CFCL Womens" -> "cfcl", "Finamore 1925" ->
// "finamore", "Alden for The Bureau" -> "alden", "Chimala (Noriko Machida)" -> "chimala", "Coherence
// AW26 Sales Event" -> "coherence", and a store's index letter: "C Clarks" -> "clarks". Null when
// nothing was dropped or too little is left, so it's only ever a second try after brandMatchKey.
export function brandLineKey(name: string, learned: ReadonlySet<string> = NO_WORDS): string | null {
  const trimmed = name.replace(/\([^)]*\)/g, " ").replace(/^(.*\S)\s+(?:for|by)\s+\S.*$/i, "$1");
  const words = brandWordKey(trimmed).split("-").filter(Boolean);
  // brandWordKey has already dropped a last "co": "Sugar Cane & Co." is "sugar-cane-and" here
  if (words.length > 1 && words[words.length - 1] === "and") words.pop();
  if (words.length > 1 && words[0].length === 1 && words[1].startsWith(words[0])) words.shift();
  const isLine = (w: string) => LINE_WORDS.has(w) || learned.has(w) || SEASON_CODE.test(w) || YEAR.test(w);
  while (words.length > 1 && isLine(words[words.length - 1])) {
    words.pop();
    // "and" is only dropped with the word after it: "Morris and Sons", "Sugar Cane and Co"
    if (words.length > 1 && words[words.length - 1] === "and") words.pop();
  }
  const key = words.length ? joinBrandWords(words) : null;
  if (!key || key.length < 3) return null;
  return key === brandMatchKey(name) ? null : key;
}

// A store's styled letters read as digits: "LEf1JE" -> "lefije", "NEU1RALWORKS" -> "neutralworks".
// Only a digit between two letters is read, so "Finamore 1925" and "NN07" give nothing. At most
// a few readings, each a match key to look up.
const DIGIT_LETTERS: Record<string, string[]> = { "1": ["l", "i", "t", "r"], "0": ["o"], "5": ["s"] };
export function digitReadings(key: string): string[] {
  if (!/[a-z][015][a-z]/.test(key)) return [];
  let out = [""];
  for (let i = 0; i < key.length; i++) {
    const c = key[i];
    const between = /[a-z]/.test(key[i - 1] ?? "") && /[a-z]/.test(key[i + 1] ?? "");
    const options = between && DIGIT_LETTERS[c] ? DIGIT_LETTERS[c] : [c];
    out = out.flatMap((p) => options.map((o) => p + o));
    if (out.length > 16) return [];
  }
  return out.filter((k) => k !== key);
}

// The words a merged-away copy had after its brand's name: "RED WING SHOES WOMEN" merged into
// "Red Wing" gives ["shoes", "women"]. Empty when the copy doesn't start with the brand's words
// or adds anything but one or two plain words.
export function extraLineWords(copy: string, brand: string): string[] {
  const c = brandWordKey(copy).split("-").filter(Boolean);
  const b = brandWordKey(brand).split("-").filter(Boolean);
  if (!b.length || c.length <= b.length || c.length > b.length + 2 || b.some((w, i) => c[i] !== w)) return [];
  const extra = c.slice(b.length);
  return extra.every((w) => /^[a-z]{3,15}$/.test(w)) ? extra : [];
}

// Levenshtein distance <= 1
export function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  const [s, l] = a.length <= b.length ? [a, b] : [b, a];
  let i = 0;
  while (i < s.length && s[i] === l[i]) i++;
  // Substitution when the lengths match, else the longer string's extra character
  return s.length === l.length ? s.slice(i + 1) === l.slice(i + 1) : s.slice(i) === l.slice(i + 1);
}

// ── Cities ───────────────────────────────────────────────────

// Exonyms, endonyms and abbreviations sources use for the same city, by folded key
const CITY_ALIASES: Record<string, string> = {
  praha: "prague", munchen: "munich", muenchen: "munich", munster: "muenster",
  koln: "cologne", koeln: "cologne", nurnberg: "nuremberg", nuernberg: "nuremberg",
  dusseldorf: "duesseldorf", goteborg: "gothenburg", kobenhavn: "copenhagen", wien: "vienna",
  roma: "rome", torino: "turin", milano: "milan", firenze: "florence", napoli: "naples", venezia: "venice",
  lisboa: "lisbon", bruxelles: "brussels", brussel: "brussels", antwerpen: "antwerp", denhaag: "thehague",
  geneve: "geneva", genf: "geneva", zuerich: "zurich", warszawa: "warsaw",
  krakow: "cracow", moskva: "moscow", athina: "athens", kyiv: "kiev",
  nyc: "newyork", ny: "newyork", newyorkcity: "newyork", washingtondc: "washington", dc: "washington",
  la: "losangeles", sf: "sanfrancisco", stpetersburg: "saintpetersburg", sanktpetersburg: "saintpetersburg",
  osakacity: "osaka", tokyoto: "tokyo",
};

// Words that only say what kind of place it is ("Taipei City", "Bunkyo-ku")
const CITY_NOISE = new Set(["city", "ku", "shi", "si", "gu", "ward", "district", "town", "of"]);

// Comparison form of a city, or null when there isn't a usable one: missing, or written
// in a non-Latin script ("文京区"), which can't be compared with its romanization.
// Postal districts and ward suffixes are dropped: "Prague 1", "Praha 1-Staré Město",
// "Copenhagen K", "Aarhus C", "Bunkyo-ku" -> prague, prague, copenhagen, aarhus, bunkyo.
export function cityKey(city: string | null | undefined): string | null {
  if (!city) return null;
  let words = foldWords(city, { dots: "space" });
  if (!words.length || !words.every(isLatin)) return null;
  // Everything from a postal district number on: "praha 1 stare mesto"
  const num = words.findIndex((w, i) => i > 0 && /^\d+$/.test(w));
  if (num > 0) words = words.slice(0, num);
  // A trailing single letter is a postal district ("copenhagen k", "frederiksberg c")
  if (words.length > 1 && words[words.length - 1].length === 1) words.pop();
  if (words[0] === "st" || words[0] === "ste") words[0] = "saint";
  const kept = words.filter((w) => !CITY_NOISE.has(w));
  if (kept.length) words = kept;
  const key = words.join("");
  if (!key) return null;
  return CITY_ALIASES[key] ?? key;
}

// ── Stores ───────────────────────────────────────────────────

// Trailing words a shop's name carries in one source and not another
const STORE_SUFFIXES = new Set([
  "inc", "llc", "ltd", "limited", "co", "company", "gmbh", "ag", "ab", "as", "aps", "srl", "sarl", "bv",
  "store", "shop", "official",
]);

// Store key: name folded with the leading "the", legal and "store" suffixes and the
// store's own city dropped, word breaks removed. "Dover St Market London" in London,
// "The Foxhole Shop", "Blue Owl Workshop LLC" -> doverstmarket, foxhole, blueowlworkshop.
// Never strips the name down to nothing ("Tokyo Store" in Tokyo stays "tokyo").
export function storeMatchKey(name: string, city?: string | null): string | null {
  let words = foldWords(name, { dots: "drop" });
  if (!words.length) return null;
  if (words[0] === "the" && words.length > 1) words = words.slice(1);

  const cityK = cityKey(city);
  for (let changed = true; changed && words.length > 1;) {
    changed = false;
    if (STORE_SUFFIXES.has(words[words.length - 1])) {
      words = words.slice(0, -1);
      changed = true;
      continue;
    }
    // The city at the end of the name, in one to three words ("... Santa Fe", "... NYC").
    // Not a tail with a number or lone letter: cityKey drops those as postal districts,
    // but in a name they tell branches apart ("Biotop Tokyo 1" / "Biotop Tokyo 2").
    if (cityK) {
      for (let n = Math.min(3, words.length - 1); n >= 1; n--) {
        const tail = words.slice(-n);
        if (tail.some((w) => /^\d+$/.test(w) || w.length === 1)) continue;
        if (cityKey(tail.join(" ")) === cityK) {
          words = words.slice(0, -n);
          changed = true;
          break;
        }
      }
    }
  }
  return words.join("").slice(0, 120) || null;
}

// Comparison form of a phone number: its last nine digits, which are the same with or
// without the country code and trunk zero ("011-376-0309" = "+81 11-376-0309",
// "+33(0) 142783645" = "01 42 78 36 45"). Null for anything too short to be a number.
export function phoneKey(phone: string | null | undefined): string | null {
  const digits = (phone ?? "").normalize("NFKC").replace(/\D/g, "");
  return digits.length >= 7 ? digits.slice(-9) : null;
}

// Great-circle distance in km
export function distanceKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

// One key for a pair of rows either way round, as stored in not_duplicates (lower id first)
export const pairKey = (kind: string, a: number, b: number) => `${kind}:${Math.min(a, b)}:${Math.max(a, b)}`;

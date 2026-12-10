// Server-rendered "add_area" shop list (Toyo Enterprise's, used for Sugar Cane):
//   div.add_area_wrap > table > tr.add_area_title (a prefecture, or an overseas region)
//   then one tr per shop: td name, td address lines split by <br>, the last "TEL：…" / "PHONE:…"
//
// Read directly rather than by a model. The model wrote the ~380 Japanese shops' names and
// cities differently on every scrape ("CRAZY Pants" in 世田谷区, "CRAZY PANTS Shibuya Store",
// "CRAZY Pants Store" in Kirigaoka), so each weekly scrape saved them again as new stores.
// Japanese rows come out complete: the prefecture is the row's group and the city is looked
// up from the address. Overseas rows have free-form addresses, so their city, region and
// country are still asked of the model (placeStores in worker/scraper.ts); the name, address
// and phone that identify them are taken from the page.

import { decodeEntities } from "../app/lib/match";
import { JP_MUNICIPALITIES, JP_PREFECTURE_CODES } from "./jp-municipalities";
import { stripTags, type ScrapedStore } from "./scraper";

// A shop whose city, region and country couldn't be read from the page's structure
export interface UnplacedStore {
  name: string;
  address: string;
  phone?: string;
}

export interface AreaTables {
  stores: ScrapedStore[];
  unplaced: UnplacedStore[];
}

// stripTags swaps each tag for a space, so removing one can't join the text around it into a new tag
const cellText = (html: string) => decodeEntities(stripTags(html)).replace(/[\s　]+/g, " ").trim();

// Null when the page isn't this kind of list
export function parseAreaTables(html: string): AreaTables | null {
  if (!html.includes('class="add_area_wrap"')) return null;
  const stores: ScrapedStore[] = [];
  const unplaced: UnplacedStore[] = [];
  let group: string | undefined;

  for (const row of html.matchAll(/<tr(\s[^>]*)?>([\s\S]*?)<\/tr>/g)) {
    const cells = [...row[2].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((c) => c[1]);
    if (/add_area_title/.test(row[1] ?? "")) { group = cellText(cells[0] ?? ""); continue; }
    // Rows before the first title are the index of links at the top of the page
    if (group === undefined || cells.length < 2) continue;

    const name = cellText(cells[0]);
    const lines = cells[1].split(/<br\s*\/?>/i).map(cellText).filter(Boolean);
    if (!name || !lines.length) continue;
    const phoneLine = lines.find((l) => PHONE_LABEL.test(l));
    const phone = phoneLine?.replace(PHONE_LABEL, "").trim() || undefined;
    const address = lines.filter((l) => l !== phoneLine).join(" ");
    if (!address) continue;

    const prefecture = JP_PREFECTURE_CODES[group];
    if (prefecture) stores.push(japaneseStore(name, address, phone, group, prefecture));
    else unplaced.push({ name, address, phone });
  }
  return { stores, unplaced };
}

const PHONE_LABEL = /^(?:TEL|PHONE)\s*[:：]\s*/i;

// A Japanese shop whose address starts with its prefecture ("〒060-0062 北海道札幌市…"), read
// like an area-table row; null when the address names no prefecture first
export function japaneseAddressStore(name: string, address: string, phone?: string): ScrapedStore | null {
  const street = address.replace(/^〒?\s*\d{3}-?\d{4}\s*/, "");
  const prefectureName = Object.keys(JP_PREFECTURE_CODES).find((p) => street.startsWith(p));
  return prefectureName ? japaneseStore(name, address, phone, prefectureName, JP_PREFECTURE_CODES[prefectureName]) : null;
}

function japaneseStore(name: string, address: string, phone: string | undefined, prefectureName: string, prefecture: string): ScrapedStore {
  // "〒004-0873 北海道札幌市清田区平岡3条5丁目3-1"
  const postal = /^〒?\s*(\d{3})-?(\d{4})\s*/.exec(address);
  const street = postal ? address.slice(postal[0].length) : address;
  const afterPrefecture = street.startsWith(prefectureName) ? street.slice(prefectureName.length) : street;
  return {
    name: dropReading(name),
    address: street,
    city: japaneseCity(prefecture, afterPrefecture),
    state_region: prefecture,
    country: "JP",
    postal_code: postal ? `${postal[1]}-${postal[2]}` : undefined,
    phone,
  };
}

// The page prints a name's reading after it: "LAND USA（ランドユーエスエー） 室蘭店" -> "LAND USA 室蘭店".
// Only kana in brackets is a reading; anything else there is part of the name.
const READING = /\s*[（(]([^（）()]*)[）)]\s*/g;
const KANA = /[\p{Script=Katakana}\p{Script=Hiragana}]/u;
const NOT_READING = /[\p{Script=Han}\p{Script=Latin}]/u;

export function dropReading(name: string): string {
  const out = name.replace(READING, (m, inner: string) => (KANA.test(inner) && !NOT_READING.test(inner) ? " " : m))
    .replace(/\s+/g, " ").trim();
  return out || name;
}

let municipalities: Map<string, [string, string][]> | null = null;

function municipalitiesOf(prefecture: string): [string, string][] {
  municipalities ??= new Map();
  let list = municipalities.get(prefecture);
  if (!list) {
    list = (JP_MUNICIPALITIES[prefecture] ?? "").split("|").filter(Boolean).map((e) => e.split("=") as [string, string]);
    // Longest first: 大和郡山市 before 大和市
    list.sort((a, b) => b[0].length - a[0].length);
    municipalities.set(prefecture, list);
  }
  return list;
}

// English city for a Japanese address with its prefecture removed ("札幌市清田区平岡…" ->
// "Sapporo"). Addresses often leave out a town's county ("大和町…" for 黒川郡大和町), so a
// town is also matched by its own name when only one in the prefecture has it. A place the
// table doesn't know (a merged municipality, "平良市") keeps its Japanese name, which is
// still the same on every scrape; undefined when the address names no municipality.
export function japaneseCity(prefecture: string, address: string): string | undefined {
  const list = municipalitiesOf(prefecture);
  const direct = list.find(([kanji]) => address.startsWith(kanji));
  if (direct) return direct[1];
  const towns = list.filter(([kanji]) => kanji.includes("郡") && address.startsWith(kanji.slice(kanji.indexOf("郡") + 1)));
  if (towns.length === 1) return towns[0][1];
  return /^[^\d\s]{1,7}?[市区町村]/.exec(address)?.[0];
}

// Stockist list under country headings, each a definition list of places and shops
// (orSlow's orslow.jp/store/):
//   <h3>JAPAN</h3> <dl> <dt>Hokkaido</dt> <dd><a href="…">BEAMS</a><br><a …>Bshop</a>…</dd> … </dl>
//   <h3>UK</h3> <dl> <dt>ENGLAND / London</dt> <dd>…</dd> <dt>SCOTLAND</dt> … <dt>Online</dt> … </dl>
// A shop is a link, or bare text when it has no site ("MONKEY NUTS"). There are no addresses.
//
// Read directly rather than by a model. Given the page's text with its tags stripped, the model
// saved place headings as shops ("Ohio", "COLORADO"), ran neighbouring names together ("Pier" +
// "Lounge by ARK" became two shops, "Tannery Boogie Holiday" one) and moved shops one city over,
// so each weekly scrape added new junk rows.

import { decodeEntities } from "../app/lib/match";
import { normalizeCountry, normalizeRegion } from "../app/lib/geo.server";
import { stripTags, type ScrapedStore } from "./scraper";

// Fewer shops than this under country headings isn't a stockist list (a "Founded / 2005" list on an about page)
const MIN_SHOPS = 5;

// Japanese and American lists group shops by prefecture or state; the other countries' groups are cities
const REGION_GROUPED = new Set(["JP", "US"]);
// The UK's are its nations, alone or before a city ("ENGLAND / London")
const UK_NATIONS = new Set(["ENG", "SCT", "WLS", "NIR"]);

// stripTags swaps each tag for a space, so removing one can't join the text around it into a new tag
const text = (html: string) => decodeEntities(stripTags(html)).replace(/[\s　]+/g, " ").trim();

export function parseCountryLists(html: string): ScrapedStore[] {
  const headings = [...html.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi)];
  const stores: ScrapedStore[] = [];

  headings.forEach((heading, i) => {
    const country = headingCountry(text(heading[2]));
    if (!country) return;
    const body = html.slice(heading.index! + heading[0].length, headings[i + 1]?.index ?? html.length);

    let group: string | undefined;
    for (const m of body.matchAll(/<dt\b[^>]*>([\s\S]*?)<\/dt\s*>|<dd\b[^>]*>([\s\S]*?)<\/dd\s*>/gi)) {
      // The page may print a dash before each place ("- Hokkaido")
      if (m[1] !== undefined) { group = text(m[1]).replace(/^[-–—・·\s]+/, ""); continue; }
      if (group === undefined || /^online$/i.test(group)) continue;
      const place = placeOf(country, group);
      for (const shop of shopsIn(m[2])) stores.push({ name: shop.name, website_url: shop.url, ...place });
    }
  });
  return stores.length >= MIN_SHOPS ? stores : [];
}

// "JAPAN", "USA", and the page's singular "NETHERLAND" / "PHILIPPINE"
function headingCountry(heading: string): string | null {
  if (!heading || heading.length > 40) return null;
  return normalizeCountry(heading) ?? normalizeCountry(`${heading}s`);
}

function placeOf(country: string, group: string): Pick<ScrapedStore, "city" | "state_region" | "country"> {
  const parts = group.split("/").map((p) => p.trim()).filter((p) => p && !/^others?$/i.test(p));
  if (!parts.length) return { country };
  if (REGION_GROUPED.has(country)) {
    // A state the region table doesn't know ("Connetcicut") is kept as written
    return { country, state_region: normalizeRegion(country, parts[0]) ?? parts[0] };
  }
  if (country === "GB") {
    const nation = normalizeRegion("GB", parts[0]);
    if (nation && UK_NATIONS.has(nation)) return { country, state_region: nation, city: parts[1] };
    return { country, city: parts.at(-1) };
  }
  // A place with its own country code listed under another's heading ("Hong Kong" under CHINA)
  const city = parts.at(-1)!;
  const own = normalizeCountry(city);
  return { country: own ?? country, city };
}

// One definition: links and bare names, split at line breaks
function shopsIn(html: string): { name: string; url?: string }[] {
  const shops: { name: string; url?: string }[] = [];
  const bare = (segment: string) => {
    const name = text(segment);
    if (/[\p{L}\p{N}]/u.test(name)) shops.push({ name });
  };
  for (const line of html.split(/<br\s*\/?>|<\/?(?:p|div|li|ul)\b[^>]*>/i)) {
    let last = 0;
    for (const a of line.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)) {
      bare(line.slice(last, a.index));
      last = a.index! + a[0].length;
      const name = text(a[2]);
      if (!/[\p{L}\p{N}]/u.test(name)) continue;
      const href = /\bhref\s*=\s*["']([^"']*)["']/i.exec(a[1])?.[1];
      shops.push({ name, url: href ? decodeEntities(href).trim() || undefined : undefined });
    }
    bare(line.slice(last));
  }
  return shops;
}

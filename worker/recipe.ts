/**
 * Scraper recipes: how to read one brand's stockist page without a model.
 *
 * A page read by the model gave its shops different names and cities each week, so every
 * weekly scrape saved some of them again as new stores. Instead the model reads the page once
 * and writes down how its list is laid out (a recipe, below). Weekly scrapes follow the recipe,
 * which gives the same shops with the same names every time the page is the same, and only
 * ask the model where a shop is when the brand doesn't list it yet (worker/scraper.ts).
 *
 * The page is first flattened into blocks: each run of text in its own element (a paragraph,
 * heading, list item, table cell, or a line split off by <br>), with the element's tag, its
 * classes and the link the text sits in. A recipe is an ordered list of rules; each block takes
 * the role of the first rule it fits:
 *   store   – a shop's name, which starts a new shop (its link is the shop's website)
 *   address – a line of the open shop's address
 *   phone   – the open shop's phone number
 *   country – a heading naming the country of the shops after it
 *   region  – a heading naming their state, region or prefecture
 *   skip    – nothing (blocks no rule fits are skipped too)
 */

import { decodeEntities, repairMojibake, storeMatchKey } from "../app/lib/match";
import { normalizeCountry } from "../app/lib/geo.server";
import { japaneseAddressStore } from "./area-tables";
import type { ScrapedStore } from "./scraper";

export interface PageBlock {
  tag: string;      // the element the text sits in: p, li, td, h2, div…
  cls: string;      // its class attribute, then its parent element's
  text: string;
  href?: string;    // the link the text sits in, if any
  linked: boolean;  // all of the text is link text
}

export const BLOCK_ROLES = ["store", "address", "phone", "country", "region", "skip"] as const;
export type BlockRole = typeof BLOCK_ROLES[number];

export interface RecipeRule {
  role: BlockRole;
  tag?: string;      // one or more tags, space-separated ("h2 h3")
  class?: string;    // a class the block's element or its parent has
  linked?: boolean;  // the block is (true) or isn't (false) all link text
  text?: string;     // a regular expression the block's text matches (case-insensitive)
}

export interface Recipe {
  start?: string;    // the list starts at the first block containing this text
  stop?: string;     // and stops at the first block after that containing this text
  rules: RecipeRule[];
  countries?: Record<string, string>;  // a country heading's text -> ISO code, where it isn't plain
  country?: string;  // ISO code of shops no heading or address places
}

// One shop as the recipe reads it, before its city is placed
export interface RecipeStore {
  name: string;
  address?: string;
  phone?: string;
  website_url?: string;
  country?: string;   // ISO code from a heading, its address or the recipe's default
  region?: string;    // the region heading above it, as printed
}

// ─────────────────────────────────────────────────────────────
// Page blocks
// ─────────────────────────────────────────────────────────────
// Elements whose content is never a store list. Removed whole, repeatedly, like stripTags.
const SKIPPED = /<(script|style|noscript|svg|template|nav|footer|select|button|iframe|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const BLOCK_TAGS = new Set([
  "address", "article", "aside", "blockquote", "body", "center", "dd", "details", "div", "dl", "dt", "fieldset",
  "figcaption", "figure", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "main", "ol", "p",
  "pre", "section", "summary", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "ul",
]);
const FORMATTING_TAGS = new Set(["abbr", "b", "em", "i", "small", "strong", "sub", "sup", "u", "wbr"]);
const TOKEN = /<(\/?)([a-zA-Z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>|[^<]+|</g;

const clean = (text: string) => repairMojibake(decodeEntities(text)).replace(/[\s　]+/g, " ").trim();

function attr(attrs: string, name: string): string | undefined {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(attrs);
  return m ? decodeEntities(m[1] ?? m[2] ?? m[3]).trim() : undefined;
}

export function pageBlocks(html: string): PageBlock[] {
  let src = html.replace(/<!--[\s\S]*?-->/g, " ");
  for (let previous = ""; previous !== src;) {
    previous = src;
    src = src.replace(SKIPPED, " ");
  }

  const blocks: PageBlock[] = [];
  const open: { tag: string; cls: string }[] = [];
  let text = "";
  let linkText = "";
  let href: string | undefined;
  // The open <a>'s href ("" when it has none), or null outside a link
  let anchor: string | null = null;

  const flush = () => {
    const t = clean(text);
    if (t) {
      const top = open.at(-1);
      const cls = [top?.cls, open.at(-2)?.cls].filter(Boolean).join(" ").slice(0, 120);
      blocks.push({ tag: top?.tag ?? "body", cls, text: t, href, linked: clean(linkText) === t });
    }
    text = "";
    linkText = "";
    href = undefined;
  };

  for (const m of src.matchAll(TOKEN)) {
    if (m[2] === undefined) {
      text += m[0];
      if (anchor !== null) {
        linkText += m[0];
        if (!href && anchor && m[0].trim()) href = anchor;
      }
      continue;
    }
    const closing = m[1] === "/";
    const tag = m[2].toLowerCase();
    if (tag === "a") {
      anchor = closing ? null : attr(m[3], "href") ?? "";
      text += " ";
      continue;
    }
    if (tag === "br") { flush(); continue; }
    if (!BLOCK_TAGS.has(tag)) {
      // Text in separate spans is separate words; bold or italic inside a word isn't
      if (!FORMATTING_TAGS.has(tag)) text += " ";
      continue;
    }
    flush();
    if (!closing) {
      if (!/\/\s*$/.test(m[3]) && tag !== "hr") open.push({ tag, cls: (attr(m[3], "class") ?? "").replace(/\s+/g, " ") });
      continue;
    }
    const at = open.map((o) => o.tag).lastIndexOf(tag);
    if (at !== -1) open.length = at;
  }
  flush();
  return blocks;
}

// What the model is shown of the page: one line per block
export function describeBlocks(blocks: PageBlock[], maxChars: number): { listing: string; shown: number } {
  const lines: string[] = [];
  let length = 0;
  for (const [i, b] of blocks.entries()) {
    const classes = b.cls ? `.${b.cls.split(" ").filter(Boolean).slice(0, 4).join(".")}` : "";
    const line = `${i} ${b.tag}${classes}${b.linked ? " [link]" : ""}: ${b.text.slice(0, 120)}`;
    if (length + line.length + 1 > maxChars) break;
    lines.push(line);
    length += line.length + 1;
  }
  return { listing: lines.join("\n"), shown: lines.length };
}

// ─────────────────────────────────────────────────────────────
// Recipes
// ─────────────────────────────────────────────────────────────
const MAX_RULES = 20;
const MAX_PATTERN = 200;
// Long blocks are paragraphs of prose; a rule's pattern is only tried on a block's start
const MATCH_CHARS = 300;

interface CompiledRule extends RecipeRule {
  tags?: Set<string>;
  pattern?: RegExp;
}

// The recipe the model wrote, checked; a string says what's wrong with it
export function parseRecipe(value: unknown): Recipe | string {
  let raw: any = value;
  if (typeof value === "string") {
    const unfenced = value.replace(/```(?:json)?/gi, "");
    const start = unfenced.indexOf("{");
    const end = unfenced.lastIndexOf("}");
    try {
      raw = JSON.parse(unfenced.slice(start, end + 1));
    } catch {
      return `not JSON: ${value.slice(0, 120)}`;
    }
  }
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.rules)) return "no rules";
  if (!raw.rules.length || raw.rules.length > MAX_RULES) return `${raw.rules.length} rules`;
  const rules: RecipeRule[] = [];
  for (const r of raw.rules) {
    if (!r || !(BLOCK_ROLES as readonly string[]).includes(r.role)) return `unknown role ${JSON.stringify(r?.role)}`;
    const rule: RecipeRule = { role: r.role };
    if (typeof r.tag === "string" && r.tag.trim()) rule.tag = r.tag.trim().toLowerCase();
    if (typeof r.class === "string" && r.class.trim()) rule.class = r.class.trim();
    if (typeof r.linked === "boolean") rule.linked = r.linked;
    if (typeof r.text === "string" && r.text) {
      if (r.text.length > MAX_PATTERN) return "pattern too long";
      try { new RegExp(r.text, "iu"); } catch { return `bad pattern ${r.text}`; }
      rule.text = r.text;
    }
    rules.push(rule);
  }
  if (!rules.some((r) => r.role === "store")) return "no store rule";

  const recipe: Recipe = { rules };
  if (typeof raw.start === "string" && raw.start.trim()) recipe.start = raw.start.trim();
  if (typeof raw.stop === "string" && raw.stop.trim()) recipe.stop = raw.stop.trim();
  if (raw.countries && typeof raw.countries === "object") {
    const countries: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.countries)) {
      const code = typeof v === "string" ? normalizeCountry(v) : null;
      if (code && k.trim()) countries[k.trim().toLowerCase()] = code;
    }
    if (Object.keys(countries).length) recipe.countries = countries;
  }
  const country = typeof raw.country === "string" ? normalizeCountry(raw.country) : null;
  if (country) recipe.country = country;
  return recipe;
}

function compile(rules: RecipeRule[]): CompiledRule[] {
  return rules.map((r) => ({
    ...r,
    tags: r.tag ? new Set(r.tag.split(/[\s,]+/).filter(Boolean)) : undefined,
    pattern: r.text ? new RegExp(r.text, "iu") : undefined,
  }));
}

function fits(rule: CompiledRule, b: PageBlock): boolean {
  if (rule.tags && !rule.tags.has(b.tag)) return false;
  if (rule.class && !b.cls.split(" ").includes(rule.class)) return false;
  if (rule.linked !== undefined && rule.linked !== b.linked) return false;
  if (rule.pattern && !rule.pattern.test(b.text.slice(0, MATCH_CHARS))) return false;
  return true;
}

// "TEL:06-4705-1108", "Tel. +44 20 7…", "☎ 03-…" inside a line
const PHONE = /(?:\b(?:tel|phone|ph|t)\b|☎|電話)\s*[.:：]?\s*(\+?[\d(（][\d\s().（）\-‐－]{5,}\d)/iu;
// Addresses printed at most this many lines long; more means the rules ran into other text
const MAX_ADDRESS_LINES = 4;
const MAX_NAME_CHARS = 100;
// Links that are about the shop but aren't its website
const NOT_WEBSITE = /(?:^|\.)(?:instagram\.com|facebook\.com|twitter\.com|x\.com|google\.[a-z.]+|goo\.gl|maps\.app\.goo\.gl|tiktok\.com|line\.me)$/i;

function takePhone(line: string): { rest: string; phone?: string } {
  const m = PHONE.exec(line);
  if (!m) return { rest: line };
  return { rest: (line.slice(0, m.index) + line.slice(m.index + m[0].length)).replace(/\s{2,}/g, " ").trim(), phone: m[1].trim() };
}

function website(href: string | undefined, pageHost: string | null): string | undefined {
  if (!href) return undefined;
  try {
    const url = new URL(href);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    const host = url.hostname.replace(/^www\./, "").toLowerCase();
    if (NOT_WEBSITE.test(host) || (pageHost && host === pageHost)) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

function headingCountry(text: string, countries: Record<string, string> | undefined): string | undefined {
  const t = text.trim().toLowerCase();
  return countries?.[t] ?? normalizeCountry(text.replace(/[.\s]+$/g, "").replace(/\./g, "")) ?? undefined;
}

export function runRecipe(recipe: Recipe, blocks: PageBlock[], pageUrl?: string | null): RecipeStore[] {
  let pageHost: string | null = null;
  try { pageHost = pageUrl ? new URL(pageUrl).hostname.replace(/^www\./, "").toLowerCase() : null; } catch { /* none */ }
  const rules = compile(recipe.rules);
  const start = recipe.start?.toLowerCase();
  const stop = recipe.stop?.toLowerCase();

  const stores: RecipeStore[] = [];
  let reading = !start;
  let country: string | undefined;
  let region: string | undefined;
  let shop: { store: RecipeStore; lines: string[] } | null = null;
  const close = () => {
    if (shop?.lines.length) shop.store.address = shop.lines.join(", ");
    shop = null;
  };

  for (const b of blocks) {
    const lower = b.text.toLowerCase();
    if (!reading) {
      if (!lower.includes(start!)) continue;
      reading = true;
    } else if (stop && lower.includes(stop)) {
      break;
    }
    const role = rules.find((r) => fits(r, b))?.role ?? "skip";
    if (role === "country") {
      close();
      country = headingCountry(b.text, recipe.countries);
      region = undefined;
    } else if (role === "region") {
      close();
      region = b.text;
    } else if (role === "store") {
      close();
      const { rest, phone } = takePhone(b.text);
      const name = rest.replace(/^[\s,;:|・·-]+|[\s,;:|・·-]+$/g, "");
      if (name.length < 2 || name.length > MAX_NAME_CHARS) continue;
      const store: RecipeStore = { name, country, region };
      if (phone) store.phone = phone;
      const site = website(b.href, pageHost);
      if (site) store.website_url = site;
      stores.push(store);
      shop = { store, lines: [] };
    } else if (role === "address" && shop) {
      const { rest, phone } = takePhone(b.text);
      if (phone && !shop.store.phone) shop.store.phone = phone;
      if (rest && shop.lines.length < MAX_ADDRESS_LINES) shop.lines.push(rest);
    } else if (role === "phone" && shop && !shop.store.phone) {
      shop.store.phone = takePhone(b.text).phone ?? (b.text.replace(/^[^\d+(]*/, "").trim() || undefined);
    }
  }
  close();
  return stores;
}

// ─────────────────────────────────────────────────────────────
// Where a shop is, from its address alone
// ─────────────────────────────────────────────────────────────
// "484C 49th St, Oakland, CA 94609"
const US_CITY = /(?:^|,)\s*([^,\d][^,]*?),?\s+([A-Z]{2})\.?\s+\d{5}(?:-\d{4})?\b/;

// The country at the end of an address ("…, Osaka 541-0056, Japan", "…, NY, USA 10013"). A
// two-letter tail is a state far more often than a country ("Denver, CO 80216"), so only "UK"
// is taken as one.
function addressCountry(address: string): string | undefined {
  const last = address.split(",").at(-1)?.replace(/[\d-]+/g, " ").replace(/\./g, "").trim() ?? "";
  if (last.length < 3 && last.toUpperCase() !== "UK") return undefined;
  return normalizeCountry(last) ?? undefined;
}

// The shop as the scraper saves it. city is left out where the address alone doesn't say it;
// the scraper fills it from the brand's existing row or asks the model.
export function recipeStoreToScraped(store: RecipeStore, fallbackCountry?: string): ScrapedStore {
  const address = store.address;
  const country = store.country ?? (address ? addressCountry(address) : undefined) ?? fallbackCountry;
  const base: ScrapedStore = { name: store.name, address, phone: store.phone, website_url: store.website_url, country };
  if (address && (!country || country === "JP")) {
    const jp = japaneseAddressStore(store.name, address, store.phone);
    if (jp) return { ...jp, name: store.name, website_url: store.website_url };
  }
  if (address && country === "US") {
    const m = US_CITY.exec(address);
    if (m) return { ...base, city: m[1].trim(), state_region: m[2] };
  }
  if (store.region && country !== "US") base.state_region = store.region;
  return base;
}

// ─────────────────────────────────────────────────────────────
// Checks
// ─────────────────────────────────────────────────────────────
// A recipe is kept only when it agrees with the model's own reading of the same page
export const AGREEMENT = 0.85;
export const MIN_STORES = 3;

export interface RecipeVerdict {
  pass: boolean;
  summary: string;
}

// The name without a city at its end ("Standard & Strange Oakland" vs the model's
// "Standard & Strange" in Oakland): one key starts with the other
function sameName(a: string, b: string): boolean {
  if (a === b) return true;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return short.length >= 4 && long.startsWith(short);
}

// The brand's shops already on the map settle where the two disagree, since the model misreads
// some of a page each time (Kapital's "SHOP LIST" heading, "WEB HOUSE" for SHIROKANEDAI KOB WEB
// HOUSE): a recipe shop the brand already lists counts as right, and a model shop that neither the
// recipe nor the brand's list has counts as the model's misreading. With fewer than MIN_STORES
// known shops, only the model's reading counts.
export function judgeRecipe(
  found: RecipeStore[], model: ScrapedStore[], known: { name: string; city?: string | null }[] = [],
): RecipeVerdict {
  if (found.length < MIN_STORES) return { pass: false, summary: `the recipe found ${found.length} shops, the model ${model.length}` };
  if (model.length < MIN_STORES) return { pass: false, summary: `the model found only ${model.length} shops to check against` };
  const recipeKeys = found.map((s) => storeMatchKey(s.name) ?? "");
  const modelKeys = model.map((s) => storeMatchKey(s.name, s.city) ?? "");
  const knownKeys = known.length >= MIN_STORES
    ? [...new Set(known.flatMap((s) => [storeMatchKey(s.name, s.city), storeMatchKey(s.name)]).filter((k): k is string => !!k))]
    : [];
  const inRecipe = (k: string) => !!k && recipeKeys.some((r) => r && sameName(r, k));
  const inModel = (k: string) => !!k && modelKeys.some((m) => m && sameName(k, m));
  const isKnown = (k: string) => !!k && knownKeys.some((n) => sameName(k, n));

  const matchedModel = modelKeys.filter(inRecipe).length;
  const matchedRecipe = recipeKeys.filter((r) => inModel(r) || isKnown(r)).length;
  // The model's shops that are really there: those the recipe found too, or the brand already lists.
  // A model shop set aside as a misreading should pair with a recipe shop the model named some
  // other way ("WEB HOUSE" for SHIROKANEDAI KOB WEB HOUSE), give or take a little junk ("SHOP
  // LIST"). More set aside than that means real shops the recipe missed, so none is.
  let real = knownKeys.length ? modelKeys.filter((m) => inRecipe(m) || isKnown(m)).length : model.length;
  const setAside = model.length - real;
  const recipeOnly = found.length - recipeKeys.filter(inModel).length;
  if (setAside > recipeOnly + Math.max(2, Math.round(model.length * 0.1))) real = model.length;
  const recall = real >= MIN_STORES ? matchedModel / real : matchedModel / model.length;
  const precision = matchedRecipe / found.length;
  const pct = (n: number) => `${Math.round(n * 100)}%`;
  const summary = knownKeys.length
    ? `the recipe found ${found.length} shops and the model ${model.length}; counting the brand's ${known.length} listed shops, ` +
      `the recipe has ${pct(recall)} of the model's real ones and ${pct(precision)} of the recipe's are confirmed`
    : `the recipe found ${found.length} shops and the model ${model.length}; ` +
      `${pct(recall)} of the model's are in the recipe's, ${pct(precision)} of the recipe's are in the model's`;
  return { pass: recall >= AGREEMENT && precision >= AGREEMENT, summary };
}

// Why a saved recipe's result can't be trusted this week, or null. The page changed layout
// when it suddenly lists far fewer or far more shops than last time.
export function recipeDrift(found: number, last: number | null | undefined): string | null {
  if (found < MIN_STORES) return `found ${found} shops`;
  if (last && found < last * 0.7) return `found ${found} shops, ${last} last time`;
  if (last && found > last * 1.5 + 10) return `found ${found} shops, ${last} last time`;
  return null;
}

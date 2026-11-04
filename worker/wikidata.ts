/**
 * Brand facts from Wikidata, handed to the enrichment prompt (worker/brand-enrich.ts) so the
 * AI needs fewer web searches: the official website (P856), Instagram username (P2003) and
 * Wikidata's one-line description. Free, keyless, two requests per brand.
 *   - Only an item whose label is the brand's name and whose description reads like a brand
 *     or maker counts, so "Iron Heart" the film isn't taken for the denim label.
 *   - Never throws: a miss or a Wikidata outage just means the AI searches as before.
 * Wikimedia asks API clients for an identifying User-Agent:
 * https://foundation.wikimedia.org/wiki/Policy:Wikimedia_Foundation_User-Agent_Policy
 */

const API = "https://www.wikidata.org/w/api.php";
const USER_AGENT = "Brandmap/1.0 (brand directory; https://github.com/adamfishman/brandmap)";
const CANDIDATES = 5;

// Words in a Wikidata description that mark a brand, label or maker
const BRANDISH = /\b(brand|label|company|manufacturer|maker|clothing|apparel|fashion|footwear|shoe|boot|denim|textile|garment|designer|retailer|outfitter|knitwear|eyewear|watch|leather|outdoor|workwear|accessor)/i;

export interface WikidataFacts {
  id: string;
  description: string | null;
  website: string | null;
  instagram: string | null;
}

interface SearchHit { id: string; label?: string; description?: string }
interface Claim { mainsnak?: { datavalue?: { value?: unknown } } }

export async function wikidataBrandFacts(name: string): Promise<WikidataFacts | null> {
  try {
    const search = await api({
      action: "wbsearchentities", search: name, language: "en", uselang: "en", type: "item", limit: String(CANDIDATES),
    }) as { search?: SearchHit[] };
    const hits = (search.search ?? []).filter((h) => normName(h.label) === normName(name) && BRANDISH.test(h.description ?? ""));
    if (!hits.length) return null;

    const entities = await api({ action: "wbgetentities", ids: hits.map((h) => h.id).join("|"), props: "claims" }) as
      { entities?: Record<string, { claims?: Record<string, Claim[]> }> };
    for (const hit of hits) {
      const claims = entities.entities?.[hit.id]?.claims ?? {};
      const website = httpUrl(firstValue(claims.P856));
      const handle = firstValue(claims.P2003)?.replace(/^@/, "").trim();
      const instagram = handle && /^[A-Za-z0-9._]{1,30}$/.test(handle) ? `https://www.instagram.com/${handle}` : null;
      if (website || instagram) return { id: hit.id, description: hit.description?.trim() || null, website, instagram };
    }
    return null;
  } catch (err) {
    console.log(`[wikidata] ${name}: lookup failed: ${err instanceof Error ? err.message : err}`);
    return null;
  }
}

// The facts as prompt lines, for the AI to check rather than trust
export function wikidataPromptLines(f: WikidataFacts): string {
  return [
    `Wikidata (${f.id}${f.description ? `, "${f.description}"` : ""}) lists:`,
    ...(f.website ? [`- official website: ${f.website}`] : []),
    ...(f.instagram ? [`- Instagram: ${f.instagram}`] : []),
    "Use these if they're this brand; they may be out of date.",
  ].join("\n");
}

async function api(params: Record<string, string>): Promise<unknown> {
  const url = new URL(API);
  for (const [k, v] of Object.entries({ ...params, format: "json" })) url.searchParams.set(k, v);
  const res = await fetch(url.toString(), { headers: { "User-Agent": USER_AGENT, Accept: "application/json" } });
  if (!res.ok) throw new Error(`Wikidata returned ${res.status}`);
  return res.json();
}

function firstValue(claims: Claim[] | undefined): string | undefined {
  const v = claims?.find((c) => typeof c.mainsnak?.datavalue?.value === "string")?.mainsnak?.datavalue?.value;
  return typeof v === "string" ? v : undefined;
}

function httpUrl(v: string | undefined): string | null {
  return v && /^https?:\/\//i.test(v.trim()) ? v.trim() : null;
}

function normName(s: string | undefined): string {
  return (s ?? "").toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/&/g, "and").replace(/[^a-z0-9]+/g, "");
}

// Store names that a source ran together with the shop's street address:
// "Blue Owl Workshop 124 NW Canal St, Suite 1", "Burg & Schild Rosa-Luxemburg-Straße 3",
// "Actuel B 7 Rue Joseph Vernet". The address tail gives the row a match key of its own, so
// the shop's other rows ("Blue Owl Workshop LLC") never meet it as a duplicate.
//
// Only shapes that can't be part of a shop's name are split off: a house number followed by
// words and a street type ("124 NW Canal St"), a German or Dutch street word followed by a
// number ("Fraunhoferstraße 8"), or a Romance street prefix with a number nearby ("Calle
// Marsella 70"). A bare number stays ("Nolita Shop 247", "Biotop Tokyo 1"): it may be a branch.

const STREET_TYPES = "street|st|avenue|ave|road|rd|lane|ln|boulevard|blvd|drive|dr|way|place|pl|court|ct|highway|hwy|parkway|pkwy|terrace|square|sq";
// Glued street words ("Fraunhoferstraße", "Elisabethstraat", "Platzgasse")
const GLUED_STREET = "straße|strasse|str|straat|gracht|gasse|weg|platz|allee|damm|markt|kade|plein|vej|gatan|gade|katu";
const ROMANCE_STREET = "rue|calle|carrer|via|viale|avenida|rua|c";

// "124 NW Canal St", "11-12 Old Burlington Street", "536 1st Ave S"
const NUMBER_FIRST = new RegExp(
  `^(.+?)[\\s,|–—-]+(\\d+[a-z]?(?:-\\d+[a-z]?)?\\s+(?!\\d+\\s)(?:[nsew]{1,2}\\.?\\s+)?(?:[\\p{L}\\d.'’-]+\\s+){0,4}(?:${STREET_TYPES})\\b\\.?(?:[\\s,].*)?)$`,
  "iu",
);
// "Rosa-Luxemburg-Straße 3", "Kronberger Str. 19", "Bankovsky Lane 6"
const STREET_THEN_NUMBER = new RegExp(
  `^(.+)\\s+((?:[\\p{L}-]*(?:${GLUED_STREET})\\.?|[\\p{L}-]+\\s+(?:lane|street|road))\\s+\\d+[a-z]?(?:-\\d+[a-z]?)?)$`,
  "iu",
);
// "7 Rue Joseph Vernet", "Calle Marsella 70", "C. del Limón, 3", "Carrer de Durán i Bas 1"
const ROMANCE = new RegExp(
  `^(.+?)[\\s,|–—-]+((?:\\d+[a-z]?(?:-\\d+[a-z]?)?,?\\s+)?(?:${ROMANCE_STREET})\\.?\\s+\\S.*)$`,
  "iu",
);
// A word before a street that belongs to it: "Kronberger Str.", "Lange Elisabethstraat",
// "Tredje Långgatan", "Södra Förstadsgatan"
const STREET_ADJECTIVE = /^(?:\p{Lu}\p{Ll}+er|[Ll]ange|[Kk]orte|[Gg]rosse|[Gg]roße|[Kk]leine|[Aa]lte|[Nn]eue|[Oo]bere|[Uu]ntere|[Ss]ödra|[Ss]odra|[Nn]orra|[Öö]stra|[Vv]ästra|[Ss]tora|[Ll]illa|[Ff]örsta|[Aa]ndra|[Tt]redje|[Ff]järde)$/u;

export interface SplitName { name: string; address: string }

// The name with a trailing street address split off, or null when there isn't one
export function splitStreetAddress(input: string): SplitName | null {
  const raw = input.trim();
  let m = NUMBER_FIRST.exec(raw);
  let name: string | undefined, address: string | undefined;
  if (m) [name, address] = [m[1], m[2]];
  else if ((m = STREET_THEN_NUMBER.exec(raw))) {
    [name, address] = [m[1], m[2]];
    const words = name.split(/\s+/);
    const last = words[words.length - 1];
    // Take the adjective along unless the name would be left with nothing
    if (words.length > 1 && STREET_ADJECTIVE.test(last)) {
      name = words.slice(0, -1).join(" ");
      address = `${last} ${address}`;
    }
  } else if ((m = ROMANCE.exec(raw)) && /\d/.test(m[2])) {
    [name, address] = [m[1], m[2]];
  }
  if (name === undefined || address === undefined) return null;
  name = name.replace(/[\s,|–—-]+$/u, "").trim();
  // Keep a real name: at least three letters
  if ((name.match(/\p{L}/gu) ?? []).length < 3) return null;
  return { name, address: address.trim() };
}

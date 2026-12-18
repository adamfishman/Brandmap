import { describe, it, expect } from 'vitest';
import {
  brandLineKey, brandMatchKey, brandWordKey, cityKey, decodeEntities, digitReadings, distanceKm, extraLineWords, phoneKey, repairMojibake, sameBrandSpelling, storeMatchKey,
} from '~/lib/match';

// Pairs below are real duplicates found in production (Nov 2026 analysis)

describe('decodeEntities / repairMojibake', () => {
  it('decodes named, numeric and accented entities', () => {
    expect(decodeEntities('Malm&ouml;')).toBe('Malmö');
    expect(decodeEntities('Bor&aring;s &amp; Co')).toBe('Borås & Co');
    expect(decodeEntities('V&Auml;RMLAND, &Oslash;sterbro')).toBe('VÄRMLAND, Østerbro');
    expect(decodeEntities('Caf&#233; &#x2019;')).toBe('Café ’');
    expect(decodeEntities('Stra&szlig;e &bogus;')).toBe('Straße &bogus;');
    expect(decodeEntities('&amp;ouml;')).toBe('&ouml;');
  });

  it('repairs UTF-8 read as Latin-1', () => {
    expect(repairMojibake('DRINKWATERâ€™S')).toBe("DRINKWATER'S");
    expect(repairMojibake('ZÃ¼rich')).toBe('Zürich');
    expect(repairMojibake('Plain')).toBe('Plain');
    expect(repairMojibake('Rock â€“ Roll')).toBe('Rock - Roll');
    expect(repairMojibake('Rock â€” Roll')).toBe('Rock - Roll');
    expect(repairMojibake('â€œQuoted')).toBe('"Quoted');
    expect(repairMojibake('Waitâ€¦')).toBe('Wait...');
    expect(repairMojibake('A â€¢ B')).toBe('A • B');
    expect(repairMojibake('voil\u00c3\u00a0')).toBe('voilà');
    expect(repairMojibake('MAÇÃ Store')).toBe('MAÇÃ Store');
  });
});

describe('brand keys', () => {
  it.each([
    ["Drake's", 'DRAKES'], ["Tricker's", 'Trickers'], ["LEVI'S", 'LEVIS'], ['NN.07', 'NN07'],
    ['C.O.F. Studio', 'COF Studio'], ['Bridge & Burn', 'Bridge and Burn'], ['Café Kitsuné', 'Cafe Kitsune'],
  ])('%s = %s (word key)', (a, b) => {
    expect(brandWordKey(a)).toBe(brandWordKey(b));
  });

  it.each([
    ['Full Count', 'Fullcount'], ['Merz b. Schwanen', 'MerzbSchwanen'], ['orSlow', 'or Slow'], ['orSlow', 'o.rslow'],
    ['Dehen 1920', 'Dehen1920'], ['Nicholson and Nicholson', 'Nicholson & Nicholson'], ['Red Wing', 'Redwing'],
    ['The Drygoods Store', 'The Dry Goods Store'], ['Porter Yoshida & Co.', 'Porter-Yoshida and Co.'],
  ])('%s = %s (match key)', (a, b) => {
    expect(brandMatchKey(a)).toBe(brandMatchKey(b));
  });

  it('keeps words apart in the word key and drops a trailing suffix once', () => {
    expect(brandWordKey('The Naked & Famous Denim')).toBe('naked-and-famous');
    expect(brandWordKey('Studio')).toBe('studio');
    expect(brandWordKey('MM6 Maison Margiela')).toBe('mm6-maison-margiela');
  });

  it('has no key without Latin letters', () => {
    expect(brandWordKey('赭')).toBe('');
    expect(brandMatchKey('!!!')).toBeNull();
  });

  it.each([
    ['Omotodenim', 'Omoto Denim'], ['Fooclothing', 'Foo Clothing'], ['Barapparel', 'Bar Apparel'],
    ['Omotodenim Co.', 'Omoto Denim'], ['Naked & Famousdenim', 'Naked & Famous Denim'],
  ])('%s = %s (suffix run into the name)', (a, b) => {
    expect(brandMatchKey(a)).toBe(brandMatchKey(b));
  });

  it('keeps a fused suffix that would leave too little or is too common', () => {
    expect(brandMatchKey('Denim')).toBe('denim');
    expect(brandMatchKey('Kidenim')).toBe('kidenim');
    expect(brandMatchKey('Disco')).toBe('disco');
    expect(brandMatchKey('Bluejapan')).toBe('bluejapan');
  });

  it('tells a spelling twin from a suffix-only match', () => {
    expect(sameBrandSpelling('Full Count', 'Fullcount')).toBe(true);
    expect(sameBrandSpelling('Omoto Denim', 'Omoto')).toBe(true);
    expect(sameBrandSpelling('Omotodenim', 'Omoto Denim')).toBe(false);
  });

  it('keeps different brands apart', () => {
    expect(brandMatchKey('Red Wing')).not.toBe(brandMatchKey('Red Wing Heritage'));
    expect(brandMatchKey('45R')).not.toBe(brandMatchKey('45R Goodwell'));
  });
});

describe('cityKey', () => {
  it.each([
    ['Praha', 'Prague'], ['Prague 1', 'Prague'], ['Praha 1-Staré Město', 'Prague'], ['Zürich', 'Zurich'],
    ['München', 'Munich'], ['Muenster', 'Münster'], ['Malm&ouml;', 'Malmö'], ['Copenhagen K', 'Copenhagen'],
    ['Aarhus C', 'Aarhus'], ['Bunkyo-ku', 'Bunkyo'], ['Taipei City', 'Taipei'], ['Shizuoka City', 'Shizuoka'],
    ['St. Louis', 'Saint Louis'], ['St.Petersburg', 'Saint Petersburg'], ['NY', 'New York'], ['NYC', 'New York'],
    ['Washington DC', 'Washington'], ['Roma', 'Rome'], ['Göteborg', 'Gothenburg'],
  ])('%s = %s', (a, b) => {
    expect(cityKey(a)).not.toBeNull();
    expect(cityKey(a)).toBe(cityKey(b));
  });

  it('keeps different cities apart', () => {
    expect(cityKey('New Taipei City')).not.toBe(cityKey('Taipei'));
    expect(cityKey('Stockholm')).not.toBe(cityKey('Göteborg'));
    expect(cityKey('Denver')).not.toBe(cityKey('Boulder'));
  });

  it('is null when missing or not in Latin script', () => {
    expect(cityKey(null)).toBeNull();
    expect(cityKey('  ')).toBeNull();
    expect(cityKey('文京区')).toBeNull();
    expect(cityKey('奈良市')).toBeNull();
  });
});

describe('storeMatchKey', () => {
  it.each([
    ['Denimheads', 'Praha', 'Denim Heads', 'Prague'],
    ['Dee Cee Style', 'Zurich', 'DeeCee style', 'Zürich'],
    ['Standard & Strange', 'Berkeley', 'STANDARD & STRANGE', 'Berkeley'],
    ['Standard & Strange Berkeley', 'Berkeley', 'Standard & Strange', 'Berkeley'],
    ['STANDARD & STRANGE NYC', 'New York', 'Standard & Strange', 'New York'],
    ['STANDARD & STRANGE SANTA FE', 'Santa Fe', 'Standard & Strange', 'Santa Fe'],
    ['Dover St Market London', 'London', 'Dover St Market', 'London'],
    ['Roden Gray Vancouver', 'Vancouver', 'Roden Gray', 'Vancouver'],
    ['Blue Owl Workshop LLC', 'Seattle', 'Blue Owl Workshop', 'Seattle'],
    ['Division Road Inc.', 'Charlottesville', 'Division Road', 'Charlottesville'],
    ['THE FOXHOLE', 'Ottawa', 'The Foxhole Shop', 'Ottawa'],
    ["L'Atelier Monsieur", 'Düsseldorf', 'Latelier Monsieur', 'Düsseldorf'],
    ["DRINKWATERâ€™S", 'Cambridge', "Drinkwater's", 'Cambridge'],
    ['14OZ.', 'Berlin', '14 oz.', 'Berlin'],
  ])('%s (%s) = %s (%s)', (n1, c1, n2, c2) => {
    expect(storeMatchKey(n1, c1)).toBe(storeMatchKey(n2, c2));
  });

  it('never strips a name down to nothing', () => {
    expect(storeMatchKey('Tokyo Store', 'Tokyo')).toBe('tokyo');
    expect(storeMatchKey('Shop', null)).toBe('shop');
    expect(storeMatchKey('Oakland', 'Oakland')).toBe('oakland');
  });

  it('keeps non-Latin names', () => {
    expect(storeMatchKey('赭GOLD GATE STORE', 'Osaka')).toBe('赭goldgate');
    expect(storeMatchKey('...', null)).toBeNull();
  });

  it('keeps numbered or lettered branches in the same city apart', () => {
    expect(storeMatchKey('Biotop Tokyo 1', 'Tokyo')).not.toBe(storeMatchKey('Biotop Tokyo 2', 'Tokyo'));
    expect(storeMatchKey('Hansen Copenhagen K', 'Copenhagen')).not.toBe(storeMatchKey('Hansen', 'Copenhagen'));
    expect(storeMatchKey('Biotop Tokyo', 'Tokyo')).toBe('biotop');
  });

  it('only drops the city it is in', () => {
    expect(storeMatchKey('Dover St Market London', 'Tokyo')).toBe('doverstmarketlondon');
  });
});

describe('distanceKm', () => {
  it('measures great-circle distance', () => {
    expect(distanceKm({ lat: 0, lng: 0 }, { lat: 0, lng: 0 })).toBe(0);
    expect(distanceKm({ lat: 50.0755, lng: 14.4378 }, { lat: 50.0875, lng: 14.4214 })).toBeCloseTo(1.73, 1);
  });
});

describe('phoneKey', () => {
  it('is the same with or without the country code and trunk zero', () => {
    expect(phoneKey('011-376-0309')).toBe(phoneKey('+81 11-376-0309'));
    expect(phoneKey('+33(0) 142783645')).toBe(phoneKey('01 42 78 36 45'));
    expect(phoneKey('+44 20 7580 6444')).toBe(phoneKey('020 7580 6444'));
  });

  it('tells different numbers apart and ignores non-numbers', () => {
    expect(phoneKey('011-376-0309')).not.toBe(phoneKey('011-376-0310'));
    expect(phoneKey('n/a')).toBeNull();
    expect(phoneKey(null)).toBeNull();
    expect(phoneKey('12345')).toBeNull();
  });
});

describe('brand lines', () => {
  it("drops a line's words, years, season codes and a store's index letter", () => {
    expect(brandLineKey('CFCL Womens')).toBe('cfcl');
    expect(brandLineKey('RED WING SHOES WOMEN')).toBe('redwing');
    expect(brandLineKey('Sugar Cane & Co.')).toBe('sugarcane');
    expect(brandLineKey('Finamore 1925')).toBe('finamore');
    expect(brandLineKey('Alden for The Bureau')).toBe('alden');
    expect(brandLineKey('Chimala (Noriko Machida)')).toBe('chimala');
    expect(brandLineKey('Coherence AW26 Sales Event')).toBe('coherence');
    expect(brandLineKey('C Clarks')).toBe('clarks');
    expect(brandLineKey('Morris and Sons')).toBe('morris');
  });

  it('gives nothing when nothing was dropped, too little is left, or the number is not a year', () => {
    expect(brandLineKey('Kapital')).toBeNull();
    expect(brandLineKey('Mens')).toBeNull();
    expect(brandLineKey('NN Mens')).toBeNull();
    expect(brandLineKey('Pherrows 13')).toBeNull();
    expect(brandLineKey('CFCL Kintsugi')).toBeNull();
    expect(brandLineKey('CFCL Kintsugi', new Set(['kintsugi']))).toBe('cfcl');
  });

  it('reads digits between letters as the letters a store styled', () => {
    expect(digitReadings('lef1je')).toContain('lefije');
    expect(digitReadings('neu1ralworks')).toContain('neutralworks');
    expect(digitReadings('finamore1925')).toEqual([]);
    expect(digitReadings('nn07')).toEqual([]);
  });

  it("finds the extra words a merged copy had after its brand's name", () => {
    expect(extraLineWords('RED WING SHOES WOMEN', 'Red Wing')).toEqual(['shoes', 'women']);
    expect(extraLineWords('Shwood Eyewear', 'Shwood')).toEqual(['eyewear']);
    expect(extraLineWords('LVC', "Levi's Vintage Clothing")).toEqual([]);
    expect(extraLineWords('Nanamica Purple Label Extra', 'Nanamica')).toEqual([]); // three extra words
    expect(extraLineWords('Finamore 1925', 'Finamore')).toEqual([]);              // not a word
  });
});

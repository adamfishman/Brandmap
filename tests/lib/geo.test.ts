import { describe, it, expect } from 'vitest';
import {
  countryName,
  findRegionsByName,
  normalizeCountry,
  normalizeLocation,
  normalizeRegion,
  parseLocationForm,
  regionLabel,
} from '~/lib/geo.server';

describe('normalizeCountry', () => {
  it.each([
    ['US', 'US'],
    ['us', 'US'],
    ['United States', 'US'],
    ['united states of america', 'US'],
    ['USA', 'US'],
    ['UK', 'GB'],
    ['United Kingdom', 'GB'],
    ['GBR', 'GB'],
    ['Germany', 'DE'],
    ['Canada', 'CA'],
    ['Russia', 'RU'],
    ['Taiwan', 'TW'],
    ['Korea', 'KR'],
    ['South Korea', 'KR'],
    ['  Netherlands ', 'NL'],
  ])('%s -> %s', (input, expected) => {
    expect(normalizeCountry(input)).toBe(expected);
  });

  it('returns null for blanks and unknown values', () => {
    expect(normalizeCountry('')).toBeNull();
    expect(normalizeCountry(null)).toBeNull();
    expect(normalizeCountry('Atlantis')).toBeNull();
  });
});

describe('normalizeRegion', () => {
  it('accepts codes in any case, with or without the country prefix', () => {
    expect(normalizeRegion('US', 'NY')).toBe('NY');
    expect(normalizeRegion('US', 'Ga')).toBe('GA');
    expect(normalizeRegion('US', 'us-ny')).toBe('NY');
    expect(normalizeRegion('JP', '13')).toBe('13');
  });

  it('maps names to codes', () => {
    expect(normalizeRegion('US', 'Pennsylvania')).toBe('PA');
    expect(normalizeRegion('CA', 'Ontario')).toBe('ON');
    expect(normalizeRegion('AU', 'Victoria')).toBe('VIC');
    expect(normalizeRegion('GB', 'England')).toBe('ENG');
    expect(normalizeRegion('GB', 'WEST SUSSEX')).toBe('WSX');
    expect(normalizeRegion('DE', 'Baden Württemberg')).toBe('BW');
    expect(normalizeRegion('FR', 'Ile-de-France')).toBe('IDF');
    expect(normalizeRegion('KR', 'Seoul')).toBe('11');
    expect(normalizeRegion('CN', 'Beijing')).toBe('BJ');
  });

  it('maps English names for subdivisions whose ISO name is local', () => {
    expect(normalizeRegion('DE', 'Bavaria')).toBe('BY');
    expect(normalizeRegion('IT', 'Lombardy')).toBe('25');
    expect(normalizeRegion('TH', 'Bangkok')).toBe('10');
    expect(normalizeRegion('MX', 'CDMX')).toBe('CMX');
    expect(normalizeRegion('DK', 'Capital Region')).toBe('84');
  });

  it('accepts Hepburn and ISO (Kunrei) spellings of Japanese prefectures', () => {
    expect(normalizeRegion('JP', 'Tokyo')).toBe('13');
    expect(normalizeRegion('JP', 'Fukuoka')).toBe('40');
    expect(normalizeRegion('JP', 'Hukuoka')).toBe('40');
    expect(normalizeRegion('JP', 'Shizuoka')).toBe('22');
  });

  it('rolls nested subdivisions up to their top-level region', () => {
    expect(normalizeRegion('IT', 'MI')).toBe('25'); // Milano -> Lombardia
    expect(normalizeRegion('ES', 'M')).toBe('MD'); // Madrid province -> Comunidad de Madrid
    expect(normalizeRegion('ES', 'Madrid')).toBe('MD');
  });

  it('returns null for unknown regions and countries', () => {
    expect(normalizeRegion('US', 'Narnia')).toBeNull();
    expect(normalizeRegion('XX', 'NY')).toBeNull();
    expect(normalizeRegion('US', '')).toBeNull();
  });
});

describe('normalizeLocation', () => {
  it('normalizes both fields', () => {
    expect(normalizeLocation({ country: 'United States', state_region: 'Il' }))
      .toEqual({ country: 'US', state_region: 'IL', unresolved: {} });
  });

  it('turns an empty region into null and defaults the country', () => {
    expect(normalizeLocation({ country: '', state_region: '' }))
      .toEqual({ country: 'US', state_region: null, unresolved: {} });
  });

  it('keeps unrecognized values and reports them', () => {
    expect(normalizeLocation({ country: 'JP', state_region: 'Somewhere' }))
      .toEqual({ country: 'JP', state_region: 'Somewhere', unresolved: { state_region: 'Somewhere' } });
  });

  it('is idempotent', () => {
    const once = normalizeLocation({ country: 'Japan', state_region: 'Aichi' });
    expect(normalizeLocation(once)).toEqual(once);
  });
});

describe('labels', () => {
  it('shows codes for US, Canada and Australia', () => {
    expect(regionLabel('US', 'OR')).toBe('OR');
    expect(regionLabel('CA', 'ON')).toBe('ON');
  });

  it('shows English names elsewhere', () => {
    expect(regionLabel('JP', '13')).toBe('Tokyo');
    expect(regionLabel('KR', '11')).toBe('Seoul');
    expect(regionLabel('DE', 'BY')).toBe('Bavaria');
    expect(regionLabel('FR', 'IDF')).toBe('Île-de-France');
    expect(regionLabel('CH', 'ZH')).toBe('Zurich');
  });

  it('passes through legacy free-text values and blanks', () => {
    expect(regionLabel('JP', 'Somewhere')).toBe('Somewhere');
    expect(regionLabel('JP', null)).toBeNull();
  });

  it('names countries in English', () => {
    expect(countryName('US')).toBe('United States');
    expect(countryName('HK')).toBe('Hong Kong');
  });
});

describe('findRegionsByName', () => {
  it('finds regions across countries by name', () => {
    expect(findRegionsByName('Tokyo')).toEqual(['JP-13']);
    expect(findRegionsByName('Bavaria')).toEqual(['DE-BY']);
  });
});

describe('parseLocationForm', () => {
  const form = (country: string, state_region: string) => {
    const f = new FormData();
    f.set('country', country);
    f.set('state_region', state_region);
    return f;
  };

  it('returns normalized values', () => {
    expect(parseLocationForm(form('JP', 'Tokyo'))).toEqual({ country: 'JP', state_region: '13' });
    expect(parseLocationForm(form('US', ''))).toEqual({ country: 'US', state_region: undefined });
  });

  it('rejects unknown countries and regions', () => {
    expect(parseLocationForm(form('Atlantis', ''))).toHaveProperty('error');
    expect(parseLocationForm(form('US', 'Narnia'))).toHaveProperty('error');
  });
});

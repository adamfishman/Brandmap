import { describe, it, expect } from 'vitest';
import { parseTags, parseHours } from '~/lib/types';

describe('parseTags', () => {
  it('parses valid JSON array', () => {
    expect(parseTags('["footwear","denim"]')).toEqual(['footwear', 'denim']);
  });

  it('returns [] for empty string', () => {
    expect(parseTags('')).toEqual([]);
  });

  it('returns [] for malformed JSON', () => {
    expect(parseTags('{bad json')).toEqual([]);
  });

  it('parses empty array string', () => {
    expect(parseTags('[]')).toEqual([]);
  });

  it('parses single-item array', () => {
    expect(parseTags('["heritage"]')).toEqual(['heritage']);
  });
});

describe('parseHours', () => {
  it('parses valid JSON object', () => {
    expect(parseHours('{"Mon":"9-5","Tue":"9-5"}')).toEqual({ Mon: '9-5', Tue: '9-5' });
  });

  it('returns {} for null', () => {
    expect(parseHours(null)).toEqual({});
  });

  it('returns {} for malformed JSON', () => {
    expect(parseHours('{bad')).toEqual({});
  });

  it('returns {} for empty string', () => {
    expect(parseHours('')).toEqual({});
  });
});

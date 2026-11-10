import { describe, it, expect } from 'vitest';
import { hostOf, safeHttpUrl } from '~/lib/url';

describe('safeHttpUrl', () => {
  it('keeps http and https URLs', () => {
    expect(safeHttpUrl('https://example.com/shop')).toBe('https://example.com/shop');
    expect(safeHttpUrl('http://example.com')).toBe('http://example.com');
  });

  it('drops script-capable and other schemes', () => {
    expect(safeHttpUrl('javascript:alert(1)')).toBeNull();
    expect(safeHttpUrl(' JavaScript:alert(1)')).toBeNull();
    expect(safeHttpUrl('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(safeHttpUrl('mailto:a@example.com')).toBeNull();
  });

  it('drops empty and unparseable values', () => {
    expect(safeHttpUrl(null)).toBeNull();
    expect(safeHttpUrl(undefined)).toBeNull();
    expect(safeHttpUrl('')).toBeNull();
    expect(safeHttpUrl('not a url')).toBeNull();
  });
});

describe('hostOf', () => {
  it('gives the host without www., or null', () => {
    expect(hostOf('https://www.Fullcount.co.jp/shop')).toBe('fullcount.co.jp');
    expect(hostOf('http://shop.example.com')).toBe('shop.example.com');
    expect(hostOf('not a url')).toBeNull();
    expect(hostOf(null)).toBeNull();
  });
});

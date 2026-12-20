// Scraped and admin-entered URLs end up in href attributes, where a javascript: URL
// would run on click. Only http(s) URLs pass; anything else becomes null.
export function safeHttpUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const { protocol } = new URL(url);
    return protocol === "http:" || protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

// A URL's host without "www.", for comparing sites ("https://www.Foo.com/x" -> "foo.com").
// Null when the URL doesn't parse.
export function hostOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

// Hosts that are listings or social profiles, never a store's own site: two shops with
// profiles there share the host and nothing else
export const NOT_A_STORE_SITE = [
  "instagram.com", "facebook.com", "twitter.com", "x.com", "tiktok.com", "pinterest.com",
  "yelp.com", "google.com", "goo.gl", "tripadvisor.com", "foursquare.com", "linkedin.com",
  "wikipedia.org", "mapquest.com", "yellowpages.com", "stockist.co",
];

export function isSharedHost(host: string): boolean {
  return NOT_A_STORE_SITE.some((h) => host === h || host.endsWith(`.${h}`));
}

// A store's own site host, for comparing shops: null for a listing or social profile
export function storeSiteHost(url: string | null | undefined): string | null {
  const host = hostOf(url);
  return host && !isSharedHost(host) ? host : null;
}

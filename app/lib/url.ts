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

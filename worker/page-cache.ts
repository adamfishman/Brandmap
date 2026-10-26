/**
 * Public pages only change when a scrape or an admin edit lands, so serve them from
 * Cloudflare's edge cache for a few minutes instead of querying D1 on every view.
 * Signed-in admins (Cloudflare Access) always skip the cache: their pages carry the
 * admin bar, and they should see their own edits at once.
 */

// How long the edge keeps a public page; browsers always revalidate
export const PAGE_CACHE_SECONDS = 300;

export async function withPageCache(
  request: Request,
  ctx: Pick<ExecutionContext, "waitUntil">,
  cache: Cache,
  render: () => Promise<Response>,
): Promise<Response> {
  if (!isCacheable(request)) return render();

  const key = new Request(request.url, { method: "GET" });
  const hit = await cache.match(key);
  if (hit) return hit;

  const response = await render();
  if (response.status !== 200 || response.headers.has("Set-Cookie") || /no-store|private/.test(response.headers.get("Cache-Control") ?? "")) {
    return response;
  }
  const cached = new Response(response.body, response);
  cached.headers.set("Cache-Control", `public, max-age=0, s-maxage=${PAGE_CACHE_SECONDS}`);
  ctx.waitUntil(cache.put(key, cached.clone()));
  return cached;
}

function isCacheable(request: Request): boolean {
  if (request.method !== "GET") return false;
  if (request.headers.has("CF-Access-Jwt-Assertion")) return false;
  return !/(^|;\s*)CF_Authorization=/.test(request.headers.get("Cookie") ?? "");
}

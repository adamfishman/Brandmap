import { json } from "@remix-run/cloudflare";
import type { ActionFunctionArgs } from "@remix-run/cloudflare";
import { requireAdmin } from "~/lib/auth.server";
import { getBrandById } from "~/lib/db.server";
import { scrapeBrand } from "../../worker/scraper";

// Scrapes one brand and waits for it to finish, so the dashboard can run brands one
// request at a time instead of one long background job that outlives waitUntil's limit.
// Lives under /admin/ so Cloudflare Access covers it.
export async function action({ params, request, context }: ActionFunctionArgs) {
  await requireAdmin(request, context);

  const id = Number(params.id);
  const brand = await getBrandById(context, id);
  if (!brand) throw new Response("Not Found", { status: 404 });

  const env = (context.cloudflare as any).env;
  await scrapeBrand({
    id: brand.id, name: brand.name, slug: brand.slug,
    store_locator_url: brand.store_locator_url,
    scrape_strategy: brand.scrape_strategy,
  }, env);

  const log = await (env.DB as D1Database).prepare(
    `SELECT status, stores_found, stores_added, message
     FROM scrape_logs WHERE brand_id = ? ORDER BY id DESC LIMIT 1`
  ).bind(id).first<{ status: string; stores_found: number; stores_added: number; message: string }>();

  return json({ id, name: brand.name, ...log });
}

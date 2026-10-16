import type { ActionFunctionArgs } from "react-router";
import { requireAdmin } from "~/lib/auth.server";
import { getBrandById } from "~/lib/db.server";
import { scrapeBrand } from "../../worker/scraper";
import { getEnv } from "~/load-context";

// Scrapes one brand and waits for it to finish, so the dashboard can run brands one
// request at a time instead of one long background job that outlives waitUntil's limit.
// Lives under /admin/ so Cloudflare Access covers it.
export async function action({ params, request, context }: ActionFunctionArgs) {
  await requireAdmin(request, context);

  const id = Number(params.id);
  const brand = await getBrandById(context, id);
  if (!brand) throw new Response("Not Found", { status: 404 });

  const result = await scrapeBrand({
    id: brand.id, name: brand.name, slug: brand.slug,
    store_locator_url: brand.store_locator_url,
    scrape_strategy: brand.scrape_strategy,
  }, getEnv(context));

  return { id, name: brand.name, ...result };
}

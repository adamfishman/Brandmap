import { createRequestHandler, RouterContextProvider } from "react-router";
import { requireAdminForEnv } from "../app/lib/auth.server";
import { cloudflareContext } from "../app/load-context";
import type { ScrapeMessage } from "./scrape-queue";
import { withPageCache } from "./page-cache";

const handler = createRequestHandler(
  () => import("virtual:react-router/server-build"),
  import.meta.env.MODE,
);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    // Scanners probe for /.env, /.git/config, wp-login.php and the like; answer
    // without rendering the app, which cost ~18ms of CPU per probe
    if (isProbePath(request.url)) return new Response("Not found", { status: 404 });
    // Gate every /admin request (pages, .data fetches, actions) before Remix sees it.
    // Routes also check, but this catches anything a route forgets.
    if (isAdminPath(request.url)) {
      try {
        await requireAdminForEnv(request, env);
      } catch (res) {
        if (res instanceof Response) return res;
        throw res;
      }
    }
    const context = new RouterContextProvider();
    context.set(cloudflareContext, { env, ctx });
    if (isAdminPath(request.url) || env.ENVIRONMENT === "development") return handler(request, context);
    // The DOM lib's CacheStorage type hides the Workers-only `default` cache
    const cache = (caches as unknown as { default: Cache }).default;
    return withPageCache(request, ctx, cache, () => handler(request, context));
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    if (controller.cron === DAILY_MAINTENANCE_CRON) {
      // Geocoding, website suggestions and store-site brand scrapes, in batches
      const { runDailyMaintenance } = await import("./maintenance");
      ctx.waitUntil(runDailyMaintenance(env));
      return;
    }
    // Weekly cron: send every scrapable brand to the scrape queue (worker/scrape-queue.ts)
    const [{ getScrapableBrands }, { queueBrandScrapes }] = await Promise.all([import("./scraper"), import("./scrape-queue")]);
    ctx.waitUntil(getScrapableBrands(env).then((brands) => queueBrandScrapes(env, brands)));
  },

  async queue(batch: MessageBatch<ScrapeMessage>, env: Env) {
    const { handleScrapeBatch } = await import("./scrape-queue");
    await handleScrapeBatch(batch, env);
  },
} satisfies ExportedHandler<Env, ScrapeMessage>;

// Must match the daily scheduled trigger in cloudflare.config.ts
const DAILY_MAINTENANCE_CRON = "0 4 * * *";

// No app URL has a dot-file segment or a file extension, except React Router's
// ".data" fetches; real files under /assets are served before the Worker runs
export function isProbePath(url: string): boolean {
  let path: string;
  try {
    path = decodeURIComponent(new URL(url).pathname);
  } catch {
    return false; // Leave malformed paths to the router (and the admin gate)
  }
  const segments = path.split("/").filter(Boolean);
  if (segments.some((s) => s.startsWith("."))) return true;
  const last = segments.at(-1) ?? "";
  return /\.[a-z0-9]+$/i.test(last) && !last.endsWith(".data");
}

// Route matching is case-insensitive and percent-decoded, so compare the same way
function isAdminPath(url: string): boolean {
  let path: string;
  try {
    path = decodeURIComponent(new URL(url).pathname).toLowerCase();
  } catch {
    return true; // Malformed encoding: treat as admin so it must authenticate
  }
  return path === "/admin" || path.startsWith("/admin/") || path.startsWith("/admin.");
}

export interface Env {
  DB: D1Database;
  ANTHROPIC_API_KEY: string;
  // Workers AI, for tasks set to a Workers AI model (worker/workers-ai.ts)
  AI: Ai;
  // Brand scrapes run from this queue (worker/scrape-queue.ts)
  SCRAPE_QUEUE: Queue<ScrapeMessage>;
  AI_GATEWAY_ID?: string;             // gateway for Workers AI web searches; "default" if unset
  WORKERS_AI_DAILY_NEURONS?: string;  // stop Workers AI calls once today's neurons reach this
  BRAVE_SEARCH_API_KEY?: string;      // secret, for Workers AI models searching with "brave"
  BRAVE_MONTHLY_SEARCHES?: string;    // stop Brave searches once this month's reach this
  BRAVE_TASK_SEARCHES?: string;       // each AI task's share of those, "task:n,task:n" (worker/brave.ts)
  BRAND_RESEARCH_DAILY?: string;      // discovered brands the daily cron researches; "0" turns it off
  ENVIRONMENT: string;
  CF_ACCESS_TEAM_DOMAIN: string;
  CF_ACCESS_AUD: string;
}

import { createRequestHandler } from "react-router";
import { requireAdminForEnv } from "../app/lib/auth.server";
// @ts-ignore
import * as build from "../build/server/index.js";

const handler = createRequestHandler(build as any);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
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
    return handler(request, { cloudflare: { env, ctx } });
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    if (controller.cron === DAILY_MAINTENANCE_CRON) {
      // Geocoding, website suggestions and store-site brand scrapes, in batches
      const { runDailyMaintenance } = await import("./maintenance");
      ctx.waitUntil(runDailyMaintenance(env));
      return;
    }
    // Weekly cron scrape — import and run the scraper
    const { runAllScrapers } = await import("./scraper");
    ctx.waitUntil(runAllScrapers(env));
  },
} satisfies ExportedHandler<Env>;

// Must match the daily entry in wrangler.toml [triggers]
const DAILY_MAINTENANCE_CRON = "0 4 * * *";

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
  ENVIRONMENT: string;
  CF_ACCESS_TEAM_DOMAIN: string;
  CF_ACCESS_AUD: string;
}

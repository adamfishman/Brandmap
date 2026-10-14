import { createRequestHandler } from "@remix-run/cloudflare";
// @ts-ignore
import * as build from "../build/server/index.js";

const handler = createRequestHandler(build as any);

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return handler(request, { cloudflare: { env, ctx } });
  },

  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    // Weekly cron scrape — import and run the scraper
    const { runAllScrapers } = await import("./scraper");
    ctx.waitUntil(runAllScrapers(env));
  },
} satisfies ExportedHandler<Env>;

export interface Env {
  DB: D1Database;
  ANTHROPIC_API_KEY: string;
  ADMIN_SECRET: string;
  ENVIRONMENT: string;
}

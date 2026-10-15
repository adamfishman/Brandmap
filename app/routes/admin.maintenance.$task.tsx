import type { ActionFunctionArgs } from "react-router";
import { requireAdmin } from "~/lib/auth.server";
import { isMaintenanceTask, runMaintenanceBatch, type BatchLimits, type MaintenanceTask } from "../../worker/maintenance";
import { getEnv } from "~/load-context";

// One small batch per request so the dashboard can loop until the backlog is empty
// without any single request running long. Lives under /admin/ so Cloudflare Access covers it.
const LIMITS: Record<MaintenanceTask, BatchLimits> = {
  geocode: { maxItems: 15, maxMs: 20_000 },
  websites: { maxItems: 3, maxMs: 20_000 },
  store_brands: { maxItems: 3, maxMs: 20_000 },
  enrich_brands: { maxItems: 3, maxMs: 20_000 },
};

export async function action({ params, request, context }: ActionFunctionArgs) {
  await requireAdmin(request, context);
  const task = params.task;
  if (!isMaintenanceTask(task)) throw new Response("Not Found", { status: 404 });

  const env = getEnv(context);
  return runMaintenanceBatch(env, task, LIMITS[task]);
}

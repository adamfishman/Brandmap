import type { AppLoadContext } from "@remix-run/cloudflare";

/**
 * Cloudflare Access injects a signed JWT in the CF-Access-Jwt-Assertion header.
 * In dev mode (no Access), we check for a dev bypass header instead.
 *
 * Setup:
 * 1. In Cloudflare Zero Trust, create an Access Application for /admin/*
 * 2. Set the policy to your email / team
 * 3. No code changes needed — Access handles the auth wall
 *
 * Local dev:
 * Set ENVIRONMENT=development in .dev.vars to bypass auth checks
 */
export function requireAdmin(request: Request, context: AppLoadContext): void {
  const env = (context.cloudflare as any).env;

  if (env.ENVIRONMENT === "development") {
    return; // Dev bypass
  }

  // Cloudflare Access JWT — presence is enough since CF validates it at edge
  const jwt = request.headers.get("CF-Access-Jwt-Assertion");
  if (!jwt) {
    throw new Response("Unauthorized", { status: 401 });
  }
}

export function isAdmin(request: Request, context: AppLoadContext): boolean {
  try {
    requireAdmin(request, context);
    return true;
  } catch {
    return false;
  }
}

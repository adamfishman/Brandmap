import { type AppContext, getEnv } from "../load-context";

/**
 * Admin auth via Cloudflare Access.
 *
 * Access puts a signed JWT in the CF-Access-Jwt-Assertion header. The header alone
 * proves nothing (anyone can send it, and the workers.dev hostname skips Access
 * entirely), so we verify the signature against the team's public keys and check
 * the audience, issuer and expiry.
 *
 * Setup:
 * 1. In Cloudflare Zero Trust, create an Access Application for /admin/*
 * 2. Set CF_ACCESS_TEAM_DOMAIN (e.g. "yourteam.cloudflareaccess.com") and
 *    CF_ACCESS_AUD (the application's Audience tag) in cloudflare.config.ts (worker.env)
 *
 * Public pages aren't behind Access, so the header is absent there. To recognize a
 * signed-in admin anyway, isAdmin() also reads the CF_Authorization cookie Access
 * sets on the hostname — the same JWT, verified the same way.
 *
 * Local dev:
 * Set ENVIRONMENT=development in .dev.vars to bypass auth checks
 */

interface AccessEnv {
  ENVIRONMENT?: string;
  CF_ACCESS_TEAM_DOMAIN?: string;
  CF_ACCESS_AUD?: string;
}

export async function requireAdmin(request: Request, context: AppContext): Promise<void> {
  const env = getEnv(context);
  await requireAdminForEnv(request, env);
}

export async function requireAdminForEnv(request: Request, env: AccessEnv): Promise<void> {
  if (env.ENVIRONMENT === "development") {
    return; // Dev bypass
  }

  if (!env.CF_ACCESS_TEAM_DOMAIN || !env.CF_ACCESS_AUD) {
    // Fail closed rather than letting a missing config open the admin
    throw new Response("Admin auth is not configured", { status: 503 });
  }

  const jwt = request.headers.get("CF-Access-Jwt-Assertion");
  if (!jwt || !(await verifyAccessJwt(jwt, env.CF_ACCESS_TEAM_DOMAIN, env.CF_ACCESS_AUD))) {
    throw new Response("Unauthorized", { status: 401 });
  }
}

// For showing admin affordances on public pages. Never use this to gate an action:
// anything that changes data lives under /admin/ and goes through requireAdmin.
export async function isAdmin(request: Request, context: AppContext): Promise<boolean> {
  const env = getEnv(context);
  if (env.ENVIRONMENT === "development") return true;
  if (!env.CF_ACCESS_TEAM_DOMAIN || !env.CF_ACCESS_AUD) return false;

  const jwt = request.headers.get("CF-Access-Jwt-Assertion") ?? getCookie(request, "CF_Authorization");
  if (!jwt) return false;
  return verifyAccessJwt(jwt, env.CF_ACCESS_TEAM_DOMAIN, env.CF_ACCESS_AUD);
}

// The signed-in admin's email, for audit notes. Doesn't verify the token: call it only
// after requireAdmin has.
export function adminEmail(request: Request): string | null {
  const jwt = request.headers.get("CF-Access-Jwt-Assertion");
  if (!jwt) return null;
  try {
    const { email } = JSON.parse(b64urlDecodeText(jwt.split(".")[1]));
    return typeof email === "string" ? email : null;
  } catch {
    return null;
  }
}

function getCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq !== -1 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim() || null;
  }
  return null;
}

// ─────────────────────────────────────────────────────────────
// JWT verification (RS256, keys from the team's certs endpoint)
// ─────────────────────────────────────────────────────────────
const CERTS_TTL_MS = 60 * 60 * 1000;
let certsCache: { url: string; keys: JsonWebKey[]; fetchedAt: number } | null = null;

async function getAccessKeys(teamDomain: string, forceRefresh = false): Promise<JsonWebKey[]> {
  const url = `https://${teamDomain}/cdn-cgi/access/certs`;
  if (!forceRefresh && certsCache?.url === url && Date.now() - certsCache.fetchedAt < CERTS_TTL_MS) {
    return certsCache.keys;
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Access certs fetch returned ${res.status}`);
  const { keys } = await res.json() as { keys: JsonWebKey[] };
  certsCache = { url, keys, fetchedAt: Date.now() };
  return keys;
}

export async function verifyAccessJwt(
  token: string, teamDomain: string, aud: string,
  getKeys: (teamDomain: string, forceRefresh?: boolean) => Promise<JsonWebKey[]> = getAccessKeys
): Promise<boolean> {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return false;
    const [headerB64, payloadB64, sigB64] = parts;

    const header = JSON.parse(b64urlDecodeText(headerB64));
    if (header.alg !== "RS256" || typeof header.kid !== "string") return false;

    // Refetch once on an unknown kid, in case Access rotated its keys
    let jwk = (await getKeys(teamDomain)).find((k: any) => k.kid === header.kid);
    if (!jwk) jwk = (await getKeys(teamDomain, true)).find((k: any) => k.kid === header.kid);
    if (!jwk) return false;

    const key = await crypto.subtle.importKey(
      "jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]
    );
    const valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5", key, b64urlDecode(sigB64),
      new TextEncoder().encode(`${headerB64}.${payloadB64}`)
    );
    if (!valid) return false;

    const payload = JSON.parse(b64urlDecodeText(payloadB64));
    const now = Math.floor(Date.now() / 1000);
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!audiences.includes(aud)) return false;
    if (payload.iss !== `https://${teamDomain}`) return false;
    if (typeof payload.exp !== "number" || payload.exp <= now) return false;
    if (typeof payload.nbf === "number" && payload.nbf > now) return false;
    return true;
  } catch {
    return false;
  }
}

function b64urlDecode(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=");
  return Uint8Array.from(atob(b64), c => c.charCodeAt(0));
}

function b64urlDecodeText(s: string): string {
  return new TextDecoder().decode(b64urlDecode(s));
}

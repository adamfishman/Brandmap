import { vi } from 'vitest';
import { makeContext } from './context';

// Signs Cloudflare Access-style RS256 JWTs and serves the matching public key from
// a stubbed certs endpoint, so tests exercise the real verification path.

export const TEAM_DOMAIN = 'test.cloudflareaccess.com';
export const AUD = 'test-aud';
export const KID = 'test-kid';

export const ACCESS_ENV = { CF_ACCESS_TEAM_DOMAIN: TEAM_DOMAIN, CF_ACCESS_AUD: AUD };

const keyPair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
);
const publicJwk = { ...(await crypto.subtle.exportKey('jwk', keyPair.publicKey)), kid: KID };

function b64url(data: string | Uint8Array): string {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  return Buffer.from(bytes).toString('base64url');
}

export async function signAccessJwt(
  claims: Record<string, unknown> = {},
  header: Record<string, unknown> = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const h = b64url(JSON.stringify({ alg: 'RS256', kid: KID, ...header }));
  const p = b64url(JSON.stringify({ aud: [AUD], iss: `https://${TEAM_DOMAIN}`, exp: now + 300, ...claims }));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keyPair.privateKey, new TextEncoder().encode(`${h}.${p}`));
  return `${h}.${p}.${b64url(new Uint8Array(sig))}`;
}

export function stubAccessCerts() {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === `https://${TEAM_DOMAIN}/cdn-cgi/access/certs`) {
      return new Response(JSON.stringify({ keys: [publicJwk] }), { headers: { 'content-type': 'application/json' } });
    }
    throw new Error(`Unexpected fetch: ${url}`);
  }));
}

// Admin routes need Access configured and a signed JWT on the request.
export function adminContext(db: D1Database) {
  const ctx = makeContext(db) as any;
  Object.assign(ctx.cloudflare.env, ACCESS_ENV);
  return ctx;
}

export async function adminRequest(url: string, init: RequestInit = {}) {
  return new Request(url, { ...init, headers: { 'CF-Access-Jwt-Assertion': await signAccessJwt() } });
}

export async function adminForm(url: string, fields: Record<string, string>) {
  return adminRequest(url, { method: 'POST', body: new URLSearchParams(fields) });
}

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { requireAdmin, isAdmin } from '~/lib/auth.server';
import { ACCESS_ENV, signAccessJwt, stubAccessCerts } from '../mocks/access';
import { contextWithEnv } from '../mocks/context';

function makeRequest(headers: Record<string, string> = {}): Request {
  return new Request('http://localhost/admin', { headers });
}

function makeCtx(env: string, extra: Record<string, string> = ACCESS_ENV) {
  return contextWithEnv({ ENVIRONMENT: env, ...extra });
}

async function withJwt(claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}) {
  return makeRequest({ 'CF-Access-Jwt-Assertion': await signAccessJwt(claims, header) });
}

beforeEach(() => stubAccessCerts());
afterEach(() => vi.unstubAllGlobals());

describe('requireAdmin', () => {
  it('throws 401 with no header in production', async () => {
    await expect(requireAdmin(makeRequest(), makeCtx('production'))).rejects.toMatchObject({ status: 401 });
  });

  it('passes with a valid signed Access JWT', async () => {
    await expect(requireAdmin(await withJwt(), makeCtx('production'))).resolves.toBeUndefined();
  });

  it('throws 401 for an unsigned or garbage header', async () => {
    const req = makeRequest({ 'CF-Access-Jwt-Assertion': 'some-signed-token' });
    await expect(requireAdmin(req, makeCtx('production'))).rejects.toMatchObject({ status: 401 });
  });

  it('throws 401 for the wrong audience, issuer, or an expired token', async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const claims of [{ aud: ['other-aud'] }, { iss: 'https://evil.example.com' }, { exp: now - 10 }]) {
      await expect(requireAdmin(await withJwt(claims), makeCtx('production'))).rejects.toMatchObject({ status: 401 });
    }
  });

  it('throws 401 for an unknown key id', async () => {
    await expect(requireAdmin(await withJwt({}, { kid: 'nope' }), makeCtx('production')))
      .rejects.toMatchObject({ status: 401 });
  });

  it('fails closed with 503 when Access is not configured', async () => {
    await expect(requireAdmin(await withJwt(), makeCtx('production', {}))).rejects.toMatchObject({ status: 503 });
  });

  it('bypasses check when ENVIRONMENT=development', async () => {
    await expect(requireAdmin(makeRequest(), makeCtx('development', {}))).resolves.toBeUndefined();
  });

  it('throws 401 in test environment (only development bypasses)', async () => {
    await expect(requireAdmin(makeRequest(), makeCtx('test'))).rejects.toMatchObject({ status: 401 });
  });
});

describe('isAdmin', () => {
  it('returns false with no header in production', async () => {
    expect(await isAdmin(makeRequest(), makeCtx('production'))).toBe(false);
  });

  it('returns true with a valid Access JWT', async () => {
    expect(await isAdmin(await withJwt(), makeCtx('production'))).toBe(true);
  });

  it('returns true with a valid Access JWT in the CF_Authorization cookie', async () => {
    const req = makeRequest({ Cookie: `theme=dark; CF_Authorization=${await signAccessJwt()}` });
    expect(await isAdmin(req, makeCtx('production'))).toBe(true);
  });

  it('returns false for a forged or expired cookie', async () => {
    const now = Math.floor(Date.now() / 1000);
    expect(await isAdmin(makeRequest({ Cookie: 'CF_Authorization=forged' }), makeCtx('production'))).toBe(false);
    const expired = makeRequest({ Cookie: `CF_Authorization=${await signAccessJwt({ exp: now - 10 })}` });
    expect(await isAdmin(expired, makeCtx('production'))).toBe(false);
  });

  it('returns false when Access is not configured', async () => {
    expect(await isAdmin(await withJwt(), makeCtx('production', {}))).toBe(false);
  });

  it('returns true in development (bypass)', async () => {
    expect(await isAdmin(makeRequest(), makeCtx('development', {}))).toBe(true);
  });
});

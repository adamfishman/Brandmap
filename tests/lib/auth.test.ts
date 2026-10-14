import { describe, it, expect } from 'vitest';
import { requireAdmin, isAdmin } from '~/lib/auth.server';

function makeRequest(headers: Record<string, string> = {}): Request {
  return new Request('http://localhost/admin', { headers });
}

function makeCtx(env: string): any {
  return {
    cloudflare: {
      env: { ENVIRONMENT: env },
    },
  };
}

describe('requireAdmin', () => {
  it('throws 401 with no header in production', () => {
    let thrown: unknown;
    try {
      requireAdmin(makeRequest(), makeCtx('production'));
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).status).toBe(401);
  });

  it('passes with CF-Access-Jwt-Assertion header present', () => {
    const req = makeRequest({ 'CF-Access-Jwt-Assertion': 'some-signed-token' });
    expect(() => requireAdmin(req, makeCtx('production'))).not.toThrow();
  });

  it('bypasses check when ENVIRONMENT=development', () => {
    expect(() => requireAdmin(makeRequest(), makeCtx('development'))).not.toThrow();
  });

  it('throws 401 in test environment (only development bypasses)', () => {
    let thrown: unknown;
    try {
      requireAdmin(makeRequest(), makeCtx('test'));
    } catch (e) {
      thrown = e;
    }
    expect((thrown as Response).status).toBe(401);
  });
});

describe('isAdmin', () => {
  it('returns false with no header in production', () => {
    expect(isAdmin(makeRequest(), makeCtx('production'))).toBe(false);
  });

  it('returns true with CF-Access-Jwt-Assertion header', () => {
    const req = makeRequest({ 'CF-Access-Jwt-Assertion': 'some-token' });
    expect(isAdmin(req, makeCtx('production'))).toBe(true);
  });

  it('returns true in development (bypass)', () => {
    expect(isAdmin(makeRequest(), makeCtx('development'))).toBe(true);
  });
});

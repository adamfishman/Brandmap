import { vi } from 'vitest';
import type { AppLoadContext } from '@remix-run/cloudflare';

export function makeContext(db: D1Database, env = 'test'): AppLoadContext {
  return {
    cloudflare: {
      env: { DB: db, ENVIRONMENT: env, ANTHROPIC_API_KEY: 'test', ADMIN_SECRET: 'test' },
      ctx: { waitUntil: vi.fn(), passThroughOnException: vi.fn() },
    },
  } as any;
}

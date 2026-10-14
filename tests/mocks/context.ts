import { vi } from 'vitest';
import type { AppLoadContext } from 'react-router';

export function makeContext(db: D1Database, env = 'test'): AppLoadContext {
  return {
    cloudflare: {
      env: { DB: db, ENVIRONMENT: env, ANTHROPIC_API_KEY: 'test', ADMIN_SECRET: 'test' },
      ctx: { waitUntil: vi.fn(), passThroughOnException: vi.fn() },
    },
  } as any;
}

// React Router 7 loader/action args also carry the parsed URL and matched route pattern
export function routeArgs(args: { request: Request; context: AppLoadContext; params: Record<string, string> }) {
  return { ...args, url: new URL(args.request.url), pattern: new URL(args.request.url).pathname };
}

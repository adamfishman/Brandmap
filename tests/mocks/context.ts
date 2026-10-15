import { vi } from 'vitest';
import { RouterContextProvider } from 'react-router';
import { cloudflareContext, type AppContext } from '~/load-context';

// Builds the context the worker hands React Router, with the given env vars
export function contextWithEnv(env: Record<string, unknown>): AppContext {
  const context = new RouterContextProvider();
  context.set(cloudflareContext, {
    env: env as any,
    ctx: { waitUntil: vi.fn(), passThroughOnException: vi.fn() } as any,
  });
  return context;
}

export function makeContext(db: D1Database, env = 'test', extra: Record<string, string> = {}): AppContext {
  return contextWithEnv({ DB: db, ENVIRONMENT: env, ANTHROPIC_API_KEY: 'test', ADMIN_SECRET: 'test', ...extra });
}

// React Router loader/action args also carry the parsed URL and matched route pattern
export function routeArgs(args: { request: Request; context: AppContext; params: Record<string, string> }) {
  return { ...args, url: new URL(args.request.url), pattern: new URL(args.request.url).pathname };
}

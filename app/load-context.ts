import type { Env } from "../worker/index";

// The worker passes { cloudflare: { env, ctx } } as the load context
declare module "react-router" {
  interface AppLoadContext {
    cloudflare: {
      env: Env;
      ctx: ExecutionContext;
    };
  }
}

export {};

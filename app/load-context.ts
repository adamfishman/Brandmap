import { createContext, type RouterContextProvider } from "react-router";
import type { Env } from "../worker/index";

// The worker sets this on every request's context (see worker/index.ts)
export const cloudflareContext = createContext<{ env: Env; ctx: ExecutionContext }>();

// The context loaders and actions receive
export type AppContext = Readonly<RouterContextProvider>;

export function getEnv(context: AppContext): Env {
  return context.get(cloudflareContext).env;
}

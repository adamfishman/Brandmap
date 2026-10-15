import { reactRouter } from "@react-router/dev/vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite";
import { fileURLToPath } from "url";
import path from "path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      "~": path.resolve(__dirname, "app"),
    },
  },
  environments: {
    // The Cloudflare plugin defaults to worker sourcemaps; wrangler never built them
    ssr: { build: { sourcemap: false } },
  },
  // Runs the worker (worker/index.ts, per wrangler.toml) as the SSR environment
  plugins: [cloudflare({ viteEnvironment: { name: "ssr" } }), reactRouter()],
});

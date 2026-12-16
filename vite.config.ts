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
  // Runs the worker (worker/index.ts, per cloudflare.config.ts) as the SSR environment
  // Workers AI only runs remotely, which needs a Cloudflare login; REMOTE_BINDINGS=1 npm run dev
  // turns it on, and AI calls on Workers AI models fail in dev without it
  plugins: [
    cloudflare({ viteEnvironment: { name: "ssr" }, remoteBindings: process.env.REMOTE_BINDINGS === "1" }),
    reactRouter(),
  ],
});

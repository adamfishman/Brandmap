import { defineConfig } from 'vitest/config';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  test: {
    environment: 'node',
    // Every test builds its own in-memory DB, so files share no state; reusing workers skips per-file startup
    isolate: false,
    coverage: {
      provider: 'v8',
      include: ['app/**/*.{ts,tsx}', 'worker/**/*.ts'],
      // Leaflet components and the SSR/document shell are browser rendering, not logic
      exclude: ['app/components/**', 'app/entry.server.tsx', 'app/root.tsx', 'app/routes.ts', 'app/load-context.ts'],
      reporter: ['text-summary', 'text'],
      // Floors sit just under current coverage so CI fails on regressions. Route files are held
      // lower because their default-export components are not rendered in tests; their
      // loaders and actions are covered.
      thresholds: {
        statements: 72,
        branches: 55,
        functions: 52,
        lines: 75,
        'app/lib/**': { statements: 95, branches: 90, functions: 100, lines: 95 },
        'worker/**': { statements: 98, branches: 90, functions: 100, lines: 98 },
      },
    },
  },
  resolve: {
    alias: [
      { find: '~', replacement: path.resolve(__dirname, 'app') },
      // worker/index.ts imports the server build, which only exists after `react-router build`
      { find: /^\.\.\/build\/server\/index\.js$/, replacement: path.resolve(__dirname, 'tests/mocks/build.ts') },
    ],
  },
});

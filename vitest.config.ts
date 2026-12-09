import { defineConfig } from 'vitest/config';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  test: {
    environment: 'node',
    setupFiles: ['tests/setup.ts'],
    coverage: {
      provider: 'v8',
      include: ['app/**/*.{ts,tsx}', 'worker/**/*.ts'],
      // json-summary + json feed the PR coverage comment in CI.
      reporter: ['text', 'json-summary', 'json'],
      reportOnFailure: true,
      // Floors: CI fails if coverage drops below these. Running
      // `npm run test:coverage` locally raises them (whole numbers, never lower)
      // whenever coverage improves; commit the change with your tests.
      thresholds: {
        autoUpdate: process.env.CI ? false : (value) => Math.floor(value),
        statements: 78,
        branches: 59,
        functions: 67,
        lines: 79,
      },
    },
  },
  resolve: {
    alias: {
      '~': path.resolve(__dirname, 'app'),
    },
  },
});

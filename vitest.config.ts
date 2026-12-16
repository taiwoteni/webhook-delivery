import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // Starts one Postgres and one Redis for the run (needs Docker).
    globalSetup: ['test/global-setup.ts'],
    hookTimeout: 120_000,
    testTimeout: 20_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/bench/**', 'src/demo/**', 'src/index.ts'],
      reporter: ['text', 'json-summary', 'html'],
    },
  },
});

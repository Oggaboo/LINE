import { defineConfig } from 'vitest/config';

// Benchmarks run on demand (npm run bench), not with the test suite.
export default defineConfig({
  test: {
    environment: 'node',
    include: ['bench/**/*.bench.ts'],
    testTimeout: 600_000,
    disableConsoleIntercept: true,
  },
});

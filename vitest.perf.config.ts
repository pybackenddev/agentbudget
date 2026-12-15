import { defineConfig } from 'vitest/config';

/** Timing measurements only, one file at a time so nothing competes for the CPU: `npm run test:perf`. Not part of `npm test`. */
export default defineConfig({
  test: {
    globalSetup: ['tests/global-setup.ts'],
    include: ['tests/perf/**/*.perf.test.ts'],
    fileParallelism: false,
    testTimeout: 60_000,
  },
});

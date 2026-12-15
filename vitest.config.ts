import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: ['tests/global-setup.ts'],
    include: ['tests/**/*.test.ts'],
    // Timing measurements live in tests/perf and run on their own (`npm run test:perf`): inside this parallel suite
    // other files saturate the CPU, so any wall-clock assertion would be load-sensitive.
    exclude: [...configDefaults.exclude, 'tests/perf/**'],
    testTimeout: 60_000,
  },
});

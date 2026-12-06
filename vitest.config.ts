import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // Forks (not worker threads) keep native modules such as `node:sqlite` isolated
    // per test file.
    pool: 'forks',
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
  resolve: {
    extensions: ['.ts', '.js', '.json'],
  },
});

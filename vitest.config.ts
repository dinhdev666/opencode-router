import { defineConfig } from 'vitest/config';

/**
 * P10: the Windows CI leg flaked once with `[vitest-worker]: Timeout calling "onTaskUpdate"`
 * after 922/923 tests had passed — a slow-runner worker-IPC failure, not a test assertion.
 * One bounded retry absorbs that infrastructure flake; it cannot hide a real failure because
 * a genuinely broken test still fails on the retry. It is limited to the Windows CI leg, so
 * Linux CI and every local run keep the exact 0-retry behaviour, and the suite size and all
 * assertions are unchanged.
 */
const CI_RETRY = process.env.CI === 'true' && process.platform === 'win32' ? 1 : 0;

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // Forks (not worker threads) keep native modules such as `node:sqlite` isolated
    // per test file.
    pool: 'forks',
    retry: CI_RETRY,
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
  resolve: {
    extensions: ['.ts', '.js', '.json'],
  },
});

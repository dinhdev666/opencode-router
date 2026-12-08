import { defineConfig } from 'vitest/config';

/**
 * The Windows CI leg flaked with `[vitest-worker]: Timeout calling "onTaskUpdate"` after
 * every test had passed — birpc's 60 s worker→host RPC timeout firing on a loaded runner,
 * not a test assertion (vitest-dev/vitest#11082). The primary fix is the pinned pnpm patch
 * `patches/vitest@3.2.7.patch`, which raises that timeout to 300 s. The bounded retry below
 * is belt-and-braces for the same infrastructure flake; it cannot hide a real failure
 * (a genuinely broken test still fails on the retry), it is limited to the Windows CI leg,
 * and the suite size and all assertions are unchanged.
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

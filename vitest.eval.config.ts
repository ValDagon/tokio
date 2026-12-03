import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const realFetch = fileURLToPath(new URL('./evals/real-fetch.ts', import.meta.url));
const sdkMock = fileURLToPath(new URL('./tests/mocks/sdk.ts', import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^sdk\/fetch$/, replacement: realFetch },
      { find: /^sdk$/, replacement: sdkMock },
      { find: /^sdk\/(db|api)$/, replacement: sdkMock },
    ],
  },
  test: {
    include: ['evals/**/*.eval.ts'],
    globalSetup: ['./evals/global-setup.ts'],
    environment: 'node',
    globals: false,
    restoreMocks: true,
    testTimeout: 120_000,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
});

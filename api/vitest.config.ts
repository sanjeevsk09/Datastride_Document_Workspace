import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    testTimeout: 30000,
    hookTimeout: 120000,
    // One in-memory Mongo per test file; files run sequentially to keep it light.
    fileParallelism: false,
  },
});

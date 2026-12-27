import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['apps/api/test/stress/*.stress.ts'],
    fileParallelism: false,
    testTimeout: 600_000,
    hookTimeout: 30_000,
  },
});

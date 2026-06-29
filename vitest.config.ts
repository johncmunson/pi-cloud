import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts', 'frontend/src/**/*.test.ts'],
    fileParallelism: false,
    restoreMocks: true,
    clearMocks: true,
  },
});

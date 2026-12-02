import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.{ts,tsx}'],
    setupFiles: ['test/setup.ts'],
    coverage: {
      provider: 'v8', reporter: ['text-summary', 'lcov'], allowExternal: true,
      include: ['src/**/*.{ts,tsx}', '*preview-config.ts', '../ops/*coverage.mjs'],
      exclude: ['**/node_modules/**', '**/test/**', '**/dist/**', '**/coverage/**'],
    },
  },
});

import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: './test/workers/entry.ts',
      miniflare: {
        compatibilityDate: '2026-11-27',
        compatibilityFlags: ['nodejs_compat'],
        network: { allow: ['127.0.0.1'] },
      },
    }),
  ],
  test: {
    include: ['test/workers/**/*.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 120_000,
  },
});

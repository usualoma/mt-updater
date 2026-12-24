import { defineConfig } from 'vitest/config'

/**
 * 本物のブラウザーで画面を操作するテスト（`npm run test:e2e`）。
 * 初回だけ `npx playwright install chromium` が要る。
 */
export default defineConfig({
  test: {
    include: ['test/e2e/**/*.e2e.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
})

import { defineConfig } from 'vitest/config'

/**
 * Docker で動かす実サーバーに対するテスト（`npm run servers:up` の後で `npm run test:servers`）。
 */
export default defineConfig({
  test: {
    include: ['test/remote-servers.test.ts', 'test/app-servers.test.ts'],
    env: { MT_UPDATER_TEST_SERVERS: '1' },
    // ログインの失敗をわざと遅らせるサーバーがある。
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
})

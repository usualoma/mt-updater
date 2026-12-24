import { readFileSync } from 'node:fs'
import { defineConfig } from 'tsup'

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  version: string
}

export default defineConfig({
  entry: { cli: 'src/cli.ts' },
  format: ['esm'],
  target: 'node22',
  platform: 'node',
  clean: true,
  // まとめた依存の一覧。scripts/third-party-licenses.mjs が読んで、ライセンス表記を作る。
  metafile: true,
  // npx での初回起動を軽くするため、依存も含めて 1 ファイルにまとめる。
  noExternal: [/^(?!.*\.node$).*/],
  // ssh2 は、あれば使う高速化用のネイティブモジュール（*.node）を try の中で読み込む。
  // 配布物には含めず、実行時に見つからないことにして、JavaScript だけの実装を使わせる。
  external: [/\.node$/],
  define: {
    __MT_UPDATER_VERSION__: JSON.stringify(pkg.version),
  },
  banner: {
    // CommonJS の依存（yauzl など）が require を使えるようにする。
    js: "import { createRequire as __mtUpdaterCreateRequire } from 'node:module'; const require = __mtUpdaterCreateRequire(import.meta.url);",
  },
})

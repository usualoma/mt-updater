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
  esbuildPlugins: [
    {
      // ssh2 は、あれば使う高速化用のパッケージ cpu-features も、try の中で名前だけで読み込む。
      // これはインストールに失敗しても許される依存（optional）で、無い環境でビルドすると、
      // 実行時に名前で探す読み込みがそのまま残る（上位のディレクトリの node_modules まで探しに行く）。
      // あっても無くても同じ配布物になるよう、いつも「無い」ものに置き換える。
      name: 'omit-cpu-features',
      setup(build) {
        build.onResolve({ filter: /^cpu-features$/ }, () => ({ path: 'cpu-features', namespace: 'omitted' }))
        build.onLoad({ filter: /.*/, namespace: 'omitted' }, () => ({
          contents: "throw new Error('cpu-features is not bundled')",
          loader: 'js',
        }))
      },
    },
  ],
  define: {
    __MT_UPDATER_VERSION__: JSON.stringify(pkg.version),
  },
  banner: {
    // CommonJS の依存（yauzl など）が require を使えるようにする。
    js: "import { createRequire as __mtUpdaterCreateRequire } from 'node:module'; const require = __mtUpdaterCreateRequire(import.meta.url);",
  },
})

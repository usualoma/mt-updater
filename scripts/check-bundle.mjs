// dist/cli.js は、依存をすべてまとめて配る。実行時に読み込むのは、Node.js に組み込みの
// モジュールだけのはずなので、それ以外を名前で読み込む箇所が残っていないことを確かめる。
//
// まとめ損ねた読み込み（インストールされていない任意の依存を、try の中で読み込む箇所など）は、
// ビルドでは警告にもならず、実行時に、上位のディレクトリの node_modules まで探しに行く。
// ビルドが書き出した一覧（dist/metafile-esm.json）から読む。
import { readFile } from 'node:fs/promises'
import { isBuiltin } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const metafile = JSON.parse(await readFile(join(root, 'dist', 'metafile-esm.json'), 'utf8'))

/** 配布物には入れず、見つからないことにしているネイティブモジュール（tsup.config.ts の external）。 */
const isOmittedNative = (path) => path.startsWith('.') && path.endsWith('.node')

const unexpected = new Set()
let count = 0
for (const output of Object.values(metafile.outputs)) {
  for (const imported of output.imports ?? []) {
    if (!imported.external) continue
    count++
    if (!isBuiltin(imported.path) && !isOmittedNative(imported.path)) unexpected.add(imported.path)
  }
}

if (unexpected.size > 0) {
  console.error(`配布物に、実行時に名前で読み込むモジュールが残っています: ${[...unexpected].sort().join(', ')}`)
  process.exit(1)
}
console.log(`実行時の読み込み: ${count} 件（Node.js の組み込みと、省いたネイティブモジュールだけ）`)

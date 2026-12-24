// dist/cli.js には依存ライブラリをまとめて入れているので、それぞれのライセンス表記を
// dist/THIRD-PARTY-LICENSES.txt として一緒に配る。
// どのライブラリが入ったかは、ビルドが書き出した一覧（dist/metafile-esm.json）から読む。
import { readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const metafilePath = join(root, 'dist', 'metafile-esm.json')
const outputPath = join(root, 'dist', 'THIRD-PARTY-LICENSES.txt')

const metafile = JSON.parse(await readFile(metafilePath, 'utf8'))

/** まとめられたファイルのパスから、パッケージのディレクトリ（node_modules/…）を取り出す。 */
function packageDirOf(inputPath) {
  const marker = 'node_modules/'
  const index = inputPath.lastIndexOf(marker)
  if (index < 0) return undefined
  const [first, second] = inputPath.slice(index + marker.length).split('/')
  const name = first.startsWith('@') ? `${first}/${second}` : first
  return inputPath.slice(0, index + marker.length) + name
}

const directories = new Set()
for (const inputPath of Object.keys(metafile.inputs)) {
  const directory = packageDirOf(inputPath.replaceAll('\\', '/'))
  if (directory) directories.add(directory)
}

const sections = []
const missing = []
for (const directory of [...directories].sort()) {
  const absolute = join(root, directory)
  const pkg = JSON.parse(await readFile(join(absolute, 'package.json'), 'utf8'))
  const files = (await readdir(absolute)).filter((name) => /^(licen[cs]e|notice|copying)/i.test(name)).sort()
  if (files.length === 0) {
    missing.push(`${pkg.name}@${pkg.version}`)
    continue
  }
  const texts = []
  for (const file of files) texts.push((await readFile(join(absolute, file), 'utf8')).trim())
  const repository = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url
  sections.push(
    [
      '='.repeat(78),
      `${pkg.name} ${pkg.version}`,
      `License: ${typeof pkg.license === 'string' ? pkg.license : 'see below'}`,
      ...(repository ? [`Repository: ${repository}`] : []),
      '='.repeat(78),
      '',
      texts.join('\n\n'),
      '',
    ].join('\n'),
  )
}

// 表記の無いライブラリを黙って配らない。見つけたら、ビルドを失敗させる。
if (missing.length > 0) {
  console.error(`ライセンスのファイルが見つからない依存があります: ${missing.join(', ')}`)
  process.exit(1)
}

const header = [
  'This file lists the third-party software bundled into dist/cli.js,',
  'together with the license of each package.',
  '',
  '',
].join('\n')
await writeFile(outputPath, header + sections.join('\n'))
await rm(metafilePath)
console.log(`THIRD-PARTY-LICENSES.txt: ${sections.length} packages`)

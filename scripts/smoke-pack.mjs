// 配布物（npm pack で作る tarball）だけで動くことを確かめる。
// 開発用の node_modules が無い別の場所に入れ、起動して、画面が返ることまで見る。
// 依存のまとめ漏れや、配布物に入れ忘れたファイルは、ここで見つかる。
import { execFile, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const root = fileURLToPath(new URL('..', import.meta.url))
const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const shell = process.platform === 'win32'

// `npm publish --dry-run` から呼ばれると、「実際には何もしない」という設定が環境変数で引き継がれ、
// ここで呼ぶ npm も、配布物を書き出さず、入れもしなくなる。確かめるために実際に行うので、外す。
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'npm_config_dry_run'),
)

const EXPECTED_FILES = ['LICENSE', 'README.md', 'dist/THIRD-PARTY-LICENSES.txt', 'dist/cli.js', 'package.json']

function check(condition, message) {
  if (!condition) throw new Error(message)
}

const work = await mkdtemp(join(tmpdir(), 'mt-updater-pack-'))
let child
try {
  // ---- 配布物の中身 ----
  const packed = await run(npm, ['pack', '--json', '--pack-destination', work], { cwd: root, shell, env })
  const [info] = JSON.parse(packed.stdout)
  const files = info.files.map((file) => file.path).sort()
  check(
    JSON.stringify(files) === JSON.stringify(EXPECTED_FILES),
    `配布物の中身が想定と違います:\n  実際: ${files.join(', ')}\n  想定: ${EXPECTED_FILES.join(', ')}`,
  )
  console.log(`配布物: ${info.filename}（${Math.round(info.size / 1024)} KB、${files.length} ファイル）`)

  // ---- 別の場所に入れる（依存は 1 つも取りに行かない） ----
  const app = join(work, 'app')
  await run(
    npm,
    ['install', '--prefix', app, join(work, info.filename), '--offline', '--no-audit', '--no-fund', '--no-save'],
    { cwd: work, shell, env },
  )
  const installed = join(app, 'node_modules', ...pkg.name.split('/'))
  const others = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8')).dependencies
  check(others === undefined || Object.keys(others).length === 0, '配布物に dependencies があります')
  const bin = join(app, 'node_modules', '.bin', process.platform === 'win32' ? 'mt-updater.cmd' : 'mt-updater')
  check(existsSync(bin), `コマンドが作られていません: ${bin}`)

  // ---- 起動する ----
  const cli = join(installed, 'dist', 'cli.js')
  const version = (await run(process.execPath, [cli, '--version'], { cwd: work })).stdout.trim()
  check(version === pkg.version, `--version が ${version} を返しました（package.json は ${pkg.version}）`)

  child = spawn(process.execPath, [cli, '--no-open'], {
    cwd: work,
    env: { ...process.env, MT_UPDATER_HOME: join(work, 'home') },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  const url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`起動しませんでした:\n${output}`)), 15_000)
    const onData = (chunk) => {
      output += chunk
      const found = output.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=\S+/)
      if (found) {
        clearTimeout(timer)
        resolve(found[0])
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.on('exit', (code) => reject(new Error(`起動の途中で終了しました（${code}）:\n${output}`)))
  })

  // 合い言葉つきの URL で Cookie を受け取り、その Cookie で画面を開く。
  const first = await fetch(url, { redirect: 'manual' })
  check(first.status === 200, `合い言葉つきの URL が ${first.status} を返しました`)
  const cookie = first.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ')
  const origin = new URL(url).origin
  // 画面は、起動のたびに変わる経路で開く。入り口の画面が、そこへ移る。
  const home = (await first.text()).match(/location\.replace\("(\/s\/[0-9a-f]{32}\/)"\)/)?.[1]
  check(home !== undefined, '入り口の画面に、移る先がありません')
  const page = await fetch(`${origin}${home}`, { headers: { cookie } })
  const html = await page.text()
  check(page.status === 200 && html.includes('<form') && html.includes('SFTP'), `接続の画面が返りません（${page.status}）`)
  for (const path of ['/', home]) {
    const refused = await fetch(`${origin}${path}`)
    check(refused.status === 403, `合い言葉なしの ${path} に ${refused.status} が返りました`)
  }

  console.log(`起動: ${pkg.name} ${version} が、配布物だけで動きました`)
} finally {
  if (child && child.exitCode === null) {
    const exited = new Promise((resolve) => child.on('exit', resolve))
    child.kill()
    await exited
  }
  await rm(work, { recursive: true, force: true, maxRetries: 5 })
}

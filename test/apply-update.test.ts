import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { applyUpdate, UpdateError, type ApplyUpdateOptions, type UpdateEvent } from '../src/core/apply-update.js'
import type { LoadedPackage } from '../src/core/package.js'
import { prepareUpdate } from '../src/core/prepare-update.js'
import { RemoteFsError } from '../src/core/remote-fs.js'
import { remotePathFor, type RemoteLayout } from '../src/core/remote-path.js'
import { backupPathOf, readRunRecord, type LogEntry } from '../src/core/run-record.js'
import { checksumsOf, makePackage, makeTempDir, mtFiles, type FixtureFile } from './support/fixtures.js'
import { install } from './support/install.js'
import { MemoryRemoteFs, type MemoryRemoteFsOptions, type RecordedOperation } from './support/memory-remote-fs.js'

let dir: string
let cleanup: () => Promise<void>

beforeEach(async () => {
  ;({ dir, cleanup } = await makeTempDir())
})
afterEach(async () => {
  await cleanup()
})

const layout: RemoteLayout = { mtDir: '/www/mt', staticDir: '/www/mt/mt-static' }

/** 設置済みの側。mt.cgi は 700、設定ファイルの見本は 600 で運用しているサーバー。 */
const oldFiles = (): FixtureFile[] => [
  ...mtFiles('9.9.8').map((file) => (file.path === 'mt.cgi' ? { ...file, mode: 0o700 } : file)),
  { path: 'lib/MT/Gone.pm', data: 'gone\n' },
  { path: 'lib/MT/Legacy/A.pm', data: 'legacy a\n' },
  { path: 'lib/MT/Legacy/Deep/B.pm', data: 'legacy b\n' },
  { path: 'mt-static/old/a.js', data: '/* old */\n' },
  { path: 'plugins/Old/config.yaml', data: 'name: Old\n' },
]

const newFiles = (): FixtureFile[] => [
  ...mtFiles('9.9.9'),
  { path: 'mt-new.cgi', data: '#!/usr/bin/perl\n# new\n', mode: 0o755 },
  { path: 'lib/MT/New.pm', data: 'new\n' },
  { path: 'mt-static/new/b.js', data: '/* new */\n' },
  { path: 'php/new.php', data: '<?php // new\n', mode: 0o755 },
  { path: 'tools/new-tool', data: '#!/usr/bin/perl\n# tool\n', mode: 0o755 },
]

const contentOf = (files: FixtureFile[], path: string): string =>
  (files.find((file) => file.path === path) as FixtureFile).data

interface Scenario {
  fs: MemoryRemoteFs
  newPackage: LoadedPackage
  runDir: string
  events: UpdateEvent[]
  /** 調査からやり直して実行する（画面での「もう一度実行」と同じ）。 */
  run: (overrides?: Partial<ApplyUpdateOptions>) => ReturnType<typeof applyUpdate>
}

async function scenario(
  options: {
    fsOptions?: MemoryRemoteFsOptions
    layout?: RemoteLayout
    old?: FixtureFile[]
    new?: FixtureFile[]
  } = {},
): Promise<Scenario> {
  const target = options.layout ?? layout
  const fs = new MemoryRemoteFs(options.fsOptions)
  install(fs, target, options.old ?? oldFiles())
  const newPackage = await makePackage(join(dir, 'new'), options.new ?? newFiles())
  const runDir = join(dir, 'run')
  const events: UpdateEvent[] = []

  const run: Scenario['run'] = async (overrides = {}) => {
    const prepared = await prepareUpdate({ fs, mtDir: target.mtDir, newPackage, staticDir: target.staticDir })
    fs.operations.length = 0
    return applyUpdate({
      fs,
      prepared,
      newPackage,
      runDir,
      retryDelayMs: 0,
      onEvent: (event) => events.push(event),
      ...overrides,
    })
  }
  return { fs, newPackage, runDir, events, run }
}

/** 接続先が、新しいパッケージをそのまま設置した状態と同じになっていること。 */
function expectUpdated(fs: MemoryRemoteFs, files: FixtureFile[], target = layout): void {
  for (const file of files) {
    expect(fs.content(remotePathFor(target, file.path)), file.path).toBe(file.data)
  }
  expect(fs.content(`${target.mtDir}/CHECKSUMS`)).toBe(checksumsOf(files))
}

const tempFilesOn = (fs: MemoryRemoteFs): string[] => fs.filePaths().filter((path) => path.includes('.mt-updater-tmp-'))

const logOf = (events: UpdateEvent[], kind: LogEntry['kind']): (string | undefined)[] =>
  events.flatMap((event) => (event.type === 'log' && event.entry.kind === kind ? [event.entry.path] : []))

const failOn =
  (predicate: (operation: RecordedOperation) => boolean, times = Infinity) =>
  (operation: RecordedOperation): Error | undefined => {
    if (times <= 0 || !predicate(operation)) return undefined
    times--
    return new RemoteFsError('EUNKNOWN', `失敗（テスト）: ${operation.op} ${operation.path}`)
  }

describe('applyUpdate', () => {
  it('置き換え・追加・削除を反映し、最後に CHECKSUMS を置く', async () => {
    const { fs, run } = await scenario()
    fs.put('/www/mt/mt-config.cgi', 'DBPassword secret\n')
    fs.put('/www/mt/plugins/Mine/config.yaml', 'name: Mine\n')

    const result = await run()

    expectUpdated(fs, newFiles())
    expect(fs.has('/www/mt/lib/MT/Gone.pm')).toBe(false)
    expect(fs.has('/www/mt/mt-static/old/a.js')).toBe(false)
    // どちらの一覧にも無いファイルは触らない。
    expect(fs.content('/www/mt/mt-config.cgi')).toBe('DBPassword secret\n')
    expect(fs.content('/www/mt/plugins/Mine/config.yaml')).toBe('name: Mine\n')
    expect(tempFilesOn(fs)).toEqual([])

    expect(result).toMatchObject({
      uploaded: 10,
      removed: 5,
      alreadyUpdated: 0,
      alreadyRemoved: 0,
      mismatches: [],
      warnings: [],
      restorable: true,
    })
  })

  it('全部ダウンロードしてからアップロードし、削除はその後、CHECKSUMS は最後', async () => {
    const { fs, run } = await scenario()

    await run({ concurrency: 3 })

    const indexes = (op: string): number[] =>
      fs.operations.flatMap((operation, index) => (operation.op === op ? [index] : []))
    const downloads = indexes('download')
    const uploads = indexes('upload')
    const removals = fs.operations.flatMap((operation, index) =>
      operation.op === 'remove' && operation.path.endsWith('.pm') ? [index] : [],
    )
    expect(downloads).toHaveLength(10)
    expect(Math.max(...downloads)).toBeLessThan(Math.min(...uploads))
    // 最後のアップロード（CHECKSUMS）を除いて、アップロードは削除より前。
    expect(Math.max(...uploads.slice(0, -1))).toBeLessThan(Math.min(...removals))

    const last = fs.operations.at(-1) as RecordedOperation
    expect(last).toMatchObject({ op: 'rename', to: '/www/mt/CHECKSUMS' })
    expect(Math.max(...removals)).toBeLessThan(uploads.at(-1) as number)
  })

  it('lib/MT.pm は、ほかのファイルを全部置いてから置く', async () => {
    const { fs, run } = await scenario()

    await run({ concurrency: 3 })

    const placed = fs.operations.filter((operation) => operation.op === 'rename').map((operation) => operation.to)
    expect(placed.slice(-2)).toEqual(['/www/mt/lib/MT.pm', '/www/mt/CHECKSUMS'])
  })

  it('mt-static が別の場所にあっても、そこを更新する', async () => {
    const split = { mtDir: '/cgi-bin/mt', staticDir: '/htdocs/static' }
    const { fs, run } = await scenario({ layout: split })

    await run()

    expectUpdated(fs, newFiles(), split)
    expect(fs.content('/htdocs/static/new/b.js')).toBe('/* new */\n')
    expect(fs.has('/htdocs/static/old/a.js')).toBe(false)
    expect(fs.has('/cgi-bin/mt/mt-static')).toBe(false)
  })

  it('置き換え・削除する前の内容を、手元にバックアップとして残す', async () => {
    const { run, runDir } = await scenario()

    await run()

    expect(await readFile(backupPathOf(runDir, 'mt.cgi'), 'utf8')).toBe(contentOf(oldFiles(), 'mt.cgi'))
    expect(await readFile(backupPathOf(runDir, 'lib/MT/Gone.pm'), 'utf8')).toBe('gone\n')
    expect(await readFile(backupPathOf(runDir, 'mt-static/old/a.js'), 'utf8')).toBe('/* old */\n')
    expect(await readFile(join(runDir, 'CHECKSUMS.before'), 'utf8')).toBe(checksumsOf(oldFiles()))

    const record = await readRunRecord(runDir)
    expect(record).toMatchObject({
      status: 'completed',
      fromVersion: '9.9.8',
      toVersion: '9.9.9',
      skipVerify: false,
      hadChecksums: true,
      backupComplete: true,
      layout,
    })
    expect(record?.before['mt.cgi']).toBe('backup')
    expect(record?.before['lib/MT/Gone.pm']).toBe('backup')
    expect(record?.before['lib/MT/New.pm']).toBe('absent')
    expect(record?.modes).toMatchObject({ 'mt.cgi': 0o700, 'lib/MT.pm': 0o644, 'lib/MT/Gone.pm': 0o644 })
    // 作業用のディレクトリは残さない。
    expect(await readdir(runDir)).not.toContain('tmp')
  })

  it('進み具合とログを通知し、ログはファイルにも残す', async () => {
    const { run, runDir, events } = await scenario()

    await run()

    expect(events.flatMap((event) => (event.type === 'phase' ? [event.phase] : []))).toEqual([
      'scan',
      'verify',
      'upload',
      'remove',
      'checksums',
    ])
    const uploads = events.filter((event) => event.type === 'progress' && event.phase === 'upload')
    expect(uploads.at(-1)).toEqual({ type: 'progress', phase: 'upload', done: 10, total: 10 })

    const lines = (await readFile(join(runDir, 'log.jsonl'), 'utf8')).trim().split('\n')
    const entries = lines.map((line) => JSON.parse(line) as LogEntry)
    expect(entries.filter((entry) => entry.kind === 'uploaded')).toHaveLength(11)
    expect(entries.filter((entry) => entry.kind === 'removed')).toHaveLength(5)
  })
})

describe('applyUpdate: パーミッション', () => {
  it('置き換えるファイルは元の値に戻し、新しい実行ファイルは mt.cgi に合わせる', async () => {
    const { fs, run } = await scenario()
    fs.put('/www/mt/lib/MT.pm', contentOf(oldFiles(), 'lib/MT.pm'), 0o600)

    await run()

    expect(fs.modeOf('/www/mt/mt.cgi')).toBe(0o700)
    expect(fs.modeOf('/www/mt/lib/MT.pm')).toBe(0o600)
    // 新しい CGI とツールは、サーバーの mt.cgi と同じ値。
    expect(fs.modeOf('/www/mt/mt-new.cgi')).toBe(0o700)
    expect(fs.modeOf('/www/mt/tools/new-tool')).toBe(0o700)
    // それ以外の新しいファイルは、パッケージ内で実行権限が付いていてもサーバーの既定値のまま。
    expect(fs.modeOf('/www/mt/php/new.php')).toBe(0o644)
    expect(fs.modeOf('/www/mt/lib/MT/New.pm')).toBe(0o644)
    expect(fs.modeOf('/www/mt/mt-static/new/b.js')).toBe(0o644)
  })

  it('パーミッションを変えられないサーバーでは、警告を 1 度出して続ける', async () => {
    const { fs, run } = await scenario({ fsOptions: { chmodSupported: false } })

    const result = await run({ concurrency: 1 })

    expectUpdated(fs, newFiles())
    expect(result.warnings.map((entry) => entry.kind)).toEqual(['chmod-unsupported'])
    expect(fs.operations.filter((operation) => operation.op === 'chmod')).toHaveLength(1)
    // 既存のファイルには直接上書きするので、パーミッションは残る（mt.cgi が実行できなくならない）。
    expect(fs.modeOf('/www/mt/mt.cgi')).toBe(0o700)
    expect(tempFilesOn(fs)).toEqual([])
    // 新しい実行ファイルには付けられないので、サーバーの既定値になる。
    expect(fs.modeOf('/www/mt/mt-new.cgi')).toBe(0o644)
  })

  it('パーミッションを返さないサーバーでは、既存のファイルに直接上書きして値を保つ', async () => {
    const { fs, run } = await scenario({ fsOptions: { reportsModes: false } })

    const result = await run()

    expectUpdated(fs, newFiles())
    expect(fs.modeOf('/www/mt/mt.cgi')).toBe(0o700)
    expect(fs.modeOf('/www/mt/mt-new.cgi')).toBe(0o644)
    expect(fs.operations.filter((operation) => operation.op === 'chmod')).toEqual([])
    expect(result.warnings).toEqual([])
  })
})

describe('applyUpdate: 上書きの改名ができないサーバー', () => {
  it('削除してから改名する方法に切り替える', async () => {
    const { fs, run, events } = await scenario({ fsOptions: { renameOverwrites: false } })

    await run()

    expectUpdated(fs, newFiles())
    expect(fs.modeOf('/www/mt/mt.cgi')).toBe(0o700)
    expect(tempFilesOn(fs)).toEqual([])
    expect(logOf(events, 'rename-fallback')).toHaveLength(1)
  })

  it('改名の応答を受け取れずに切れても、やり直して最後まで進む', async () => {
    const { fs, run } = await scenario({ fsOptions: { renameOverwrites: false } })
    // 追加するファイルの改名が、サーバーでは済んだのに、応答を受け取る前に接続が切れる。
    let lost = 0
    fs.failAfterRename = (operation) =>
      operation.to === '/www/mt/lib/MT/New.pm' && lost++ === 0
        ? new RemoteFsError('ECONNECTION', '接続が切れました')
        : undefined

    const result = await run()

    expect(lost).toBeGreaterThan(0)
    expectUpdated(fs, newFiles())
    expect(tempFilesOn(fs)).toEqual([])
    expect(result.warnings.map((entry) => [entry.kind, entry.path])).toEqual([['retry', 'lib/MT/New.pm']])
  })

  it('削除と改名の間で切れても、やり直せば元のパーミッションで置かれる', async () => {
    const { fs, run, runDir } = await scenario({ fsOptions: { renameOverwrites: false } })
    // mt.cgi を削除した直後の改名だけが、何度やっても失敗する。
    let removed = false
    fs.failWith = (operation) => {
      if (operation.op === 'remove' && operation.path === '/www/mt/mt.cgi') removed = true
      return removed && operation.op === 'rename' && operation.to === '/www/mt/mt.cgi'
        ? new RemoteFsError('ECONNECTION', '接続が切れました')
        : undefined
    }
    await expect(run()).rejects.toMatchObject({ code: 'FILE_FAILED', path: 'mt.cgi' })
    expect(fs.has('/www/mt/mt.cgi')).toBe(false)

    fs.failWith = undefined
    const result = await run()

    expectUpdated(fs, newFiles())
    expect(fs.modeOf('/www/mt/mt.cgi')).toBe(0o700)
    expect(fs.modeOf('/www/mt/mt-new.cgi')).toBe(0o700)
    expect(result.warnings.map((entry) => [entry.kind, entry.path])).toEqual([['missing', 'mt.cgi']])
    // バックアップと記録は、1 回目に見た更新前の状態のまま。
    expect(await readFile(backupPathOf(runDir, 'mt.cgi'), 'utf8')).toBe(contentOf(oldFiles(), 'mt.cgi'))
    const record = await readRunRecord(runDir)
    expect(record?.before['mt.cgi']).toBe('backup')
    expect(record?.modes['mt.cgi']).toBe(0o700)
  })

  it('権限が無くて改名できないときは、元のファイルを消さずに止まる', async () => {
    const { fs, run } = await scenario()
    fs.failWith = (operation) =>
      operation.op === 'rename' && operation.to === '/www/mt/mt.cgi'
        ? new RemoteFsError('EACCES', '権限がありません')
        : undefined

    await expect(run()).rejects.toMatchObject({ code: 'FILE_FAILED', path: 'mt.cgi' })

    expect(fs.content('/www/mt/mt.cgi')).toBe(contentOf(oldFiles(), 'mt.cgi'))
    expect(tempFilesOn(fs)).toEqual([])
  })
})

describe('applyUpdate: 接続先が一覧と違うとき', () => {
  it('内容が一致しないファイルは、バックアップを取ってから置き換え、一覧にして返す', async () => {
    const { fs, run, runDir } = await scenario()
    fs.put('/www/mt/lib/MT/App.pm', 'customized\n')
    fs.put('/www/mt/lib/MT/Gone.pm', 'customized too\n')

    const result = await run()

    expectUpdated(fs, newFiles())
    expect(fs.has('/www/mt/lib/MT/Gone.pm')).toBe(false)
    expect(result.mismatches).toEqual(['lib/MT/App.pm', 'lib/MT/Gone.pm'])
    // 並列に照合するので、警告の順序は決まっていない。
    expect(result.warnings.map((entry) => [entry.kind, entry.path]).sort()).toEqual([
      ['mismatch', 'lib/MT/App.pm'],
      ['mismatch', 'lib/MT/Gone.pm'],
    ])
    expect(await readFile(backupPathOf(runDir, 'lib/MT/App.pm'), 'utf8')).toBe('customized\n')
    expect(await readFile(backupPathOf(runDir, 'lib/MT/Gone.pm'), 'utf8')).toBe('customized too\n')
  })

  it('置き換えるはずのファイルが無ければ新規として置き、削除するはずのファイルが無ければ済んだものとする', async () => {
    const { fs, run, runDir } = await scenario()
    await fs.remove('/www/mt/lib/MT/App.pm')
    await fs.remove('/www/mt/lib/MT/Gone.pm')

    const result = await run()

    expectUpdated(fs, newFiles())
    expect(result).toMatchObject({ uploaded: 10, removed: 4, alreadyRemoved: 1 })
    expect(result.warnings.map((entry) => [entry.kind, entry.path])).toEqual([['missing', 'lib/MT/App.pm']])
    const record = await readRunRecord(runDir)
    expect(record?.before['lib/MT/App.pm']).toBe('absent')
    expect(record?.before['lib/MT/Gone.pm']).toBe('absent')
  })

  it('追加するファイルの場所に別のファイルがあれば、バックアップを取ってから置き換える', async () => {
    const { fs, run, runDir } = await scenario()
    fs.put('/www/mt/lib/MT/New.pm', 'someone put this\n', 0o600)

    const result = await run()

    expectUpdated(fs, newFiles())
    expect(fs.modeOf('/www/mt/lib/MT/New.pm')).toBe(0o600)
    expect(result.warnings.map((entry) => [entry.kind, entry.path])).toEqual([
      ['unexpected-existing', 'lib/MT/New.pm'],
    ])
    expect(await readFile(backupPathOf(runDir, 'lib/MT/New.pm'), 'utf8')).toBe('someone put this\n')
    expect((await readRunRecord(runDir))?.before['lib/MT/New.pm']).toBe('backup')
  })

  it('ファイルのはずの場所がディレクトリなら、何も書き換えずに止まる', async () => {
    const { fs, run } = await scenario()
    fs.put('/www/mt/lib/MT/New.pm/oops.txt', 'oops\n')
    const before = fs.filePaths()

    await expect(run()).rejects.toMatchObject({ code: 'UNEXPECTED_DIRECTORY', path: 'lib/MT/New.pm' })

    expect(fs.filePaths()).toEqual(before)
    expect(fs.content('/www/mt/CHECKSUMS')).toBe(checksumsOf(oldFiles()))
  })
})

describe('applyUpdate: 空になったディレクトリ', () => {
  it('ファイルを削除して空になったディレクトリを、深い階層から消す', async () => {
    const { fs, run } = await scenario()

    const result = await run()

    expect(fs.has('/www/mt/lib/MT/Legacy')).toBe(false)
    expect(fs.has('/www/mt/mt-static/old')).toBe(false)
    expect(fs.has('/www/mt/plugins/Old')).toBe(false)
    // lib/MT/Legacy/Deep、lib/MT/Legacy、mt-static/old、plugins/Old と、空になった plugins
    expect(fs.has('/www/mt/plugins')).toBe(false)
    expect(result.removedDirectories).toBe(5)
    // 新しい側でも使うディレクトリは残る。
    expect(fs.has('/www/mt/lib/MT')).toBe(true)
    expect(fs.has('/www/mt/mt-static')).toBe(true)
  })

  it('一覧に無いファイルが残っているディレクトリは消さない', async () => {
    const { fs, run } = await scenario()
    fs.put('/www/mt/plugins/Old/local-settings.yaml', 'mine\n')
    fs.put('/www/mt/lib/MT/Legacy/Deep/Mine.pm', 'mine\n')

    const result = await run()

    expect(fs.content('/www/mt/plugins/Old/local-settings.yaml')).toBe('mine\n')
    expect(fs.content('/www/mt/lib/MT/Legacy/Deep/Mine.pm')).toBe('mine\n')
    expect(fs.has('/www/mt/plugins/Old/config.yaml')).toBe(false)
    expect(fs.has('/www/mt/mt-static/old')).toBe(false)
    expect(result.removedDirectories).toBe(1)
  })
})

describe('applyUpdate: 失敗と再実行', () => {
  it('一時的な失敗は再試行する', async () => {
    const { fs, run } = await scenario()
    fs.failWith = failOn((operation) => operation.op === 'upload' && operation.path.startsWith('/www/mt/lib/'), 2)

    const result = await run({ concurrency: 1 })

    expectUpdated(fs, newFiles())
    expect(result.warnings.map((entry) => entry.kind)).toEqual(['retry', 'retry'])
    expect(tempFilesOn(fs)).toEqual([])
  })

  it('再試行しても駄目なら全体を止め、CHECKSUMS は古いまま残す', async () => {
    const { fs, run, runDir } = await scenario()
    fs.failWith = failOn((operation) => operation.op === 'upload' && operation.path.startsWith('/www/mt/mt-static/'))

    const error = await run({ concurrency: 1 }).then(
      () => undefined,
      (reason: unknown) => reason,
    )

    expect(error).toBeInstanceOf(UpdateError)
    expect(error).toMatchObject({ code: 'FILE_FAILED', path: 'mt-static/mt.js' })
    // 3 回試している。
    expect(
      fs.operations.filter((operation) => operation.op === 'upload' && operation.path.startsWith('/www/mt/mt-static/')),
    ).toHaveLength(3)
    expect(fs.content('/www/mt/CHECKSUMS')).toBe(checksumsOf(oldFiles()))
    // 削除には進んでいない。
    expect(fs.has('/www/mt/lib/MT/Gone.pm')).toBe(true)
    expect(tempFilesOn(fs)).toEqual([])
    expect(await readRunRecord(runDir)).toMatchObject({
      status: 'failed',
      backupComplete: true,
      error: { path: 'mt-static/mt.js' },
    })
  })

  it('権限が無いなど、試しても変わらない失敗は再試行しない', async () => {
    const { fs, run } = await scenario()
    fs.failWith = (operation) =>
      operation.op === 'upload' ? new RemoteFsError('EACCES', '権限がありません') : undefined

    await expect(run({ concurrency: 1 })).rejects.toMatchObject({ code: 'FILE_FAILED' })

    expect(fs.operations.filter((operation) => operation.op === 'upload')).toHaveLength(1)
  })

  it('もう一度実行すると、済んだファイルを飛ばして続きから進む', async () => {
    const { fs, run, runDir } = await scenario()
    fs.failWith = failOn((operation) => operation.op === 'upload' && operation.path.startsWith('/www/mt/mt-static/'))
    await expect(run({ concurrency: 1 })).rejects.toThrow(UpdateError)
    // lib/ 以下は 1 回目でアップロード済み。ただし lib/MT.pm は最後に置くので、まだ古い。
    expect(fs.content('/www/mt/lib/MT/App.pm')).toBe(contentOf(newFiles(), 'lib/MT/App.pm'))
    expect(fs.content('/www/mt/lib/MT.pm')).toBe(contentOf(oldFiles(), 'lib/MT.pm'))

    fs.failWith = undefined
    const result = await run({ concurrency: 1 })

    expectUpdated(fs, newFiles())
    expect(fs.has('/www/mt/lib/MT/Gone.pm')).toBe(false)
    // lib/MT/App.pm、lib/MT/New.pm、mt-new.cgi は済んでいるので、アップロードし直さない。
    expect(result).toMatchObject({ alreadyUpdated: 3, uploaded: 7, removed: 5, mismatches: [], warnings: [] })
    const uploaded = fs.operations.filter((operation) => operation.op === 'rename').map((operation) => operation.to)
    expect(uploaded).not.toContain('/www/mt/lib/MT/App.pm')

    // バックアップは、1 回目に取った更新前の内容のまま。
    expect(await readFile(backupPathOf(runDir, 'lib/MT/App.pm'), 'utf8')).toBe(contentOf(oldFiles(), 'lib/MT/App.pm'))
    const record = await readRunRecord(runDir)
    expect(record?.status).toBe('completed')
    expect(record?.error).toBeUndefined()
    expect(record?.before['lib/MT/App.pm']).toBe('backup')
    expect(record?.before['lib/MT/New.pm']).toBe('absent')
  })

  it('前回の実行が残した一時ファイルを掃除する', async () => {
    const { fs, run, events } = await scenario()
    fs.put('/www/mt/lib/MT/.mt-updater-tmp-0123456789abcdef', 'half uploaded')
    // 形が違うものは、利用者のファイルかもしれないので触らない。
    fs.put('/www/mt/lib/MT/.mt-updater-tmp-notes', 'mine\n')

    await run()

    expect(fs.has('/www/mt/lib/MT/.mt-updater-tmp-0123456789abcdef')).toBe(false)
    expect(fs.content('/www/mt/lib/MT/.mt-updater-tmp-notes')).toBe('mine\n')
    expect(logOf(events, 'stale-temp-removed')).toHaveLength(1)
  })

  it('完了した実行記録や、別の更新の実行記録は引き継がない', async () => {
    const { fs, run, newPackage, runDir } = await scenario()
    await run()

    // 完了済みの記録に、もう一度同じ更新を重ねることはできない。
    const prepared = await prepareUpdate({ fs, mtDir: '/www/mt', newPackage })
    await expect(applyUpdate({ fs, prepared, newPackage, runDir })).rejects.toMatchObject({ code: 'RUN_MISMATCH' })
    expect((await readRunRecord(runDir))?.status).toBe('completed')
  })

  it('中断を指示されたら、途中で止まる', async () => {
    const { fs, run, runDir } = await scenario()
    const controller = new AbortController()
    fs.failWith = (operation) => {
      if (operation.op === 'upload') controller.abort()
      return undefined
    }

    await expect(run({ concurrency: 1, signal: controller.signal })).rejects.toMatchObject({ code: 'ABORTED' })

    expect(fs.content('/www/mt/CHECKSUMS')).toBe(checksumsOf(oldFiles()))
    expect((await readRunRecord(runDir))?.status).toBe('failed')
  })
})

describe('applyUpdate: 照合を省く', () => {
  it('ダウンロードせずに反映する。復元はできない', async () => {
    const { fs, run, runDir } = await scenario()
    fs.put('/www/mt/lib/MT/App.pm', 'customized\n')

    const result = await run({ skipVerify: true })

    expectUpdated(fs, newFiles())
    expect(fs.has('/www/mt/lib/MT/Gone.pm')).toBe(false)
    expect(fs.operations.filter((operation) => operation.op === 'download')).toEqual([])
    expect(result).toMatchObject({ uploaded: 10, removed: 5, mismatches: [], restorable: false })
    expect(fs.modeOf('/www/mt/mt.cgi')).toBe(0o700)
    expect(await readRunRecord(runDir)).toMatchObject({ skipVerify: true, backupComplete: false, before: {} })
  })
})

describe('applyUpdate: 接続先に CHECKSUMS が無いとき', () => {
  it('旧パッケージの一覧で更新し、CHECKSUMS を新しく置く', async () => {
    const fs = new MemoryRemoteFs()
    install(fs, layout, oldFiles(), { checksums: false })
    const oldPackage = await makePackage(join(dir, 'old'), oldFiles(), { checksums: false })
    const newPackage = await makePackage(join(dir, 'new'), newFiles())
    const runDir = join(dir, 'run')

    const prepared = await prepareUpdate({ fs, mtDir: '/www/mt', newPackage, oldPackage })
    await applyUpdate({ fs, prepared, newPackage, runDir })

    expectUpdated(fs, newFiles())
    expect((await readRunRecord(runDir))?.hadChecksums).toBe(false)
    expect(await readdir(runDir)).not.toContain('CHECKSUMS.before')
  })

  it('途中で止まっても、同じ旧パッケージを指定してもう一度実行すれば続きから進む', async () => {
    const fs = new MemoryRemoteFs()
    install(fs, layout, oldFiles(), { checksums: false })
    const oldPackage = await makePackage(join(dir, 'old'), oldFiles(), { checksums: false })
    const newPackage = await makePackage(join(dir, 'new'), newFiles())
    const runDir = join(dir, 'run')
    const run = async (): Promise<unknown> => {
      const prepared = await prepareUpdate({ fs, mtDir: '/www/mt', newPackage, oldPackage })
      return applyUpdate({ fs, prepared, newPackage, runDir, retryDelayMs: 0 })
    }

    // 削除の段階（lib/MT.pm は置き換え済み）で止まる。
    fs.failWith = failOn((operation) => operation.op === 'remove' && operation.path === '/www/mt/lib/MT/Gone.pm')
    await expect(run()).rejects.toMatchObject({ code: 'FILE_FAILED', path: 'lib/MT/Gone.pm' })
    expect(fs.content('/www/mt/lib/MT.pm')).toBe(contentOf(newFiles(), 'lib/MT.pm'))
    expect(fs.has('/www/mt/CHECKSUMS')).toBe(false)

    fs.failWith = undefined
    await run()

    expectUpdated(fs, newFiles())
    expect(fs.has('/www/mt/lib/MT/Gone.pm')).toBe(false)
    expect(await readRunRecord(runDir)).toMatchObject({ status: 'completed', hadChecksums: false, fromVersion: '9.9.8' })
    expect(await readFile(backupPathOf(runDir, 'lib/MT.pm'), 'utf8')).toBe(contentOf(oldFiles(), 'lib/MT.pm'))
  })

  it('新しいパッケージに CHECKSUMS が無ければ実行しない', async () => {
    const fs = new MemoryRemoteFs()
    install(fs, layout, oldFiles())
    const newPackage = await makePackage(join(dir, 'new'), newFiles(), { checksums: false })
    const prepared = await prepareUpdate({ fs, mtDir: '/www/mt', newPackage })

    await expect(applyUpdate({ fs, prepared, newPackage, runDir: join(dir, 'run') })).rejects.toMatchObject({
      code: 'NO_CHECKSUMS',
    })
  })
})

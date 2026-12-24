import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { applyUpdate, type ApplyUpdateOptions } from '../src/core/apply-update.js'
import type { LoadedPackage } from '../src/core/package.js'
import { prepareUpdate } from '../src/core/prepare-update.js'
import { RemoteFsError } from '../src/core/remote-fs.js'
import type { RemoteLayout } from '../src/core/remote-path.js'
import {
  restoreBlockerOf,
  RestoreError,
  restoreUpdate,
  type RestoreEvent,
  type RestoreUpdateOptions,
} from '../src/core/restore-update.js'
import { backupPathOf, readRunRecord, type LogEntry, type RunRecord } from '../src/core/run-record.js'
import { checksumsOf, makePackage, makeTempDir, mtFiles, type FixtureFile } from './support/fixtures.js'
import { install } from './support/install.js'
import { MemoryRemoteFs, type MemoryRemoteFsOptions } from './support/memory-remote-fs.js'

let dir: string
let cleanup: () => Promise<void>

beforeEach(async () => {
  ;({ dir, cleanup } = await makeTempDir())
})
afterEach(async () => {
  await cleanup()
})

const layout: RemoteLayout = { mtDir: '/www/mt', staticDir: '/www/mt/mt-static' }

/** 設置済みの側。mt.cgi は 700 で運用しているサーバー。 */
const oldFiles = (): FixtureFile[] => [
  ...mtFiles('9.9.8').map((file) => (file.path === 'mt.cgi' ? { ...file, mode: 0o700 } : file)),
  { path: 'mt-old.cgi', data: '#!/usr/bin/perl\n# old\n', mode: 0o700 },
  { path: 'lib/MT/Gone.pm', data: 'gone\n' },
  { path: 'lib/MT/Legacy/Deep/B.pm', data: 'legacy b\n' },
  { path: 'mt-static/old/a.js', data: '/* old */\n' },
  { path: 'plugins/Old/config.yaml', data: 'name: Old\n' },
]

const newFiles = (): FixtureFile[] => [
  ...mtFiles('9.9.9'),
  { path: 'mt-new.cgi', data: '#!/usr/bin/perl\n# new\n', mode: 0o755 },
  { path: 'lib/MT/New.pm', data: 'new\n' },
  { path: 'lib/MT/Fresh/Deep/C.pm', data: 'fresh\n' },
  { path: 'mt-static/new/b.js', data: '/* new */\n' },
  { path: 'plugins/New/config.yaml', data: 'name: New\n' },
]

interface Scenario {
  fs: MemoryRemoteFs
  newPackage: LoadedPackage
  runDir: string
  update: (overrides?: Partial<ApplyUpdateOptions>) => ReturnType<typeof applyUpdate>
  restore: (overrides?: Partial<RestoreUpdateOptions>) => ReturnType<typeof restoreUpdate>
}

async function scenario(
  options: { fsOptions?: MemoryRemoteFsOptions; layout?: RemoteLayout; checksums?: boolean } = {},
): Promise<Scenario> {
  const target = options.layout ?? layout
  const withChecksums = options.checksums ?? true
  const fs = new MemoryRemoteFs(options.fsOptions)
  install(fs, target, oldFiles(), { checksums: withChecksums, mtConfig: 'DBPassword secret\n' })
  // どちらの一覧にも無い、利用者のファイル。
  fs.put(`${target.mtDir}/plugins/Mine/config.yaml`, 'name: Mine\n')
  fs.put(`${target.staticDir}/support/uploads/photo.jpg`, 'jpeg')

  const newPackage = await makePackage(join(dir, 'new'), newFiles())
  const oldPackage = withChecksums
    ? undefined
    : await makePackage(join(dir, 'old'), oldFiles(), { checksums: false })
  const runDir = join(dir, 'run')

  const update: Scenario['update'] = async (overrides = {}) => {
    const prepared = await prepareUpdate({
      fs,
      mtDir: target.mtDir,
      newPackage,
      staticDir: target.staticDir,
      ...(oldPackage ? { oldPackage } : {}),
    })
    return applyUpdate({ fs, prepared, newPackage, runDir, retryDelayMs: 0, ...overrides })
  }
  const restore: Scenario['restore'] = async (overrides = {}) => {
    fs.operations.length = 0
    return restoreUpdate({ fs, runDir, retryDelayMs: 0, ...overrides })
  }
  return { fs, newPackage, runDir, update, restore }
}

async function expectRestoreError(promise: Promise<unknown>, code: RestoreError['code']): Promise<RestoreError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  expect(error).toBeInstanceOf(RestoreError)
  expect((error as RestoreError).code).toBe(code)
  return error as RestoreError
}

const tempFilesOn = (fs: MemoryRemoteFs): string[] => fs.filePaths().filter((path) => path.includes('.mt-updater-tmp-'))

describe('CHECKSUMS に載らないファイル（PLUGIN_VERSIONS）', () => {
  const pluginVersionsPath = `${layout.mtDir}/PLUGIN_VERSIONS`
  const newVersions = { path: 'PLUGIN_VERSIONS', data: 'Comments\t9.009009\n' }

  async function setup(): Promise<{
    fs: MemoryRemoteFs
    newPackage: LoadedPackage
    runDir: string
    update: () => ReturnType<typeof applyUpdate>
  }> {
    const fs = new MemoryRemoteFs()
    install(fs, layout, oldFiles())
    fs.put(pluginVersionsPath, 'Comments\t9.009008\n', 0o600)
    const newPackage = await makePackage(join(dir, 'new'), newFiles(), { unlisted: [newVersions] })
    const runDir = join(dir, 'run')
    const update = async (): ReturnType<typeof applyUpdate> => {
      const prepared = await prepareUpdate({ fs, mtDir: layout.mtDir, newPackage, staticDir: layout.staticDir })
      return applyUpdate({ fs, prepared, newPackage, runDir, retryDelayMs: 0, attempts: 1 })
    }
    return { fs, newPackage, runDir, update }
  }

  it('更新で置き換え、復元で元に戻す', async () => {
    const { fs, runDir, update } = await setup()
    const before = fs.snapshot()

    const result = await update()

    expect(result).toMatchObject({ mismatches: [], warnings: [] })
    expect(fs.content(pluginVersionsPath)).toBe(newVersions.data)
    expect(fs.modeOf(pluginVersionsPath)).toBe(0o600)
    // 接続先に置く CHECKSUMS は、パッケージのものそのまま（PLUGIN_VERSIONS は載らない）。
    expect(fs.content(`${layout.mtDir}/CHECKSUMS`)).toBe(checksumsOf(newFiles()))

    const restored = await restoreUpdate({ fs, runDir, retryDelayMs: 0 })

    expect(restored).toMatchObject({ skipped: [], warnings: [] })
    expect(fs.snapshot()).toEqual(before)
  })

  it('置き換えた後で止まった更新をやり直しても、復元で元に戻る', async () => {
    const { fs, runDir, update } = await setup()
    const before = fs.snapshot()

    // lib/MT.pm（lib 直下に置く唯一のファイル）は最後にアップロードするので、
    // そこで止めると、PLUGIN_VERSIONS は置き換えが済んでいる。
    fs.failWith = (operation) =>
      operation.op === 'upload' && /^\/www\/mt\/lib\/[^/]+$/.test(operation.path)
        ? new RemoteFsError('EUNKNOWN', '失敗（テスト）')
        : undefined
    await expect(update()).rejects.toThrow()
    expect(fs.content(pluginVersionsPath)).toBe(newVersions.data)

    fs.failWith = undefined
    const result = await update()
    expect(result).toMatchObject({ mismatches: [], warnings: [] })

    await restoreUpdate({ fs, runDir, retryDelayMs: 0 })

    expect(fs.snapshot()).toEqual(before)
  })
})

describe('restoreUpdate', () => {
  it('更新してから復元すると、接続先が更新前と同じ状態に戻る', async () => {
    const { fs, update, restore } = await scenario()
    const before = fs.snapshot()
    await update()
    expect(fs.snapshot()).not.toEqual(before)

    const result = await restore()

    // ファイルの内容、パーミッション、ディレクトリのすべてが元どおり。
    expect(fs.snapshot()).toEqual(before)
    expect(result).toEqual({
      // 置き換えた 5 個（mt.cgi、lib/MT.pm、lib/MT/App.pm、mt-static/mt.js、php/mt.php）と、削除した 5 個
      restored: 10,
      removed: 5,
      // lib/MT/Fresh/Deep、lib/MT/Fresh、mt-static/new、plugins/New
      removedDirectories: 4,
      skipped: [],
      checksums: 'restored',
      warnings: [],
    })
  })

  it('mt-static が別の場所にあっても戻せる', async () => {
    const split = { mtDir: '/cgi-bin/mt', staticDir: '/htdocs/static' }
    const { fs, update, restore } = await scenario({ layout: split })
    const before = fs.snapshot()
    await update()

    await restore()

    expect(fs.snapshot()).toEqual(before)
  })

  it('更新前に CHECKSUMS が無かった接続先では、CHECKSUMS を消す', async () => {
    const { fs, update, restore } = await scenario({ checksums: false })
    const before = fs.snapshot()
    await update()
    expect(fs.has('/www/mt/CHECKSUMS')).toBe(true)

    const result = await restore()

    expect(fs.has('/www/mt/CHECKSUMS')).toBe(false)
    expect(fs.snapshot()).toEqual(before)
    expect(result.checksums).toBe('removed')
  })

  it('CHECKSUMS を戻すのは最後で、lib/MT.pm はほかのファイルの後', async () => {
    const { fs, update, restore } = await scenario()
    await update()

    await restore({ concurrency: 3 })

    const placed = fs.operations.filter((operation) => operation.op === 'rename').map((operation) => operation.to)
    expect(placed.slice(-2)).toEqual(['/www/mt/lib/MT.pm', '/www/mt/CHECKSUMS'])
    expect(fs.operations.at(-1)).toMatchObject({ op: 'rename', to: '/www/mt/CHECKSUMS' })
    expect(tempFilesOn(fs)).toEqual([])
  })

  it('進み具合を通知し、実行記録に復元の結果を残す', async () => {
    const { update, restore, runDir } = await scenario()
    await update()
    const events: RestoreEvent[] = []

    await restore({ onEvent: (event) => events.push(event) })

    expect(events.flatMap((event) => (event.type === 'phase' ? [event.phase] : []))).toEqual([
      'scan',
      'restore',
      'remove',
      'checksums',
    ])
    const record = (await readRunRecord(runDir)) as RunRecord
    expect(record.status).toBe('completed')
    expect(record.restore).toMatchObject({ status: 'completed' })
    expect(record.restore?.finishedAt).toBeDefined()

    const entries = (await readFile(join(runDir, 'log.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as LogEntry)
    // 10 個のファイルと CHECKSUMS。
    expect(entries.filter((entry) => entry.kind === 'restored')).toHaveLength(11)
  })
})

describe('restoreUpdate: 更新前の接続先が一覧と違っていたとき', () => {
  it('書き換えられていたファイルは、書き換えられた内容に戻る', async () => {
    const { fs, update, restore } = await scenario()
    fs.put('/www/mt/lib/MT/App.pm', 'customized\n', 0o600)
    fs.put('/www/mt/lib/MT/Gone.pm', 'customized too\n')
    const before = fs.snapshot()
    await update()

    await restore()

    expect(fs.content('/www/mt/lib/MT/App.pm')).toBe('customized\n')
    expect(fs.snapshot()).toEqual(before)
  })

  it('追加する場所に元からあったファイルは、元の内容に戻る', async () => {
    const { fs, update, restore } = await scenario()
    fs.put('/www/mt/lib/MT/New.pm', 'someone put this\n', 0o600)
    const before = fs.snapshot()
    await update()

    const result = await restore()

    expect(fs.content('/www/mt/lib/MT/New.pm')).toBe('someone put this\n')
    expect(fs.snapshot()).toEqual(before)
    expect(result).toMatchObject({ restored: 11, removed: 4 })
  })

  it('置き換えるはずが無かったファイルは、復元で消す。削除するはずが無かったファイルは、戻さない', async () => {
    const { fs, update, restore } = await scenario()
    await fs.remove('/www/mt/lib/MT/App.pm')
    await fs.remove('/www/mt/lib/MT/Gone.pm')
    const before = fs.snapshot()
    await update()
    expect(fs.has('/www/mt/lib/MT/App.pm')).toBe(true)

    await restore()

    expect(fs.has('/www/mt/lib/MT/App.pm')).toBe(false)
    expect(fs.has('/www/mt/lib/MT/Gone.pm')).toBe(false)
    expect(fs.snapshot()).toEqual(before)
  })

  it('更新の後で利用者が置いたファイルがあるディレクトリは、消さずに残す', async () => {
    const { fs, update, restore } = await scenario()
    await update()
    fs.put('/www/mt/plugins/New/local.yaml', 'mine\n')

    const result = await restore()

    expect(fs.content('/www/mt/plugins/New/local.yaml')).toBe('mine\n')
    expect(fs.has('/www/mt/plugins/New/config.yaml')).toBe(false)
    expect(result.removedDirectories).toBe(3)
  })
})

describe('restoreUpdate: サーバーの違い', () => {
  it('上書きの改名ができないサーバーでも、同じ状態に戻る', async () => {
    const { fs, update, restore } = await scenario({ fsOptions: { renameOverwrites: false } })
    const before = fs.snapshot()
    await update()

    await restore()

    expect(fs.snapshot()).toEqual(before)
  })

  it('パーミッションを変えられないサーバーでは、置き換えたファイルの値は保たれる', async () => {
    const { fs, update, restore } = await scenario({ fsOptions: { chmodSupported: false } })
    const before = fs.snapshot()
    await update()

    const result = await restore()

    const after = fs.snapshot()
    // 削除されてから戻した CGI だけは、パーミッションを付けられない（警告が出る）。
    expect(after['/www/mt/mt-old.cgi']).not.toBe(before['/www/mt/mt-old.cgi'])
    expect(fs.modeOf('/www/mt/mt-old.cgi')).toBe(0o644)
    expect(result.warnings.map((entry) => entry.kind)).toEqual(['chmod-unsupported'])
    delete after['/www/mt/mt-old.cgi']
    delete before['/www/mt/mt-old.cgi']
    expect(after).toEqual(before)
    expect(fs.modeOf('/www/mt/mt.cgi')).toBe(0o700)
  })

  it('パーミッションを返さないサーバーでも、置き換えたファイルの値は保たれる', async () => {
    const { fs, update, restore } = await scenario({ fsOptions: { reportsModes: false } })
    await update()

    await restore()

    expect(fs.modeOf('/www/mt/mt.cgi')).toBe(0o700)
    expect(fs.content('/www/mt/CHECKSUMS')).toBe(checksumsOf(oldFiles()))
    expect(fs.content('/www/mt/mt-old.cgi')).toBe('#!/usr/bin/perl\n# old\n')
  })
})

describe('restoreUpdate: 復元できないとき', () => {
  it('実行記録が無ければエラー', async () => {
    const { restore } = await scenario()

    await expectRestoreError(restore(), 'NO_RECORD')
  })

  it('接続先の CHECKSUMS が更新で置いたものと違えば、何も書き換えずに止まる', async () => {
    const { fs, update, restore, runDir } = await scenario()
    await update()
    fs.put('/www/mt/CHECKSUMS', `${fs.content('/www/mt/CHECKSUMS')}# changed later\n`)
    const state = fs.snapshot()

    await expectRestoreError(restore(), 'CHECKSUMS_CHANGED')

    expect(fs.snapshot()).toEqual(state)
    const readOnly = new Set(['stat', 'list', 'readFile'])
    expect(fs.operations.filter((operation) => !readOnly.has(operation.op))).toEqual([])
    expect((await readRunRecord(runDir))?.restore).toBeUndefined()
  })

  it('接続先の CHECKSUMS が無くなっていても止まる', async () => {
    const { fs, update, restore } = await scenario()
    await update()
    await fs.remove('/www/mt/CHECKSUMS')

    await expectRestoreError(restore(), 'CHECKSUMS_CHANGED')
  })

  it('照合を省いた更新は復元できない', async () => {
    const { update, restore, runDir } = await scenario()
    await update({ skipVerify: true })

    const error = await expectRestoreError(restore(), 'NOT_RESTORABLE')

    expect(error.blocker).toBe('NO_BACKUP')
    expect(restoreBlockerOf((await readRunRecord(runDir)) as RunRecord)).toBe('NO_BACKUP')
  })

  it('途中で止まった更新は復元できない（やり直して完了させるのが先）', async () => {
    const { fs, update, restore } = await scenario()
    fs.failWith = (operation) =>
      operation.op === 'upload' && operation.path.startsWith('/www/mt/mt-static/')
        ? new RemoteFsError('EACCES', '権限がありません')
        : undefined
    await expect(update()).rejects.toMatchObject({ code: 'FILE_FAILED' })
    fs.failWith = undefined

    const error = await expectRestoreError(restore(), 'NOT_RESTORABLE')

    expect(error.blocker).toBe('NOT_COMPLETED')
  })

  it('手元のバックアップが欠けていれば、何も書き換えずに止まる', async () => {
    const { fs, update, restore, runDir } = await scenario()
    await update()
    await rm(backupPathOf(runDir, 'lib/MT/Gone.pm'))
    const state = fs.snapshot()

    const error = await expectRestoreError(restore(), 'BACKUP_MISSING')

    expect(error.path).toBe('lib/MT/Gone.pm')
    expect(fs.snapshot()).toEqual(state)
  })

  it('復元済みの更新を、もう一度復元することはできない', async () => {
    const { update, restore } = await scenario()
    await update()
    await restore()

    const error = await expectRestoreError(restore(), 'NOT_RESTORABLE')

    expect(error.blocker).toBe('ALREADY_RESTORED')
  })
})

describe('restoreUpdate: 失敗と再実行', () => {
  it('途中で失敗しても CHECKSUMS は更新後のまま残り、もう一度実行すれば最後まで戻る', async () => {
    const { fs, update, restore, runDir, newPackage } = await scenario()
    const before = fs.snapshot()
    await update()
    const uploadedChecksums = await readFile(join(newPackage.root, 'CHECKSUMS'), 'utf8')

    // 追加したファイルを消す段階で止まる。
    fs.failWith = (operation) =>
      operation.op === 'remove' && operation.path === '/www/mt/lib/MT/New.pm'
        ? new RemoteFsError('EUNKNOWN', '失敗（テスト）')
        : undefined
    const error = await expectRestoreError(restore({ concurrency: 1 }), 'FILE_FAILED')
    expect(error.path).toBe('lib/MT/New.pm')
    expect(fs.content('/www/mt/CHECKSUMS')).toBe(uploadedChecksums)
    expect((await readRunRecord(runDir))?.restore).toMatchObject({
      status: 'failed',
      error: { path: 'lib/MT/New.pm' },
    })

    fs.failWith = undefined
    await restore({ concurrency: 1 })

    expect(fs.snapshot()).toEqual(before)
    const record = await readRunRecord(runDir)
    expect(record?.restore?.status).toBe('completed')
    expect(record?.restore?.error).toBeUndefined()
  })

  it('一時的な失敗は再試行する', async () => {
    const { fs, update, restore } = await scenario()
    const before = fs.snapshot()
    await update()
    let failures = 2
    fs.failWith = (operation) =>
      operation.op === 'upload' && failures-- > 0 ? new RemoteFsError('ECONNECTION', '切れました') : undefined

    const result = await restore({ concurrency: 1 })

    expect(fs.snapshot()).toEqual(before)
    expect(result.warnings.map((entry) => entry.kind)).toEqual(['retry', 'retry'])
  })

  it('中断を指示されたら、途中で止まる', async () => {
    const { fs, update, restore, runDir } = await scenario()
    await update()
    const controller = new AbortController()
    fs.failWith = (operation) => {
      if (operation.op === 'upload') controller.abort()
      return undefined
    }

    await expectRestoreError(restore({ concurrency: 1, signal: controller.signal }), 'ABORTED')

    expect((await readRunRecord(runDir))?.restore?.status).toBe('failed')
  })
})

describe('restoreUpdate: 元の内容が分からないファイル', () => {
  it('別の実行記録で途中まで進めた更新を完了させた場合、先に置き換わっていたファイルは触らずに報告する', async () => {
    const { fs, newPackage } = await scenario()
    const run = async (runDir: string): Promise<unknown> => {
      const prepared = await prepareUpdate({ fs, mtDir: '/www/mt', newPackage })
      return applyUpdate({ fs, prepared, newPackage, runDir, retryDelayMs: 0, concurrency: 1 })
    }
    // 1 回目は mt-static で止まる。lib/MT/App.pm などは置き換え済みになる。
    fs.failWith = (operation) =>
      operation.op === 'upload' && operation.path.startsWith('/www/mt/mt-static/')
        ? new RemoteFsError('EACCES', '権限がありません')
        : undefined
    await expect(run(join(dir, 'run-a'))).rejects.toMatchObject({ code: 'FILE_FAILED' })
    fs.failWith = undefined
    // 2 回目は、別の実行記録で最後まで進める。
    await run(join(dir, 'run-b'))

    const result = await restoreUpdate({ fs, runDir: join(dir, 'run-b'), retryDelayMs: 0 })

    expect(result.skipped).toContain('lib/MT/App.pm')
    expect(result.warnings.map((entry) => entry.kind)).toContain('restore-skipped')
    // 触らなかったファイルは、新しい内容のまま残る。
    expect(fs.content('/www/mt/lib/MT/App.pm')).toContain('9.9.9')
    // 2 回目の実行で置き換えたファイルは戻る。
    expect(fs.content('/www/mt/mt-static/mt.js')).toBe('/* 9.9.8 */\n')
    expect(fs.content('/www/mt/CHECKSUMS')).toBe(checksumsOf(oldFiles()))
  })
})

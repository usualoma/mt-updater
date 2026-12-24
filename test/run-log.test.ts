import type { WriteStream } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { applyUpdate, UpdateError } from '../src/core/apply-update.js'
import { prepareUpdate } from '../src/core/prepare-update.js'
import type { RemoteLayout } from '../src/core/remote-path.js'
import { RestoreError, restoreUpdate } from '../src/core/restore-update.js'
import { readRunRecord } from '../src/core/run-record.js'
import { checksumsOf, makePackage, makeTempDir, mtFiles, type FixtureFile } from './support/fixtures.js'
import { install } from './support/install.js'
import { MemoryRemoteFs, type RecordedOperation } from './support/memory-remote-fs.js'

/** 開かれた `log.jsonl` のストリーム。書き込みを途中から失敗させるために、テストから触る。 */
const { logStreams } = vi.hoisted(() => ({ logStreams: [] as WriteStream[] }))

vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>()
  const createWriteStream: typeof original.createWriteStream = (path, options) => {
    const stream = original.createWriteStream(path, options)
    if (String(path).endsWith('log.jsonl')) logStreams.push(stream)
    return stream
  }
  return { ...original, createWriteStream }
})

/** 今のログを、以後の書き込みがディスクの空きが無くて失敗する状態にする。 */
function fillDisk(): void {
  const stream = logStreams.at(-1) as WriteStream
  const noSpace = (): NodeJS.ErrnoException =>
    Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })
  stream._write = (_chunk, _encoding, callback) => callback(noSpace())
  stream._writev = (_chunks, callback) => callback(noSpace())
}

let dir: string
let cleanup: () => Promise<void>

beforeEach(async () => {
  ;({ dir, cleanup } = await makeTempDir())
  logStreams.length = 0
})
afterEach(async () => {
  await cleanup()
})

const layout: RemoteLayout = { mtDir: '/www/mt', staticDir: '/www/mt/mt-static' }
const checksumsPath = `${layout.mtDir}/CHECKSUMS`

const oldFiles = (): FixtureFile[] => [
  ...mtFiles('9.9.8'),
  { path: 'lib/MT/Gone.pm', data: 'gone\n' },
  { path: 'mt-static/old/a.js', data: '/* old */\n' },
]

const newFiles = (): FixtureFile[] => [
  ...mtFiles('9.9.9'),
  { path: 'lib/MT/New.pm', data: 'new\n' },
  { path: 'mt-static/new/b.js', data: '/* new */\n' },
]

const CHANGING: RecordedOperation['op'][] = ['upload', 'rename', 'remove', 'mkdir', 'rmdir', 'chmod']
const changesOn = (fs: MemoryRemoteFs): RecordedOperation[] =>
  fs.operations.filter((operation) => CHANGING.includes(operation.op))

const tempFilesOn = (fs: MemoryRemoteFs): string[] => fs.filePaths().filter((path) => path.includes('.mt-updater-tmp-'))

/** `count` 回目のアップロードが始まるところで、ログに書けなくする。 */
function fillDiskOnUpload(fs: MemoryRemoteFs, count: number): void {
  let uploads = 0
  fs.failWith = (operation) => {
    if (operation.op === 'upload' && ++uploads === count) fillDisk()
    return undefined
  }
}

async function scenario(): Promise<{
  fs: MemoryRemoteFs
  runDir: string
  logPath: string
  update: () => ReturnType<typeof applyUpdate>
  restore: () => ReturnType<typeof restoreUpdate>
}> {
  const fs = new MemoryRemoteFs()
  install(fs, layout, oldFiles())
  const newPackage = await makePackage(join(dir, 'new'), newFiles())
  const runDir = join(dir, 'run')

  const update = async (): ReturnType<typeof applyUpdate> => {
    const prepared = await prepareUpdate({ fs, mtDir: layout.mtDir, newPackage, staticDir: layout.staticDir })
    fs.operations.length = 0
    return applyUpdate({ fs, prepared, newPackage, runDir, retryDelayMs: 0 })
  }
  const restore = async (): ReturnType<typeof restoreUpdate> => {
    fs.operations.length = 0
    return restoreUpdate({ fs, runDir, retryDelayMs: 0 })
  }
  return { fs, runDir, logPath: join(runDir, 'log.jsonl'), update, restore }
}

async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (reason: unknown) => reason,
  )
}

describe('applyUpdate: 実行ログ（log.jsonl）に書けないとき', () => {
  it('ログを開けなければ、接続先を書き換えずに止まる。直してもう一度実行すれば進む', async () => {
    const { fs, runDir, logPath, update } = await scenario()
    const before = fs.snapshot()
    // ログの名前でディレクトリを置いて、開けなくする。
    await mkdir(logPath, { recursive: true })

    const error = await failureOf(update())

    expect(error).toBeInstanceOf(UpdateError)
    expect(error).toMatchObject({ code: 'LOG_FAILED', message: expect.stringMatching(/log\.jsonl.*EISDIR/) })
    expect(changesOn(fs)).toEqual([])
    expect(fs.snapshot()).toEqual(before)
    expect(await readRunRecord(runDir)).toMatchObject({
      status: 'failed',
      error: { message: expect.stringContaining('EISDIR') },
    })

    await rm(logPath, { recursive: true })
    await update()

    expect(fs.content(checksumsPath)).toBe(checksumsOf(newFiles()))
    expect((await readRunRecord(runDir))?.status).toBe('completed')
  })

  it('途中で書けなくなったら、CHECKSUMS を置く前に止まる。もう一度実行すれば続きから進む', async () => {
    const { fs, runDir, update } = await scenario()
    fillDiskOnUpload(fs, 3)

    const error = await failureOf(update())

    expect(error).toBeInstanceOf(UpdateError)
    expect(error).toMatchObject({ code: 'LOG_FAILED', message: expect.stringContaining('ENOSPC') })
    // 更新は途中。バージョンを決める lib/MT.pm と CHECKSUMS は、古いまま残っている。
    expect(fs.operations.filter((operation) => operation.op === 'upload').length).toBeGreaterThanOrEqual(3)
    expect(fs.content(`${layout.mtDir}/lib/MT.pm`)).toContain("'9.9.8'")
    expect(fs.content(checksumsPath)).toBe(checksumsOf(oldFiles()))
    expect(tempFilesOn(fs)).toEqual([])
    expect(await readRunRecord(runDir)).toMatchObject({
      status: 'failed',
      backupComplete: true,
      error: { message: expect.stringContaining('ENOSPC') },
    })

    fs.failWith = undefined
    const result = await update()

    expect(result.alreadyUpdated).toBeGreaterThan(0)
    for (const file of newFiles()) expect(fs.content(`${layout.mtDir}/${file.path}`), file.path).toBe(file.data)
    expect(fs.content(checksumsPath)).toBe(checksumsOf(newFiles()))
    expect((await readRunRecord(runDir))?.status).toBe('completed')
  })

  it('最後の CHECKSUMS を置いた後で書けなくなっても、更新は完了として残る', async () => {
    const { fs, runDir, update } = await scenario()
    fs.failWith = (operation) => {
      if (operation.op === 'rename' && operation.to === checksumsPath) fillDisk()
      return undefined
    }

    await update()

    expect(fs.content(checksumsPath)).toBe(checksumsOf(newFiles()))
    expect((await readRunRecord(runDir))?.status).toBe('completed')
  })
})

describe('restoreUpdate: 実行ログ（log.jsonl）に書けないとき', () => {
  it('ログを開けなければ、接続先を書き換えずに止まる。直してもう一度実行すれば進む', async () => {
    const { fs, runDir, logPath, update, restore } = await scenario()
    const original = fs.snapshot()
    await update()
    const updated = fs.snapshot()
    await rm(logPath)
    await mkdir(logPath)

    const error = await failureOf(restore())

    expect(error).toBeInstanceOf(RestoreError)
    expect(error).toMatchObject({ code: 'LOG_FAILED', message: expect.stringMatching(/log\.jsonl.*EISDIR/) })
    expect(changesOn(fs)).toEqual([])
    expect(fs.snapshot()).toEqual(updated)
    expect(await readRunRecord(runDir)).toMatchObject({
      status: 'completed',
      restore: { status: 'failed', error: { message: expect.stringContaining('EISDIR') } },
    })

    await rm(logPath, { recursive: true })
    await restore()

    expect(fs.snapshot()).toEqual(original)
    expect((await readRunRecord(runDir))?.restore?.status).toBe('completed')
  })

  it('途中で書けなくなったら、CHECKSUMS を戻す前に止まる。もう一度実行すれば続きから進む', async () => {
    const { fs, runDir, update, restore } = await scenario()
    const original = fs.snapshot()
    await update()
    fillDiskOnUpload(fs, 3)

    const error = await failureOf(restore())

    expect(error).toBeInstanceOf(RestoreError)
    expect(error).toMatchObject({ code: 'LOG_FAILED', message: expect.stringContaining('ENOSPC') })
    // 復元は途中。lib/MT.pm と CHECKSUMS は、更新で置いたもののまま残っている。
    expect(fs.content(`${layout.mtDir}/lib/MT.pm`)).toContain("'9.9.9'")
    expect(fs.content(checksumsPath)).toBe(checksumsOf(newFiles()))
    expect(tempFilesOn(fs)).toEqual([])
    expect((await readRunRecord(runDir))?.restore).toMatchObject({
      status: 'failed',
      error: { message: expect.stringContaining('ENOSPC') },
    })

    fs.failWith = undefined
    await restore()

    expect(fs.snapshot()).toEqual(original)
    expect((await readRunRecord(runDir))?.restore?.status).toBe('completed')
  })
})

import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { CHECKSUMS_FILE, comparePaths, md5OfFile } from './checksums.js'
import { mapLimit } from './concurrency.js'
import { localPathOf, type LoadedPackage } from './package.js'
import type { PreparedUpdate } from './prepare-update.js'
import type { RemoteFs, RemoteStat } from './remote-fs.js'
import { ancestorsOf, messageOf, RemoteOpError, RemoteOps, Reporter, type ProgressEvent } from './remote-ops.js'
import {
  backupPathOf,
  checksumsBeforePathOf,
  ensureRunDir,
  readRunRecord,
  RunLog,
  writeRunRecord,
  type LogEntry,
  type OriginalState,
  type RunLogError,
  type RunRecord,
} from './run-record.js'

export type UpdatePhase =
  /** 接続先の現状を調べる（前回の一時ファイルの掃除も行う） */
  | 'scan'
  /** 置き換え・削除するファイルをダウンロードして照合し、バックアップとして残す */
  | 'verify'
  | 'upload'
  | 'remove'
  /** 最後に、新しい CHECKSUMS をアップロードする */
  | 'checksums'

export type UpdateEvent = ProgressEvent<UpdatePhase>

export type UpdateErrorCode =
  /** 実行記録のディレクトリが、別の更新のもの（または完了済み） */
  | 'RUN_MISMATCH'
  /** 新しいパッケージに CHECKSUMS が無い */
  | 'NO_CHECKSUMS'
  /** ファイルのはずの場所が、接続先ではディレクトリになっている */
  | 'UNEXPECTED_DIRECTORY'
  /** 再試行しても処理できなかった */
  | 'FILE_FAILED'
  /** 手元の実行ログ（log.jsonl）に書き込めなくなった */
  | 'LOG_FAILED'
  | 'ABORTED'

export class UpdateError extends Error {
  /** 問題のあったファイル（CHECKSUMS と同じ相対パス）や、接続上のディレクトリ */
  readonly path: string | undefined

  constructor(
    readonly code: UpdateErrorCode,
    message: string,
    options: ErrorOptions & { path?: string } = {},
  ) {
    super(message, options)
    this.name = 'UpdateError'
    this.path = options.path
  }
}

export interface ApplyUpdateOptions {
  fs: RemoteFs
  /** `prepareUpdate` の結果 */
  prepared: PreparedUpdate
  /** `prepareUpdate` に渡したのと同じ、新しい側のパッケージ */
  newPackage: LoadedPackage
  /**
   * 実行記録を置く手元のディレクトリ。失敗した更新をやり直すときは同じ場所を渡すと、
   * 前回のバックアップを引き継ぐ。
   */
  runDir: string
  /** 照合（＝バックアップ）を省く。省いた更新は復元できない。 */
  skipVerify?: boolean
  /** 同時に処理するファイル数 */
  concurrency?: number
  /** 1 つの操作を試す回数（初回を含む） */
  attempts?: number
  /** 再試行までの待ち時間。試すたびに倍率が上がる。 */
  retryDelayMs?: number
  signal?: AbortSignal
  onEvent?: (event: UpdateEvent) => void
}

export interface UpdateResult {
  uploaded: number
  removed: number
  /** 調べた時点で既に新しい内容だったので、アップロードしなかった数 */
  alreadyUpdated: number
  /** 削除するはずが既に無かった数 */
  alreadyRemoved: number
  removedDirectories: number
  /** 旧い側の一覧と内容が一致しなかったファイル（前回までの試行の分も含む） */
  mismatches: string[]
  /** この試行で出た警告 */
  warnings: LogEntry[]
  /** 復元できるか（照合を省いた更新は復元できない） */
  restorable: boolean
}

/**
 * 更新を実行する。順序は、現状の調査 → 照合とバックアップ → アップロード → 削除 → CHECKSUMS。
 *
 * 途中で失敗したら `UpdateError` を投げる。接続先の CHECKSUMS は最後まで古いままなので、
 * もう一度 `prepareUpdate` から実行すれば、済んだファイルを飛ばして続きから進む。
 */
export async function applyUpdate(options: ApplyUpdateOptions): Promise<UpdateResult> {
  return new UpdateRun(options).execute()
}

const VERSION_FILE = 'lib/MT.pm'

async function existsLocally(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

type TargetKind = 'replace' | 'add' | 'remove'

class UpdateRun {
  private readonly options: ApplyUpdateOptions
  private readonly prepared: PreparedUpdate
  private readonly pkg: LoadedPackage
  private readonly runDir: string
  private readonly skipVerify: boolean

  private record!: RunRecord
  private log!: RunLog
  private reporter!: Reporter<UpdatePhase>
  private ops!: RemoteOps

  /** 調査で分かった、接続先のファイルの現状。無いものは載らない。 */
  private remote = new Map<string, RemoteStat>()
  /** 既に新しい内容なので、アップロードしないファイル */
  private readonly alreadyUpdated = new Set<string>()
  private localTempCounter = 0
  private readonly counts = { uploaded: 0, removed: 0, alreadyUpdated: 0, alreadyRemoved: 0, removedDirectories: 0 }

  constructor(options: ApplyUpdateOptions) {
    this.options = options
    this.prepared = options.prepared
    this.pkg = options.newPackage
    this.runDir = options.runDir
    this.skipVerify = options.skipVerify ?? false
  }

  async execute(): Promise<UpdateResult> {
    if (this.pkg.manifestSource !== 'checksums') {
      throw new UpdateError('NO_CHECKSUMS', '新しいパッケージに CHECKSUMS がありません。')
    }

    await ensureRunDir(this.runDir)
    this.record = await this.openRecord()
    await mkdir(this.localTempDir, { recursive: true })
    const log = (this.log = new RunLog(this.runDir))
    this.reporter = new Reporter(log, this.options.onEvent)
    this.ops = new RemoteOps({
      fs: this.options.fs,
      layout: this.prepared.layout,
      concurrency: this.options.concurrency,
      attempts: this.options.attempts,
      retryDelayMs: this.options.retryDelayMs,
      // ログに書けなくなったときも、中断の指示と同じ区切り（次の操作を始める前）で止める。
      signal: this.options.signal ? AbortSignal.any([this.options.signal, log.signal]) : log.signal,
      write: this.reporter.write,
    })
    try {
      // ログを開けることを確かめてから始める。
      await log.flush()
      await writeRunRecord(this.runDir, this.record)
      await this.saveChecksumsBefore()

      await this.scan()
      if (!this.skipVerify) await this.verify()
      await this.upload()
      await this.remove()
      await this.uploadChecksums()

      this.record.status = 'completed'
      await writeRunRecord(this.runDir, this.record)
    } catch (error) {
      const failure = this.toUpdateError(error)
      this.record.status = 'failed'
      this.record.error =
        failure.path === undefined ? { message: failure.message } : { message: failure.message, path: failure.path }
      // 記録を書けなくても、元の失敗を伝えるほうを優先する。
      await writeRunRecord(this.runDir, this.record).catch(() => undefined)
      throw failure
    } finally {
      await log.close()
      await rm(this.localTempDir, { recursive: true, force: true })
    }

    return {
      ...this.counts,
      mismatches: [...this.record.mismatches].sort(comparePaths),
      warnings: this.reporter.warnings,
      restorable: !this.skipVerify,
    }
  }

  // ---- 実行記録 ----

  private get localTempDir(): string {
    return join(this.runDir, 'tmp')
  }

  private async openRecord(): Promise<RunRecord> {
    const { layout, plan } = this.prepared
    const newChecksumsMd5 = await md5OfFile(join(this.pkg.root, CHECKSUMS_FILE))

    const existing = await readRunRecord(this.runDir)
    if (existing) {
      // 失敗した更新のやり直しだけを引き継ぐ。条件が違えば、バックアップが混ざらないよう止める。
      const resumable =
        existing.status !== 'completed' &&
        existing.skipVerify === this.skipVerify &&
        existing.newChecksumsMd5 === newChecksumsMd5 &&
        existing.layout.mtDir === layout.mtDir &&
        existing.layout.staticDir === layout.staticDir
      if (!resumable) {
        throw new UpdateError('RUN_MISMATCH', 'この実行記録は別の更新のものなので、引き継げません。')
      }
      existing.status = 'running'
      delete existing.error
      return existing
    }

    const now = new Date().toISOString()
    return {
      formatVersion: 1,
      createdAt: now,
      updatedAt: now,
      status: 'running',
      layout,
      fromVersion: this.prepared.remoteVersion ?? null,
      toVersion: this.prepared.newVersion ?? null,
      skipVerify: this.skipVerify,
      hadChecksums: this.prepared.remoteChecksums !== undefined,
      newChecksumsMd5,
      plan: { replace: plan.replace, add: plan.add, remove: plan.remove },
      before: {},
      modes: {},
      mismatches: [],
      backupComplete: false,
    }
  }

  /** 更新前の CHECKSUMS を残す。やり直しのときは、最初に残したものをそのまま使う。 */
  private async saveChecksumsBefore(): Promise<void> {
    if (!this.prepared.remoteChecksums) return
    try {
      await writeFile(checksumsBeforePathOf(this.runDir), this.prepared.remoteChecksums, { flag: 'wx', mode: 0o600 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }

  /** 最初に分かった状態を残す。`updated`（元の内容が分からない）だけは、後から分かった状態で上書きする。 */
  private setBefore(relativePath: string, state: OriginalState): void {
    const previous = this.record.before[relativePath]
    if (previous === undefined || previous === 'updated') this.record.before[relativePath] = state
  }

  // ---- 各段階 ----

  /** 更新で触るファイルが接続先にあるか、パーミッションは何かを調べる。 */
  private async scan(): Promise<void> {
    const { plan } = this.prepared
    const planned = [...plan.replace, ...plan.add, ...plan.remove]

    // mt.cgi は、新しく置く実行ファイルのパーミッションの手本にする。
    const wanted = this.ops.planScan([...planned, 'mt.cgi', CHECKSUMS_FILE])
    this.remote = await this.ops.scan(wanted, this.reporter.startPhase('scan', wanted.size))

    // 何も書き換えないうちに止める。
    for (const relativePath of [...planned, CHECKSUMS_FILE]) {
      if (this.remote.get(relativePath)?.type === 'directory') {
        throw new UpdateError(
          'UNEXPECTED_DIRECTORY',
          `ファイルのはずの場所が、接続先ではディレクトリになっています: ${relativePath}`,
          { path: relativePath },
        )
      }
    }

    // 更新前のパーミッションを記録に残す。最初に分かった値を使うので、やり直しのときに
    // ファイルが一時的に無くなっていても（削除してから改名する途中で切れた場合）、元の値に戻せる。
    for (const [relativePath, entry] of this.remote) {
      if (entry.mode !== undefined) this.record.modes[relativePath] ??= entry.mode
    }

    for (const relativePath of plan.replace) {
      if (!this.remote.has(relativePath)) this.reporter.write('warn', 'missing', relativePath)
    }
    for (const relativePath of plan.remove) {
      if (!this.remote.has(relativePath)) {
        this.reporter.write('info', 'already-removed', relativePath)
        this.counts.alreadyRemoved++
      }
    }
  }

  /**
   * これから置き換える・削除するファイルをダウンロードし、旧い側の一覧と照合する。
   * ダウンロードしたファイルは、そのままバックアップとして残す。
   * 一致しなくても止めず、ログに残して進む。
   */
  private async verify(): Promise<void> {
    const { plan, oldManifest } = this.prepared
    const newManifest = this.pkg.manifest

    const targets: { relativePath: string; kind: TargetKind }[] = []
    const kinds: [TargetKind, string[]][] = [
      ['replace', plan.replace],
      ['remove', plan.remove],
      // 追加するファイルの場所に、一覧に無いファイルが既に置かれていることがある。
      ['add', plan.add],
    ]
    for (const [kind, paths] of kinds) {
      for (const relativePath of paths) {
        if (this.remote.has(relativePath)) targets.push({ relativePath, kind })
        else this.setBefore(relativePath, 'absent')
      }
    }
    targets.sort((a, b) => comparePaths(a.relativePath, b.relativePath))

    const progress = this.reporter.startPhase('verify', targets.length)
    await mapLimit(targets, this.ops.concurrency, async ({ relativePath, kind }) => {
      const downloaded = join(this.localTempDir, String(this.localTempCounter++))
      await this.ops.withRetry(relativePath, () => this.ops.fs.download(this.ops.remotePathOf(relativePath), downloaded))
      const md5 = await md5OfFile(downloaded)

      if (kind !== 'remove' && md5 === newManifest.get(relativePath)) {
        // 前回の実行でアップロード済み。元の内容ではないので、バックアップにはしない。
        await rm(downloaded, { force: true })
        this.alreadyUpdated.add(relativePath)
        this.counts.alreadyUpdated++
        this.setBefore(relativePath, 'updated')
        this.reporter.write('info', 'already-updated', relativePath)
      } else {
        if (kind === 'add') {
          this.reporter.write('warn', 'unexpected-existing', relativePath)
        } else if (md5 !== oldManifest.get(relativePath)) {
          this.reporter.write('warn', 'mismatch', relativePath)
          if (!this.record.mismatches.includes(relativePath)) this.record.mismatches.push(relativePath)
        }
        const backup = backupPathOf(this.runDir, relativePath)
        if (this.record.before[relativePath] === 'backup' && (await existsLocally(backup))) {
          // 前回の試行で取ったバックアップが、更新前の内容。上書きしない。
          await rm(downloaded, { force: true })
        } else {
          await mkdir(dirname(backup), { recursive: true })
          await rename(downloaded, backup)
        }
        this.setBefore(relativePath, 'backup')
      }
      progress()
    })

    this.record.backupComplete = true
    await writeRunRecord(this.runDir, this.record)
  }

  private async upload(): Promise<void> {
    const { plan } = this.prepared
    const targets = [...plan.replace, ...plan.add]
      .filter((relativePath) => !this.alreadyUpdated.has(relativePath))
      .sort(comparePaths)

    const progress = this.reporter.startPhase('upload', targets.length)
    const put = async (relativePath: string): Promise<void> => {
      await this.ops.withRetry(relativePath, () => this.putFile(relativePath, localPathOf(this.pkg, relativePath)))
      this.counts.uploaded++
      this.reporter.write('info', 'uploaded', relativePath)
      progress()
    }

    // lib/MT.pm はバージョンを決めるファイルなので、ほかのファイルが全部そろってから置く。
    // 途中で止まっても接続先は「古いバージョン」のままになり、MT がアップグレードを始めることもない。
    await mapLimit(
      targets.filter((relativePath) => relativePath !== VERSION_FILE),
      this.ops.concurrency,
      put,
    )
    if (targets.includes(VERSION_FILE)) await put(VERSION_FILE)
  }

  private async remove(): Promise<void> {
    const { plan } = this.prepared
    const targets = plan.remove.filter((relativePath) => this.remote.has(relativePath))

    const progress = this.reporter.startPhase('remove', targets.length)
    await mapLimit(targets, this.ops.concurrency, async (relativePath) => {
      const remotePath = this.ops.remotePathOf(relativePath)
      await this.ops.withRetry(relativePath, () => this.ops.removeIfExists(remotePath))
      this.counts.removed++
      this.reporter.write('info', 'removed', relativePath)
      progress()
    })

    await this.removeEmptiedDirectories()
  }

  /** ファイルを削除して空になったディレクトリを消す。新しい側でも使うディレクトリは対象にしない。 */
  private async removeEmptiedDirectories(): Promise<void> {
    const stillUsed = new Set<string>()
    for (const relativePath of this.pkg.manifest.keys()) {
      for (const dir of ancestorsOf(relativePath)) stillUsed.add(dir)
    }
    const emptied = new Set<string>()
    for (const relativePath of this.prepared.plan.remove) {
      for (const dir of ancestorsOf(relativePath)) {
        if (!stillUsed.has(dir)) emptied.add(dir)
      }
    }
    this.counts.removedDirectories += await this.ops.removeEmptyDirectories(emptied)
  }

  /** 新しい CHECKSUMS は最後に置く。途中で失敗しても、接続先の CHECKSUMS は古いまま残る。 */
  private async uploadChecksums(): Promise<void> {
    const progress = this.reporter.startPhase('checksums', 1)
    // ここまでのログが書けていることを確かめる。書けていなければ、CHECKSUMS が古いうちに止める。
    // 新しい CHECKSUMS を置いた後は、ログに書けなくても、更新は完了として残す。
    await this.log.flush()
    await this.ops.withRetry(CHECKSUMS_FILE, () => this.putFile(CHECKSUMS_FILE, join(this.pkg.root, CHECKSUMS_FILE)))
    this.reporter.write('info', 'uploaded', CHECKSUMS_FILE)
    progress()
  }

  // ---- 接続先の操作 ----

  /**
   * ファイルを置く。置き換えるファイルは元のパーミッションに戻す。新しく置く実行ファイルは
   * mt.cgi に合わせ、それ以外はサーバーが付けた値のままにする。
   */
  private async putFile(relativePath: string, localPath: string): Promise<void> {
    const exists = this.remote.has(relativePath)
    const executableMode = this.pkg.executables.has(relativePath) ? this.record.modes['mt.cgi'] : undefined
    const mode = this.record.modes[relativePath] ?? (exists ? undefined : executableMode)
    await this.ops.putFile(relativePath, localPath, { exists, mode })
  }

  private toUpdateError(error: unknown): UpdateError {
    if (error instanceof UpdateError) return error
    if (this.log.signal.aborted) {
      const reason = this.log.signal.reason as RunLogError
      return new UpdateError('LOG_FAILED', reason.message, { cause: reason })
    }
    if (this.ops.aborted) return new UpdateError('ABORTED', '更新を中断しました。', { cause: error })
    if (error instanceof RemoteOpError) {
      return new UpdateError('FILE_FAILED', error.message, { path: error.path, cause: error.cause })
    }
    return new UpdateError('FILE_FAILED', messageOf(error), { cause: error })
  }
}

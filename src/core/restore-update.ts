import { readFile, stat } from 'node:fs/promises'
import { CHECKSUMS_FILE, comparePaths, md5OfBuffer, parseChecksums } from './checksums.js'
import { mapLimit } from './concurrency.js'
import { isRemoteFsError, type RemoteFs, type RemoteStat } from './remote-fs.js'
import { ancestorsOf, messageOf, RemoteOpError, RemoteOps, Reporter, type ProgressEvent } from './remote-ops.js'
import { joinRemotePath } from './remote-path.js'
import {
  backupPathOf,
  checksumsBeforePathOf,
  readRunRecord,
  RunLog,
  writeRunRecord,
  type LogEntry,
  type RunLogError,
  type RunRecord,
} from './run-record.js'

export type RestorePhase =
  /** 接続先の現状を調べる */
  | 'scan'
  /** 置き換えた・削除したファイルを、バックアップから戻す */
  | 'restore'
  /** 更新で追加したファイルを消す */
  | 'remove'
  /** 最後に、CHECKSUMS を更新前の状態に戻す */
  | 'checksums'

export type RestoreEvent = ProgressEvent<RestorePhase>

/** その実行記録からは復元できない理由。 */
export type RestoreBlocker =
  /** 更新が最後まで終わっていない（やり直して完了させるのが先） */
  | 'NOT_COMPLETED'
  /** 照合を省いた更新なので、バックアップが無い */
  | 'NO_BACKUP'
  /** 既に復元済み */
  | 'ALREADY_RESTORED'

export type RestoreErrorCode =
  /** 実行記録が無い */
  | 'NO_RECORD'
  | 'NOT_RESTORABLE'
  /** 手元のバックアップが欠けている */
  | 'BACKUP_MISSING'
  /** 接続先の CHECKSUMS が、更新のときに置いたものと違う（更新の後で、別の変更が入っている） */
  | 'CHECKSUMS_CHANGED'
  /** 再試行しても処理できなかった */
  | 'FILE_FAILED'
  /** 手元の実行ログ（log.jsonl）に書き込めなくなった */
  | 'LOG_FAILED'
  | 'ABORTED'

export class RestoreError extends Error {
  /** 問題のあったファイル（CHECKSUMS と同じ相対パス）や、接続上のディレクトリ */
  readonly path: string | undefined
  /** `NOT_RESTORABLE` のときの理由 */
  readonly blocker: RestoreBlocker | undefined

  constructor(
    readonly code: RestoreErrorCode,
    message: string,
    options: ErrorOptions & { path?: string; blocker?: RestoreBlocker } = {},
  ) {
    super(message, options)
    this.name = 'RestoreError'
    this.path = options.path
    this.blocker = options.blocker
  }
}

export interface RestoreUpdateOptions {
  fs: RemoteFs
  /** 元に戻したい更新の、実行記録のディレクトリ */
  runDir: string
  /** 同時に処理するファイル数 */
  concurrency?: number
  /** 1 つの操作を試す回数（初回を含む） */
  attempts?: number
  /** 再試行までの待ち時間。試すたびに倍率が上がる。 */
  retryDelayMs?: number
  signal?: AbortSignal
  onEvent?: (event: RestoreEvent) => void
}

export interface RestoreResult {
  /** バックアップから戻したファイルの数 */
  restored: number
  /** 更新で追加したので、消したファイルの数 */
  removed: number
  removedDirectories: number
  /**
   * 元の内容が分からず、戻せなかったファイル。別の実行記録で途中まで進めた更新を、
   * 新しい実行記録で完了させた場合に出る。
   */
  skipped: string[]
  /** CHECKSUMS をどうしたか。更新前に無かった場合は消す。 */
  checksums: 'restored' | 'removed'
  warnings: LogEntry[]
}

const VERSION_FILE = 'lib/MT.pm'

/**
 * 実行記録から復元できるかどうか。できなければ理由を返す。
 * 画面で「復元できません」を出すための判定で、接続先は見ない。
 */
export function restoreBlockerOf(record: RunRecord): RestoreBlocker | undefined {
  if (record.restore?.status === 'completed') return 'ALREADY_RESTORED'
  if (record.status !== 'completed') return 'NOT_COMPLETED'
  if (record.skipVerify || !record.backupComplete) return 'NO_BACKUP'
  return undefined
}

const BLOCKER_MESSAGES: Record<RestoreBlocker, string> = {
  NOT_COMPLETED: '更新が最後まで終わっていないので、復元できません。',
  NO_BACKUP: '照合を省いた更新なので、復元できません。',
  ALREADY_RESTORED: 'この更新は、既に復元済みです。',
}

/**
 * 完了した更新を元に戻す。置き換えた・削除したファイルをバックアップから戻し、追加したファイルを
 * 消し、最後に CHECKSUMS を更新前の状態にする。
 *
 * 接続先の CHECKSUMS が更新のときに置いたものと同じであることだけを確かめてから始める。
 * CHECKSUMS を戻すのは最後なので、途中で失敗しても、もう一度実行すれば続きから進む。
 *
 * 戻すのはファイルだけで、データベースは戻らない。
 */
export async function restoreUpdate(options: RestoreUpdateOptions): Promise<RestoreResult> {
  const record = await readRunRecord(options.runDir)
  if (!record) throw new RestoreError('NO_RECORD', '実行記録がありません。')
  const blocker = restoreBlockerOf(record)
  if (blocker) throw new RestoreError('NOT_RESTORABLE', BLOCKER_MESSAGES[blocker], { blocker })

  return new RestoreRun(options, record).execute()
}

async function existsLocally(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

class RestoreRun {
  private readonly runDir: string
  private log!: RunLog
  private reporter!: Reporter<RestorePhase>
  private ops!: RemoteOps

  /** 調査で分かった、接続先のファイルの現状。無いものは載らない。 */
  private remote = new Map<string, RemoteStat>()
  private readonly counts = { restored: 0, removed: 0, removedDirectories: 0 }

  constructor(
    private readonly options: RestoreUpdateOptions,
    private readonly record: RunRecord,
  ) {
    this.runDir = options.runDir
  }

  async execute(): Promise<RestoreResult> {
    const { toPutBack, toRemove, skipped } = this.classify()

    // 接続先を書き換える前に、戻せることを確かめる。
    await this.requireBackups(toPutBack)
    await this.requireUploadedChecksums()

    const log = (this.log = new RunLog(this.runDir))
    this.reporter = new Reporter(log, this.options.onEvent)
    this.ops = new RemoteOps({
      fs: this.options.fs,
      layout: this.record.layout,
      concurrency: this.options.concurrency,
      attempts: this.options.attempts,
      retryDelayMs: this.options.retryDelayMs,
      // ログに書けなくなったときも、中断の指示と同じ区切り（次の操作を始める前）で止める。
      signal: this.options.signal ? AbortSignal.any([this.options.signal, log.signal]) : log.signal,
      write: this.reporter.write,
    })
    this.record.restore = { status: 'running', startedAt: new Date().toISOString() }
    let checksums: RestoreResult['checksums']
    try {
      // ログを開けることを確かめてから始める。
      await log.flush()
      await writeRunRecord(this.runDir, this.record)
      for (const relativePath of skipped) this.reporter.write('warn', 'restore-skipped', relativePath)

      await this.scan([...toPutBack, ...toRemove])
      await this.putBack(toPutBack)
      await this.remove(toRemove)
      checksums = await this.restoreChecksums()

      this.record.restore.status = 'completed'
      this.record.restore.finishedAt = new Date().toISOString()
      await writeRunRecord(this.runDir, this.record)
    } catch (error) {
      const failure = this.toRestoreError(error)
      this.record.restore.status = 'failed'
      this.record.restore.error =
        failure.path === undefined ? { message: failure.message } : { message: failure.message, path: failure.path }
      // 記録を書けなくても、元の失敗を伝えるほうを優先する。
      await writeRunRecord(this.runDir, this.record).catch(() => undefined)
      throw failure
    } finally {
      await log.close()
    }

    return { ...this.counts, skipped, checksums, warnings: this.reporter.warnings }
  }

  /** 更新で触ったファイルを、更新前の状態に応じて「戻す」「消す」「触らない」に分ける。 */
  private classify(): { toPutBack: string[]; toRemove: string[]; skipped: string[] } {
    const { plan, before } = this.record
    const toPutBack: string[] = []
    const toRemove: string[] = []
    const skipped: string[] = []

    for (const relativePath of [...plan.replace, ...plan.add]) {
      const state = before[relativePath]
      if (state === 'backup') toPutBack.push(relativePath)
      // 更新前には無かったファイル。更新が置いたものなので消す。
      else if (state === 'absent') toRemove.push(relativePath)
      // 調べた時点で既に新しい内容だったので、元の内容が手元に無い。
      else skipped.push(relativePath)
    }
    for (const relativePath of plan.remove) {
      // 更新前から無かったファイル（absent）は、戻すものが無い。
      if (before[relativePath] === 'backup') toPutBack.push(relativePath)
    }

    toPutBack.sort(comparePaths)
    toRemove.sort(comparePaths)
    skipped.sort(comparePaths)
    return { toPutBack, toRemove, skipped }
  }

  private async requireBackups(toPutBack: string[]): Promise<void> {
    const required = toPutBack.map((relativePath) => ({ relativePath, local: backupPathOf(this.runDir, relativePath) }))
    if (this.record.hadChecksums) {
      required.push({ relativePath: CHECKSUMS_FILE, local: checksumsBeforePathOf(this.runDir) })
    }
    const present = await mapLimit(required, 16, ({ local }) => existsLocally(local))
    const missing = required.filter((_, index) => !present[index]).map(({ relativePath }) => relativePath)
    if (missing.length > 0) {
      const shown = missing.slice(0, 5).join('、')
      const rest = missing.length > 5 ? ` ほか ${missing.length - 5} 件` : ''
      throw new RestoreError('BACKUP_MISSING', `手元のバックアップが欠けているので、復元できません: ${shown}${rest}`, {
        path: missing[0] as string,
      })
    }
  }

  /** 更新の後で別の変更が入っていないことを、CHECKSUMS だけで確かめる。 */
  private async requireUploadedChecksums(): Promise<void> {
    let current: Buffer | undefined
    try {
      current = await this.options.fs.readFile(joinRemotePath(this.record.layout.mtDir, CHECKSUMS_FILE))
    } catch (error) {
      if (!isRemoteFsError(error, 'ENOENT')) {
        throw new RestoreError('FILE_FAILED', `${CHECKSUMS_FILE}: ${messageOf(error)}`, {
          path: CHECKSUMS_FILE,
          cause: error,
        })
      }
    }
    if (!current || md5OfBuffer(current) !== this.record.newChecksumsMd5) {
      throw new RestoreError(
        'CHECKSUMS_CHANGED',
        '接続先の CHECKSUMS が、この更新で置いたものと違います。更新の後で別の変更が入っているので、復元できません。',
        { path: CHECKSUMS_FILE },
      )
    }
  }

  private async scan(relativePaths: string[]): Promise<void> {
    const wanted = this.ops.planScan([...relativePaths, CHECKSUMS_FILE])
    this.remote = await this.ops.scan(wanted, this.reporter.startPhase('scan', wanted.size))
  }

  private async putBack(targets: string[]): Promise<void> {
    const progress = this.reporter.startPhase('restore', targets.length)
    const put = async (relativePath: string): Promise<void> => {
      await this.ops.withRetry(relativePath, () => this.putFile(relativePath, backupPathOf(this.runDir, relativePath)))
      this.counts.restored++
      this.reporter.write('info', 'restored', relativePath)
      progress()
    }

    // 更新のときと同じく、バージョンを決める lib/MT.pm は、ほかのファイルが全部そろってから戻す。
    await mapLimit(
      targets.filter((relativePath) => relativePath !== VERSION_FILE),
      this.ops.concurrency,
      put,
    )
    if (targets.includes(VERSION_FILE)) await put(VERSION_FILE)
  }

  private async remove(targets: string[]): Promise<void> {
    const existing = targets.filter((relativePath) => this.remote.has(relativePath))
    const progress = this.reporter.startPhase('remove', existing.length)
    await mapLimit(existing, this.ops.concurrency, async (relativePath) => {
      const remotePath = this.ops.remotePathOf(relativePath)
      await this.ops.withRetry(relativePath, () => this.ops.removeIfExists(remotePath))
      this.counts.removed++
      this.reporter.write('info', 'removed', relativePath)
      progress()
    })

    // 更新が作ったディレクトリを消す。更新前からファイルがあったディレクトリは対象にしない。
    // 更新前の一覧が無い（CHECKSUMS が無かった）ときは、戻したファイルや触らなかったファイルの
    // 場所だけを除く。それ以外で更新前からファイルがあったディレクトリは、空でないので消えずに残る。
    const stillUsed = new Set<string>()
    const { plan, before } = this.record
    const keptPaths = [...plan.replace, ...plan.add, ...plan.remove].filter(
      (relativePath) => before[relativePath] !== 'absent',
    )
    for (const relativePath of [...keptPaths, ...(await this.pathsBeforeUpdate())]) {
      for (const dir of ancestorsOf(relativePath)) stillUsed.add(dir)
    }
    const emptied = new Set<string>()
    for (const relativePath of targets) {
      for (const dir of ancestorsOf(relativePath)) {
        if (!stillUsed.has(dir)) emptied.add(dir)
      }
    }
    this.counts.removedDirectories += await this.ops.removeEmptyDirectories(emptied)
  }

  /** 更新前の CHECKSUMS に載っていたファイル。CHECKSUMS が無かった更新では空。 */
  private async pathsBeforeUpdate(): Promise<string[]> {
    if (!this.record.hadChecksums) return []
    return [...parseChecksums(await readFile(checksumsBeforePathOf(this.runDir))).keys()]
  }

  /** CHECKSUMS は最後に戻す。途中で失敗しても、接続先の CHECKSUMS は更新で置いたもののまま残る。 */
  private async restoreChecksums(): Promise<RestoreResult['checksums']> {
    const progress = this.reporter.startPhase('checksums', 1)
    // ここまでのログが書けていることを確かめる。書けていなければ、CHECKSUMS を戻す前に止める。
    // CHECKSUMS を戻した後は、ログに書けなくても、復元は完了として残す。
    await this.log.flush()
    if (this.record.hadChecksums) {
      await this.ops.withRetry(CHECKSUMS_FILE, () => this.putFile(CHECKSUMS_FILE, checksumsBeforePathOf(this.runDir)))
      this.reporter.write('info', 'restored', CHECKSUMS_FILE)
    } else {
      const remotePath = this.ops.remotePathOf(CHECKSUMS_FILE)
      await this.ops.withRetry(CHECKSUMS_FILE, () => this.ops.removeIfExists(remotePath))
      this.reporter.write('info', 'removed', CHECKSUMS_FILE)
    }
    progress()
    return this.record.hadChecksums ? 'restored' : 'removed'
  }

  /** ファイルを置き、更新前のパーミッションに戻す。 */
  private async putFile(relativePath: string, localPath: string): Promise<void> {
    await this.ops.putFile(relativePath, localPath, {
      exists: this.remote.has(relativePath),
      mode: this.record.modes[relativePath],
    })
  }

  private toRestoreError(error: unknown): RestoreError {
    if (error instanceof RestoreError) return error
    if (this.log.signal.aborted) {
      const reason = this.log.signal.reason as RunLogError
      return new RestoreError('LOG_FAILED', reason.message, { cause: reason })
    }
    if (this.ops.aborted) return new RestoreError('ABORTED', '復元を中断しました。', { cause: error })
    if (error instanceof RemoteOpError) {
      return new RestoreError('FILE_FAILED', error.message, { path: error.path, cause: error.cause })
    }
    return new RestoreError('FILE_FAILED', messageOf(error), { cause: error })
  }
}

import { setTimeout as delay } from 'node:timers/promises'
import { comparePaths, md5OfBuffer } from './checksums.js'
import { mapLimit } from './concurrency.js'
import { isRemoteFsError, type RemoteEntry, type RemoteFs, type RemoteStat } from './remote-fs.js'
import { joinRemotePath, remoteDirname, remotePathFor, type RemoteLayout } from './remote-path.js'
import type { LogEntry, LogKind, LogLevel, RunLog } from './run-record.js'

/** 更新と復元が画面に伝える進み具合。 */
export type ProgressEvent<Phase extends string> =
  | { type: 'phase'; phase: Phase; total: number }
  | { type: 'progress'; phase: Phase; done: number; total: number }
  | { type: 'log'; entry: LogEntry }

/** ログをファイルに残し、警告を集め、進み具合を通知する。 */
export class Reporter<Phase extends string> {
  readonly warnings: LogEntry[] = []

  constructor(
    private readonly log: RunLog,
    private readonly onEvent: ((event: ProgressEvent<Phase>) => void) | undefined,
  ) {}

  readonly write = (level: LogLevel, kind: LogKind, path?: string, detail?: string): void => {
    const entry: LogEntry = { time: new Date().toISOString(), level, kind }
    if (path !== undefined) entry.path = path
    if (detail !== undefined) entry.detail = detail
    this.log.write(entry)
    if (level === 'warn') this.warnings.push(entry)
    this.onEvent?.({ type: 'log', entry })
  }

  /** 段階の開始を通知する。戻り値を 1 件終わるごとに呼ぶ。 */
  startPhase(phase: Phase, total: number): () => void {
    this.onEvent?.({ type: 'phase', phase, total })
    let done = 0
    return () => {
      done++
      this.onEvent?.({ type: 'progress', phase, done, total })
    }
  }
}

/** 再試行しても処理できなかった操作。 */
export class RemoteOpError extends Error {
  constructor(
    /** 問題のあったファイル（CHECKSUMS と同じ相対パス）や、接続上のディレクトリ */
    readonly path: string,
    cause: unknown,
  ) {
    super(`${path}: ${messageOf(cause)}`, { cause })
    this.name = 'RemoteOpError'
  }
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** `a/b/c.txt` → `['a', 'a/b']` */
export function ancestorsOf(relativePath: string): string[] {
  const segments = relativePath.split('/')
  const ancestors: string[] = []
  for (let depth = 1; depth < segments.length; depth++) ancestors.push(segments.slice(0, depth).join('/'))
  return ancestors
}

/**
 * アップロード中の一時ファイルの名前。対象と同じディレクトリに置き、できあがってから改名する。
 *
 * 元の名前を含めないのは、`mt.cgi.tmp` のような名前だと、Web サーバーの設定によっては
 * 書きかけのファイルが CGI として実行されうるため。
 */
const TEMP_NAME_PREFIX = '.mt-updater-tmp-'
const TEMP_NAME_PATTERN = /^\.mt-updater-tmp-[0-9a-f]{16}$/

function tempNameFor(relativePath: string): string {
  return TEMP_NAME_PREFIX + md5OfBuffer(Buffer.from(relativePath)).slice(0, 16)
}

/** もう一度試す意味があるか。権限が無い・対応していない、は何度試しても変わらない。 */
function isRetryable(error: unknown): boolean {
  return isRemoteFsError(error) && error.code !== 'EACCES' && error.code !== 'ENOTSUP'
}

export interface RemoteOpsOptions {
  fs: RemoteFs
  layout: RemoteLayout
  /** 同時に処理するファイル数 */
  concurrency?: number | undefined
  /** 1 つの操作を試す回数（初回を含む） */
  attempts?: number | undefined
  /** 再試行までの待ち時間。試すたびに倍率が上がる。 */
  retryDelayMs?: number | undefined
  signal?: AbortSignal | undefined
  write: (level: LogLevel, kind: LogKind, path?: string, detail?: string) => void
}

export interface PutFileOptions {
  /** 接続先に、同じ場所のファイルが今あるか */
  exists: boolean
  /** 付けたいパーミッション。undefined なら、サーバーが付けた値のままにする。 */
  mode: number | undefined
}

/**
 * 更新と復元に共通の、接続先への操作。再試行、一時ファイルを使った置き換え、
 * パーミッションの付け直し、空になったディレクトリの削除をまとめる。
 */
export class RemoteOps {
  readonly fs: RemoteFs
  readonly layout: RemoteLayout
  readonly concurrency: number
  private readonly attempts: number
  private readonly retryDelayMs: number
  private readonly signal: AbortSignal | undefined
  private readonly write: RemoteOpsOptions['write']

  /** 接続先にあると分かっているディレクトリ */
  private readonly knownDirs = new Set<string>()
  private readonly pendingDirs = new Map<string, Promise<void>>()
  private chmodSupported = true
  private renameOverwrites = true

  constructor(options: RemoteOpsOptions) {
    this.fs = options.fs
    this.layout = options.layout
    this.concurrency = Math.max(1, options.concurrency ?? 4)
    this.attempts = Math.max(1, options.attempts ?? 3)
    this.retryDelayMs = options.retryDelayMs ?? 1000
    this.signal = options.signal
    this.write = options.write
  }

  get aborted(): boolean {
    return this.signal?.aborted ?? false
  }

  remotePathOf(relativePath: string): string {
    return remotePathFor(this.layout, relativePath)
  }

  /** 失敗したら、決まった回数まで試し直す。それでも駄目なら `RemoteOpError`。 */
  async withRetry<T>(path: string, operation: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      this.signal?.throwIfAborted()
      try {
        return await operation()
      } catch (error) {
        if (this.signal?.aborted) throw error
        if (attempt >= this.attempts || !isRetryable(error)) throw new RemoteOpError(path, error)
        this.write('warn', 'retry', path, messageOf(error))
        await delay(this.retryDelayMs * attempt, undefined, { signal: this.signal })
      }
    }
  }

  /** 調べるファイルを、接続上のディレクトリごとにまとめる。 */
  planScan(relativePaths: Iterable<string>): ScanPlan {
    // 接続上のディレクトリ → （ファイル名 → 相対パス）
    const wanted: ScanPlan = new Map()
    for (const relativePath of relativePaths) {
      const remotePath = this.remotePathOf(relativePath)
      const dir = remoteDirname(remotePath)
      let names = wanted.get(dir)
      if (!names) wanted.set(dir, (names = new Map()))
      names.set(remotePath.slice(remotePath.lastIndexOf('/') + 1), relativePath)
    }
    return wanted
  }

  /**
   * ファイルが接続先にあるか、パーミッションは何かを調べる。無いものは結果に載らない。
   * ディレクトリごとに一覧を取るので、前回の実行が残した一時ファイルもここで見つけて消す。
   */
  async scan(wanted: ScanPlan, onDirectoryDone: () => void): Promise<Map<string, RemoteStat>> {
    const found = new Map<string, RemoteStat>()
    const dirs = [...wanted.keys()].sort(comparePaths)
    await mapLimit(dirs, this.concurrency, async (dir) => {
      const entries = await this.withRetry(dir, () => this.listIfExists(dir))
      if (entries) {
        this.markKnownDir(dir)
        const names = wanted.get(dir) as Map<string, string>
        for (const entry of entries) {
          if (entry.type === 'file' && TEMP_NAME_PATTERN.test(entry.name)) {
            const temp = joinRemotePath(dir, entry.name)
            await this.withRetry(temp, () => this.removeIfExists(temp))
            this.write('info', 'stale-temp-removed', undefined, temp)
            continue
          }
          const relativePath = names.get(entry.name)
          if (relativePath !== undefined) {
            found.set(relativePath, { type: entry.type, size: entry.size, mode: entry.mode })
          }
        }
      }
      onDirectoryDone()
    })
    return found
  }

  async removeIfExists(remotePath: string): Promise<void> {
    try {
      await this.fs.remove(remotePath)
    } catch (error) {
      if (!isRemoteFsError(error, 'ENOENT')) throw error
    }
  }

  /**
   * ファイルを置く。別名でアップロードし、パーミッションを整えてから改名するので、
   * 書きかけのファイルが本来の名前で見えることはない。
   *
   * 改名で置き換えると新しいファイルになるので、元のパーミッションは付け直す必要がある。
   * 付け直せないとき（元の値が分からない、サーバーが変更に対応していない）は、CGI が実行できなく
   * なるのを避けるため、既存のファイルに直接上書きする（上書きならパーミッションが残る）。
   */
  async putFile(relativePath: string, localPath: string, options: PutFileOptions): Promise<void> {
    const { exists, mode } = options
    const target = this.remotePathOf(relativePath)
    const dir = remoteDirname(target)

    await this.ensureDir(dir)
    if (exists && (mode === undefined || !this.chmodSupported)) {
      await this.fs.upload(localPath, target)
      return
    }

    const temp = joinRemotePath(dir, tempNameFor(relativePath))
    try {
      await this.fs.upload(localPath, temp)
      if (mode !== undefined && !(await this.chmod(temp, mode, relativePath)) && exists) {
        await this.removeIfExists(temp)
        await this.fs.upload(localPath, target)
        return
      }
      await this.renameIntoPlace(temp, target, exists)
    } catch (error) {
      // 一時ファイルを残さない。消せなくても、次の実行の調査で掃除される。
      await this.removeIfExists(temp).catch(() => undefined)
      throw error
    }
  }

  /**
   * ファイルを消して空になったはずのディレクトリを、深い階層から消す。消せた数を返す。
   * 一覧に無いファイル（利用者が置いたもの）が残っているディレクトリは、消えずに残る。
   *
   * @param dirs CHECKSUMS と同じ相対パスのディレクトリ
   */
  async removeEmptyDirectories(dirs: Iterable<string>): Promise<number> {
    const byDepth = new Map<number, Set<string>>()
    for (const dir of dirs) {
      // mt-static そのものは、中身が無くなっても消さない。
      if (dir === 'mt-static') continue
      const depth = dir.split('/').length
      let group = byDepth.get(depth)
      if (!group) byDepth.set(depth, (group = new Set()))
      group.add(dir)
    }

    let removed = 0
    for (const depth of [...byDepth.keys()].sort((a, b) => b - a)) {
      const group = [...(byDepth.get(depth) as Set<string>)].sort(comparePaths)
      await mapLimit(group, this.concurrency, async (dir) => {
        this.signal?.throwIfAborted()
        try {
          await this.fs.rmdir(this.remotePathOf(dir))
        } catch (error) {
          // 空でない、既に無い、などはそのまま残す。空でないことを伝えるエラーはサーバーによって
          // まちまちなので、接続が切れたとき以外は失敗として扱わない。
          if (!isRemoteFsError(error) || error.code === 'ECONNECTION') throw error
          return
        }
        removed++
        this.write('info', 'directory-removed', dir)
      })
    }
    return removed
  }

  private async listIfExists(dir: string): Promise<RemoteEntry[] | null> {
    try {
      return await this.fs.list(dir)
    } catch (error) {
      if (isRemoteFsError(error, 'ENOENT')) return null
      throw error
    }
  }

  private async renameIntoPlace(temp: string, target: string, targetExists: boolean): Promise<void> {
    if (!targetExists || this.renameOverwrites) {
      try {
        await this.fs.rename(temp, target)
        return
      } catch (error) {
        // 既にあるファイルへの改名を拒むサーバーがある。拒み方（エラーの種類）はまちまちなので、
        // 「既にある」と「理由の分からない失敗」のときだけ、削除してから改名する方法を試す。
        //
        // 「既にある」は、無かったはずの改名先でも起きる。前の試行の改名がサーバーでは済んだのに、
        // 応答を受け取る前に接続が切れた場合で、やり直しの改名は自分が置いたファイルとぶつかる。
        const refused =
          isRemoteFsError(error, 'EEXIST') || (targetExists && isRemoteFsError(error, 'EUNKNOWN'))
        if (!refused) throw error
      }
    }

    await this.removeIfExists(target)
    await this.fs.rename(temp, target)
    if (this.renameOverwrites) {
      this.renameOverwrites = false
      this.write('info', 'rename-fallback')
    }
  }

  /** パーミッションを変える。変えられなくても処理は続けるので、失敗は false で返す。 */
  private async chmod(remotePath: string, mode: number, relativePath: string): Promise<boolean> {
    if (!this.chmodSupported) return false
    try {
      await this.fs.chmod(remotePath, mode)
      return true
    } catch (error) {
      if (!isRemoteFsError(error) || error.code === 'ECONNECTION') throw error
      if (error.code !== 'ENOTSUP') {
        this.write('warn', 'chmod-failed', relativePath, error.message)
      } else if (this.chmodSupported) {
        this.chmodSupported = false
        this.write('warn', 'chmod-unsupported')
      }
      return false
    }
  }

  private async ensureDir(dir: string): Promise<void> {
    if (this.knownDirs.has(dir)) return
    let pending = this.pendingDirs.get(dir)
    if (!pending) {
      pending = this.fs
        .mkdir(dir)
        .then(() => this.markKnownDir(dir))
        .finally(() => this.pendingDirs.delete(dir))
      this.pendingDirs.set(dir, pending)
    }
    await pending
  }

  private markKnownDir(dir: string): void {
    let current = dir
    while (!this.knownDirs.has(current)) {
      this.knownDirs.add(current)
      current = remoteDirname(current)
    }
  }
}

/** 接続上のディレクトリ → （ファイル名 → CHECKSUMS と同じ相対パス） */
export type ScanPlan = Map<string, Map<string, string>>

import { createWriteStream, type WriteStream } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { finished } from 'node:stream/promises'
import type { RemoteLayout } from './remote-path.js'

/**
 * 実行記録のディレクトリの中身。
 *
 * - `run.json`          実行の内容と状態（`RunRecord`）
 * - `log.jsonl`         1 行 1 件のログ（`LogEntry`）
 * - `backup/`           更新前に接続先からダウンロードしたファイル（CHECKSUMS と同じ相対パス）
 * - `CHECKSUMS.before`  更新前に接続先にあった CHECKSUMS
 */
const RECORD_FILE = 'run.json'
const LOG_FILE = 'log.jsonl'
const BACKUP_DIR = 'backup'
const CHECKSUMS_BEFORE_FILE = 'CHECKSUMS.before'

/**
 * 更新前の、接続先のファイルの状態。復元のときにどう戻すかを決める。
 * - `backup`:  ファイルがあり、バックアップを取った（復元ではバックアップを戻す）
 * - `absent`:  ファイルが無かった（復元では、置いたファイルを消す）
 * - `updated`: 調べた時点で既に新しい内容だった（元の内容が分からないので、復元では触らない）
 */
export type OriginalState = 'backup' | 'absent' | 'updated'

export interface RunRecord {
  formatVersion: 1
  createdAt: string
  updatedAt: string
  status: 'running' | 'failed' | 'completed'
  layout: RemoteLayout
  fromVersion: string | null
  toVersion: string | null
  /** 照合（＝バックアップ）を省いた実行か。省いた実行は復元できない。 */
  skipVerify: boolean
  /** 更新前に、接続先に CHECKSUMS があったか */
  hadChecksums: boolean
  /** この実行でアップロードする CHECKSUMS の MD5。復元の前提確認に使う。 */
  newChecksumsMd5: string
  plan: { replace: string[]; add: string[]; remove: string[] }
  /** 更新前の状態。照合したファイルだけが載る。 */
  before: Record<string, OriginalState>
  /**
   * 更新前のパーミッション（下位 9 ビット）。接続先から値が得られたファイルだけが載る。
   * `mt.cgi` は更新の対象でなくても載る（新しく置く実行ファイルの手本にするため）。
   */
  modes: Record<string, number>
  /** 旧い側の一覧と内容が一致しなかったファイル */
  mismatches: string[]
  /** 照合とバックアップが最後まで終わったか */
  backupComplete: boolean
  /** 失敗したときの内容 */
  error?: { message: string; path?: string }
  /** この更新を元に戻す復元を始めていれば、その状態。 */
  restore?: RestoreRecord
}

export interface RestoreRecord {
  status: 'running' | 'failed' | 'completed'
  startedAt: string
  finishedAt?: string
  error?: { message: string; path?: string }
}

export type LogLevel = 'info' | 'warn'

export type LogKind =
  /** 前回の実行が残した一時ファイルを消した */
  | 'stale-temp-removed'
  /** 接続先のファイルが旧い側の一覧と一致しない（バックアップを取って続行） */
  | 'mismatch'
  /** 置き換えるはずのファイルが接続先に無い（新規としてアップロード） */
  | 'missing'
  /** 追加するファイルの場所に、一覧に無いファイルが既にあった（バックアップを取って置き換え） */
  | 'unexpected-existing'
  /** 既に新しい内容だった（何もしない） */
  | 'already-updated'
  /** 削除するはずのファイルが既に無い */
  | 'already-removed'
  | 'uploaded'
  | 'removed'
  | 'directory-removed'
  /** サーバーがパーミッションの変更に対応していない（以後は試さない） */
  | 'chmod-unsupported'
  | 'chmod-failed'
  /** 上書きの改名ができないサーバーなので、削除してから改名する方法に切り替えた */
  | 'rename-fallback'
  /** 失敗したので再試行する */
  | 'retry'
  /** 復元で、バックアップを接続先に戻した */
  | 'restored'
  /** 復元で、元の内容が分からないので触らなかった */
  | 'restore-skipped'

export interface LogEntry {
  time: string
  level: LogLevel
  kind: LogKind
  /** CHECKSUMS と同じ相対パス。ディレクトリのこともある。 */
  path?: string
  detail?: string
}

export async function readRunRecord(runDir: string): Promise<RunRecord | undefined> {
  let content: string
  try {
    content = await readFile(join(runDir, RECORD_FILE), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  return JSON.parse(content) as RunRecord
}

/** 書きかけのファイルが残らないよう、別名で書いてから改名する。 */
export async function writeRunRecord(runDir: string, record: RunRecord): Promise<void> {
  record.updatedAt = new Date().toISOString()
  const path = join(runDir, RECORD_FILE)
  await writeFile(`${path}.tmp`, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 })
  await rename(`${path}.tmp`, path)
}

/** バックアップの手元での置き場所。`relativePath` は検証済みの相対パスであること。 */
export function backupPathOf(runDir: string, relativePath: string): string {
  return join(runDir, BACKUP_DIR, ...relativePath.split('/'))
}

export function checksumsBeforePathOf(runDir: string): string {
  return join(runDir, CHECKSUMS_BEFORE_FILE)
}

/** 実行記録のディレクトリを用意する。バックアップが入るので、本人だけが読めるようにする。 */
export async function ensureRunDir(runDir: string): Promise<void> {
  await mkdir(join(runDir, BACKUP_DIR), { recursive: true, mode: 0o700 })
}

/** `log.jsonl` を開けない、または書き込めない。 */
export class RunLogError extends Error {
  constructor(cause: Error) {
    super(`手元の実行ログ（${LOG_FILE}）に書き込めないので、止めました: ${cause.message}`, { cause })
    this.name = 'RunLogError'
  }
}

/**
 * `log.jsonl` への追記。
 *
 * 開けない・書けない（ディスクがいっぱい、など）ときは `signal` で知らせるので、中断の指示と
 * 同じ区切りで処理を止められる。実行記録もバックアップも同じ場所に置くので、ここに書けないまま
 * 接続先を書き換え続けることはしない。
 */
export class RunLog {
  private readonly stream: WriteStream
  private readonly failure = new AbortController()

  constructor(runDir: string) {
    this.stream = createWriteStream(join(runDir, LOG_FILE), { flags: 'a', mode: 0o600 })
    // 受け口が無いと、ストリームのエラーは捕まえられない例外になり、更新の途中でもプロセスが終了する。
    this.stream.on('error', (error) => this.fail(error))
  }

  /** 書けなくなったら中断される。理由（`reason`）は `RunLogError`。 */
  get signal(): AbortSignal {
    return this.failure.signal
  }

  write(entry: LogEntry): void {
    if (this.signal.aborted) return
    this.stream.write(`${JSON.stringify(entry)}\n`, (error) => {
      if (error) this.fail(error)
    })
  }

  /** ここまでの書き込み（最初はファイルを開くこと）が済むのを待つ。書けていなければ `RunLogError`。 */
  async flush(): Promise<void> {
    if (!this.signal.aborted) {
      await new Promise<void>((resolve) => {
        this.stream.write('', (error) => {
          if (error) this.fail(error)
          resolve()
        })
      })
    }
    this.signal.throwIfAborted()
  }

  /** 閉じる。書けなかったことは `signal` で伝えているので、ここでは失敗にしない。 */
  async close(): Promise<void> {
    this.stream.end()
    await finished(this.stream).catch(() => undefined)
  }

  private fail(error: Error): void {
    // 壊れた後の書き込みには「既に壊れている」としか返らないので、壊れた原因のほうを伝える。
    if (!this.signal.aborted) this.failure.abort(new RunLogError(this.stream.errored ?? error))
  }
}

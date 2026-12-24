import { readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { applyUpdate, UpdateError, type UpdateResult } from '../core/apply-update.js'
import { CHECKSUMS_FILE, md5OfFile } from '../core/checksums.js'
import { parseMtVersion } from '../core/mt-version.js'
import { loadPackage, PackageError, type LoadedPackage } from '../core/package.js'
import { PrepareError, prepareUpdate, type PreparedUpdate, type UpdateWarning } from '../core/prepare-update.js'
import { isRemoteFsError, type RemoteFs } from '../core/remote-fs.js'
import { joinRemotePath, normalizeRemotePath } from '../core/remote-path.js'
import type { ProgressEvent } from '../core/remote-ops.js'
import { restoreBlockerOf, RestoreError, restoreUpdate, type RestoreResult } from '../core/restore-update.js'
import type { LogEntry } from '../core/run-record.js'
import {
  connectRemote,
  DEFAULT_CONCURRENCY,
  isConnectError,
  MAX_CONCURRENCY,
  type ConnectionConfig,
  type Protocol,
} from '../remote/index.js'
import { m } from './messages.js'
import { profileIdOf, sameDestination, type Destination, type Profile, type Store, type StoredRun } from './store.js'

/** 接続の入力。画面のフォームの内容。 */
export interface ConnectInput {
  protocol: Protocol
  host: string
  /** 空なら既定のポート */
  port?: number | undefined
  username: string
  authType: 'password' | 'key' | 'agent'
  password?: string | undefined
  keyPath?: string | undefined
  passphrase?: string | undefined
  implicit?: boolean | undefined
  concurrency?: number | undefined
}

/** 利用者に伝える、入力や状況の問題。 */
export class SessionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SessionError'
  }
}

export type Step = 'connect' | 'trust' | 'location' | 'package' | 'confirm' | 'restore' | 'job'

/** ホスト鍵・証明書の承認待ち。入力された接続の内容を、メモリ上で持っておく。 */
export interface PendingTrust {
  kind: 'hostKey' | 'certificate'
  destination: Destination
  fingerprint: string
  keyType: string | undefined
  reason: string | undefined
  /** 前回承認したフィンガープリントと違うときの、前回のフィンガープリント */
  expected: string | undefined
}

/**
 * 承認画面に出した内容。承認のフォームと一緒に送り返してもらい、いまの承認待ちと同じかを確かめる。
 * 別のタブで接続し直した後の、古い画面からの承認を断るため。
 */
export interface ShownTrust {
  /** 接続先（`profileIdOf` の形） */
  destination: string
  /** サーバーが示したフィンガープリント */
  fingerprint: string
}

export function shownTrustOf(pending: PendingTrust): ShownTrust {
  return { destination: profileIdOf(pending.destination), fingerprint: pending.fingerprint }
}

export interface Browse {
  path: string
  directories: string[]
  looksLikeMt: boolean
}

export interface Location {
  mtDir: string
  /** 設置済みのバージョン（lib/MT.pm から読めなければ undefined） */
  version: string | undefined
  hasChecksums: boolean
}

export interface SelectedPackage {
  fileName: string
  loaded: LoadedPackage
  /** 展開先（入れ替えるときに消す） */
  dir: string
}

export interface PackageInput {
  /** アップロードされたファイルの、手元での保存先 */
  path: string
  fileName: string
}

export type JobKind = 'update' | 'restore'
export type JobStatus = 'running' | 'completed' | 'failed' | 'aborted'

export interface JobPhase {
  phase: string
  done: number
  total: number
  state: 'pending' | 'active' | 'done'
}

export interface JobWarning {
  kind: LogEntry['kind']
  path: string | undefined
  detail: string | undefined
}

/** 画面に送る、実行中の処理の状態。 */
export interface JobSnapshot {
  kind: JobKind
  status: JobStatus
  aborting: boolean
  phases: JobPhase[]
  warningCount: number
  /** 新しいものから `MAX_SHOWN_WARNINGS` 件まで */
  warnings: JobWarning[]
  connectionLimit: number | undefined
}

export interface Job extends JobSnapshot {
  runId: string
  runDir: string
  fromVersion: string | null
  toVersion: string | null
  update?: UpdateResult
  restore?: RestoreResult
  error?: { message: string; path: string | undefined }
}

export interface SessionOptions {
  store: Store
  /** 接続の方法。テストでは、メモリ上の接続先を返すものに差し替える。 */
  connect?: (config: ConnectionConfig) => Promise<RemoteFs>
  /** 再試行までの待ち時間（テスト用） */
  retryDelayMs?: number
}

interface Connection {
  fs: RemoteFs
  config: ConnectionConfig
  destination: Destination
  profile: Profile
  concurrency: number
}

interface PendingConnect {
  config: ConnectionConfig
  profile: Profile
  concurrency: number
}

const PHASES: Record<JobKind, string[]> = {
  update: ['scan', 'verify', 'upload', 'remove', 'checksums'],
  restore: ['scan', 'restore', 'remove', 'checksums'],
}
const MAX_SHOWN_WARNINGS = 200
/** 進み具合を画面に送る間隔 */
const NOTIFY_INTERVAL_MS = 150

export function defaultPortOf(protocol: Protocol, implicit: boolean | undefined): number {
  if (protocol === 'sftp') return 22
  return implicit ? 990 : 21
}

export function warningIdOf(warning: UpdateWarning): string {
  return warning.type === 'downgrade' ? 'downgrade' : `directory-removed:${warning.directory}`
}

/**
 * 画面で進める作業 1 回分の状態。接続、選んだパッケージ、実行中の処理を持つ。
 * 手元で 1 人が使う道具なので、状態は 1 つだけ。
 */
export class Session {
  step: Step = 'connect'
  /** 次に画面を出すときに、1 度だけ見せるエラー */
  error: string | undefined
  /** 接続に失敗したときに、入力し直してもらうための内容（パスワードなどは含めない） */
  connectDraft: Partial<Profile> | undefined
  pendingTrust: PendingTrust | undefined
  browse: Browse | undefined
  location: Location | undefined
  newPackage: SelectedPackage | undefined
  oldPackage: SelectedPackage | undefined
  /** 利用者が指定した mt-static の場所 */
  staticDir: string | undefined
  /** mt-static の場所の入力が必要になったときの、mt-config.cgi の StaticFilePath */
  staticDirNeeded: { staticFilePath: string | undefined } | undefined
  prepared: PreparedUpdate | undefined
  /** 続きから進める、前回の実行記録 */
  resumeRun: StoredRun | undefined
  restoreTarget: StoredRun | undefined
  job: Job | undefined

  private readonly store: Store
  private readonly connectWith: (config: ConnectionConfig) => Promise<RemoteFs>
  private readonly retryDelayMs: number | undefined
  private connection: Connection | undefined
  /** 承認待ちのあいだ持っておく、接続の内容 */
  private pendingConnect: PendingConnect | undefined
  /**
   * 接続の操作（接続、承認、取り消し、切断）の通し番号。操作を受けるたびに進める。
   * 接続を待つあいだに次の操作を受けたら、古い試行の結果は状態に反映しない。
   */
  private attempt = 0
  private workDir: string | undefined
  private packageSerial = 0
  private abortController: AbortController | undefined
  private readonly listeners = new Set<() => void>()
  private notifyTimer: NodeJS.Timeout | undefined

  constructor(options: SessionOptions) {
    this.store = options.store
    this.connectWith = options.connect ?? connectRemote
    this.retryDelayMs = options.retryDelayMs
  }

  get destination(): Destination | undefined {
    return this.connection?.destination
  }

  get concurrency(): number | undefined {
    return this.connection?.concurrency
  }

  get runsDir(): string {
    return this.store.runsDir
  }

  /** 1 度だけ見せるエラーを取り出す。 */
  takeError(): string | undefined {
    const error = this.error
    this.error = undefined
    return error
  }

  savedProfiles(): Promise<Profile[]> {
    return this.store.loadConfig().then((config) => config.profiles)
  }

  // ---- 接続 ----

  async connect(input: ConnectInput): Promise<void> {
    this.assertIdle()
    await this.asLatestAttempt((attempt) => this.connectTo(input, attempt))
  }

  private async connectTo(input: ConnectInput, attempt: number): Promise<void> {
    const host = input.host.trim()
    const username = input.username.trim()
    const port = input.port ?? defaultPortOf(input.protocol, input.implicit)
    const destination: Destination = { protocol: input.protocol, host, port, username }
    const previous = host && username ? await this.store.findProfile(destination) : undefined
    if (attempt !== this.attempt) return

    const profile: Profile = { ...previous, ...destination, lastUsedAt: new Date().toISOString() }
    if (input.protocol === 'sftp') {
      profile.authType = input.authType
      if (input.authType === 'key' && input.keyPath) profile.keyPath = input.keyPath.trim()
      delete profile.implicit
    } else {
      profile.implicit = input.implicit ?? false
      delete profile.authType
      delete profile.keyPath
    }
    if (input.concurrency !== undefined) profile.concurrency = input.concurrency
    else delete profile.concurrency
    this.connectDraft = profile

    if (!host) throw new SessionError(m.connect.hostRequired)
    if (!username) throw new SessionError(m.connect.usernameRequired)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new SessionError(m.connect.portInvalid)
    const concurrency = input.concurrency ?? DEFAULT_CONCURRENCY[input.protocol]
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) {
      throw new SessionError(m.connect.concurrencyInvalid)
    }

    const config = await this.configOf(input, destination, concurrency)
    if (attempt !== this.attempt) return
    this.assertIdle()
    await this.reset()
    if (attempt !== this.attempt) return
    this.connectDraft = profile
    await this.open({ config, profile, concurrency }, attempt)
  }

  /** 承認待ちのフィンガープリントを保存して、接続する。`shown` は、利用者が見て確かめた内容。 */
  async approveTrust(shown: ShownTrust): Promise<void> {
    const pending = this.pendingTrust
    const connect = this.pendingConnect
    if (!pending || !connect || pending.expected !== undefined) throw new SessionError(m.app.notFound)
    assertShown(pending, shown)
    const peer = { fingerprint: pending.fingerprint, approvedAt: new Date().toISOString() }
    await this.asLatestAttempt(async (attempt) => {
      await this.store.trust(pending.destination, pending.keyType ? { ...peer, keyType: pending.keyType } : peer)
      await this.open(connect, attempt)
    })
  }

  /** 前回承認したフィンガープリントを消して、確認からやり直す。`shown` は、利用者が見て確かめた内容。 */
  async forgetTrust(confirmed: boolean, shown: ShownTrust): Promise<void> {
    const pending = this.pendingTrust
    const connect = this.pendingConnect
    if (!pending || !connect || pending.expected === undefined) throw new SessionError(m.app.notFound)
    assertShown(pending, shown)
    if (!confirmed) throw new SessionError(m.trust.forgetRequired)
    await this.asLatestAttempt(async (attempt) => {
      await this.store.forget(pending.destination)
      await this.open(connect, attempt)
    })
  }

  cancelTrust(): void {
    // 承認の後の接続が進んでいても、その結果は使わない。
    this.attempt++
    this.pendingTrust = undefined
    this.pendingConnect = undefined
    this.step = 'connect'
  }

  async disconnect(): Promise<void> {
    this.assertIdle()
    // 進行中の接続の試行があっても、その結果は使わない。
    this.attempt++
    await this.reset()
  }

  /** 接続と、接続先に結び付いた状態を捨てる。 */
  private async reset(): Promise<void> {
    const connection = this.connection
    this.connection = undefined
    this.pendingTrust = undefined
    this.pendingConnect = undefined
    this.browse = undefined
    this.location = undefined
    this.prepared = undefined
    this.resumeRun = undefined
    this.restoreTarget = undefined
    this.staticDir = undefined
    this.staticDirNeeded = undefined
    this.job = undefined
    this.connectDraft = connection?.profile
    this.step = 'connect'
    await connection?.fs.close().catch(() => undefined)
  }

  /** 終了するときの後始末。実行中の処理は中断する。 */
  async dispose(): Promise<void> {
    // 進行中の接続の試行があれば、完了しても使わずに閉じさせる。
    this.attempt++
    this.abortController?.abort()
    // 中断したことが実行記録に残るまで待つ（待ちすぎない）。
    let timer: NodeJS.Timeout | undefined
    await Promise.race([this.running, new Promise((resolve) => (timer = setTimeout(resolve, 5000)))])
    clearTimeout(timer)
    clearTimeout(this.notifyTimer)
    await this.connection?.fs.close().catch(() => undefined)
    this.connection = undefined
    if (this.workDir) await this.store.removeWorkDir(this.workDir).catch(() => undefined)
    this.workDir = undefined
  }

  private async configOf(input: ConnectInput, destination: Destination, concurrency: number): Promise<ConnectionConfig> {
    const { host, port, username } = destination
    if (input.protocol === 'ftps') {
      if (!input.password) throw new SessionError(m.connect.passwordRequired)
      return {
        protocol: 'ftps',
        host,
        port,
        username,
        password: input.password,
        implicit: input.implicit ?? false,
        connections: concurrency,
        onConnectionLimit: (limit) => {
          if (this.job) {
            this.job.connectionLimit = limit
            this.notify()
          }
        },
      }
    }

    if (input.authType === 'agent') return { protocol: 'sftp', host, port, username, auth: { type: 'agent' } }
    if (input.authType === 'key') {
      const keyPath = input.keyPath?.trim()
      if (!keyPath) throw new SessionError(m.connect.keyPathRequired)
      let privateKey: Buffer
      try {
        privateKey = await readFile(expandHome(keyPath))
      } catch (error) {
        throw new SessionError(m.connect.keyUnreadable(keyPath, (error as NodeJS.ErrnoException).code ?? String(error)))
      }
      const auth = { type: 'key' as const, privateKey }
      return { protocol: 'sftp', host, port, username, auth: input.passphrase ? { ...auth, passphrase: input.passphrase } : auth }
    }
    if (!input.password) throw new SessionError(m.connect.passwordRequired)
    return { protocol: 'sftp', host, port, username, auth: { type: 'password', password: input.password } }
  }

  /**
   * 接続の操作を 1 つ、最新の試行として進める。
   * 待つあいだに次の操作を受けていたら、失敗しても伝えない（画面に出すのは、新しい操作の結果）。
   */
  private async asLatestAttempt(work: (attempt: number) => Promise<void>): Promise<void> {
    const attempt = ++this.attempt
    try {
      await work(attempt)
    } catch (error) {
      if (attempt === this.attempt) throw error
    }
  }

  /**
   * 接続した後の調べのあいだに、次の操作を受けたかどうか。受けていたら、この試行は画面の状態に手を付けない。
   * この試行の接続が残っていれば（承認待ちの取り消しでは残る）、使わないので閉じる。
   */
  private async superseded(attempt: number, connection: Connection): Promise<boolean> {
    if (attempt === this.attempt) return false
    if (this.connection === connection) {
      this.connection = undefined
      await connection.fs.close().catch(() => undefined)
    }
    return true
  }

  /**
   * `connection` の接続先に対する操作を進める。操作の側は、待った後で接続が替わっていたら
   * （`this.connection !== connection`）、結果を状態に反映せずに終える。別の接続先で調べた内容を、
   * いまの接続のものにしないため。そのときは、失敗しても伝えない（画面に出すのは、いまの接続の状態）。
   */
  private async onConnection(connection: Connection, work: () => Promise<void>): Promise<void> {
    try {
      await work()
    } catch (error) {
      if (this.connection === connection) throw error
    }
  }

  /**
   * 保存してあるフィンガープリントを使って接続する。相手を確かめられなければ、承認待ちにする。
   * `attempt` が最新でなくなっていたら、結果を状態に反映せずに終える。
   */
  private async open(connect: PendingConnect, attempt: number): Promise<void> {
    const { profile } = connect
    const destination: Destination = {
      protocol: profile.protocol,
      host: profile.host,
      port: profile.port,
      username: profile.username,
    }
    const trusted = (await this.store.trustedPeer(destination))?.fingerprint
    if (attempt !== this.attempt) return
    const config: ConnectionConfig =
      connect.config.protocol === 'sftp'
        ? { ...connect.config, ...(trusted ? { trustedHostKey: trusted } : {}) }
        : { ...connect.config, ...(trusted ? { trustedCertificate: trusted } : {}) }
    if (!trusted) {
      delete (config as { trustedHostKey?: string }).trustedHostKey
      delete (config as { trustedCertificate?: string }).trustedCertificate
    }

    let fs: RemoteFs
    try {
      fs = await this.connectWith(config)
    } catch (error) {
      // 古い試行に示されたフィンガープリントで、承認待ちのフィンガープリントや画面を書き換えない。
      if (attempt !== this.attempt) return
      const untrusted = isConnectError(error, 'HOST_KEY_UNKNOWN') || isConnectError(error, 'CERTIFICATE_UNTRUSTED')
      const changed = isConnectError(error, 'HOST_KEY_CHANGED') || isConnectError(error, 'CERTIFICATE_CHANGED')
      if (isConnectError(error) && error.fingerprint && (untrusted || changed)) {
        this.pendingConnect = connect
        this.pendingTrust = {
          kind: profile.protocol === 'sftp' ? 'hostKey' : 'certificate',
          destination,
          fingerprint: error.fingerprint,
          keyType: error.keyType,
          reason: error.reason,
          expected: changed ? (error.expected ?? trusted) : undefined,
        }
        this.step = 'trust'
        return
      }
      this.pendingTrust = undefined
      this.pendingConnect = undefined
      this.step = 'connect'
      throw new SessionError(isConnectError(error) ? error.message : m.app.unexpected(messageOf(error)))
    }

    if (attempt !== this.attempt) {
      // 遅れて完了した古い試行の接続は、現在の接続と差し替えずに閉じる。
      await fs.close().catch(() => undefined)
      return
    }

    this.pendingTrust = undefined
    this.pendingConnect = undefined
    this.connectDraft = undefined
    const connection: Connection = { fs, config, destination, profile, concurrency: connect.concurrency }
    this.connection = connection
    await this.store.saveProfile(profile)
    if (await this.superseded(attempt, connection)) return

    // 前回の場所に MT があれば、そのまま進む。無ければ、場所を選んでもらう。
    const known = profile.mtDir ? await this.inspect(profile.mtDir).catch(() => undefined) : undefined
    if (await this.superseded(attempt, connection)) return
    if (known) {
      this.location = known
      this.staticDir = profile.staticDir
      this.step = 'package'
      return
    }
    const home = (await fs.homeDirectory?.().catch(() => undefined)) ?? '/'
    if (await this.superseded(attempt, connection)) return
    this.step = 'location'
    this.browse = { path: normalizeRemotePath(home), directories: [], looksLikeMt: false }
    await this.browseOn(connection, profile.mtDir ?? home).catch(() =>
      this.browseOn(connection, home).catch(() => undefined),
    )
    if (await this.superseded(attempt, connection)) return
    this.error = undefined
  }

  // ---- MT の場所 ----

  /** 接続先のディレクトリを開いて、中のディレクトリを一覧する。 */
  async browseTo(path: string): Promise<void> {
    await this.browseOn(this.connected(), path)
  }

  /** `connection` の接続先を一覧する。待つあいだに接続が替わっていたら、結果は捨てる。 */
  private async browseOn(connection: Connection, path: string): Promise<void> {
    const target = normalizeRemotePath(path)
    try {
      const entries = await connection.fs.list(target)
      if (this.connection !== connection) return
      const names = new Set(entries.map((entry) => entry.name))
      this.browse = {
        path: target,
        directories: entries
          .filter((entry) => entry.type === 'directory' && entry.name !== '.' && entry.name !== '..')
          .map((entry) => entry.name)
          .sort((a, b) => a.localeCompare(b)),
        looksLikeMt: names.has('mt.cgi') && names.has('lib'),
      }
    } catch (error) {
      if (this.connection !== connection) return
      throw new SessionError(m.location.cannotList(target, messageOf(error)))
    }
  }

  async chooseLocation(path: string): Promise<void> {
    const connection = this.connected()
    this.assertIdle()
    await this.onConnection(connection, () => this.locate(connection, path))
  }

  private async locate(connection: Connection, path: string): Promise<void> {
    const mtDir = normalizeRemotePath(path)
    const location = await this.inspect(mtDir)
    if (this.connection !== connection) return
    if (!location) throw new SessionError(m.location.notMt(mtDir))

    if (this.location?.mtDir !== mtDir) {
      // 場所が変われば、mt-static の場所も決め直す。
      this.staticDir = undefined
      delete connection.profile.staticDir
    }
    this.location = location
    this.prepared = undefined
    this.resumeRun = undefined
    this.staticDirNeeded = undefined
    connection.profile.mtDir = mtDir
    await this.store.saveProfile(connection.profile)
    if (this.connection !== connection) return
    this.step = 'package'
  }

  async changeLocation(): Promise<void> {
    this.connected()
    this.assertIdle()
    this.step = 'location'
    const start = this.location?.mtDir ?? this.browse?.path ?? '/'
    await this.browseTo(start).catch(() => undefined)
  }

  /** そのディレクトリに MT があるかを調べる。無ければ undefined。 */
  private async inspect(mtDir: string): Promise<Location | undefined> {
    const { fs } = this.connected()
    const mtPm = await readIfExists(fs, joinRemotePath(mtDir, 'lib/MT.pm'))
    const checksums = await fs.stat(joinRemotePath(mtDir, CHECKSUMS_FILE))
    const hasChecksums = checksums?.type === 'file'
    if (!mtPm && !hasChecksums) return undefined
    return { mtDir, version: mtPm ? parseMtVersion(mtPm) : undefined, hasChecksums }
  }

  // ---- パッケージ ----

  /**
   * 選ばれたパッケージを読み込み、接続先を調べて、更新の内容を決める。
   * パッケージを省いたときは、前に読み込んだものを使う。
   */
  async selectPackages(input: {
    newPackage?: PackageInput | undefined
    oldPackage?: PackageInput | undefined
    staticDir?: string | undefined
  }): Promise<void> {
    const connection = this.connected()
    this.assertIdle()
    await this.onConnection(connection, () => this.prepare(connection, input))
  }

  private async prepare(
    connection: Connection,
    input: {
      newPackage?: PackageInput | undefined
      oldPackage?: PackageInput | undefined
      staticDir?: string | undefined
    },
  ): Promise<void> {
    const location = this.location
    if (!location) throw new SessionError(m.app.notFound)
    this.prepared = undefined
    this.resumeRun = undefined

    try {
      if (input.newPackage) {
        this.newPackage = await this.load(input.newPackage, this.newPackage, true)
      }
      if (input.oldPackage) {
        this.oldPackage = await this.load(input.oldPackage, this.oldPackage, false)
      }
    } catch (error) {
      if (error instanceof PackageError) throw new SessionError(error.message)
      throw error
    }
    // 読み込んだパッケージは接続先によらないので残す。ここから先は、接続先ごとの内容。
    if (this.connection !== connection) return
    if (!this.newPackage) throw new SessionError(m.packages.newRequired)

    const staticDir = input.staticDir?.trim() || undefined
    this.staticDir = staticDir
    let prepared: PreparedUpdate
    try {
      prepared = await prepareUpdate({
        fs: connection.fs,
        mtDir: location.mtDir,
        newPackage: this.newPackage.loaded,
        ...(this.oldPackage ? { oldPackage: this.oldPackage.loaded } : {}),
        ...(staticDir ? { staticDir } : {}),
      })
    } catch (error) {
      if (this.connection !== connection) return
      if (error instanceof PrepareError) {
        if (error.code === 'STATIC_DIR_NOT_FOUND') {
          this.staticDirNeeded = { staticFilePath: error.details.staticFilePath }
          // 自動で見つからなかったときは、入力欄の案内だけを出す。
          if (!staticDir) return
        }
        if (error.code === 'OLD_PACKAGE_REQUIRED') {
          this.location = { ...location, hasChecksums: false }
          throw new SessionError(m.packages.oldRequired)
        }
        throw new SessionError(error.message)
      }
      throw new SessionError(m.app.unexpected(messageOf(error)))
    }

    // 別の接続先を調べて作った内容を、いまの接続の確認画面に出さない。
    if (this.connection !== connection) return
    this.prepared = prepared
    this.staticDirNeeded = undefined
    if (staticDir) connection.profile.staticDir = staticDir
    else delete connection.profile.staticDir
    await this.store.saveProfile(connection.profile)
    if (this.connection !== connection) return
    const resumeRun = await this.findResumableRun(prepared, this.newPackage.loaded)
    if (this.connection !== connection) return
    this.resumeRun = resumeRun
    this.step = 'confirm'
  }

  backToPackages(): void {
    this.connected()
    this.assertIdle()
    this.prepared = undefined
    this.resumeRun = undefined
    this.restoreTarget = undefined
    this.job = undefined
    this.step = 'package'
  }

  /** 更新するものが無い（接続先が既に同じ内容）かどうか。 */
  get nothingToDo(): boolean {
    const prepared = this.prepared
    if (!prepared) return false
    const { replace, add, remove } = prepared.plan
    return prepared.oldManifestSource === 'server' && replace.length + add.length + remove.length === 0
  }

  /** この接続先・この場所で行った更新の記録。新しい順。 */
  async runs(): Promise<StoredRun[]> {
    const connection = this.connection
    const location = this.location
    if (!connection || !location) return []
    return (await this.store.listRuns()).filter(
      (run) => sameDestination(run.destination, connection.destination) && run.record.layout.mtDir === location.mtDir,
    )
  }

  private async load(
    input: PackageInput,
    previous: SelectedPackage | undefined,
    requireChecksums: boolean,
  ): Promise<SelectedPackage> {
    this.workDir ??= await this.store.createWorkDir()
    const dir = join(this.workDir, `package-${++this.packageSerial}`)
    try {
      const loaded = await loadPackage(input.path, dir, { requireChecksums })
      if (previous) await rm(previous.dir, { recursive: true, force: true }).catch(() => undefined)
      return { fileName: input.fileName, loaded, dir }
    } catch (error) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
      throw error
    } finally {
      // 展開が済んだら、アップロードされたファイルは要らない。
      await rm(input.path, { force: true }).catch(() => undefined)
    }
  }

  /** アップロードされたファイルを置く場所。 */
  async uploadPath(): Promise<string> {
    this.workDir ??= await this.store.createWorkDir()
    return join(this.workDir, `upload-${++this.packageSerial}`)
  }

  /** 途中で止まった同じ更新があれば、その実行記録を引き継ぐ。 */
  private async findResumableRun(prepared: PreparedUpdate, newPackage: LoadedPackage): Promise<StoredRun | undefined> {
    const newChecksumsMd5 = await md5OfFile(join(newPackage.root, CHECKSUMS_FILE))
    return (await this.runs()).find(
      ({ record }) =>
        record.status !== 'completed' &&
        !record.skipVerify &&
        record.newChecksumsMd5 === newChecksumsMd5 &&
        record.layout.staticDir === prepared.layout.staticDir,
    )
  }

  // ---- 更新 ----

  /** 更新を始める。終わるのを待たずに戻る（進み具合は `subscribe` で受け取る）。 */
  async startUpdate(acknowledged: ReadonlySet<string>): Promise<void> {
    const connection = this.connected()
    this.assertIdle()
    const prepared = this.prepared
    const newPackage = this.newPackage
    if (!prepared || !newPackage || this.nothingToDo) throw new SessionError(m.app.notFound)
    if (!prepared.warnings.every((warning) => acknowledged.has(warningIdOf(warning)))) {
      throw new SessionError(m.confirm.acknowledgeRequired)
    }

    const run = this.resumeRun ?? (await this.store.createRun(connection.destination))
    this.launch('update', run, prepared.remoteVersion ?? null, prepared.newVersion ?? null, (signal, onEvent) =>
      this.applyPrepared(prepared, newPackage.loaded, run.dir, signal, onEvent),
    )
  }

  /** 途中で止まった更新・復元を、続きから実行する。 */
  async retry(): Promise<void> {
    const connection = this.connected()
    this.assertIdle()
    const job = this.job
    if (!job || job.status === 'completed') throw new SessionError(m.app.notFound)
    const run = { id: job.runId, dir: job.runDir }

    if (job.kind === 'restore') {
      this.launch('restore', run, job.fromVersion, job.toVersion, (signal, onEvent) =>
        this.restoreFrom(run.dir, signal, onEvent),
      )
      return
    }
    const newPackage = this.newPackage
    const location = this.location
    if (!newPackage || !location) throw new SessionError(m.app.notFound)
    this.launch('update', run, job.fromVersion, job.toVersion, async (signal, onEvent) => {
      // 接続先が更新の途中の状態になっているので、調べ直してから続ける。
      const prepared = await prepareUpdate({
        fs: connection.fs,
        mtDir: location.mtDir,
        newPackage: newPackage.loaded,
        ...(this.oldPackage ? { oldPackage: this.oldPackage.loaded } : {}),
        ...(this.staticDir ? { staticDir: this.staticDir } : {}),
      })
      this.prepared = prepared
      return this.applyPrepared(prepared, newPackage.loaded, run.dir, signal, onEvent)
    })
  }

  abort(): void {
    if (!this.job || this.job.status !== 'running' || !this.abortController) throw new SessionError(m.job.notRunning)
    this.job.aborting = true
    this.abortController.abort()
    this.notify()
  }

  private async applyPrepared(
    prepared: PreparedUpdate,
    newPackage: LoadedPackage,
    runDir: string,
    signal: AbortSignal,
    onEvent: (event: ProgressEvent<string>) => void,
  ): Promise<void> {
    const connection = this.connected()
    const result = await applyUpdate({
      fs: connection.fs,
      prepared,
      newPackage,
      runDir,
      concurrency: connection.concurrency,
      signal,
      onEvent,
      ...(this.retryDelayMs === undefined ? {} : { retryDelayMs: this.retryDelayMs }),
    })
    if (this.job) this.job.update = result
    this.prepared = undefined
    this.resumeRun = undefined
  }

  // ---- 復元 ----

  async requestRestore(runId: string): Promise<void> {
    const connection = this.connected()
    this.assertIdle()
    const run = await this.store.findRun(runId)
    // 選んだ接続先の実行記録を、替わった後の接続の復元対象にしない。
    if (this.connection !== connection) return
    if (!run) throw new SessionError(m.restore.notFound)
    if (!sameDestination(run.destination, connection.destination) || run.record.layout.mtDir !== this.location?.mtDir) {
      throw new SessionError(m.restore.otherDestination)
    }
    const blocker = restoreBlockerOf(run.record)
    if (blocker) throw new SessionError(m.restore.blocked[blocker])
    this.restoreTarget = run
    this.step = 'restore'
  }

  async startRestore(): Promise<void> {
    this.connected()
    this.assertIdle()
    const run = this.restoreTarget
    if (!run) throw new SessionError(m.app.notFound)
    this.restoreTarget = undefined
    this.launch('restore', run, run.record.fromVersion, run.record.toVersion, (signal, onEvent) =>
      this.restoreFrom(run.dir, signal, onEvent),
    )
  }

  private async restoreFrom(
    runDir: string,
    signal: AbortSignal,
    onEvent: (event: ProgressEvent<string>) => void,
  ): Promise<void> {
    const connection = this.connected()
    const result = await restoreUpdate({
      fs: connection.fs,
      runDir,
      concurrency: connection.concurrency,
      signal,
      onEvent,
      ...(this.retryDelayMs === undefined ? {} : { retryDelayMs: this.retryDelayMs }),
    })
    if (this.job) this.job.restore = result
  }

  // ---- 実行中の処理 ----

  /** 状態が変わるたびに呼ばれる。戻り値で解除する。 */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  snapshot(): JobSnapshot | undefined {
    const job = this.job
    if (!job) return undefined
    return {
      kind: job.kind,
      status: job.status,
      aborting: job.aborting,
      phases: job.phases.map((phase) => ({ ...phase })),
      warningCount: job.warningCount,
      warnings: job.warnings,
      connectionLimit: job.connectionLimit,
    }
  }

  /** 実行中の処理が終わるのを待つ（テスト用）。 */
  async settled(): Promise<void> {
    await this.running
  }

  private running: Promise<void> | undefined

  private launch(
    kind: JobKind,
    run: { id: string; dir: string },
    fromVersion: string | null,
    toVersion: string | null,
    work: (signal: AbortSignal, onEvent: (event: ProgressEvent<string>) => void) => Promise<void>,
  ): void {
    const job: Job = {
      kind,
      status: 'running',
      aborting: false,
      phases: PHASES[kind].map((phase) => ({ phase, done: 0, total: 0, state: 'pending' })),
      warningCount: 0,
      warnings: [],
      connectionLimit: undefined,
      runId: run.id,
      runDir: run.dir,
      fromVersion,
      toVersion,
    }
    this.job = job
    this.step = 'job'
    const controller = new AbortController()
    this.abortController = controller

    const onEvent = (event: ProgressEvent<string>): void => {
      if (event.type === 'log') {
        if (event.entry.level !== 'warn') return
        job.warningCount++
        job.warnings = [
          { kind: event.entry.kind, path: event.entry.path, detail: event.entry.detail },
          ...job.warnings,
        ].slice(0, MAX_SHOWN_WARNINGS)
      } else {
        for (const phase of job.phases) {
          if (phase.phase === event.phase) {
            phase.total = event.total
            phase.done = event.type === 'progress' ? event.done : 0
            phase.state = event.type === 'progress' && event.done >= event.total ? 'done' : 'active'
            if (event.type === 'phase' && event.total === 0) phase.state = 'done'
            break
          }
          // 前の段階は終わっている。
          phase.state = 'done'
        }
      }
      this.notify()
    }

    this.running = work(controller.signal, onEvent)
      .then(() => {
        job.status = 'completed'
        for (const phase of job.phases) phase.state = 'done'
      })
      .catch((error: unknown) => {
        const aborted = (error instanceof UpdateError || error instanceof RestoreError) && error.code === 'ABORTED'
        job.status = aborted ? 'aborted' : 'failed'
        job.error = {
          message: messageOf(error),
          path: error instanceof UpdateError || error instanceof RestoreError ? error.path : undefined,
        }
      })
      .then(async () => {
        job.aborting = false
        this.abortController = undefined
        // 設置済みのバージョンが変わっているので、調べ直す（できなくても続ける）。
        const mtDir = this.location?.mtDir
        const connection = this.connection
        if (mtDir && connection) {
          const location = await this.inspect(mtDir).catch(() => undefined)
          // 調べているあいだに接続先や場所が替わっていたら、その結果は使わない。
          if (location && this.connection === connection && this.location?.mtDir === mtDir) this.location = location
        }
        this.notify(true)
      })
  }

  private notify(immediately = false): void {
    if (immediately) {
      clearTimeout(this.notifyTimer)
      this.notifyTimer = undefined
      for (const listener of this.listeners) listener()
      return
    }
    // ファイル 1 つごとに送ると多すぎるので、間隔を空ける。
    this.notifyTimer ??= setTimeout(() => {
      this.notifyTimer = undefined
      for (const listener of this.listeners) listener()
    }, NOTIFY_INTERVAL_MS)
  }

  private connected(): Connection {
    if (!this.connection) throw new SessionError(m.app.notFound)
    return this.connection
  }

  private assertIdle(): void {
    if (this.job?.status === 'running') throw new SessionError(m.job.alreadyRunning)
  }
}

/** 利用者が見た承認待ちが、いまの承認待ちと同じことを確かめる。 */
function assertShown(pending: PendingTrust, shown: ShownTrust): void {
  const current = shownTrustOf(pending)
  if (shown.destination !== current.destination || shown.fingerprint !== current.fingerprint) {
    throw new SessionError(m.trust.changedSinceShown)
  }
}

async function readIfExists(fs: RemoteFs, path: string): Promise<Buffer | undefined> {
  try {
    return await fs.readFile(path)
  } catch (error) {
    if (isRemoteFsError(error, 'ENOENT')) return undefined
    throw error
  }
}

function expandHome(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

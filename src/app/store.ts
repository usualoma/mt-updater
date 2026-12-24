import { randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { readRunRecord, type RunRecord } from '../core/run-record.js'
import type { Protocol } from '../remote/config.js'

/**
 * 手元に保存するもの（既定では `~/.mt-updater/`）。
 *
 * - `config.json`   接続先の設定と、承認したホスト鍵・証明書のフィンガープリント
 * - `runs/<id>/`    更新 1 回ごとの実行記録とバックアップ
 * - `tmp/<pid>-…/`  選んだパッケージの展開先（終了時に消す）
 *
 * パスワードとパスフレーズは、どこにも保存しない。
 */

/** どのサーバーに、誰として接続したか。 */
export interface Destination {
  protocol: Protocol
  host: string
  port: number
  username: string
}

/** 保存する接続先の設定。パスワードとパスフレーズの項目は、型として持たない。 */
export interface Profile extends Destination {
  /** SFTP の認証方法 */
  authType?: 'password' | 'key' | 'agent'
  /** SFTP の秘密鍵の、手元でのパス */
  keyPath?: string
  /** 暗黙的 FTPS */
  implicit?: boolean
  /** 接続上の MT のディレクトリ */
  mtDir?: string
  /** 利用者が指定した mt-static の場所 */
  staticDir?: string
  /** 同時に処理するファイル数 */
  concurrency?: number
  lastUsedAt: string
}

/** 利用者が承認した、サーバーのホスト鍵または証明書。 */
export interface TrustedPeer {
  fingerprint: string
  /** ホスト鍵の種類（SFTP のみ） */
  keyType?: string
  approvedAt: string
}

export interface AppConfig {
  formatVersion: 1
  profiles: Profile[]
  /** `sftp://host:22` のような鍵 → 承認したフィンガープリント */
  trusted: Record<string, TrustedPeer>
}

/** 実行記録の 1 件。 */
export interface StoredRun {
  id: string
  dir: string
  record: RunRecord
  destination: Destination
}

export class StoreError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'StoreError'
  }
}

const CONFIG_FILE = 'config.json'
const RUNS_DIR = 'runs'
const TMP_DIR = 'tmp'
const DESTINATION_FILE = 'destination.json'
/** 保存する接続先の数の上限。古いものから捨てる。 */
const MAX_PROFILES = 20

export function profileIdOf(destination: Destination): string {
  return `${destination.protocol}://${destination.username}@${destination.host}:${destination.port}`
}

/** サーバーを見分ける鍵。フィンガープリントはサーバーのものなので、ユーザー名を含めない。 */
export function peerKeyOf(destination: Pick<Destination, 'protocol' | 'host' | 'port'>): string {
  return `${destination.protocol}://${destination.host.toLowerCase()}:${destination.port}`
}

export function sameDestination(a: Destination, b: Destination): boolean {
  return profileIdOf(a) === profileIdOf(b)
}

export function defaultStoreDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.MT_UPDATER_HOME || join(homedir(), '.mt-updater')
}

export class Store {
  private writing: Promise<unknown> = Promise.resolve()

  readonly baseDir: string

  constructor(baseDir: string) {
    // 画面にバックアップの場所として出すので、絶対パスにしておく。
    this.baseDir = resolve(baseDir)
  }

  get runsDir(): string {
    return join(this.baseDir, RUNS_DIR)
  }

  async loadConfig(): Promise<AppConfig> {
    const path = join(this.baseDir, CONFIG_FILE)
    let content: string
    try {
      content = await readFile(path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyConfig()
      throw error
    }
    try {
      const parsed = JSON.parse(content) as Partial<AppConfig>
      return {
        formatVersion: 1,
        profiles: Array.isArray(parsed.profiles) ? parsed.profiles : [],
        trusted: parsed.trusted && typeof parsed.trusted === 'object' ? parsed.trusted : {},
      }
    } catch (error) {
      throw new StoreError(`設定ファイルを読めません: ${path}`, { cause: error })
    }
  }

  /** 接続先の設定を保存する。同じ接続先があれば置き換え、最近使った順に並べる。 */
  async saveProfile(profile: Profile): Promise<void> {
    await this.update((config) => {
      const id = profileIdOf(profile)
      config.profiles = [profile, ...config.profiles.filter((other) => profileIdOf(other) !== id)].slice(
        0,
        MAX_PROFILES,
      )
    })
  }

  async findProfile(destination: Destination): Promise<Profile | undefined> {
    const id = profileIdOf(destination)
    return (await this.loadConfig()).profiles.find((profile) => profileIdOf(profile) === id)
  }

  async trustedPeer(destination: Pick<Destination, 'protocol' | 'host' | 'port'>): Promise<TrustedPeer | undefined> {
    return (await this.loadConfig()).trusted[peerKeyOf(destination)]
  }

  async trust(destination: Pick<Destination, 'protocol' | 'host' | 'port'>, peer: TrustedPeer): Promise<void> {
    await this.update((config) => {
      config.trusted[peerKeyOf(destination)] = peer
    })
  }

  async forget(destination: Pick<Destination, 'protocol' | 'host' | 'port'>): Promise<void> {
    await this.update((config) => {
      delete config.trusted[peerKeyOf(destination)]
    })
  }

  /** 新しい実行記録のディレクトリを決め、どの接続先のものかを書いておく。 */
  async createRun(destination: Destination, now = new Date()): Promise<{ id: string; dir: string }> {
    const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
    const id = `${stamp}-${randomBytes(3).toString('hex')}`
    const dir = join(this.runsDir, id)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeFile(join(dir, DESTINATION_FILE), `${JSON.stringify(destination, null, 2)}\n`, { mode: 0o600 })
    return { id, dir }
  }

  /** 実行記録を、新しい順に返す。読めないものは飛ばす。 */
  async listRuns(): Promise<StoredRun[]> {
    let names: string[]
    try {
      names = await readdir(this.runsDir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const runs: StoredRun[] = []
    for (const id of names.sort().reverse()) {
      const run = await this.findRun(id)
      if (run) runs.push(run)
    }
    return runs
  }

  async findRun(id: string): Promise<StoredRun | undefined> {
    // 画面から渡される値なので、ディレクトリの外を指せないようにする。
    if (!/^[0-9A-Za-z-]+$/.test(id)) return undefined
    const dir = join(this.runsDir, id)
    try {
      const record = await readRunRecord(dir)
      if (!record) return undefined
      const destination = JSON.parse(await readFile(join(dir, DESTINATION_FILE), 'utf8')) as Destination
      return { id, dir, record, destination }
    } catch {
      return undefined
    }
  }

  /** パッケージの展開先。このプロセスが終わるときに `removeWorkDir` で消す。 */
  async createWorkDir(): Promise<string> {
    const dir = join(this.baseDir, TMP_DIR, `${process.pid}-${randomBytes(4).toString('hex')}`)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    return dir
  }

  async removeWorkDir(dir: string): Promise<void> {
    await rm(dir, { recursive: true, force: true })
  }

  /** 異常終了などで残った、もう動いていないプロセスの展開先を消す。 */
  async removeStaleWorkDirs(): Promise<void> {
    const tmp = join(this.baseDir, TMP_DIR)
    const names = await readdir(tmp).catch(() => [] as string[])
    for (const name of names) {
      const pid = Number(name.split('-')[0])
      if (Number.isInteger(pid) && pid > 0 && isRunning(pid)) continue
      await rm(join(tmp, name), { recursive: true, force: true }).catch(() => undefined)
    }
  }

  /** 読み込み → 変更 → 書き込みを、1 つずつ順に行う。 */
  private update(change: (config: AppConfig) => void): Promise<void> {
    const next = this.writing.then(async () => {
      const config = await this.loadConfig()
      change(config)
      await mkdir(this.baseDir, { recursive: true, mode: 0o700 })
      const path = join(this.baseDir, CONFIG_FILE)
      // 書きかけのファイルが残らないよう、別名で書いてから改名する。
      await writeFile(`${path}.tmp`, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
      await rename(`${path}.tmp`, path)
    })
    this.writing = next.catch(() => undefined)
    return next
  }
}

function emptyConfig(): AppConfig {
  return { formatVersion: 1, profiles: [], trusted: {} }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // 権限が無くて確かめられないプロセスは、動いているものとして扱う。
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

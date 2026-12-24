import { readFile, writeFile } from 'node:fs/promises'
import { md5OfBuffer } from '../../src/core/checksums.js'
import {
  RemoteFsError,
  type RemoteEntry,
  type RemoteFs,
  type RemoteStat,
} from '../../src/core/remote-fs.js'
import { normalizeRemotePath, remoteDirname } from '../../src/core/remote-path.js'

export interface MemoryRemoteFsOptions {
  /** false にすると、既にある名前への改名を `EEXIST` で拒否する（一部の FTP サーバーの挙動）。 */
  renameOverwrites?: boolean
  /** false にすると chmod を `ENOTSUP` で拒否する（SITE CHMOD 非対応の FTP サーバー）。 */
  chmodSupported?: boolean
  /** 新しく作られるファイルのパーミッション。 */
  defaultFileMode?: number
  /** false にすると、stat と list がパーミッションを返さない（一覧に含めない FTP サーバー）。 */
  reportsModes?: boolean
}

export interface RecordedOperation {
  op: keyof RemoteFs
  path: string
  /** rename の改名先 */
  to?: string
}

interface MemoryFile {
  data: Buffer
  mode: number
}

/**
 * メモリ上の偽の接続先。更新・復元の処理を、実際のサーバー無しでテストするために使う。
 */
export class MemoryRemoteFs implements RemoteFs {
  private readonly files = new Map<string, MemoryFile>()
  private readonly dirs = new Set<string>(['/'])
  private readonly options: Required<MemoryRemoteFsOptions>

  /** 呼ばれた操作の記録。順序の確認に使う。 */
  readonly operations: RecordedOperation[] = []

  /** 接続した直後にいるディレクトリ。テストで設定すると、実装していることになる。 */
  homeDirectory?: () => Promise<string>

  /**
   * 失敗を差し込む。エラーを返すと、その操作は何もせずにそのエラーで失敗する。
   */
  failWith: ((operation: RecordedOperation) => Error | undefined) | undefined

  /**
   * 改名を行った後で失敗させる。エラーを返すと、改名は済んでいるのに、そのエラーで失敗する
   * （サーバーが実行した直後に接続が切れ、応答を受け取れなかった場合）。
   */
  failAfterRename: ((operation: RecordedOperation) => Error | undefined) | undefined

  constructor(options: MemoryRemoteFsOptions = {}) {
    this.options = {
      renameOverwrites: options.renameOverwrites ?? true,
      chmodSupported: options.chmodSupported ?? true,
      defaultFileMode: options.defaultFileMode ?? 0o644,
      reportsModes: options.reportsModes ?? true,
    }
  }

  // ---- テストから状態を用意・確認するための操作 ----

  /** ファイルを置く。親ディレクトリも作る。 */
  put(path: string, data: string | Uint8Array, mode = this.options.defaultFileMode): this {
    const normalized = normalizeRemotePath(path)
    this.ensureDirs(remoteDirname(normalized))
    this.files.set(normalized, { data: Buffer.from(data), mode })
    return this
  }

  has(path: string): boolean {
    const normalized = normalizeRemotePath(path)
    return this.files.has(normalized) || this.dirs.has(normalized)
  }

  content(path: string): string | undefined {
    return this.files.get(normalizeRemotePath(path))?.data.toString('utf8')
  }

  modeOf(path: string): number | undefined {
    return this.files.get(normalizeRemotePath(path))?.mode
  }

  /** 全ファイルのパス（昇順）。 */
  filePaths(): string[] {
    return [...this.files.keys()].sort()
  }

  /**
   * 全体の状態（ファイルの内容とパーミッション、ディレクトリ）。前後を比べるために使う。
   */
  snapshot(): Record<string, string> {
    const state: Record<string, string> = {}
    for (const dir of [...this.dirs].sort()) state[`${dir === '/' ? '' : dir}/`] = 'directory'
    for (const path of this.filePaths()) {
      const file = this.files.get(path) as MemoryFile
      state[path] = `${file.mode.toString(8)} ${md5OfBuffer(file.data)}`
    }
    return state
  }

  // ---- RemoteFs ----

  async stat(path: string): Promise<RemoteStat | null> {
    const normalized = this.begin('stat', path)
    const file = this.files.get(normalized)
    if (file) return { type: 'file', size: file.data.length, mode: this.reported(file.mode) }
    if (this.dirs.has(normalized)) return { type: 'directory', size: 0, mode: this.reported(0o755) }
    return null
  }

  async list(path: string): Promise<RemoteEntry[]> {
    const normalized = this.begin('list', path)
    this.requireDir(normalized)
    const entries: RemoteEntry[] = []
    for (const [filePath, file] of this.files) {
      if (remoteDirname(filePath) === normalized) {
        entries.push({
          name: basename(filePath),
          type: 'file',
          size: file.data.length,
          mode: this.reported(file.mode),
        })
      }
    }
    for (const dir of this.dirs) {
      if (dir !== '/' && remoteDirname(dir) === normalized) {
        entries.push({ name: basename(dir), type: 'directory', size: 0, mode: this.reported(0o755) })
      }
    }
    return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  }

  async readFile(path: string): Promise<Buffer> {
    const normalized = this.begin('readFile', path)
    return Buffer.from(this.requireFile(normalized).data)
  }

  async download(path: string, localPath: string): Promise<void> {
    const normalized = this.begin('download', path)
    await writeFile(localPath, this.requireFile(normalized).data)
  }

  async upload(localPath: string, path: string): Promise<void> {
    const normalized = this.begin('upload', path)
    this.requireDir(remoteDirname(normalized))
    if (this.dirs.has(normalized)) throw new RemoteFsError('EEXIST', `ディレクトリです: ${normalized}`)
    const data = await readFile(localPath)
    // 上書きのときは、多くのサーバーと同じく元のパーミッションが残る。
    const mode = this.files.get(normalized)?.mode ?? this.options.defaultFileMode
    this.files.set(normalized, { data, mode })
  }

  async rename(from: string, to: string): Promise<void> {
    const source = normalizeRemotePath(from)
    const target = normalizeRemotePath(to)
    this.begin('rename', source, target)
    const file = this.requireFile(source)
    this.requireDir(remoteDirname(target))
    if (this.dirs.has(target)) throw new RemoteFsError('EEXIST', `ディレクトリです: ${target}`)
    if (this.files.has(target) && !this.options.renameOverwrites) {
      throw new RemoteFsError('EEXIST', `既にあります: ${target}`)
    }
    this.files.delete(source)
    this.files.set(target, file)
    const error = this.failAfterRename?.({ op: 'rename', path: source, to: target })
    if (error) throw error
  }

  async remove(path: string): Promise<void> {
    const normalized = this.begin('remove', path)
    this.requireFile(normalized)
    this.files.delete(normalized)
  }

  async mkdir(path: string): Promise<void> {
    const normalized = this.begin('mkdir', path)
    if (this.files.has(normalized)) throw new RemoteFsError('EEXIST', `ファイルです: ${normalized}`)
    this.ensureDirs(normalized)
  }

  async rmdir(path: string): Promise<void> {
    const normalized = this.begin('rmdir', path)
    this.requireDir(normalized)
    const prefix = normalized === '/' ? '/' : `${normalized}/`
    const hasChildren =
      [...this.files.keys()].some((file) => file.startsWith(prefix)) ||
      [...this.dirs].some((dir) => dir !== normalized && dir.startsWith(prefix))
    if (hasChildren) throw new RemoteFsError('ENOTEMPTY', `空ではありません: ${normalized}`)
    this.dirs.delete(normalized)
  }

  async chmod(path: string, mode: number): Promise<void> {
    const normalized = this.begin('chmod', path)
    if (!this.options.chmodSupported) {
      throw new RemoteFsError('ENOTSUP', 'このサーバーはパーミッションの変更に対応していません')
    }
    this.requireFile(normalized).mode = mode & 0o777
  }

  async close(): Promise<void> {
    this.operations.push({ op: 'close', path: '' })
  }

  // ---- 内部 ----

  private begin(op: keyof RemoteFs, path: string, to?: string): string {
    const normalized = normalizeRemotePath(path)
    const operation: RecordedOperation = to === undefined ? { op, path: normalized } : { op, path: normalized, to }
    this.operations.push(operation)
    const error = this.failWith?.(operation)
    if (error) throw error
    return normalized
  }

  private reported(mode: number): number | undefined {
    return this.options.reportsModes ? mode : undefined
  }

  private requireFile(path: string): MemoryFile {
    const file = this.files.get(path)
    if (!file) throw new RemoteFsError('ENOENT', `ファイルがありません: ${path}`)
    return file
  }

  private requireDir(path: string): void {
    if (!this.dirs.has(path)) throw new RemoteFsError('ENOENT', `ディレクトリがありません: ${path}`)
  }

  private ensureDirs(path: string): void {
    let current = path
    while (!this.dirs.has(current)) {
      this.dirs.add(current)
      current = remoteDirname(current)
    }
  }
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

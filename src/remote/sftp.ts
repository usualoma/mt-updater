import { createHash } from 'node:crypto'
import { rm } from 'node:fs/promises'
import ssh2 from 'ssh2'
import type { Client, ConnectConfig, FileEntryWithStats, SFTPWrapper, Stats } from 'ssh2'
import {
  isRemoteFsError,
  RemoteFsError,
  type RemoteEntry,
  type RemoteFs,
  type RemoteFsErrorCode,
  type RemoteStat,
} from '../core/remote-fs.js'
import { joinRemotePath, normalizeRemotePath, remoteDirname } from '../core/remote-path.js'
import type { SftpConfig } from './config.js'
import { ConnectError, isNetworkErrorCode, isUnreachableError, messageOf } from './errors.js'

/** SFTP の状態コード（SSH_FX_*）。 */
const STATUS = {
  NO_SUCH_FILE: 2,
  PERMISSION_DENIED: 3,
  FAILURE: 4,
  NO_CONNECTION: 6,
  CONNECTION_LOST: 7,
  OP_UNSUPPORTED: 8,
} as const

const FILE_TYPE_MASK = 0o170000
const FILE_TYPE_REGULAR = 0o100000
const FILE_TYPE_DIRECTORY = 0o040000
const FILE_TYPE_SYMLINK = 0o120000

interface Session {
  client: Client
  sftp: SFTPWrapper
  closed: boolean
}

/** ホスト鍵のフィンガープリント。`ssh-keygen -l` が表示するものと同じ形にする。 */
export function hostKeyFingerprint(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`
}

/**
 * SFTP で接続する。ホスト鍵が承認済みのものと一致しなければ、認証に進まずに `ConnectError` を投げる。
 */
export async function connectSftp(config: SftpConfig): Promise<SftpRemoteFs> {
  const session = await openSession(config, config.trustedHostKey)
  return new SftpRemoteFs(config, session)
}

async function openSession(config: SftpConfig, trustedHostKey: string | undefined): Promise<Session> {
  const options = connectOptionsOf(config)

  return new Promise<Session>((resolve, reject) => {
    const client = new ssh2.Client()
    const session: Session = { client, sftp: undefined as unknown as SFTPWrapper, closed: false }
    let presented: { fingerprint: string; keyType: string | undefined } | undefined
    let hostKeyAccepted = false
    let settled = false

    const fail = (error: unknown): void => {
      session.closed = true
      if (settled) return
      settled = true
      client.end()
      if (presented && !hostKeyAccepted) {
        reject(
          trustedHostKey === undefined
            ? new ConnectError('HOST_KEY_UNKNOWN', 'このサーバーのホスト鍵は、まだ承認されていません', presented)
            : new ConnectError('HOST_KEY_CHANGED', 'サーバーのホスト鍵が、承認したものと違います', {
                ...presented,
                expected: trustedHostKey,
              }),
        )
      } else {
        reject(toConnectError(error))
      }
    }

    options.hostVerifier = (key: Buffer): boolean => {
      const parsed = ssh2.utils.parseKey(key)
      presented = {
        fingerprint: hostKeyFingerprint(key),
        keyType: parsed instanceof Error ? undefined : parsed.type,
      }
      hostKeyAccepted = trustedHostKey !== undefined && presented.fingerprint === trustedHostKey
      return hostKeyAccepted
    }

    client.on('error', fail)
    client.on('end', () => fail(new Error('サーバーが接続を閉じました')))
    client.on('close', () => fail(new Error('サーバーが接続を閉じました')))
    // パスワード認証を keyboard-interactive でしか受け付けないサーバーがある。
    client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
      const password = config.auth.type === 'password' ? config.auth.password : ''
      finish(prompts.map(() => password))
    })
    client.on('ready', () => {
      client.sftp((error, sftp) => {
        if (error) {
          fail(error)
          return
        }
        sftp.on('end', () => (session.closed = true))
        sftp.on('close', () => (session.closed = true))
        session.sftp = sftp
        settled = true
        resolve(session)
      })
    })

    try {
      client.connect(options)
    } catch (error) {
      fail(error)
    }
  })
}

function connectOptionsOf(config: SftpConfig): ConnectConfig {
  const options: ConnectConfig = {
    host: config.host,
    port: config.port ?? 22,
    username: config.username,
    readyTimeout: config.timeoutMs ?? 20_000,
    // 応答しなくなったサーバーを、30 秒ほどで切断として扱う。
    keepaliveInterval: 10_000,
    keepaliveCountMax: 3,
  }

  const { auth } = config
  switch (auth.type) {
    case 'password':
      options.password = auth.password
      options.tryKeyboard = true
      break
    case 'key': {
      const parsed = ssh2.utils.parseKey(auth.privateKey, auth.passphrase)
      if (parsed instanceof Error) {
        throw /no passphrase given/i.test(parsed.message)
          ? new ConnectError('KEY_PASSPHRASE_REQUIRED', '秘密鍵のパスフレーズが必要です')
          : new ConnectError('KEY_INVALID', `秘密鍵を読めません: ${parsed.message}`)
      }
      options.privateKey = auth.privateKey
      if (auth.passphrase !== undefined) options.passphrase = auth.passphrase
      break
    }
    case 'agent': {
      const socket =
        auth.socket ??
        process.env.SSH_AUTH_SOCK ??
        (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : undefined)
      if (!socket) throw new ConnectError('AGENT_UNAVAILABLE', 'ssh-agent が見つかりません')
      options.agent = socket
      break
    }
  }
  return options
}

function toConnectError(error: unknown): ConnectError {
  if (error instanceof ConnectError) return error
  const { level } = error as { level?: unknown }
  const message = messageOf(error)
  if (level === 'client-authentication') {
    return new ConnectError('AUTH_FAILED', '認証に失敗しました', { cause: error })
  }
  if (level === 'agent') {
    return new ConnectError('AGENT_UNAVAILABLE', `ssh-agent を使えません: ${message}`, { cause: error })
  }
  if (level === 'client-timeout' || level === 'client-socket' || level === 'client-dns' || isUnreachableError(error)) {
    return new ConnectError('UNREACHABLE', `サーバーに接続できません: ${message}`, { cause: error })
  }
  return new ConnectError('FAILED', `接続できませんでした: ${message}`, { cause: error })
}

/** ssh2 のコールバック形式の呼び出しを Promise にする。 */
function invoke<T = void>(
  start: (callback: (error: Error | null | undefined, value?: T) => void) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    try {
      start((error, value) => {
        if (error) reject(error)
        else resolve(value as T)
      })
    } catch (error) {
      reject(error)
    }
  })
}

function statusOf(error: unknown): number | undefined {
  const { code } = error as { code?: unknown }
  return typeof code === 'number' ? code : undefined
}

function toStat(attributes: { mode: number; size: number }): RemoteStat {
  const fileType = attributes.mode & FILE_TYPE_MASK
  return {
    type: fileType === FILE_TYPE_REGULAR ? 'file' : fileType === FILE_TYPE_DIRECTORY ? 'directory' : 'other',
    size: attributes.size,
    mode: attributes.mode & 0o777,
  }
}

/**
 * SFTP の接続先。1 本の接続の上で、複数の操作を並行して受け付ける。
 * 接続が切れたら、次の操作のときに同じホスト鍵のサーバーへつなぎ直す。
 */
export class SftpRemoteFs implements RemoteFs {
  /** 接続したサーバーのホスト鍵のフィンガープリント。つなぎ直すときも、これと同じでなければ接続しない。 */
  readonly hostKey: string

  private session: Session | undefined
  private opening: Promise<Session> | undefined
  private ended = false
  private posixRename: boolean

  constructor(
    private readonly config: SftpConfig,
    session: Session,
  ) {
    this.session = session
    this.hostKey = config.trustedHostKey as string
    this.posixRename = config.posixRename ?? true
  }

  async homeDirectory(): Promise<string> {
    return this.run('.', (sftp) => invoke<string>((done) => sftp.realpath('.', done)))
  }

  async stat(path: string): Promise<RemoteStat | null> {
    const target = normalizeRemotePath(path)
    return this.run(target, (sftp) => statOrNull(sftp, target))
  }

  async list(path: string): Promise<RemoteEntry[]> {
    const target = normalizeRemotePath(path)
    return this.run(target, async (sftp) => {
      const entries: RemoteEntry[] = []
      for (const entry of await readDirectory(sftp, target)) {
        let stat = toStat(entry.attrs)
        if ((entry.attrs.mode & FILE_TYPE_MASK) === FILE_TYPE_SYMLINK) {
          // リンクは、指している先の種類で扱う。先が無ければ「その他」。
          stat = (await statOrNull(sftp, joinRemotePath(target, entry.filename))) ?? { ...stat, mode: undefined }
        }
        entries.push({ name: entry.filename, ...stat })
      }
      return entries
    })
  }

  async readFile(path: string): Promise<Buffer> {
    const target = normalizeRemotePath(path)
    return this.run(target, (sftp) => invoke<Buffer>((done) => sftp.readFile(target, done)))
  }

  async download(path: string, localPath: string): Promise<void> {
    const target = normalizeRemotePath(path)
    await this.run(target, async (sftp) => {
      try {
        await invoke((done) => sftp.fastGet(target, localPath, done))
      } catch (error) {
        // 途中までのファイルを、完全なものと取り違えないように消す。
        await rm(localPath, { force: true }).catch(() => undefined)
        throw error
      }
    })
  }

  async upload(localPath: string, path: string): Promise<void> {
    const target = normalizeRemotePath(path)
    await this.run(target, async (sftp) => {
      try {
        await invoke((done) => sftp.fastPut(localPath, target, done))
      } catch (error) {
        if (statusOf(error) === STATUS.FAILURE && (await statOrNull(sftp, target))?.type === 'directory') {
          throw new RemoteFsError('EEXIST', `ディレクトリです: ${target}`, { cause: error })
        }
        throw error
      }
    })
  }

  async rename(from: string, to: string): Promise<void> {
    const source = normalizeRemotePath(from)
    const target = normalizeRemotePath(to)
    await this.run(source, async (sftp) => {
      if (this.posixRename) {
        try {
          // OpenSSH の拡張。改名先が既にあっても、切れ目なく置き換える。
          await invoke((done) => sftp.ext_openssh_rename(source, target, done))
          return
        } catch (error) {
          const unsupported =
            statusOf(error) === STATUS.OP_UNSUPPORTED || /does not support this extended request/i.test(messageOf(error))
          if (!unsupported) throw error
          this.posixRename = false
        }
      }
      try {
        await invoke((done) => sftp.rename(source, target, done))
      } catch (error) {
        // 標準の改名は、改名先が既にあると失敗する。理由はコードからは分からないので確かめる。
        if (statusOf(error) === STATUS.FAILURE && (await statOrNull(sftp, target))) {
          throw new RemoteFsError('EEXIST', `既にあります: ${target}`, { cause: error })
        }
        throw error
      }
    })
  }

  async remove(path: string): Promise<void> {
    const target = normalizeRemotePath(path)
    await this.run(target, (sftp) => invoke((done) => sftp.unlink(target, done)))
  }

  async mkdir(path: string): Promise<void> {
    const target = normalizeRemotePath(path)
    await this.run(target, (sftp) => makeDirectories(sftp, target))
  }

  async rmdir(path: string): Promise<void> {
    const target = normalizeRemotePath(path)
    await this.run(target, async (sftp) => {
      try {
        await invoke((done) => sftp.rmdir(target, done))
      } catch (error) {
        if (statusOf(error) === STATUS.FAILURE) {
          const entries = await readDirectory(sftp, target).catch(() => [])
          if (entries.length > 0) throw new RemoteFsError('ENOTEMPTY', `空ではありません: ${target}`, { cause: error })
        }
        throw error
      }
    })
  }

  async chmod(path: string, mode: number): Promise<void> {
    const target = normalizeRemotePath(path)
    await this.run(target, (sftp) => invoke((done) => sftp.chmod(target, mode & 0o777, done)))
  }

  async close(): Promise<void> {
    this.ended = true
    const session = this.session ?? (await this.opening?.catch(() => undefined))
    this.session = undefined
    if (!session || session.closed) return
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        session.client.destroy()
        resolve()
      }, 2000)
      session.client.once('close', () => {
        clearTimeout(timer)
        resolve()
      })
      session.client.end()
    })
  }

  private async run<T>(path: string, action: (sftp: SFTPWrapper) => Promise<T>): Promise<T> {
    const session = await this.acquire()
    try {
      return await action(session.sftp)
    } catch (error) {
      throw toRemoteFsError(error, session, path)
    }
  }

  private async acquire(): Promise<Session> {
    if (this.ended) throw new RemoteFsError('ECONNECTION', '接続を閉じた後です')
    if (this.session && !this.session.closed) return this.session
    this.opening ??= openSession(this.config, this.hostKey)
      .then((session) => {
        if (this.ended) session.client.end()
        else this.session = session
        return session
      })
      .finally(() => {
        this.opening = undefined
      })
    try {
      return await this.opening
    } catch (error) {
      throw new RemoteFsError('ECONNECTION', `つなぎ直せませんでした: ${messageOf(error)}`, { cause: error })
    }
  }
}

async function statOrNull(sftp: SFTPWrapper, path: string): Promise<RemoteStat | null> {
  try {
    return toStat(await invoke<Stats>((done) => sftp.stat(path, done)))
  } catch (error) {
    if (statusOf(error) === STATUS.NO_SUCH_FILE) return null
    throw error
  }
}

async function readDirectory(sftp: SFTPWrapper, path: string): Promise<FileEntryWithStats[]> {
  const entries = await invoke<FileEntryWithStats[]>((done) => sftp.readdir(path, done))
  return entries.filter((entry) => entry.filename !== '.' && entry.filename !== '..')
}

/** ディレクトリを作る。親が無ければ親から作る。既にあれば何もしない。 */
async function makeDirectories(sftp: SFTPWrapper, path: string): Promise<void> {
  if (path === '/') return
  try {
    await invoke((done) => sftp.mkdir(path, done))
    return
  } catch (error) {
    if (statusOf(error) !== STATUS.NO_SUCH_FILE) {
      // 既にある場合も、権限が無い場合も、同じ「失敗」で返るサーバーがある。
      const existing = await statOrNull(sftp, path)
      if (existing?.type === 'directory') return
      if (existing) throw new RemoteFsError('EEXIST', `ファイルです: ${path}`, { cause: error })
      throw error
    }
  }

  await makeDirectories(sftp, remoteDirname(path))
  try {
    await invoke((done) => sftp.mkdir(path, done))
  } catch (error) {
    // 並行する別の操作が、先に作っていることがある。
    if ((await statOrNull(sftp, path))?.type === 'directory') return
    throw error
  }
}

function toRemoteFsError(error: unknown, session: Session, path: string): RemoteFsError {
  if (isRemoteFsError(error)) return error
  const message = `${path}: ${messageOf(error)}`
  const make = (code: RemoteFsErrorCode): RemoteFsError => new RemoteFsError(code, message, { cause: error })

  const status = statusOf(error)
  if (status === STATUS.NO_SUCH_FILE) return make('ENOENT')
  if (status === STATUS.PERMISSION_DENIED) return make('EACCES')
  if (status === STATUS.OP_UNSUPPORTED) return make('ENOTSUP')
  if (status === STATUS.NO_CONNECTION || status === STATUS.CONNECTION_LOST) return make('ECONNECTION')

  const { code, level } = error as { code?: unknown; level?: unknown }
  if (session.closed || level !== undefined || isNetworkErrorCode(code)) return make('ECONNECTION')
  if (/no response from server|not connected|channel (is )?closed|no sftp subsystem/i.test(messageOf(error))) {
    return make('ECONNECTION')
  }
  return make('EUNKNOWN')
}

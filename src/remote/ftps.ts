import { open, rm, stat as statLocal, type FileHandle } from 'node:fs/promises'
import { Readable, Writable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { TLSSocket, type ConnectionOptions } from 'node:tls'
import ftp from 'basic-ftp'
import type { Client, FileInfo } from 'basic-ftp'
import {
  isRemoteFsError,
  RemoteFsError,
  type RemoteEntry,
  type RemoteFs,
  type RemoteFsErrorCode,
  type RemoteStat,
} from '../core/remote-fs.js'
import { normalizeRemotePath, remoteDirname } from '../core/remote-path.js'
import { DEFAULT_CONCURRENCY, MAX_CONCURRENCY, type FtpsConfig } from './config.js'
import { ConnectError, isNetworkErrorCode, isUnreachableError, messageOf } from './errors.js'

/** データ接続を開けなかったときに、試す回数（初回を含む） */
const DATA_CONNECTION_ATTEMPTS = 4

interface Session {
  client: Client
  /** MLST（1 件の情報を制御接続だけで得るコマンド）を使えるか */
  mlst: boolean
}

/**
 * FTPS で接続する。TLS を確立し、証明書を確かめてから、ユーザー名とパスワードを送る。
 * サーバーが TLS に対応していなければ接続しない（平文の FTP には切り替えない）。
 */
export async function connectFtps(config: FtpsConfig): Promise<FtpsRemoteFs> {
  const { session, pinned } = await openSession(config, config.trustedCertificate)
  // ログインした直後にいる場所。後の操作でディレクトリを移るので、ここで控える。
  const home = await session.client.pwd().catch(() => '/')
  return new FtpsRemoteFs(config, session, pinned, home)
}

/** 証明書のフィンガープリントの表記ゆれ（大文字小文字、区切りの有無）を吸収する。 */
function normalizeFingerprint(fingerprint: string): string {
  return fingerprint.replace(/[^0-9a-fA-F]/g, '').toUpperCase()
}

async function openSession(
  config: FtpsConfig,
  trustedCertificate: string | undefined,
): Promise<{ session: Session; pinned: string | undefined }> {
  const client = new ftp.Client(config.timeoutMs ?? 30_000)
  // 証明書が検証を通らなくても、フィンガープリントを利用者に見せられるよう、TLS の確立までは進める。
  // 検証の結果は下の verifyPeer で確かめ、通らなければログインの前に切る。
  const tlsOptions: ConnectionOptions = { host: config.host, rejectUnauthorized: false }
  if (config.ca !== undefined) tlsOptions.ca = config.ca

  let stage: 'connect' | 'tls' | 'login' = 'connect'
  try {
    if (config.implicit) {
      stage = 'tls'
      await client.connectImplicitTLS(config.host, config.port ?? 990, tlsOptions)
    } else {
      await client.connect(config.host, config.port ?? 21)
      stage = 'tls'
      await client.useTLS(tlsOptions)
    }

    const pinned = verifyPeer(client.ftp.socket, trustedCertificate)
    // 通常の検証を通ったサーバーでは、データ接続も Node.js の検証に任せる。
    if (pinned === undefined) client.ftp.tlsOptions = { ...tlsOptions, rejectUnauthorized: true }
    guardDataConnections(client, pinned)

    stage = 'login'
    await client.sendIgnoringError('OPTS UTF8 ON')
    await client.login(config.username, config.password)
    await client.useDefaultSettings()
    return { session: { client, mlst: client.availableListCommands[0] === 'MLSD' }, pinned }
  } catch (error) {
    client.close()
    if (error instanceof ConnectError) throw error
    const message = messageOf(error)
    const isReply = error instanceof ftp.FTPError
    if (stage === 'login' && isReply) {
      throw new ConnectError('AUTH_FAILED', `ログインできませんでした: ${message}`, { cause: error })
    }
    if (stage === 'tls' && (isReply || !isUnreachableError(error))) {
      throw new ConnectError('TLS_UNAVAILABLE', `暗号化した接続を確立できません: ${message}`, { cause: error })
    }
    if (isReply) throw new ConnectError('FAILED', `接続できませんでした: ${message}`, { cause: error })
    throw new ConnectError('UNREACHABLE', `サーバーに接続できません: ${message}`, { cause: error })
  }
}

/**
 * 制御接続の証明書を確かめる。通常の検証を通っていれば undefined、
 * 利用者が承認した証明書と一致していれば、そのフィンガープリントを返す。どちらでもなければ投げる。
 */
function verifyPeer(socket: unknown, trustedCertificate: string | undefined): string | undefined {
  if (!(socket instanceof TLSSocket)) {
    throw new ConnectError('TLS_UNAVAILABLE', '暗号化した接続を確立できません')
  }
  if (socket.authorized) return undefined

  const fingerprint = socket.getPeerCertificate().fingerprint256 as string | undefined
  const reason = String(socket.authorizationError ?? '')
  if (!fingerprint) {
    throw new ConnectError('CERTIFICATE_UNTRUSTED', 'サーバーが証明書を示しませんでした', { reason })
  }
  if (trustedCertificate === undefined) {
    throw new ConnectError('CERTIFICATE_UNTRUSTED', 'サーバーの証明書を確認できません', { fingerprint, reason })
  }
  if (normalizeFingerprint(trustedCertificate) !== normalizeFingerprint(fingerprint)) {
    throw new ConnectError('CERTIFICATE_CHANGED', 'サーバーの証明書が、承認したものと違います', {
      fingerprint,
      expected: trustedCertificate,
      reason,
    })
  }
  return fingerprint
}

/**
 * データ接続（ファイルの中身と一覧が流れる接続）も、制御接続と同じ相手であることを確かめる。
 *
 * basic-ftp は制御接続と同じ TLS の設定でデータ接続を開くが、開いた後に確かめる手段を
 * 用意していない。そこで、データ接続が設定される所に割り込み、TLS が確立した時点で確かめる。
 * 次のどれかなら通す：通常の検証を通った／制御接続の TLS セッションを引き継いでいる
 * （セッションの鍵を持つのは同じサーバーだけ）／利用者が承認した証明書と同じ。
 */
/** TLS が確立し、相手を確かめ終えたデータ接続 */
const securedDataSockets = new WeakSet<TLSSocket>()

function guardDataConnections(client: Client, pinned: string | undefined): void {
  const context = client.ftp
  let owner: object | null = Object.getPrototypeOf(context) as object | null
  let descriptor: PropertyDescriptor | undefined
  while (owner && !(descriptor = Object.getOwnPropertyDescriptor(owner, 'dataSocket'))) {
    owner = Object.getPrototypeOf(owner) as object | null
  }
  const { get, set } = descriptor ?? {}
  if (!get || !set) throw new ConnectError('FAILED', 'データ接続を検証する準備ができませんでした')

  Object.defineProperty(context, 'dataSocket', {
    configurable: true,
    enumerable: true,
    get: () => get.call(context) as unknown,
    set: (socket: unknown) => {
      if (socket instanceof TLSSocket) {
        socket.once('secureConnect', () => {
          const fingerprint = socket.getPeerCertificate().fingerprint256 as string | undefined
          if (socket.authorized || socket.isSessionReused() || (pinned !== undefined && fingerprint === pinned)) {
            securedDataSockets.add(socket)
          } else {
            socket.destroy(new Error('データ接続の相手を確認できませんでした'))
          }
        })
      } else if (socket !== undefined) {
        // 暗号化されていないデータ接続は使わない。
        ;(socket as { destroy(error: Error): void }).destroy(new Error('データ接続が暗号化されていません'))
      }
      set.call(context, socket)
    },
  })
}

/** MLST の応答から、1 件分の情報を取り出す。 */
export function parseMlstReply(message: string): RemoteStat | null {
  for (const line of message.split(/\r?\n/)) {
    // 例: " type=file;size=1234;modify=20260101000000;UNIX.mode=0644; /path/to/file"
    const facts = /^\s*((?:[^=;\s]+=[^;]*;)+)(?:\s|$)/.exec(line)?.[1]
    if (facts === undefined) continue
    const values = new Map<string, string>()
    for (const fact of facts.split(';')) {
      const index = fact.indexOf('=')
      if (index > 0) values.set(fact.slice(0, index).toLowerCase(), fact.slice(index + 1))
    }
    const type = values.get('type')?.toLowerCase()
    if (type === undefined) continue
    const mode = Number.parseInt(values.get('unix.mode') ?? '', 8)
    const size = Number.parseInt(values.get('size') ?? '', 10)
    return {
      type: type === 'file' ? 'file' : type === 'dir' || type === 'cdir' || type === 'pdir' ? 'directory' : 'other',
      size: Number.isNaN(size) ? 0 : size,
      mode: Number.isNaN(mode) ? undefined : mode & 0o777,
    }
  }
  return null
}

/**
 * 「550」のような、理由を区別しない応答の文面から、理由の見当を付ける。
 * サーバーごとに文面が違うので、分からなければ undefined を返し、呼び出し側が確かめる。
 */
export function guessErrorCode(message: string): RemoteFsErrorCode | undefined {
  if (/not empty/i.test(message)) return 'ENOTEMPTY'
  if (/no such file|not found|does(n't| not) exist|cannot find/i.test(message)) return 'ENOENT'
  if (/already exists|file exists/i.test(message)) return 'EEXIST'
  if (/permission denied|access (is )?denied|not permitted|not allowed/i.test(message)) return 'EACCES'
  return undefined
}

function replyCodeOf(error: unknown): number | undefined {
  return error instanceof ftp.FTPError ? error.code : undefined
}

/** ファイルやディレクトリを扱えなかった、という応答か（理由は応答からは分からない）。 */
function isFileUnavailable(error: unknown): boolean {
  const code = replyCodeOf(error)
  return code === 550 || code === 553 || code === 450 || code === 521
}

function toStat(info: FileInfo): RemoteStat {
  const { permissions } = info
  return {
    type: info.isFile ? 'file' : info.isDirectory ? 'directory' : 'other',
    size: info.size,
    mode: permissions ? (permissions.user << 6) | (permissions.group << 3) | permissions.world : undefined,
  }
}

/**
 * FTPS の接続先。FTP は 1 本の接続で 1 つの操作しかできないので、接続を複数開いて使い回す。
 * 切れた接続は捨て、必要になったときに開き直す。
 */
export class FtpsRemoteFs implements RemoteFs {
  /** 利用者の承認で接続したときの、証明書のフィンガープリント。通常の検証を通ったなら undefined。 */
  readonly pinnedCertificate: string | undefined

  private readonly idle: Session[] = []
  /** 開いている接続のすべて（使っている最中のものも含む） */
  private readonly sessions = new Set<Session>()
  private readonly waiters: Array<() => void> = []
  /** 開いている（または開こうとしている）接続の数 */
  private open = 1
  private limit: number
  private ended = false

  constructor(
    private readonly config: FtpsConfig,
    first: Session,
    pinned: string | undefined,
    private readonly home = '/',
  ) {
    this.pinnedCertificate = pinned
    this.limit = Math.min(MAX_CONCURRENCY, Math.max(1, Math.floor(config.connections ?? DEFAULT_CONCURRENCY.ftps)))
    this.idle.push(first)
    this.sessions.add(first)
  }

  /** 同時に開く接続の上限。サーバーに拒否されると下がる。 */
  get connectionLimit(): number {
    return this.limit
  }

  async homeDirectory(): Promise<string> {
    return this.home
  }

  async stat(path: string): Promise<RemoteStat | null> {
    const target = safePath(path)
    return this.use(target, (session) => statOf(session, target))
  }

  async list(path: string): Promise<RemoteEntry[]> {
    const target = safePath(path)
    return this.use(target, async (session) => {
      // パスを引数に付けた一覧は、空白の扱いや、無いディレクトリへの応答がサーバーによって違う。
      // そのディレクトリに移ってから、引数なしで一覧を取る。
      try {
        await session.client.cd(target)
      } catch (error) {
        if (isFileUnavailable(error)) throw new RemoteFsError('ENOENT', `ディレクトリがありません: ${target}`)
        throw error
      }
      return (await listCurrent(session)).map((info) => ({ name: info.name, ...toStat(info) }))
    })
  }

  async readFile(path: string): Promise<Buffer> {
    const target = safePath(path)
    return this.transfer(target, missingFileReason(target), async (session) => {
      const chunks: Buffer[] = []
      const sink = new Writable({
        write(chunk: Buffer, _encoding, done) {
          chunks.push(chunk)
          done()
        },
      })
      try {
        await session.client.downloadTo(sink, target)
      } catch (error) {
        throw await this.explainMissingFile(session, error, target)
      }
      return Buffer.concat(chunks)
    })
  }

  async download(path: string, localPath: string): Promise<void> {
    const target = safePath(path)
    await this.transfer(target, missingFileReason(target), async (session) => {
      try {
        await downloadToLocalFile(session.client, target, localPath)
      } catch (error) {
        // 途中までのファイルを、完全なものと取り違えないように消す。
        await rm(localPath, { force: true }).catch(() => undefined)
        throw await this.explainMissingFile(session, error, target)
      }
    })
  }

  async upload(localPath: string, path: string): Promise<void> {
    const target = safePath(path)
    let size: number
    try {
      size = (await statLocal(localPath)).size
    } catch (error) {
      throw new RemoteFsError('EUNKNOWN', `手元のファイルを読めません: ${messageOf(error)}`, { cause: error })
    }

    const explain = (session: Session, cause: unknown): Promise<RemoteFsError | undefined> =>
      whyNotWritable(session, target, cause)
    await this.transfer(target, explain, async (session) => {
      try {
        if (size === 0) await session.client.uploadFrom(emptySource(session.client), target)
        else await uploadLocalFile(session.client, localPath, size, target)
      } catch (error) {
        if (!isFileUnavailable(error)) throw error
        throw (await explain(session, error)) ?? refused(error, target, 'EACCES')
      }
    })
  }

  async rename(from: string, to: string): Promise<void> {
    const source = safePath(from)
    const target = safePath(to)
    await this.use(source, async (session) => {
      try {
        await session.client.rename(source, target)
      } catch (error) {
        if (!isFileUnavailable(error)) throw error
        if (!(await exists(session, source))) {
          throw new RemoteFsError('ENOENT', `ファイルがありません: ${source}`, { cause: error })
        }
        if (await exists(session, target)) {
          throw new RemoteFsError('EEXIST', `既にあります: ${target}`, { cause: error })
        }
        throw refused(error, source, 'EUNKNOWN')
      }
    })
  }

  async remove(path: string): Promise<void> {
    const target = safePath(path)
    await this.use(target, async (session) => {
      try {
        await session.client.remove(target)
      } catch (error) {
        throw await this.explainMissingFile(session, error, target)
      }
    })
  }

  async mkdir(path: string): Promise<void> {
    const target = safePath(path)
    await this.use(target, (session) => makeDirectories(session, target))
  }

  async rmdir(path: string): Promise<void> {
    const target = safePath(path)
    await this.use(target, async (session) => {
      // 自分がいるディレクトリの削除を拒むサーバーがあるので、親に移っておく。
      await session.client.cd(remoteDirname(target)).catch(ignoreReply)
      try {
        await session.client.send(`RMD ${target}`)
      } catch (error) {
        if (!isFileUnavailable(error)) throw error
        const guessed = guessErrorCode(messageOf(error))
        if (guessed === 'ENOTEMPTY' || guessed === 'ENOENT') throw refused(error, target, guessed)
        if (!(await isDirectory(session, target))) {
          throw new RemoteFsError('ENOENT', `ディレクトリがありません: ${target}`, { cause: error })
        }
        // isDirectory で、そのディレクトリに移っている。
        if ((await listCurrent(session)).length > 0) {
          throw new RemoteFsError('ENOTEMPTY', `空ではありません: ${target}`, { cause: error })
        }
        throw refused(error, target, 'EACCES')
      }
    })
  }

  async chmod(path: string, mode: number): Promise<void> {
    const target = safePath(path)
    await this.use(target, async (session) => {
      const unsupported = (cause?: unknown): RemoteFsError =>
        new RemoteFsError('ENOTSUP', 'このサーバーはパーミッションの変更に対応していません', { cause })
      try {
        const reply = await session.client.send(`SITE CHMOD ${(mode & 0o777).toString(8)} ${target}`)
        // 202: 実装していないコマンド（成功の扱いで返る）
        if (reply.code === 202) throw unsupported()
      } catch (error) {
        const code = replyCodeOf(error)
        if (code === 500 || code === 502 || code === 504) throw unsupported(error)
        throw await this.explainMissingFile(session, error, target)
      }
    })
  }

  async close(): Promise<void> {
    this.ended = true
    for (const session of this.idle.splice(0)) this.discard(session)
    // 使っている最中の接続も切る。進行中の操作は ECONNECTION で終わる。
    for (const session of this.sessions) session.client.close()
    for (const wake of this.waiters.splice(0)) wake()
  }

  /** 「扱えなかった」という応答を、対象が無いのか、権限が無いのかに分ける。 */
  private async explainMissingFile(session: Session, error: unknown, path: string): Promise<unknown> {
    if (!isFileUnavailable(error)) return error
    const guessed = guessErrorCode(messageOf(error))
    if (guessed === 'ENOENT') return refused(error, path, 'ENOENT')
    if (!(await exists(session, path))) return refused(error, path, 'ENOENT')
    return refused(error, path, guessed ?? 'EACCES')
  }

  /**
   * データ接続を使う操作（読み出しとアップロード）。
   *
   * データ接続の TLS が確立する前にサーバーが断ると、断りの応答より先に、接続のエラーとして
   * 現れることがある（ProFTPD で、無いファイルを読もうとしたときなど）。接続のエラーで
   * 終わったときは、つなぎ直して、断られる理由が対象の側にあったのかを `explain` で確かめる。
   */
  private async transfer<T>(
    path: string,
    explain: (session: Session, cause: unknown) => Promise<RemoteFsError | undefined>,
    action: (session: Session) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.use(path, action)
    } catch (error) {
      if (!isRemoteFsError(error, 'ECONNECTION') || this.ended) throw error
      const reason = await this.use(path, (session) => explain(session, error)).catch(() => undefined)
      throw reason ?? error
    }
  }

  private async use<T>(path: string, action: (session: Session) => Promise<T>): Promise<T> {
    const session = await this.acquire()
    try {
      for (let attempt = 1; ; attempt++) {
        try {
          return await action(session)
        } catch (error) {
          // 425: データ接続を開けなかった。パッシブ用のポートが少ないサーバーで、続けて転送すると
          // 一時的に起きる。何も転送されていないので、少し待って同じ接続でやり直す。
          if (replyCodeOf(error) !== 425 || attempt >= DATA_CONNECTION_ATTEMPTS || this.ended) throw error
          await delay(100 * 3 ** (attempt - 1))
        }
      }
    } catch (error) {
      throw toRemoteFsError(error, session, path)
    } finally {
      this.release(session)
    }
  }

  private async acquire(): Promise<Session> {
    for (;;) {
      if (this.ended) throw new RemoteFsError('ECONNECTION', '接続を閉じた後です')

      const session = this.idle.pop()
      if (session) {
        if (!session.client.closed) return session
        this.discard(session)
        continue
      }

      if (this.open < this.limit) {
        this.open++
        try {
          // 開き直すときも、最初に確かめた証明書と同じ条件で確かめる。
          const { session: opened } = await openSession(this.config, this.pinnedCertificate)
          if (!this.ended) {
            this.sessions.add(opened)
            return opened
          }
          opened.client.close()
          this.open--
          continue
        } catch (error) {
          this.open--
          if (this.open === 0) {
            // 1 本もつながっていない。待っている操作にも、もう一度試させる。
            for (const wake of this.waiters.splice(0)) wake()
            throw new RemoteFsError('ECONNECTION', `接続できませんでした: ${messageOf(error)}`, { cause: error })
          }
          // 追加の接続を断られた（同時接続数の制限など）。今ある本数でやり繰りする。
          if (this.limit > this.open) {
            this.limit = this.open
            this.config.onConnectionLimit?.(this.limit)
          }
        }
      }

      await new Promise<void>((resolve) => this.waiters.push(resolve))
    }
  }

  private release(session: Session): void {
    if (this.ended || session.client.closed) this.discard(session)
    else this.idle.push(session)
    this.waiters.shift()?.()
  }

  private discard(session: Session): void {
    this.open--
    this.sessions.delete(session)
    if (!session.client.closed) session.client.close()
  }
}

/** その場所にファイルを書けない理由が、場所そのものにあるか（親が無い、ディレクトリがある）。 */
async function whyNotWritable(session: Session, path: string, cause: unknown): Promise<RemoteFsError | undefined> {
  const parent = remoteDirname(path)
  if (!(await isDirectory(session, parent))) {
    return new RemoteFsError('ENOENT', `ディレクトリがありません: ${parent}`, { cause })
  }
  if (await isDirectory(session, path)) return new RemoteFsError('EEXIST', `ディレクトリです: ${path}`, { cause })
  return undefined
}

/**
 * 空のファイルをアップロードするための、何も流さない読み出し元。
 *
 * basic-ftp は、データ接続の TLS が確立する前にアップロードを始めることがある。中身があれば
 * 確立まで送信が待たされるので問題ないが、空だと確立の途中で接続を閉じてしまい、サーバーが
 * TLS のエラーを返す。そこで、TLS が確立するまで「終わり」を伝えない。
 *
 * 確立を知らせるイベント（secureConnect）の中で「終わり」を伝えるのも早すぎる。その時点では
 * 確立の最後のメッセージがまだ送り出されておらず、先に切断が届いて、サーバーが確立の途中で
 * 切れたと見なすことがある（TLS 1.3 の ProFTPD で、数 % の割合で起きた）。イベントループを
 * 1 周待ってから伝える。
 */
function emptySource(client: Client): Readable {
  let finished = false
  return new Readable({
    read() {
      const finish = (): void => {
        if (finished) return
        finished = true
        setImmediate(() => this.push(null))
      }
      const socket: unknown = client.ftp.dataSocket
      if (socket instanceof TLSSocket && !securedDataSockets.has(socket) && !socket.destroyed) {
        socket.once('secureConnect', finish)
        socket.once('close', finish)
      } else {
        finish()
      }
    },
  })
}

/**
 * 手元のファイルを送る。ファイルは自分で開き、basic-ftp には開いたものを渡す。
 *
 * basic-ftp にパスを渡して開かせると、転送の途中で接続が切れたときに、basic-ftp はファイルを
 * 閉じるが、読み出しは止めない。開いたファイルや接続は OS が番号で管理していて、閉じた番号は
 * すぐ次に開くもの（つなぎ直した接続など）に使われる。止まっていない読み出しは、その番号から
 * 読もうとし、失敗すると後始末でその番号をもう一度閉じる。つまり、無関係の接続から応答を
 * 横取りしたり、その接続を閉じたりする。Linux では、接続が切れた後の数回に 1 回、つなぎ直した
 * 接続が応答を待ったまま止まるか、Node.js が異常終了した。
 *
 * 自分で開けば、転送が失敗した時点で読み出しを止めてから閉じられる。FileHandle は閉じたことを
 * 覚えているので、何度閉じても、他のものを閉じることはない。
 */
async function uploadLocalFile(client: Client, localPath: string, size: number, target: string): Promise<void> {
  const file = await open(localPath, 'r')
  const source = file.createReadStream()
  try {
    await client.uploadFrom(source, target)
  } finally {
    await closeLocalFile(file, source)
  }
  // 送っている間に手元のファイルが短くなると、サーバーにも接続にも分からないまま、途中までの
  // 内容で「成功」になる。読んだ大きさを確かめる。
  if (source.bytesRead !== size) {
    throw new RemoteFsError('EUNKNOWN', `送っている間に、手元のファイルが変わりました: ${localPath}`)
  }
}

/** 手元のファイルに読み出す。自分でファイルを開く理由は uploadLocalFile と同じ（こちらは書き込みが残る）。 */
async function downloadToLocalFile(client: Client, target: string, localPath: string): Promise<void> {
  const file = await open(localPath, 'w')
  const sink = file.createWriteStream()
  try {
    await client.downloadTo(sink, target)
  } finally {
    await closeLocalFile(file, sink)
  }
}

/** 読み書きを止めて、閉じ終わるまで待つ。この後で、同じファイルを読んだり消したりするため。 */
async function closeLocalFile(file: FileHandle, stream: Readable | Writable): Promise<void> {
  stream.destroy()
  await file.close().catch(() => undefined)
}

/** コマンドに改行などを紛れ込ませないよう、制御文字を含むパスは扱わない。 */
function safePath(path: string): string {
  const normalized = normalizeRemotePath(path)
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(normalized)) {
    throw new RemoteFsError('EUNKNOWN', 'パスに使えない文字が含まれています')
  }
  return normalized
}

function ignoreReply(error: unknown): void {
  if (!(error instanceof ftp.FTPError)) throw error
}

function refused(error: unknown, path: string, code: RemoteFsErrorCode): RemoteFsError {
  return new RemoteFsError(code, `${path}: ${messageOf(error)}`, { cause: error })
}

async function listCurrent(session: Session): Promise<FileInfo[]> {
  return (await session.client.list()).filter((info) => info.name !== '.' && info.name !== '..')
}

/** ディレクトリか。確かめるために、そのディレクトリに移る。 */
async function isDirectory(session: Session, path: string): Promise<boolean> {
  try {
    await session.client.cd(path)
    return true
  } catch (error) {
    ignoreReply(error)
    return false
  }
}

/**
 * あるかどうか。「無い」と答えると、呼び出し側は「消す必要が無い」「バックアップする物が無い」と
 * 判断するので、コマンドが使えないだけで「無い」と答えることのない方法（MLST か一覧）で確かめる。
 */
async function exists(session: Session, path: string): Promise<boolean> {
  return (await statOf(session, path)) !== null
}

/** 読み出せなかった理由が、ファイルが無いことにあるか。 */
function missingFileReason(path: string) {
  return async (session: Session, cause: unknown): Promise<RemoteFsError | undefined> =>
    (await exists(session, path))
      ? undefined
      : new RemoteFsError('ENOENT', `ファイルがありません: ${path}`, { cause })
}

async function statOf(session: Session, path: string): Promise<RemoteStat | null> {
  if (path === '/') return { type: 'directory', size: 0, mode: undefined }

  if (session.mlst) {
    try {
      const stat = parseMlstReply((await session.client.send(`MLST ${path}`)).message)
      if (stat) return stat
    } catch (error) {
      const code = replyCodeOf(error)
      if (code === undefined) throw error
      if (isFileUnavailable(error)) return null
      // 対応していると名乗っていても使えないサーバーでは、一覧から探す方法に切り替える。
      session.mlst = false
    }
  }

  const parent = remoteDirname(path)
  if (!(await isDirectory(session, parent))) return null
  const name = path.slice(path.lastIndexOf('/') + 1)
  const info = (await listCurrent(session)).find((entry) => entry.name === name)
  return info ? toStat(info) : null
}

/** ディレクトリを作る。親が無ければ親から作る。既にあれば何もしない。 */
async function makeDirectories(session: Session, path: string): Promise<void> {
  if (path === '/' || (await isDirectory(session, path))) return
  await makeDirectories(session, remoteDirname(path))
  try {
    await session.client.send(`MKD ${path}`)
  } catch (error) {
    if (!(error instanceof ftp.FTPError)) throw error
    // 並行する別の操作が、先に作っていることがある。
    if (await isDirectory(session, path)) return
    if (await exists(session, path)) throw new RemoteFsError('EEXIST', `ファイルです: ${path}`, { cause: error })
    throw refused(error, path, isFileUnavailable(error) ? 'EACCES' : 'EUNKNOWN')
  }
}

function toRemoteFsError(error: unknown, session: Session, path: string): RemoteFsError {
  if (isRemoteFsError(error)) return error
  const message = `${path}: ${messageOf(error)}`
  const make = (code: RemoteFsErrorCode): RemoteFsError => new RemoteFsError(code, message, { cause: error })

  const reply = replyCodeOf(error)
  if (reply !== undefined) {
    // 421: サービスを続けられない、425/426: データ接続を開けない・途中で切れた
    if (reply === 421 || reply === 425 || reply === 426) return make('ECONNECTION')
    if (reply === 500 || reply === 502 || reply === 504) return make('ENOTSUP')
    if (reply === 530 || reply === 532) return make('EACCES')
    if (isFileUnavailable(error)) return make(guessErrorCode(messageOf(error)) ?? 'EUNKNOWN')
    return make('EUNKNOWN')
  }

  // 応答以外のエラー。ソケットの問題や時間切れなら、basic-ftp が接続を閉じている。
  const { code } = error as { code?: unknown }
  if (session.client.closed || isNetworkErrorCode(code)) return make('ECONNECTION')
  return make('EUNKNOWN')
}

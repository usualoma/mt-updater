import { createServer, type AddressInfo, type Server } from 'node:net'
import ssh2 from 'ssh2'
import { afterEach, describe, expect, it } from 'vitest'
import { connectRemote, type ConnectionConfig, type SftpConfig } from '../src/remote/index.js'
import { ConnectError } from '../src/remote/errors.js'
import { guessErrorCode, parseMlstReply } from '../src/remote/ftps.js'

async function connectErrorOf(config: ConnectionConfig): Promise<ConnectError> {
  const result = await connectRemote(config).then(
    async (fs) => {
      await fs.close()
      return undefined
    },
    (reason: unknown) => reason,
  )
  expect(result).toBeInstanceOf(ConnectError)
  return result as ConnectError
}

describe('FTPS：MLST の応答', () => {
  it('ファイルの種類・大きさ・パーミッションを読み取る', () => {
    // ProFTPD の応答
    const reply = [
      '250-Start of list for /work/mt.cgi',
      '250-modify=20261224003011;perm=adfrw;size=1234;type=file;unique=38U1F4;UNIX.group=1000;UNIX.mode=0755;UNIX.owner=1000; /work/mt.cgi',
      '250 End of list',
    ].join('\n')

    expect(parseMlstReply(reply)).toEqual({ type: 'file', size: 1234, mode: 0o755 })
  })

  it('行頭に空白のある形や、パーミッションを含まない応答も読み取る', () => {
    const reply = '250-Listing\r\n type=dir;modify=20260101000000; /work/lib\r\n250 End'

    expect(parseMlstReply(reply)).toEqual({ type: 'directory', size: 0, mode: undefined })
  })

  it('リンクなど、ファイルでもディレクトリでもないものは other', () => {
    expect(parseMlstReply('250-x\n type=OS.unix=symlink;size=4; /work/link\n250 End')?.type).toBe('other')
  })

  it('情報の行が無ければ null', () => {
    expect(parseMlstReply('250 OK')).toBeNull()
  })
})

describe('FTPS：理由を区別しない応答の文面', () => {
  it('サーバーごとの文面から、理由の見当を付ける', () => {
    expect(guessErrorCode('550 /work/none: No such file or directory')).toBe('ENOENT')
    expect(guessErrorCode('550 The system cannot find the file specified.')).toBe('ENOENT')
    expect(guessErrorCode('550 /work/a: Directory not empty')).toBe('ENOTEMPTY')
    expect(guessErrorCode('550 /work/a: File exists')).toBe('EEXIST')
    expect(guessErrorCode('550 Permission denied.')).toBe('EACCES')
    expect(guessErrorCode('550 /work/a: Operation not permitted')).toBe('EACCES')
  })

  it('分からない文面は undefined（呼び出し側がサーバーに確かめる）', () => {
    expect(guessErrorCode('550 Remove directory operation failed.')).toBeUndefined()
    expect(guessErrorCode('553 Could not create file.')).toBeUndefined()
    expect(guessErrorCode('550 Rename failed.')).toBeUndefined()
  })
})

describe('FTPS：TLS に対応していないサーバー', () => {
  let server: Server | undefined

  afterEach(async () => {
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)))
    server = undefined
  })

  /** AUTH TLS を断る、平文の FTP サーバー。受け取ったコマンドを記録する。 */
  async function plainFtpServer(received: string[]): Promise<number> {
    server = createServer((socket) => {
      socket.on('error', () => undefined)
      socket.write('220 plain ftp only\r\n')
      socket.on('data', (data) => {
        for (const line of data.toString().split('\r\n').filter(Boolean)) {
          received.push(line)
          socket.write(line.startsWith('AUTH') ? '502 Command not implemented\r\n' : '230 OK\r\n')
        }
      })
    })
    const listening = server
    await new Promise<void>((resolve, reject) => {
      listening.once('error', reject)
      listening.listen(0, '127.0.0.1', resolve)
    })
    return (listening.address() as AddressInfo).port
  }

  it('平文に切り替えず、ユーザー名もパスワードも送らずに断る', async (context) => {
    const received: string[] = []
    const port = await plainFtpServer(received).catch((error: NodeJS.ErrnoException) => {
      // ポートを開くことを禁じられた環境（サンドボックスの中など）では確かめられない。
      if (error.code === 'EPERM') return undefined
      throw error
    })
    if (port === undefined) return context.skip()

    const error = await connectErrorOf({
      protocol: 'ftps',
      host: '127.0.0.1',
      port,
      username: 'someone',
      password: 'must-not-be-sent',
      timeoutMs: 5000,
    })

    expect(error.code).toBe('TLS_UNAVAILABLE')
    expect(received).toEqual(['AUTH TLS'])
  })
})

describe('SFTP：接続する前に分かる問題', () => {
  const base = { protocol: 'sftp', host: '127.0.0.1', port: 1, username: 'mt', trustedHostKey: 'SHA256:x' } as const
  const withKey = (auth: object): SftpConfig => ({ ...base, auth: { type: 'key', ...auth } as never })

  it('暗号化された秘密鍵にパスフレーズが無ければ KEY_PASSPHRASE_REQUIRED', async () => {
    const key = ssh2.utils.generateKeyPairSync('ed25519', { passphrase: 'secret', cipher: 'aes256-ctr', rounds: 16 })

    expect((await connectErrorOf(withKey({ privateKey: key.private }))).code).toBe('KEY_PASSPHRASE_REQUIRED')
  })

  it('パスフレーズが違う、または鍵として読めなければ KEY_INVALID', async () => {
    const key = ssh2.utils.generateKeyPairSync('ed25519', { passphrase: 'secret', cipher: 'aes256-ctr', rounds: 16 })

    expect((await connectErrorOf(withKey({ privateKey: key.private, passphrase: 'wrong' }))).code).toBe('KEY_INVALID')
    expect((await connectErrorOf(withKey({ privateKey: 'not a key' }))).code).toBe('KEY_INVALID')
  })

  it.skipIf(process.platform === 'win32')('ssh-agent が見つからなければ AGENT_UNAVAILABLE', async () => {
    const saved = process.env.SSH_AUTH_SOCK
    delete process.env.SSH_AUTH_SOCK
    try {
      expect((await connectErrorOf({ ...base, auth: { type: 'agent' } })).code).toBe('AGENT_UNAVAILABLE')
    } finally {
      if (saved !== undefined) process.env.SSH_AUTH_SOCK = saved
    }
  })
})

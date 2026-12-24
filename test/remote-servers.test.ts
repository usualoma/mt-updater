// 読み込み時に node:fs を控えるライブラリより先に読み込む（理由は fd-watch.ts に）。
import { duringLocalFileIo, watchDoubleCloses } from './support/fd-watch.js'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { connect as tlsConnect } from 'node:tls'
import ssh2 from 'ssh2'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { applyUpdate } from '../src/core/apply-update.js'
import { md5OfBuffer } from '../src/core/checksums.js'
import { mapLimit } from '../src/core/concurrency.js'
import { loadPackage, localPathOf, type LoadedPackage } from '../src/core/package.js'
import { prepareUpdate } from '../src/core/prepare-update.js'
import type { RemoteFs } from '../src/core/remote-fs.js'
import { joinRemotePath, remoteDirname, remotePathFor, type RemoteLayout } from '../src/core/remote-path.js'
import { restoreUpdate } from '../src/core/restore-update.js'
import {
  connectFtps,
  connectRemote,
  connectSftp,
  DEFAULT_CONCURRENCY,
  FtpsRemoteFs,
  type ConnectErrorCode,
  type ConnectionConfig,
} from '../src/remote/index.js'
import { ConnectError } from '../src/remote/errors.js'
import { checksumsOf, makePackage, makeTempDir, mtFiles, type FixtureFile } from './support/fixtures.js'
import { remoteFsContract } from './support/remote-fs-contract.js'
import { clearTree, installOn, putOn, snapshotOf } from './support/remote-tree.js'
import {
  approvedConfigOf,
  connectTo,
  proftpdServer,
  sftpPlainRenameServer,
  sftpServer,
  TEST_SERVERS_ENABLED,
  vsftpdImplicitServer,
  vsftpdServer,
  type TestServer,
} from './support/servers.js'

/**
 * Docker で動かす実サーバー（OpenSSH、vsftpd、ProFTPD）に対するテスト。
 *
 *   npm run servers:up
 *   npm run test:servers
 *   npm run servers:down
 */

/** テストごとに別のディレクトリを使う。 */
function workDirOf(server: TestServer): string {
  return joinRemotePath(server.home, 'work', `t-${randomBytes(6).toString('hex')}`)
}

let dir: string
let cleanup: () => Promise<void>
/** テストが開いた接続。終わったら閉じる。 */
let opened: RemoteFs[] = []
/** テストが作った、接続上のディレクトリ */
let created: Array<{ fs: RemoteFs; path: string }> = []

beforeEach(async () => {
  ;({ dir, cleanup } = await makeTempDir())
})
afterEach(async () => {
  for (const { fs, path } of created.splice(0)) await clearTree(fs, path).catch(() => undefined)
  for (const fs of opened.splice(0)) await fs.close()
  await cleanup()
})

async function open(server: TestServer, overrides: object = {}): Promise<RemoteFs> {
  const fs = await connectTo(server, overrides)
  opened.push(fs)
  return fs
}

async function workOn(server: TestServer, overrides: object = {}): Promise<{ fs: RemoteFs; root: string }> {
  const fs = await open(server, overrides)
  const root = workDirOf(server)
  await fs.mkdir(root)
  created.push({ fs, path: root })
  return { fs, root }
}

/** 開いている接続を、こちらから切る。進行中の操作は失敗し、次の操作でつなぎ直す。 */
function dropConnections(fs: RemoteFs): void {
  const internals = fs as unknown as {
    session?: { client: { destroy(): void } }
    sessions?: Set<{ client: { close(): void } }>
  }
  internals.session?.client.destroy()
  for (const session of internals.sessions ?? []) session.client.close()
}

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

async function expectConnectError(config: ConnectionConfig, code: ConnectErrorCode): Promise<ConnectError> {
  const error = await connectErrorOf(config)
  expect(error.code).toBe(code)
  return error
}

describe.skipIf(!TEST_SERVERS_ENABLED)('RemoteFs の取り決め：実サーバー', () => {
  const servers = [sftpServer, sftpPlainRenameServer, vsftpdServer, vsftpdImplicitServer, proftpdServer]
  for (const server of servers) {
    describe(server.name, () => {
      remoteFsContract(async () => {
        const fs = await connectTo(server)
        const root = workDirOf(server)
        await fs.mkdir(root)
        return {
          fs,
          root,
          renameOverwrites: server.renameOverwrites,
          dispose: async () => {
            await clearTree(fs, root)
            await fs.close()
          },
        }
      })
    })
  }
})

describe.skipIf(!TEST_SERVERS_ENABLED)('SFTP の接続', () => {
  const { config } = sftpServer

  it('承認していないホスト鍵のサーバーには接続せず、フィンガープリントを知らせる', async () => {
    const error = await expectConnectError(config, 'HOST_KEY_UNKNOWN')

    // ssh-keygen -l と同じ形
    expect(error.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/)
    expect(error.keyType).toMatch(/^(ssh-|ecdsa-|rsa-)/)
  })

  it('承認したものと違うホスト鍵なら接続しない', async () => {
    const other = `SHA256:${'A'.repeat(43)}`

    const error = await expectConnectError({ ...config, trustedHostKey: other }, 'HOST_KEY_CHANGED')

    expect(error.expected).toBe(other)
    expect(error.fingerprint).toBe((await approvedConfigOf(sftpServer)).trustedHostKey)
  })

  it('パスワードが違えば AUTH_FAILED', async () => {
    const approved = await approvedConfigOf(sftpServer)

    await expectConnectError({ ...approved, auth: { type: 'password', password: 'wrong' } }, 'AUTH_FAILED')
  })

  it('届かないサーバーは UNREACHABLE', async () => {
    await expectConnectError({ ...config, port: 1, trustedHostKey: 'SHA256:x' }, 'UNREACHABLE')
  })

  it('秘密鍵で接続できる。パスフレーズ付きの鍵は、パスフレーズが合っているときだけ使える', async () => {
    const approved = await approvedConfigOf(sftpServer)
    const passphrase = randomBytes(12).toString('hex')
    const plain = ssh2.utils.generateKeyPairSync('ed25519')
    const encrypted = ssh2.utils.generateKeyPairSync('ed25519', { passphrase, cipher: 'aes256-ctr', rounds: 16 })
    const unknown = ssh2.utils.generateKeyPairSync('ed25519')

    // パスワードで入り、公開鍵を登録する。
    const fs = await open(sftpServer)
    const sshDir = `${sftpServer.home}/.ssh`
    await fs.mkdir(sshDir)
    await fs.chmod(sshDir, 0o700)
    const local = join(dir, 'authorized_keys')
    await writeFile(local, `${plain.public}\n${encrypted.public}\n`)
    await fs.upload(local, `${sshDir}/authorized_keys`)
    await fs.chmod(`${sshDir}/authorized_keys`, 0o600)
    created.push({ fs, path: sshDir })

    const withKey = async (auth: object): Promise<RemoteFs> => {
      const connected = await connectSftp({ ...approved, auth: { type: 'key', ...auth } as never })
      opened.push(connected)
      return connected
    }
    expect(await (await withKey({ privateKey: plain.private })).stat(sftpServer.home)).toMatchObject({
      type: 'directory',
    })
    expect(
      await (await withKey({ privateKey: encrypted.private, passphrase })).stat(sftpServer.home),
    ).toMatchObject({ type: 'directory' })

    const keyAuth = (auth: object): ConnectionConfig => ({ ...approved, auth: { type: 'key', ...auth } as never })
    await expectConnectError(keyAuth({ privateKey: encrypted.private }), 'KEY_PASSPHRASE_REQUIRED')
    await expectConnectError(keyAuth({ privateKey: encrypted.private, passphrase: 'wrong' }), 'KEY_INVALID')
    await expectConnectError(keyAuth({ privateKey: 'not a key' }), 'KEY_INVALID')
    // 登録していない鍵
    await expectConnectError(keyAuth({ privateKey: unknown.private }), 'AUTH_FAILED')
  })

  it('接続が切れても、次の操作でつなぎ直す', async () => {
    const { fs, root } = await workOn(sftpServer)
    await putOn(fs, `${root}/file`, 'content', dir)

    ;(fs as unknown as { session: { client: { destroy(): void } } }).session.client.destroy()
    await delay(50)

    expect((await fs.readFile(`${root}/file`)).toString()).toBe('content')
  })

  it('閉じた後の操作は ECONNECTION', async () => {
    const fs = await connectTo(sftpServer)
    await fs.close()

    await expect(fs.stat(sftpServer.home)).rejects.toMatchObject({ code: 'ECONNECTION' })
  })
})

/** サーバーの証明書（PEM）。認証局として指定すると、通常の検証を通るようになる。 */
function certificateOf(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = tlsConnect({ host: '127.0.0.1', port, rejectUnauthorized: false }, () => {
      const der = socket.getPeerCertificate().raw.toString('base64')
      socket.destroy()
      resolve(`-----BEGIN CERTIFICATE-----\n${der.match(/.{1,64}/g)?.join('\n')}\n-----END CERTIFICATE-----\n`)
    })
    socket.on('error', reject)
  })
}

describe.skipIf(!TEST_SERVERS_ENABLED)('FTPS の接続', () => {
  for (const server of [vsftpdServer, vsftpdImplicitServer, proftpdServer]) {
    describe(server.name, () => {
      it('検証を通らない証明書のサーバーには接続せず、フィンガープリントと理由を知らせる', async () => {
        const error = await expectConnectError(server.config, 'CERTIFICATE_UNTRUSTED')

        expect(error.fingerprint).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/)
        // 自己署名の証明書
        expect(error.reason).toBe('DEPTH_ZERO_SELF_SIGNED_CERT')
      })

      it('承認したものと違う証明書なら接続しない', async () => {
        const other = Array.from({ length: 32 }, () => 'AB').join(':')

        const error = await expectConnectError({ ...server.config, trustedCertificate: other }, 'CERTIFICATE_CHANGED')

        expect(error.expected).toBe(other)
        expect(error.fingerprint).toBe((await approvedConfigOf(server)).trustedCertificate)
      })

      it('承認したフィンガープリントは、表記が違っていても同じものとして扱う', async () => {
        const approved = await approvedConfigOf(server)
        const loose = (approved.trustedCertificate as string).replaceAll(':', '').toLowerCase()

        const fs = await connectFtps({ ...approved, trustedCertificate: loose })
        opened.push(fs)

        expect(fs.pinnedCertificate).toBe(approved.trustedCertificate)
        expect(await fs.stat('/')).toMatchObject({ type: 'directory' })
      })

      it('パスワードが違えば AUTH_FAILED', async () => {
        const approved = await approvedConfigOf(server)

        await expectConnectError({ ...approved, password: 'wrong' }, 'AUTH_FAILED')
      })

      it('使っていない接続が切られても、次の操作でつなぎ直す', async () => {
        const { fs, root } = await workOn(server)
        await putOn(fs, `${root}/file`, 'content', dir)

        for (const session of (fs as unknown as { sessions: Set<{ client: { close(): void } }> }).sessions) {
          session.client.close()
        }

        expect((await fs.readFile(`${root}/file`)).toString()).toBe('content')
      })

      it('閉じた後の操作は ECONNECTION', async () => {
        const fs = await connectTo(server)
        await fs.close()

        await expect(fs.stat('/')).rejects.toMatchObject({ code: 'ECONNECTION' })
      })
    })
  }

  it('届かないサーバーは UNREACHABLE', async () => {
    await expectConnectError({ ...vsftpdServer.config, port: 1 }, 'UNREACHABLE')
  })

  it('通常の検証を通る証明書なら、承認なしで接続でき、ファイルも転送できる', async () => {
    // テスト用サーバーの自己署名の証明書を、認証局として信頼させる。
    const ca = await certificateOf(vsftpdImplicitServer.config.port as number)
    for (const server of [vsftpdServer, vsftpdImplicitServer]) {
      const fs = await connectFtps({ ...server.config, ca })
      opened.push(fs)
      const root = workDirOf(server)
      created.push({ fs, path: root })

      expect(fs.pinnedCertificate).toBeUndefined()
      await putOn(fs, `${root}/file`, 'content', dir)
      expect((await fs.list(root)).map((entry) => entry.name)).toEqual(['file'])
      expect((await fs.readFile(`${root}/file`)).toString()).toBe('content')
    }
  })

  it('同時接続数を制限するサーバーでは、開く接続を自動で減らして続ける', async () => {
    // このサーバーは、同じ接続元からの接続を 2 本までしか受け付けない。
    const limits: number[] = []
    const { fs, root } = await workOn(vsftpdImplicitServer, {
      connections: 4,
      onConnectionLimit: (limit: number) => limits.push(limit),
    })
    const names = Array.from({ length: 12 }, (_, index) => `file-${index}`)

    await Promise.all(names.map((name) => putOn(fs, `${root}/${name}`, name, dir)))

    expect((await fs.list(root)).map((entry) => entry.name).sort()).toEqual([...names].sort())
    expect((fs as FtpsRemoteFs).connectionLimit).toBeLessThan(4)
    expect(limits.at(-1)).toBe((fs as FtpsRemoteFs).connectionLimit)
  })
})

/** 設置済みの側。mt.cgi は 700 で運用しているサーバー。 */
const oldFiles = (): FixtureFile[] => [
  ...mtFiles('9.9.8').map((file) => (file.path === 'mt.cgi' ? { ...file, mode: 0o700 } : file)),
  { path: 'mt-old.cgi', data: '#!/usr/bin/perl\n# old\n', mode: 0o700 },
  { path: 'lib/MT/Gone.pm', data: 'gone\n' },
  { path: 'lib/MT/Legacy/Deep/B.pm', data: 'legacy b\n' },
  { path: 'lib/MT/Empty.pm', data: '' },
  { path: 'mt-static/old/a.js', data: '/* old */\n' },
  { path: 'plugins/Old/config.yaml', data: 'name: Old\n' },
]

const newFiles = (): FixtureFile[] => [
  ...mtFiles('9.9.9'),
  { path: 'mt-new.cgi', data: '#!/usr/bin/perl\n# new\n', mode: 0o755 },
  { path: 'lib/MT/New.pm', data: 'new\n' },
  { path: 'lib/MT/Empty.pm', data: 'no longer empty\n' },
  { path: 'lib/MT/NewEmpty.pm', data: '' },
  { path: 'lib/MT/Fresh/Deep/C.pm', data: 'fresh\n' },
  { path: 'mt-static/new/b.js', data: '/* new */\n' },
  { path: 'plugins/New/config.yaml', data: 'name: New\n' },
]

describe.skipIf(!TEST_SERVERS_ENABLED)('実サーバーでの更新と復元', () => {
  const servers = [sftpServer, sftpPlainRenameServer, vsftpdServer, proftpdServer]

  for (const server of servers) {
    describe(server.name, () => {
      /** MT と mt-static を別々の場所に設置し、利用者のファイルも置く。 */
      async function installed(): Promise<{ fs: RemoteFs; root: string; layout: RemoteLayout; newPackage: LoadedPackage }> {
        const { fs, root } = await workOn(server)
        const layout = { mtDir: `${root}/cgi-bin/mt`, staticDir: `${root}/htdocs/mt-static` }
        // FTP の接続先は、利用者のホームディレクトリより上が見えない。mt-config.cgi には
        // サーバー上の本当のパスが書かれているので、接続上のパスとは先頭が違う。
        const realStaticDir = server.config.protocol === 'ftps' ? `/home/mt${layout.staticDir}` : layout.staticDir
        await installOn(fs, layout, oldFiles(), dir, {
          mtConfig: `CGIPath /cgi-bin/mt/\nStaticFilePath ${realStaticDir}\nDBPassword not-a-real-password\n`,
        })
        await putOn(fs, `${layout.mtDir}/plugins/Mine/config.yaml`, 'name: Mine\n', dir)
        await putOn(fs, `${layout.staticDir}/support/uploads/photo.jpg`, 'jpeg', dir)
        const newPackage = await makePackage(join(dir, 'new'), newFiles())
        return { fs, root, layout, newPackage }
      }

      it('更新すると新しいパッケージと同じ内容になり、復元すると更新前と同じ状態に戻る', async () => {
        const { fs, root, layout, newPackage } = await installed()
        const before = await snapshotOf(fs, root)
        const runDir = join(dir, 'run')

        const prepared = await prepareUpdate({ fs, mtDir: layout.mtDir, newPackage })
        expect(prepared.layout).toEqual(layout)
        expect(prepared.staticDirSource).toBe(server.config.protocol === 'ftps' ? 'config-mapped' : 'config')
        expect(prepared).toMatchObject({ remoteVersion: '9.9.8', newVersion: '9.9.9', oldManifestSource: 'server' })

        const result = await applyUpdate({
          fs,
          prepared,
          newPackage,
          runDir,
          concurrency: DEFAULT_CONCURRENCY[server.config.protocol],
        })

        expect(result).toMatchObject({ mismatches: [], warnings: [], restorable: true })
        const after = await snapshotOf(fs, root)
        const pathOf = (relativePath: string): string => remotePathFor(layout, relativePath)
        // 新しいパッケージのファイルは、すべて同じ内容で置かれている。
        for (const file of newFiles()) {
          expect(after[pathOf(file.path)]?.split(' ')[1], file.path).toBe(md5OfBuffer(Buffer.from(file.data)))
        }
        expect((await fs.readFile(pathOf('CHECKSUMS'))).toString()).toBe(checksumsOf(newFiles()))
        // 新しいパッケージに無いファイルと、空になったディレクトリは消えている。
        for (const gone of ['mt-old.cgi', 'lib/MT/Gone.pm', 'lib/MT/Legacy/Deep/B.pm', 'mt-static/old/a.js']) {
          expect(after[pathOf(gone)], gone).toBeUndefined()
        }
        expect(after[`${pathOf('lib/MT/Legacy')}/`]).toBeUndefined()
        expect(after[`${pathOf('plugins/Old')}/`]).toBeUndefined()
        // 置き換えたファイルのパーミッションは元のまま。新しい CGI は mt.cgi と同じ。
        expect(after[pathOf('mt.cgi')]).toMatch(/^700 /)
        expect(after[pathOf('mt-new.cgi')]).toMatch(/^700 /)
        expect(after[pathOf('lib/MT/New.pm')]).toMatch(/^644 /)
        // 利用者のファイルと mt-config.cgi には触れていない。
        for (const kept of ['plugins/Mine/config.yaml', 'mt-static/support/uploads/photo.jpg', 'mt-config.cgi']) {
          expect(after[pathOf(kept)], kept).toBe(before[pathOf(kept)])
        }
        // 一時ファイルを残していない。
        expect(Object.keys(after).filter((path) => path.includes('.mt-updater-tmp-'))).toEqual([])

        const restored = await restoreUpdate({ fs, runDir })

        expect(restored).toMatchObject({ skipped: [], checksums: 'restored', warnings: [] })
        expect(await snapshotOf(fs, root)).toEqual(before)
      })

      // 切れる時点をいくつか変えて確かめる。サーバーが操作を済ませた直後で、応答を受け取る前に
      // 切れた場合も、この中で起きる。
      it.each([
        ['verify', 2],
        ['upload', 1],
        ['upload', 4],
        ['upload', 8],
        ['remove', 1],
        ['remove', 3],
      ] as const)('更新の途中（%s の %i 件目）で接続が切れても、つなぎ直して最後まで進む', async (phase, count) => {
        const { fs, root, layout, newPackage } = await installed()
        const prepared = await prepareUpdate({ fs, mtDir: layout.mtDir, newPackage })
        let dropped = false
        const drop = (): void => {
          dropped = true
          dropConnections(fs)
        }

        const result = await applyUpdate({
          fs,
          prepared,
          newPackage,
          runDir: join(dir, 'run'),
          retryDelayMs: 20,
          onEvent: (event) => {
            if (!dropped && event.type === 'progress' && event.phase === phase && event.done === count) drop()
          },
        })

        expect(dropped).toBe(true)
        expect(result.restorable).toBe(true)
        const after = await snapshotOf(fs, root)
        for (const file of newFiles()) {
          expect(after[remotePathFor(layout, file.path)]?.split(' ')[1], file.path).toBe(
            md5OfBuffer(Buffer.from(file.data)),
          )
        }
        for (const gone of ['mt-old.cgi', 'lib/MT/Gone.pm', 'lib/MT/Legacy/Deep/B.pm', 'mt-static/old/a.js']) {
          expect(after[remotePathFor(layout, gone)], gone).toBeUndefined()
        }
        expect(after[remotePathFor(layout, 'mt.cgi')]).toMatch(/^700 /)
        expect(Object.keys(after).filter((path) => path.includes('.mt-updater-tmp-'))).toEqual([])
      })
    })
  }
})

/**
 * FTPS で、転送の途中で接続が切れても、手元のファイルを 2 回閉じないこと。
 *
 * 切れた後に、操作が応答を待ったまま止まったり、Node.js が異常終了したりしたことがある。
 * basic-ftp に手元のファイルを開かせると、切れたときに basic-ftp がファイルを閉じるが、読み出しは
 * 止めない。読み出しは閉じた後の番号を読もうとして失敗し、後始末でもう一度閉じる。その間に
 * つなぎ直した接続が同じ番号を使っていると、その接続を閉じてしまう。
 * 害が出るのは Linux で数回に 1 回なので、「2 回閉じたこと」を見つける（fd-watch.ts）。
 */
describe.skipIf(!TEST_SERVERS_ENABLED)('FTPS の転送の途中で接続が切れたときの、手元のファイルの後始末', () => {
  for (const server of [vsftpdServer, proftpdServer]) {
    it(`${server.name}：手元のファイルを 2 回閉じない`, async () => {
      const { fs, root } = await workOn(server)
      const size = 16 * 1024 * 1024
      const large = join(dir, 'large')
      await writeFile(large, randomBytes(size))
      await fs.upload(large, `${root}/large`)

      const watch = watchDoubleCloses()
      const outcomes: string[] = []
      /** 手元のファイルを読んでいる（書いている）最中に切る。 */
      const interrupted = async (kind: 'read' | 'write', transfer: () => Promise<void>): Promise<void> => {
        const io = duringLocalFileIo(kind, () => dropConnections(fs))
        try {
          await transfer()
          outcomes.push('finished')
        } catch {
          outcomes.push('interrupted')
        } finally {
          io.stop()
        }
      }
      for (let round = 0; round < 3; round++) {
        await interrupted('read', () => fs.upload(large, `${root}/up-${round}`))
        await interrupted('write', () => fs.download(`${root}/large`, join(dir, `down-${round}`)))
      }
      // 読み出しが後から閉じることがあるので、少し待ってから数える。
      await delay(100)

      expect(outcomes).toEqual(Array.from({ length: 6 }, () => 'interrupted'))
      expect(watch.stop()).toEqual([])
      // 切れた後も、続けて使える。
      await fs.upload(large, `${root}/after`)
      expect((await fs.stat(`${root}/after`))?.size).toBe(size)
    })
  }
})

const packagesDir = process.env.MT_PACKAGES_DIR
const packagesAvailable =
  packagesDir !== undefined &&
  ['MT-8.8.7.tar.gz', 'MT-8.8.8.tar.gz'].every((name) => existsSync(join(packagesDir, name)))

/**
 * 配布されている実物のパッケージを、実サーバーに設置して更新する。
 * パッケージを置いたディレクトリを MT_PACKAGES_DIR で指定したときだけ実行する。
 */
describe.skipIf(!TEST_SERVERS_ENABLED || !packagesAvailable)('実物の MT パッケージを実サーバーで更新する', () => {
  let packagesTemp: { dir: string; cleanup: () => Promise<void> }
  const packages = new Map<string, LoadedPackage>()

  beforeAll(async () => {
    packagesTemp = await makeTempDir()
    for (const version of ['8.8.7', '8.8.8']) {
      const archive = join(packagesDir as string, `MT-${version}.tar.gz`)
      packages.set(version, await loadPackage(archive, join(packagesTemp.dir, version)))
    }
  }, 120_000)
  afterAll(async () => {
    await packagesTemp.cleanup()
  })

  /** 名前・大きさ・パーミッションだけの、全体の一覧。 */
  async function listingOf(fs: RemoteFs, root: string): Promise<Record<string, string>> {
    const state: Record<string, string> = {}
    const walk = async (path: string): Promise<void> => {
      state[`${path}/`] = 'directory'
      const entries = await fs.list(path)
      for (const entry of entries) {
        if (entry.type !== 'directory') state[joinRemotePath(path, entry.name)] = `${entry.mode?.toString(8)} ${entry.size}`
      }
      await mapLimit(
        entries.filter((entry) => entry.type === 'directory'),
        2,
        (entry) => walk(joinRemotePath(path, entry.name)),
      )
    }
    await walk(root)
    return state
  }

  for (const server of [sftpServer, vsftpdServer, proftpdServer]) {
    it(
      `${server.name}：8.8.7 を設置し、8.8.8 に更新して、復元する`,
      async () => {
        const concurrency = DEFAULT_CONCURRENCY[server.config.protocol]
        const { fs, root } = await workOn(server, { connections: concurrency })
        const layout = { mtDir: `${root}/mt`, staticDir: `${root}/mt/mt-static` }
        const from = packages.get('8.8.7') as LoadedPackage
        const to = packages.get('8.8.8') as LoadedPackage

        // 8.8.7 を、パッケージのとおりに設置する。
        const paths = [...from.manifest.keys(), 'CHECKSUMS']
        for (const remoteDir of new Set(paths.map((path) => remoteDirname(remotePathFor(layout, path))))) {
          await fs.mkdir(remoteDir)
        }
        await mapLimit(paths, concurrency, async (path) => {
          await fs.upload(localPathOf(from, path), remotePathFor(layout, path))
          if (from.executables.has(path)) await fs.chmod(remotePathFor(layout, path), 0o755)
        })
        const before = await listingOf(fs, root)
        expect(Object.keys(before).filter((path) => !path.endsWith('/'))).toHaveLength(from.manifest.size + 1)

        const prepared = await prepareUpdate({ fs, mtDir: layout.mtDir, newPackage: to })
        expect(prepared).toMatchObject({ remoteVersion: '8.8.7', newVersion: '8.8.8', warnings: [] })
        const { plan } = prepared
        expect(plan.replace).toHaveLength(10)

        const runDir = join(dir, 'run')
        const result = await applyUpdate({ fs, prepared, newPackage: to, runDir, concurrency })

        expect(result).toMatchObject({ uploaded: 10, removed: 0, mismatches: [], warnings: [], restorable: true })
        const md5On = async (path: string): Promise<string> => md5OfBuffer(await fs.readFile(remotePathFor(layout, path)))
        for (const path of plan.replace) expect(await md5On(path), path).toBe(to.manifest.get(path))
        expect((await fs.readFile(remotePathFor(layout, 'CHECKSUMS'))).equals(await readFile(localPathOf(to, 'CHECKSUMS')))).toBe(
          true,
        )
        expect((await fs.stat(remotePathFor(layout, 'mt.cgi')))?.mode).toBe(0o755)

        await restoreUpdate({ fs, runDir, concurrency })

        for (const path of plan.replace) expect(await md5On(path), path).toBe(from.manifest.get(path))
        expect(await listingOf(fs, root)).toEqual(before)
      },
      600_000,
    )
  }
})

import type { RemoteFs } from '../../src/core/remote-fs.js'
import {
  connectRemote,
  isConnectError,
  type ConnectionConfig,
  type FtpsConfig,
  type SftpConfig,
} from '../../src/remote/index.js'

/**
 * Docker で動かすテスト用の接続先（test/docker/compose.yaml）。
 * `MT_UPDATER_TEST_SERVERS=1` のときだけ、これらを使うテストを実行する。
 */
export const TEST_SERVERS_ENABLED = process.env.MT_UPDATER_TEST_SERVERS === '1'

// compose.yaml と合わせる。テスト専用の値。
const HOST = '127.0.0.1'
const USERNAME = 'mt'
const PASSWORD = 'mt-updater-test-only'

export interface TestServer<Config extends ConnectionConfig = ConnectionConfig> {
  name: string
  /** テストが自由に使える、接続上のディレクトリ */
  home: string
  /** 既にあるファイルへの改名で、上書きするか */
  renameOverwrites: boolean
  /** 承認済みのフィンガープリントを含まない設定 */
  config: Config
}

export const sftpServer: TestServer<SftpConfig> = {
  name: 'SFTP（OpenSSH）',
  home: `/home/${USERNAME}`,
  renameOverwrites: true,
  config: {
    protocol: 'sftp',
    host: HOST,
    port: 42022,
    username: USERNAME,
    auth: { type: 'password', password: PASSWORD },
  },
}

/** 同じサーバーを、上書きできる改名（OpenSSH の拡張）を使わずに操作する。 */
export const sftpPlainRenameServer: TestServer<SftpConfig> = {
  ...sftpServer,
  name: 'SFTP（上書きの改名を使わない）',
  renameOverwrites: false,
  config: { ...sftpServer.config, posixRename: false },
}

export const vsftpdServer: TestServer<FtpsConfig> = {
  name: 'FTPS（vsftpd）',
  home: '/',
  renameOverwrites: true,
  config: { protocol: 'ftps', host: HOST, port: 42121, username: USERNAME, password: PASSWORD },
}

/** 暗黙的 FTPS。同じ接続元からの同時接続は 2 本まで。 */
export const vsftpdImplicitServer: TestServer<FtpsConfig> = {
  name: 'FTPS（vsftpd・暗黙的）',
  home: '/',
  renameOverwrites: true,
  config: { protocol: 'ftps', host: HOST, port: 42990, username: USERNAME, password: PASSWORD, implicit: true },
}

export const proftpdServer: TestServer<FtpsConfig> = {
  name: 'FTPS（ProFTPD）',
  home: '/',
  renameOverwrites: true,
  config: { protocol: 'ftps', host: HOST, port: 42021, username: USERNAME, password: PASSWORD },
}

const approved = new Map<string, string>()

/**
 * 利用者が画面で行うのと同じ手順で、サーバーが示したフィンガープリントを承認した設定を作る。
 * 1 回目の接続は「未承認」で断られ、そのエラーがフィンガープリントを運んでくる。
 */
export async function approvedConfigOf<Config extends ConnectionConfig>(server: TestServer<Config>): Promise<Config> {
  const key = `${server.config.protocol}:${server.config.port}`
  let fingerprint = approved.get(key)
  if (fingerprint === undefined) {
    const error = await connectRemote(server.config).then(
      async (fs) => {
        await fs.close()
        return new Error(`${server.name}: 承認していないのに接続できてしまいました`)
      },
      (reason: unknown) => reason,
    )
    if (!isConnectError(error) || error.fingerprint === undefined) throw error
    fingerprint = error.fingerprint
    approved.set(key, fingerprint)
  }
  return server.config.protocol === 'sftp'
    ? { ...server.config, trustedHostKey: fingerprint }
    : { ...server.config, trustedCertificate: fingerprint }
}

export async function connectTo(server: TestServer, overrides: object = {}): Promise<RemoteFs> {
  return connectRemote({ ...(await approvedConfigOf(server)), ...overrides } as ConnectionConfig)
}

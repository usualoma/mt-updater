import type { RemoteFs } from '../core/remote-fs.js'
import type { ConnectionConfig } from './config.js'
import { connectFtps } from './ftps.js'
import { connectSftp } from './sftp.js'

export { DEFAULT_CONCURRENCY, MAX_CONCURRENCY } from './config.js'
export type { ConnectionConfig, FtpsConfig, Protocol, SftpAuth, SftpConfig } from './config.js'
export { ConnectError, isConnectError } from './errors.js'
export type { ConnectErrorCode } from './errors.js'
export { connectFtps, FtpsRemoteFs } from './ftps.js'
export { connectSftp, hostKeyFingerprint, SftpRemoteFs } from './sftp.js'

/**
 * 接続先につなぐ。相手を確かめられない（ホスト鍵・証明書が未承認）、認証できない、
 * 届かない、のどれでも `ConnectError` を投げる。平文の FTP には対応しない。
 */
export function connectRemote(config: ConnectionConfig): Promise<RemoteFs> {
  return config.protocol === 'sftp' ? connectSftp(config) : connectFtps(config)
}

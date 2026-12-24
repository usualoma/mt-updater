/**
 * 接続先の指定。パスワードとパスフレーズは、接続を保つあいだメモリに持つだけで、
 * ここからファイルやログに書き出すことはしない。
 */
export type ConnectionConfig = SftpConfig | FtpsConfig

export type Protocol = ConnectionConfig['protocol']

export interface SftpConfig {
  protocol: 'sftp'
  host: string
  /** 既定は 22 */
  port?: number
  username: string
  auth: SftpAuth
  /**
   * 利用者が承認したホスト鍵のフィンガープリント（`SHA256:...`。`ssh-keygen -l` と同じ形）。
   * 未指定、またはサーバーの鍵と違うときは接続しない。
   */
  trustedHostKey?: string
  /** 接続と応答を待つ時間。既定は 20 秒。 */
  timeoutMs?: number
  /**
   * false にすると、上書きできる改名（OpenSSH の拡張）を使わない。
   * 上書きを拒むサーバーと同じ動きになるので、その場合の処理を確かめるために使う。
   */
  posixRename?: boolean
}

export type SftpAuth =
  | { type: 'password'; password: string }
  | { type: 'key'; privateKey: string | Buffer; passphrase?: string }
  /** ssh-agent。`socket` を省くと環境変数 SSH_AUTH_SOCK（Windows では OpenSSH の agent）を使う。 */
  | { type: 'agent'; socket?: string }

export interface FtpsConfig {
  protocol: 'ftps'
  host: string
  /** 既定は、明示的 FTPS が 21、暗黙的 FTPS が 990 */
  port?: number
  username: string
  password: string
  /** true なら暗黙的 FTPS（接続した時点で TLS を始める）。既定は明示的 FTPS（AUTH TLS）。 */
  implicit?: boolean
  /**
   * 利用者が承認した証明書のフィンガープリント（SHA-256。`AA:BB:...` の形）。
   * 証明書が通常の検証を通るときは使わない。通らないときは、これと一致する場合だけ接続する。
   */
  trustedCertificate?: string
  /** 追加で信頼する認証局の証明書（PEM）。社内の認証局で発行した証明書を使うサーバー向け。 */
  ca?: string | Buffer
  /** 同時に開く接続の数。既定は 3。サーバーに拒否されたら自動で減らす。 */
  connections?: number
  /** 接続数を減らしたときに呼ばれる。 */
  onConnectionLimit?: (limit: number) => void
  /** 接続と応答を待つ時間。既定は 30 秒。 */
  timeoutMs?: number
}

/** 同時に処理するファイル数の既定値。SFTP は 1 本の接続に並べ、FTPS は接続を複数開く。 */
export const DEFAULT_CONCURRENCY: Record<Protocol, number> = { sftp: 8, ftps: 3 }

export const MAX_CONCURRENCY = 8

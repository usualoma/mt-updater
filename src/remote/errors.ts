export type ConnectErrorCode =
  /** SFTP：承認していないホスト鍵。`fingerprint` を利用者に見せて、承認を求める。 */
  | 'HOST_KEY_UNKNOWN'
  /** SFTP：承認したものと違うホスト鍵。接続しない。 */
  | 'HOST_KEY_CHANGED'
  /** FTPS：証明書が通常の検証を通らない。`fingerprint` と `reason` を見せて、承認を求める。 */
  | 'CERTIFICATE_UNTRUSTED'
  /** FTPS：検証を通らず、承認したものとも違う証明書。接続しない。 */
  | 'CERTIFICATE_CHANGED'
  /** FTPS：サーバーが TLS に対応していない。平文の FTP には切り替えない。 */
  | 'TLS_UNAVAILABLE'
  /** ユーザー名・パスワード・鍵を受け付けてもらえなかった */
  | 'AUTH_FAILED'
  /** 秘密鍵が暗号化されているのに、パスフレーズが無い */
  | 'KEY_PASSPHRASE_REQUIRED'
  /** 秘密鍵を読めない（形式が違う、パスフレーズが違う） */
  | 'KEY_INVALID'
  /** ssh-agent に接続できない */
  | 'AGENT_UNAVAILABLE'
  /** サーバーに届かない（名前を引けない、拒否された、時間切れ） */
  | 'UNREACHABLE'
  /** その他 */
  | 'FAILED'

export interface ConnectErrorDetails {
  /** サーバーが示したホスト鍵・証明書のフィンガープリント */
  fingerprint?: string | undefined
  /** 承認済みだったフィンガープリント */
  expected?: string | undefined
  /** ホスト鍵の種類（`ssh-ed25519` など） */
  keyType?: string | undefined
  /** 証明書が検証を通らなかった理由（Node.js のエラーコード） */
  reason?: string | undefined
  cause?: unknown
}

/** 接続できなかった。接続先には何も書き込んでいない。 */
export class ConnectError extends Error {
  readonly fingerprint: string | undefined
  readonly expected: string | undefined
  readonly keyType: string | undefined
  readonly reason: string | undefined

  constructor(
    readonly code: ConnectErrorCode,
    message: string,
    details: ConnectErrorDetails = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'ConnectError'
    this.fingerprint = details.fingerprint
    this.expected = details.expected
    this.keyType = details.keyType
    this.reason = details.reason
  }
}

export function isConnectError(error: unknown, code?: ConnectErrorCode): error is ConnectError {
  return error instanceof ConnectError && (code === undefined || error.code === code)
}

/** ネットワークの問題を表す Node.js のエラーコード。 */
const NETWORK_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'ENETUNREACH',
  'ENETDOWN',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EADDRNOTAVAIL',
])

export function isNetworkErrorCode(code: unknown): boolean {
  return typeof code === 'string' && NETWORK_ERROR_CODES.has(code)
}

/** サーバーへの接続そのものができなかった、というエラーか。 */
export function isUnreachableError(error: unknown): boolean {
  const { code, syscall } = error as { code?: unknown; syscall?: unknown }
  return isNetworkErrorCode(code) || syscall === 'connect' || syscall === 'getaddrinfo'
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

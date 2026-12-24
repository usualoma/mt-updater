/**
 * 接続先のファイル操作。SFTP と FTPS の実装がこのインターフェースを満たし、
 * 更新・復元の処理はこれだけを通じてサーバーに触れる。
 *
 * パスはすべて接続上の絶対パス（`/` 始まり、区切りは `/`）。
 */
export interface RemoteFs {
  /** 無ければ null。 */
  stat(path: string): Promise<RemoteStat | null>
  /** ディレクトリの直下の一覧。`.` と `..` は含まない。 */
  list(path: string): Promise<RemoteEntry[]>
  /** 小さなファイル（CHECKSUMS、mt-config.cgi、lib/MT.pm）をメモリに読む。 */
  readFile(path: string): Promise<Buffer>
  /** 手元のファイルにダウンロードする。手元の親ディレクトリは呼び出し側が用意する。 */
  download(path: string, localPath: string): Promise<void>
  /** 手元のファイルをアップロードする。接続先の親ディレクトリは呼び出し側が用意する。 */
  upload(localPath: string, path: string): Promise<void>
  /**
   * 改名する。`to` が既にあるとき、上書きするか `EEXIST` で失敗するかはサーバーによる。
   */
  rename(from: string, to: string): Promise<void>
  /** ファイルを削除する。 */
  remove(path: string): Promise<void>
  /** ディレクトリを作る。親が無ければ親も作る。既にあれば何もしない。 */
  mkdir(path: string): Promise<void>
  /**
   * 空のディレクトリを削除する。空でなければ `ENOTEMPTY`。
   *
   * 中身ごと消す実装にしてはいけない。更新と復元は、利用者のファイルが残っているディレクトリが
   * 「空でないので消えない」ことを当てにしている。
   */
  rmdir(path: string): Promise<void>
  /** パーミッションを変える。サーバーが対応していなければ `ENOTSUP`。 */
  chmod(path: string, mode: number): Promise<void>
  close(): Promise<void>

  /**
   * 接続した直後にいるディレクトリ（ログインした利用者のホームなど）。
   * MT の場所を画面で選ぶときの出発点にする。分からない接続先では実装しない。
   */
  homeDirectory?(): Promise<string>
}

export interface RemoteStat {
  type: 'file' | 'directory' | 'other'
  size: number
  /** パーミッション（下位 9 ビット）。サーバーから得られなければ undefined。 */
  mode: number | undefined
}

export interface RemoteEntry extends RemoteStat {
  name: string
}

export type RemoteFsErrorCode =
  /** 対象が無い */
  | 'ENOENT'
  /** 既にある */
  | 'EEXIST'
  /** ディレクトリが空でない */
  | 'ENOTEMPTY'
  /** 権限が無い */
  | 'EACCES'
  /** サーバーがその操作に対応していない */
  | 'ENOTSUP'
  /** 接続が切れた、または確立できない */
  | 'ECONNECTION'
  /** その他 */
  | 'EUNKNOWN'

export class RemoteFsError extends Error {
  constructor(
    readonly code: RemoteFsErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'RemoteFsError'
  }
}

export function isRemoteFsError(error: unknown, code?: RemoteFsErrorCode): error is RemoteFsError {
  return error instanceof RemoteFsError && (code === undefined || error.code === code)
}

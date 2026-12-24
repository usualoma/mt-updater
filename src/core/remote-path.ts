/** 接続上のパスを正規化する。結果は `/` 始まりで、末尾に `/` を付けない（ルートは `/`）。 */
export function normalizeRemotePath(path: string): string {
  const segments: string[] = []
  for (const segment of path.replaceAll('\\', '/').split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') segments.pop()
    else segments.push(segment)
  }
  return `/${segments.join('/')}`
}

export function joinRemotePath(base: string, ...rest: string[]): string {
  return normalizeRemotePath([base, ...rest].join('/'))
}

/** 親ディレクトリ。ルートの親はルート。 */
export function remoteDirname(path: string): string {
  const normalized = normalizeRemotePath(path)
  const index = normalized.lastIndexOf('/')
  return index <= 0 ? '/' : normalized.slice(0, index)
}

const STATIC_PREFIX = 'mt-static/'

/** 更新先の場所。mt-static は MT のディレクトリの外に置かれていることがある。 */
export interface RemoteLayout {
  /** MT を設置したディレクトリ */
  mtDir: string
  /** mt-static の実際の場所 */
  staticDir: string
}

/** CHECKSUMS に載っている相対パスが、接続上のどこにあたるかを返す。 */
export function remotePathFor(layout: RemoteLayout, relativePath: string): string {
  if (relativePath.startsWith(STATIC_PREFIX)) {
    return joinRemotePath(layout.staticDir, relativePath.slice(STATIC_PREFIX.length))
  }
  return joinRemotePath(layout.mtDir, relativePath)
}

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'

/**
 * パッケージのルートからの相対パス（区切りは `/`）から MD5（16 進 32 桁・小文字）への対応。
 * MT の CHECKSUMS ファイルと同じ内容を表す。
 */
export type Manifest = Map<string, string>

/** CHECKSUMS 自身は一覧に載らない。 */
export const CHECKSUMS_FILE = 'CHECKSUMS'

/**
 * パッケージに入っているのに、CHECKSUMS には載らないファイル（CHECKSUMS 自身を除く）。
 *
 * PLUGIN_VERSIONS は MT 9 から入った、同梱プラグインのバージョンの一覧。プラグインの一覧の画面が
 * これと実際のバージョンを比べるので、古いまま残すと、同梱プラグインが「変更あり」と表示される。
 *
 * 更新の対象にするため、一覧には内容から計算した MD5 で加える（パッケージは `loadPackage`、
 * 接続先は `prepareUpdate`）。
 */
export const UNLISTED_FILES: readonly string[] = ['PLUGIN_VERSIONS']

export class ChecksumsFormatError extends Error {
  constructor(
    message: string,
    /** 問題のあった行（1 始まり） */
    readonly line: number,
  ) {
    super(`CHECKSUMS の ${line} 行目: ${message}`)
    this.name = 'ChecksumsFormatError'
  }
}

/**
 * 相対パスとして安全でない理由を返す。安全なら undefined。
 *
 * CHECKSUMS のパスはそのままサーバー上の削除・上書きの対象になるので、
 * ルートの外を指せる書き方は受け付けない。
 */
export function unsafeRelativePathReason(path: string): string | undefined {
  if (path === '') return 'パスが空です'
  if (/[\x00-\x1f\x7f]/.test(path)) return '制御文字が含まれています'
  if (path.includes('\\')) return '\\ が含まれています'
  if (path.startsWith('/')) return '絶対パスです'
  if (/^[A-Za-z]:/.test(path)) return 'ドライブ名が含まれています'
  for (const segment of path.split('/')) {
    if (segment === '') return '空の階層が含まれています'
    if (segment === '.' || segment === '..') return `${segment} が含まれています`
  }
  return undefined
}

/**
 * CHECKSUMS の内容を読む。書式は MT::Util::Checksums と同じ `MD5<TAB>パス`。
 * `#` で始まる行と空行は読み飛ばす。同じパスが複数あれば後の行が有効。
 */
export function parseChecksums(content: string | Uint8Array): Manifest {
  const text = typeof content === 'string' ? content : Buffer.from(content).toString('utf8')
  const manifest: Manifest = new Map()
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? '').replace(/\r$/, '')
    if (line.startsWith('#') || /^\s*$/.test(line)) continue

    const tab = line.indexOf('\t')
    if (tab === -1) throw new ChecksumsFormatError('タブ区切りではありません', i + 1)
    const md5 = line.slice(0, tab).toLowerCase()
    const path = line.slice(tab + 1)
    if (!/^[0-9a-f]{32}$/.test(md5)) throw new ChecksumsFormatError('MD5 の形式が不正です', i + 1)
    const reason = unsafeRelativePathReason(path)
    if (reason) throw new ChecksumsFormatError(`パスが不正です（${reason}）`, i + 1)
    if (path === CHECKSUMS_FILE) continue

    manifest.set(path, md5)
  }
  return manifest
}

/** 一覧を CHECKSUMS の書式にする。行はパスの昇順。 */
export function formatChecksums(manifest: Manifest): string {
  return [...manifest.keys()]
    .sort(comparePaths)
    .map((path) => `${manifest.get(path)}\t${path}\n`)
    .join('')
}

/** パスの並び順。ロケールに依存しない。 */
export function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

export function md5OfBuffer(data: Uint8Array): string {
  return createHash('md5').update(data).digest('hex')
}

export async function md5OfFile(path: string): Promise<string> {
  const hash = createHash('md5')
  await pipeline(createReadStream(path), hash)
  return hash.digest('hex')
}

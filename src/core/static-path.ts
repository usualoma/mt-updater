import { comparePaths, type Manifest } from './checksums.js'
import type { RemoteFs } from './remote-fs.js'
import { joinRemotePath, normalizeRemotePath } from './remote-path.js'

/**
 * mt-config.cgi の内容から StaticFilePath の値だけを取り出す。無ければ undefined。
 *
 * mt-config.cgi にはデータベースのパスワードが入っているので、呼び出し側は内容を
 * 保存もログ出力もせず、この関数の戻り値だけを使うこと。
 *
 * 読み方は MT::ConfigMgr と同じ（`#` 始まりはコメント、項目名は大文字小文字を区別しない、
 * 同じ項目が複数あれば後の行が有効）。
 */
export function parseStaticFilePath(mtConfig: string | Uint8Array): string | undefined {
  const text = typeof mtConfig === 'string' ? mtConfig : Buffer.from(mtConfig).toString('utf8')
  let value: string | undefined
  for (const rawLine of text.split('\n')) {
    const line = rawLine.replace(/\r$/, '')
    if (line.startsWith('#')) continue
    const match = line.match(/^\s*(\S+)\s+(.*?)\s*$/)
    if (!match || match[1]?.toLowerCase() !== 'staticfilepath' || !match[2]) continue
    value = match[2]
  }
  return value
}

/**
 * mt-static の場所を確かめるために存在を調べるファイルを、一覧から選ぶ。
 * 戻り値は mt-static からの相対パス。
 */
export function pickStaticProbes(manifest: Manifest, count = 3): string[] {
  const prefix = 'mt-static/'
  const candidates = [...manifest.keys()]
    .filter((path) => path.startsWith(prefix))
    .map((path) => path.slice(prefix.length))
    // 階層の浅いファイル（mt.js など）を優先する。
    .sort((a, b) => a.split('/').length - b.split('/').length || comparePaths(a, b))
  return candidates.slice(0, count)
}

export interface ResolvedStaticDir {
  /** 接続上の mt-static の場所 */
  path: string
  /**
   * どうやって決まったか。
   * - `config`: StaticFilePath がそのまま通った
   * - `config-mapped`: StaticFilePath の先頭を削った場所で見つかった
   * - `default`: StaticFilePath が無く、MT のディレクトリ直下の mt-static
   */
  source: 'config' | 'config-mapped' | 'default'
}

export interface ResolveStaticDirOptions {
  /** 接続上の MT のディレクトリ */
  mtDir: string
  /** mt-config.cgi の StaticFilePath（無ければ undefined） */
  staticFilePath: string | undefined
  /** 存在を調べるファイル（mt-static からの相対パス）。`pickStaticProbes` で選ぶ。 */
  probes: string[]
}

/**
 * 接続上の mt-static の場所を決める。見つからなければ null（利用者に入力を求める）。
 *
 * StaticFilePath はサーバー内の絶対パスなので、接続上のパスとは先頭が違うことがある
 * （`/home/user/www/mt-static` が接続上は `/www/mt-static` など）。そのまま試し、
 * 無ければ先頭の階層を 1 つずつ削って、既知のファイルがある最初の場所を採用する。
 */
export async function resolveStaticDir(
  fs: RemoteFs,
  options: ResolveStaticDirOptions,
): Promise<ResolvedStaticDir | null> {
  const { mtDir, staticFilePath, probes } = options

  if (staticFilePath === undefined) {
    const path = joinRemotePath(mtDir, 'mt-static')
    return (await looksLikeStaticDir(fs, path, probes)) ? { path, source: 'default' } : null
  }

  const candidates = staticDirCandidates(mtDir, staticFilePath)
  for (const [index, path] of candidates.entries()) {
    if (await looksLikeStaticDir(fs, path, probes)) {
      return { path, source: index === 0 ? 'config' : 'config-mapped' }
    }
  }
  return null
}

/** StaticFilePath から、接続上の候補を試す順に並べる。 */
export function staticDirCandidates(mtDir: string, staticFilePath: string): string[] {
  const unified = staticFilePath.replaceAll('\\', '/')
  // 相対パスの StaticFilePath は MT のディレクトリからの相対として扱う。
  const isAbsolute = unified.startsWith('/') || /^[A-Za-z]:\//.test(unified)
  if (!isAbsolute) return [joinRemotePath(mtDir, unified)]

  const full = normalizeRemotePath(unified.replace(/^[A-Za-z]:/, ''))
  const segments = full.split('/').filter((segment) => segment !== '')
  const candidates: string[] = []
  for (let skip = 0; skip < segments.length; skip++) {
    candidates.push(`/${segments.slice(skip).join('/')}`)
  }
  return candidates
}

/**
 * `path` が mt-static に見えるか。`probes` のどれかがファイルとしてあれば mt-static とみなす。
 * `probes` が空のときは、ディレクトリがあるかどうかだけで判断する。
 */
export async function looksLikeStaticDir(fs: RemoteFs, path: string, probes: string[]): Promise<boolean> {
  if (probes.length === 0) {
    return (await fs.stat(path))?.type === 'directory'
  }
  for (const probe of probes) {
    if ((await fs.stat(joinRemotePath(path, probe)))?.type === 'file') return true
  }
  return false
}

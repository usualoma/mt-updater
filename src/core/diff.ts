import { comparePaths, type Manifest } from './checksums.js'

/**
 * 新旧の一覧を比べて決まる更新内容。パスはどれもパッケージのルートからの相対パスで、昇順。
 *
 * どちらの一覧にも載っていないファイルはここに現れないので、更新では触られない。
 */
export interface UpdatePlan {
  /** 両方にあってハッシュが違う。アップロードして置き換える。 */
  replace: string[]
  /** 新しい側にだけある。アップロードする。 */
  add: string[]
  /** 古い側にだけある。削除する。 */
  remove: string[]
  /** 両方にあってハッシュが同じ。何もしない。 */
  unchangedCount: number
}

/**
 * 一覧に載っていても決して触らないファイル。
 *
 * mt-config.cgi にはデータベースのパスワードが入っている。配布物の CHECKSUMS には載らないが、
 * 設置済みのディレクトリをまとめたものが「旧パッケージ」として指定されると一覧に入りうる。
 * そのままでは削除対象になり、バックアップとして手元に保存されてしまうので、ここで除く。
 */
const PROTECTED_PATHS: ReadonlySet<string> = new Set(['mt-config.cgi'])

export function isProtectedPath(relativePath: string): boolean {
  return PROTECTED_PATHS.has(relativePath)
}

export function planUpdate(oldManifest: Manifest, newManifest: Manifest): UpdatePlan {
  const replace: string[] = []
  const add: string[] = []
  const remove: string[] = []
  let unchangedCount = 0

  for (const [path, md5] of newManifest) {
    if (isProtectedPath(path)) continue
    const oldMd5 = oldManifest.get(path)
    if (oldMd5 === undefined) add.push(path)
    else if (oldMd5 !== md5) replace.push(path)
    else unchangedCount++
  }
  for (const path of oldManifest.keys()) {
    if (!newManifest.has(path) && !isProtectedPath(path)) remove.push(path)
  }

  replace.sort(comparePaths)
  add.sort(comparePaths)
  remove.sort(comparePaths)
  return { replace, add, remove, unchangedCount }
}

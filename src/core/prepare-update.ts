import {
  CHECKSUMS_FILE,
  ChecksumsFormatError,
  md5OfBuffer,
  parseChecksums,
  UNLISTED_FILES,
  type Manifest,
} from './checksums.js'
import { planUpdate, type UpdatePlan } from './diff.js'
import { compareMtVersions, parseMtVersion } from './mt-version.js'
import type { LoadedPackage } from './package.js'
import { isRemoteFsError, type RemoteFs } from './remote-fs.js'
import { joinRemotePath, normalizeRemotePath, type RemoteLayout } from './remote-path.js'
import {
  looksLikeStaticDir,
  parseStaticFilePath,
  pickStaticProbes,
  resolveStaticDir,
  type ResolvedStaticDir,
} from './static-path.js'

export type PrepareErrorCode =
  /** 接続先のディレクトリに Movable Type が無い */
  | 'NOT_MT_DIRECTORY'
  /** 接続先の CHECKSUMS を読めない */
  | 'INVALID_REMOTE_CHECKSUMS'
  /** 接続先に CHECKSUMS が無いので、設置済みのバージョンのパッケージが要る */
  | 'OLD_PACKAGE_REQUIRED'
  /** 指定された旧パッケージが、設置済みのものと違う */
  | 'OLD_PACKAGE_MISMATCH'
  /** mt-static の場所が分からない */
  | 'STATIC_DIR_NOT_FOUND'

export interface PrepareErrorDetails {
  /** 接続先の lib/MT.pm から読み取ったバージョン */
  remoteVersion?: string
  /** 指定された旧パッケージのバージョン */
  packageVersion?: string
  /** mt-config.cgi の StaticFilePath（この 1 項目だけ。ほかの内容は含めない） */
  staticFilePath?: string
}

export class PrepareError extends Error {
  constructor(
    readonly code: PrepareErrorCode,
    message: string,
    readonly details: PrepareErrorDetails = {},
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'PrepareError'
  }
}

/** 確認画面で、チェックを入れて承認してもらう警告。 */
export type UpdateWarning =
  /** 設置済みのものより古いバージョンに更新しようとしている */
  | { type: 'downgrade'; from: string; to: string }
  /** plugins／addons 直下のディレクトリが、丸ごと削除される */
  | { type: 'directory-removed'; directory: string; fileCount: number }

export interface PrepareUpdateOptions {
  fs: RemoteFs
  /** 接続上の MT のディレクトリ */
  mtDir: string
  newPackage: LoadedPackage
  /** 接続先に CHECKSUMS が無いときに使う、設置済みのバージョンのパッケージ */
  oldPackage?: LoadedPackage
  /** 利用者が指定した mt-static の場所。指定があれば自動判定より優先する。 */
  staticDir?: string
}

/** 更新の前に、接続先を調べて決めた内容。確認画面に出し、そのまま `applyUpdate` に渡す。 */
export interface PreparedUpdate {
  layout: RemoteLayout
  /** mt-static の場所がどうやって決まったか */
  staticDirSource: ResolvedStaticDir['source'] | 'user'
  /** 設置済みのファイルの一覧 */
  oldManifest: Manifest
  /** `server` は接続先の CHECKSUMS、`package` は旧パッケージ */
  oldManifestSource: 'server' | 'package'
  /** 接続先の CHECKSUMS の内容。無ければ undefined。 */
  remoteChecksums: Buffer | undefined
  remoteVersion: string | undefined
  newVersion: string | undefined
  plan: UpdatePlan
  warnings: UpdateWarning[]
}

/**
 * 接続先を調べて、更新の内容を決める。接続先には何も書き込まない。
 */
export async function prepareUpdate(options: PrepareUpdateOptions): Promise<PreparedUpdate> {
  const { fs, newPackage, oldPackage } = options
  const mtDir = normalizeRemotePath(options.mtDir)

  // 途中で止まった更新をやり直すときは、接続先が更新の途中の状態になっている。
  // その状態でも同じ判定になるよう、ここでは更新の最後まで変わらないものを頼りにする。
  const mtPm = await readIfExists(fs, joinRemotePath(mtDir, 'lib/MT.pm'))
  const remoteChecksums = await readIfExists(fs, joinRemotePath(mtDir, CHECKSUMS_FILE))
  if (!mtPm && !remoteChecksums) {
    throw new PrepareError(
      'NOT_MT_DIRECTORY',
      `${mtDir} に Movable Type が見つかりません（lib/MT.pm も CHECKSUMS もありません）。`,
    )
  }
  const remoteVersion = mtPm ? parseMtVersion(mtPm) : undefined

  let oldManifest: Manifest
  let oldManifestSource: PreparedUpdate['oldManifestSource']
  if (remoteChecksums) {
    // 新しい CHECKSUMS を置くのは更新の最後なので、途中で止まっていれば古いままになっている。
    oldManifest = parseRemoteChecksums(remoteChecksums)
    oldManifestSource = 'server'
    await addUnlistedRemoteFiles(fs, mtDir, oldManifest)
  } else if (!mtPm) {
    throw new PrepareError('NOT_MT_DIRECTORY', `${mtDir} に Movable Type が見つかりません（lib/MT.pm がありません）。`)
  } else if (oldPackage) {
    // 旧パッケージの取り違えを防ぐ。lib/MT.pm にはバージョンが書かれているので、
    // これが一致しなければ別のバージョン（または別の製品）のパッケージ。
    // 新しい側と一致するのは、前回の更新が lib/MT.pm を置いた後で止まった場合。
    const installed = md5OfBuffer(mtPm)
    const known = [oldPackage.manifest.get('lib/MT.pm'), newPackage.manifest.get('lib/MT.pm')]
    if (!known.includes(installed)) {
      throw new PrepareError(
        'OLD_PACKAGE_MISMATCH',
        '指定されたパッケージは、設置済みの Movable Type と一致しません。' +
          (remoteVersion ? `設置済みのバージョンは ${remoteVersion} です。` : ''),
        withDefined({ remoteVersion, packageVersion: oldPackage.version }),
      )
    }
    oldManifest = oldPackage.manifest
    oldManifestSource = 'package'
  } else {
    throw new PrepareError(
      'OLD_PACKAGE_REQUIRED',
      '接続先に CHECKSUMS がありません。設置済みのバージョン' +
        (remoteVersion ? `（${remoteVersion}）` : '') +
        'のパッケージを指定してください。',
      withDefined({ remoteVersion }),
    )
  }

  const { staticDir, staticDirSource } = await locateStaticDir(fs, mtDir, oldManifest, options.staticDir)

  const plan = planUpdate(oldManifest, newPackage.manifest)
  return {
    layout: { mtDir, staticDir },
    staticDirSource,
    oldManifest,
    oldManifestSource,
    remoteChecksums,
    remoteVersion,
    newVersion: newPackage.version,
    plan,
    warnings: findWarnings(oldManifest, newPackage.manifest, remoteVersion, newPackage.version),
  }
}

async function readIfExists(fs: RemoteFs, path: string): Promise<Buffer | undefined> {
  try {
    return await fs.readFile(path)
  } catch (error) {
    if (isRemoteFsError(error, 'ENOENT')) return undefined
    throw error
  }
}

function parseRemoteChecksums(content: Buffer): Manifest {
  try {
    return parseChecksums(content)
  } catch (error) {
    if (!(error instanceof ChecksumsFormatError)) throw error
    throw new PrepareError(
      'INVALID_REMOTE_CHECKSUMS',
      `接続先の CHECKSUMS を読めません（${error.message}）。`,
      {},
      { cause: error },
    )
  }
}

/**
 * CHECKSUMS に載らないファイル（PLUGIN_VERSIONS）が接続先にあれば、その内容で一覧に加える。
 *
 * 古い内容の記録がどこにも無いので、これだけは接続先の今の内容を見る。途中で止まった更新を
 * やり直すときに置き換えが済んでいれば「変更なし」になるが、実行記録には最初の計画と
 * バックアップが残っているので、復元では元に戻る。
 */
async function addUnlistedRemoteFiles(fs: RemoteFs, mtDir: string, manifest: Manifest): Promise<void> {
  for (const path of UNLISTED_FILES) {
    if (manifest.has(path)) continue
    const content = await readIfExists(fs, joinRemotePath(mtDir, path))
    if (content) manifest.set(path, md5OfBuffer(content))
  }
}

async function locateStaticDir(
  fs: RemoteFs,
  mtDir: string,
  oldManifest: Manifest,
  specified: string | undefined,
): Promise<{ staticDir: string; staticDirSource: PreparedUpdate['staticDirSource'] }> {
  // 設置済みのはずのファイルがあるかどうかで、mt-static の場所を確かめる。
  const probes = pickStaticProbes(oldManifest)

  if (specified !== undefined) {
    const staticDir = normalizeRemotePath(specified)
    if (await looksLikeStaticDir(fs, staticDir, probes)) return { staticDir, staticDirSource: 'user' }
    throw new PrepareError('STATIC_DIR_NOT_FOUND', `${staticDir} に mt-static が見つかりません。`)
  }

  // mt-config.cgi にはデータベースのパスワードが入っている。メモリ上で StaticFilePath の値だけを
  // 取り出し、内容は保存もログ出力もしない（エラーにも含めない）。
  const mtConfig = await readIfExists(fs, joinRemotePath(mtDir, 'mt-config.cgi'))
  const staticFilePath = mtConfig ? parseStaticFilePath(mtConfig) : undefined

  const resolved = await resolveStaticDir(fs, { mtDir, staticFilePath, probes })
  if (resolved) return { staticDir: resolved.path, staticDirSource: resolved.source }
  throw new PrepareError(
    'STATIC_DIR_NOT_FOUND',
    'mt-static の場所が分かりません。接続上の場所を指定してください。',
    withDefined({ staticFilePath }),
  )
}

function findWarnings(
  oldManifest: Manifest,
  newManifest: Manifest,
  remoteVersion: string | undefined,
  newVersion: string | undefined,
): UpdateWarning[] {
  const warnings: UpdateWarning[] = []
  if (remoteVersion && newVersion && compareMtVersions(newVersion, remoteVersion) < 0) {
    warnings.push({ type: 'downgrade', from: remoteVersion, to: newVersion })
  }

  // plugins/Foo や addons/Foo.pack が丸ごと無くなる更新は、同梱が外れたプラグインを消すことになる。
  const bundleOf = (path: string): string | undefined => path.match(/^(?:plugins|addons)\/[^/]+(?=\/)/)?.[0]
  const kept = new Set<string>()
  for (const path of newManifest.keys()) {
    const bundle = bundleOf(path)
    if (bundle) kept.add(bundle)
  }
  const removed = new Map<string, number>()
  for (const path of oldManifest.keys()) {
    const bundle = bundleOf(path)
    if (bundle && !kept.has(bundle)) removed.set(bundle, (removed.get(bundle) ?? 0) + 1)
  }
  for (const directory of [...removed.keys()].sort()) {
    warnings.push({ type: 'directory-removed', directory, fileCount: removed.get(directory) as number })
  }
  return warnings
}

/** undefined の項目を落とす（exactOptionalPropertyTypes でなくても、項目の有無をそろえるため）。 */
function withDefined<T extends Record<string, string | undefined>>(values: T): { [K in keyof T]?: string } {
  const result: { [K in keyof T]?: string } = {}
  for (const key of Object.keys(values) as (keyof T)[]) {
    const value = values[key]
    if (value !== undefined) result[key] = value
  }
  return result
}

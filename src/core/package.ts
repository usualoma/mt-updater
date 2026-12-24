import { createWriteStream } from 'node:fs'
import { mkdir, open, readdir, readFile, stat } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { extract as extractTar } from 'tar'
import yauzl from 'yauzl'
import {
  CHECKSUMS_FILE,
  md5OfFile,
  parseChecksums,
  UNLISTED_FILES,
  unsafeRelativePathReason,
  type Manifest,
} from './checksums.js'
import { mapLimit } from './concurrency.js'
import { parseMtVersion } from './mt-version.js'

export type PackageErrorCode =
  /** zip でも tar.gz でもない */
  | 'UNKNOWN_FORMAT'
  /** 展開できない、または中身が安全でない */
  | 'INVALID_ARCHIVE'
  /** Movable Type のパッケージに見えない */
  | 'NOT_MT_PACKAGE'
  /** CHECKSUMS が必要なのに入っていない */
  | 'NO_CHECKSUMS'
  /** CHECKSUMS と中身が合わない */
  | 'CORRUPTED'

export class PackageError extends Error {
  constructor(
    readonly code: PackageErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'PackageError'
  }
}

export interface LoadedPackage {
  /** 展開先のうち MT のルートにあたるディレクトリ（絶対パス） */
  root: string
  /**
   * ルートからの相対パス → MD5。CHECKSUMS の内容に、CHECKSUMS に載らないファイル
   * （`UNLISTED_FILES`）を加えたもの。
   */
  manifest: Manifest
  /**
   * 一覧の出どころ。`checksums` はパッケージ内の CHECKSUMS、
   * `computed` は CHECKSUMS が無いパッケージの中身から計算したもの。
   */
  manifestSource: 'checksums' | 'computed'
  /** lib/MT.pm から読み取った製品バージョン */
  version: string | undefined
  /**
   * 新しく置くときに実行権限を付けるファイル（ルートからの相対パス）。
   * MT 直下の `*.cgi` と `tools/` 以下に限る。
   */
  executables: Set<string>
}

export interface LoadPackageOptions {
  /** true なら、CHECKSUMS が無いパッケージをエラーにする（新しい側のパッケージ用） */
  requireChecksums?: boolean
}

const MAX_ENTRIES = 200_000
const MAX_TOTAL_BYTES = 2 * 1024 ** 3
const HASH_CONCURRENCY = 8

/** アーカイブ内のパス → パーミッション（記録が無ければ undefined） */
type EntryModes = Map<string, number | undefined>

/**
 * zip または tar.gz のパッケージを `workDir` に展開して読み込む。
 * `workDir` は呼び出し側が用意する空のディレクトリで、後始末も呼び出し側が行う。
 */
export async function loadPackage(
  archivePath: string,
  workDir: string,
  options: LoadPackageOptions = {},
): Promise<LoadedPackage> {
  const dest = resolve(workDir)
  await mkdir(dest, { recursive: true })

  const format = await detectFormat(archivePath)
  const modes: EntryModes = new Map()
  try {
    if (format === 'zip') await extractZipArchive(archivePath, dest, modes)
    else await extractTarArchive(archivePath, dest, modes)
  } catch (error) {
    if (error instanceof PackageError) throw error
    throw new PackageError('INVALID_ARCHIVE', 'パッケージを展開できませんでした。', { cause: error })
  }

  const prefix = await findMtRoot(dest)
  const root = prefix === '' ? dest : resolve(dest, prefix)

  const checksums = await readFileIfExists(resolve(root, CHECKSUMS_FILE))
  let manifest: Manifest
  let manifestSource: LoadedPackage['manifestSource']
  if (checksums) {
    manifest = parseChecksums(checksums)
    manifestSource = 'checksums'
    await verifyAgainstManifest(root, manifest)
  } else {
    if (options.requireChecksums) {
      throw new PackageError(
        'NO_CHECKSUMS',
        'パッケージに CHECKSUMS がありません。Movable Type 8.0.2 以降のパッケージを指定してください。',
      )
    }
    manifest = await computeManifest(root)
    manifestSource = 'computed'
  }
  await addUnlistedFiles(root, manifest)

  const mtPm = await readFile(resolve(root, 'lib/MT.pm'))
  return {
    root,
    manifest,
    manifestSource,
    version: parseMtVersion(mtPm),
    executables: findExecutables(manifest, modes, prefix),
  }
}

/** パッケージ内のファイルの、手元での絶対パス。 */
export function localPathOf(pkg: Pick<LoadedPackage, 'root'>, relativePath: string): string {
  return resolveInside(pkg.root, relativePath)
}

function resolveInside(root: string, relativePath: string): string {
  const reason = unsafeRelativePathReason(relativePath)
  if (reason) {
    throw new PackageError('INVALID_ARCHIVE', `不正なパスです（${reason}）: ${relativePath}`)
  }
  const resolved = resolve(root, relativePath)
  if (!resolved.startsWith(root + sep)) {
    throw new PackageError('INVALID_ARCHIVE', `展開先の外を指すパスです: ${relativePath}`)
  }
  return resolved
}

async function detectFormat(archivePath: string): Promise<'zip' | 'tar.gz'> {
  const handle = await open(archivePath, 'r')
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(4), 0, 4, 0)
    const head = buffer.subarray(0, bytesRead)
    if (head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b) return 'tar.gz'
    if (head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b) return 'zip'
  } finally {
    await handle.close()
  }
  throw new PackageError(
    'UNKNOWN_FORMAT',
    'zip でも tar.gz でもないファイルです。配布されているパッケージをそのまま指定してください。',
  )
}

/** アーカイブ内のパスを、比較に使う形（先頭の `./` と末尾の `/` を除いたもの）にそろえる。 */
function normalizeEntryPath(path: string): string {
  return path.replace(/^(\.\/)+/, '').replace(/\/+$/, '')
}

class ExtractionBudget {
  private entries = 0
  private bytes = 0

  add(size: number): void {
    this.entries++
    this.bytes += size
    if (this.entries > MAX_ENTRIES || this.bytes > MAX_TOTAL_BYTES) {
      throw new PackageError('INVALID_ARCHIVE', 'パッケージが大きすぎます。')
    }
  }
}

const S_IFMT = 0o170000
const S_IFLNK = 0o120000

async function extractZipArchive(archivePath: string, dest: string, modes: EntryModes): Promise<void> {
  const zip = await yauzl.openPromise(archivePath, { lazyEntries: true })
  const budget = new ExtractionBudget()

  const extractEntry = async (entry: yauzl.Entry): Promise<void> => {
    const isDirectory = entry.fileName.endsWith('/')
    const path = normalizeEntryPath(entry.fileName)
    if (path === '') return

    // パーミッションが記録されるのは Unix で作られた zip だけ。
    const madeOnUnix = entry.versionMadeBy >> 8 === 3
    const unixMode = madeOnUnix ? entry.externalFileAttributes >>> 16 : undefined
    // シンボリックリンクは展開しない。MT のパッケージには含まれない。
    if (unixMode !== undefined && (unixMode & S_IFMT) === S_IFLNK) return

    const target = resolveInside(dest, path)
    if (isDirectory) {
      await mkdir(target, { recursive: true })
      return
    }
    budget.add(entry.uncompressedSize)
    await mkdir(dirname(target), { recursive: true })
    await pipeline(await zip.openReadStreamPromise(entry), createWriteStream(target))
    modes.set(path, unixMode === undefined ? undefined : unixMode & 0o777)
  }

  try {
    await new Promise<void>((done, fail) => {
      zip.on('error', fail)
      zip.on('end', done)
      zip.on('entry', (entry: yauzl.Entry) => {
        extractEntry(entry).then(() => zip.readEntry(), fail)
      })
      zip.readEntry()
    })
  } finally {
    zip.close()
  }
}

async function extractTarArchive(archivePath: string, dest: string, modes: EntryModes): Promise<void> {
  const budget = new ExtractionBudget()
  let budgetError: unknown

  await extractTar({
    file: archivePath,
    cwd: dest,
    strict: true,
    filter: (rawPath, entry) => {
      if (budgetError) return false
      // 通常のファイルとディレクトリだけを展開する。リンクやデバイスは読み飛ばす。
      if (entry.type === 'Directory') return true
      if (entry.type !== 'File' && entry.type !== 'OldFile' && entry.type !== 'ContiguousFile') {
        return false
      }
      try {
        budget.add(entry.size ?? 0)
      } catch (error) {
        budgetError = error
        return false
      }
      modes.set(normalizeEntryPath(rawPath), entry.mode === undefined ? undefined : entry.mode & 0o777)
      return true
    },
  })

  if (budgetError) throw budgetError
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

async function readFileIfExists(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function isMtRoot(dir: string): Promise<boolean> {
  return (await isFile(resolve(dir, 'lib/MT.pm'))) && (await isFile(resolve(dir, 'mt.cgi')))
}

async function subdirectories(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true })
  return entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
}

/**
 * 展開先の中から MT のルートを探し、展開先からの相対パス（区切りは `/`、展開先そのものなら空文字）を返す。
 * 配布物は `MT-8.8.8/` のようなディレクトリを 1 つ挟むので、2 階層下まで見る。
 */
async function findMtRoot(dest: string): Promise<string> {
  let candidates = ['']
  for (let depth = 0; depth <= 2; depth++) {
    const found: string[] = []
    for (const candidate of candidates) {
      if (await isMtRoot(resolve(dest, candidate))) found.push(candidate)
    }
    if (found.length === 1) return found[0] as string
    if (found.length > 1) {
      throw new PackageError(
        'NOT_MT_PACKAGE',
        `パッケージの中に Movable Type が複数含まれています（${found.join(', ')}）。`,
      )
    }

    const next: string[] = []
    for (const candidate of candidates) {
      for (const name of await subdirectories(resolve(dest, candidate))) {
        next.push(candidate === '' ? name : `${candidate}/${name}`)
      }
    }
    candidates = next
  }
  throw new PackageError(
    'NOT_MT_PACKAGE',
    'Movable Type のパッケージではないようです（lib/MT.pm と mt.cgi が見つかりません）。',
  )
}

/** CHECKSUMS に載っているファイルがすべて揃っていて、内容も一致することを確かめる。 */
async function verifyAgainstManifest(root: string, manifest: Manifest): Promise<void> {
  const problems: string[] = []
  await mapLimit([...manifest], HASH_CONCURRENCY, async ([path, expected]) => {
    const file = resolveInside(root, path)
    if (!(await isFile(file))) problems.push(`${path}（ファイルがありません）`)
    else if ((await md5OfFile(file)) !== expected) problems.push(`${path}（内容が一致しません）`)
  })
  if (problems.length > 0) {
    problems.sort()
    const shown = problems.slice(0, 5).join('、')
    const rest = problems.length > 5 ? ` ほか ${problems.length - 5} 件` : ''
    throw new PackageError(
      'CORRUPTED',
      `パッケージの中身が CHECKSUMS と合いません。ダウンロードし直してください: ${shown}${rest}`,
    )
  }
}

/** CHECKSUMS に載らないファイルがパッケージに入っていれば、一覧に加える。 */
async function addUnlistedFiles(root: string, manifest: Manifest): Promise<void> {
  for (const path of UNLISTED_FILES) {
    if (manifest.has(path)) continue
    const file = resolve(root, path)
    if (await isFile(file)) manifest.set(path, await md5OfFile(file))
  }
}

async function listFiles(root: string): Promise<string[]> {
  const files: string[] = []
  const walk = async (relativeDir: string): Promise<void> => {
    const entries = await readdir(resolve(root, relativeDir), { withFileTypes: true })
    for (const entry of entries) {
      const path = relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile()) files.push(path)
    }
  }
  await walk('')
  return files
}

/**
 * CHECKSUMS が無いパッケージ（MT 7 系、8.0.0、8.0.1）の中身から一覧を作る。
 * 載せないファイルは MT::Util::Checksums と同じ（CHECKSUMS 自身と `.exists`）。
 */
async function computeManifest(root: string): Promise<Manifest> {
  const files = (await listFiles(root)).filter(
    (path) => path !== CHECKSUMS_FILE && !path.endsWith('.exists'),
  )
  const hashes = await mapLimit(files, HASH_CONCURRENCY, (path) => md5OfFile(resolve(root, path)))
  const manifest: Manifest = new Map()
  files.forEach((path, index) => manifest.set(path, hashes[index] as string))
  return manifest
}

/**
 * 実行権限を付ける候補。MT 直下の CGI スクリプトと、tools/ 以下のコマンドラインツール。
 *
 * 配布物では PHP のライブラリや mt-static の画像にも実行権限が付いているが、それらは対象にしない。
 * 新規ファイルには接続先の mt.cgi と同じパーミッションを付けるので、mt.cgi を 700 で運用している
 * サーバーでは、画像まで Web サーバーから読めなくなってしまう。
 */
export function isExecutableCandidate(relativePath: string): boolean {
  return /^[^/]+\.cgi$/.test(relativePath) || relativePath.startsWith('tools/')
}

function findExecutables(manifest: Manifest, modes: EntryModes, prefix: string): Set<string> {
  const hasExecutableBit = (path: string): boolean =>
    ((modes.get(prefix === '' ? path : `${prefix}/${path}`) ?? 0) & 0o111) !== 0

  const candidates = [...manifest.keys()].filter(isExecutableCandidate)
  // 実行権限の記録があるアーカイブでは、候補のうち実際に付いているものだけにする。
  // Windows で作られた zip や tar には記録が無いので、候補をすべて実行可能とみなす。
  const recorded = candidates.some(hasExecutableBit)
  return new Set(recorded ? candidates.filter(hasExecutableBit) : candidates)
}

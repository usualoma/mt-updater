import { createWriteStream } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { create as createTar } from 'tar'
import yazl from 'yazl'
import { formatChecksums, md5OfBuffer, type Manifest } from '../../src/core/checksums.js'
import { parseMtVersion } from '../../src/core/mt-version.js'
import { isExecutableCandidate, type LoadedPackage } from '../../src/core/package.js'

export interface FixtureFile {
  path: string
  data: string
  mode?: number
}

/** テストごとの一時ディレクトリを作る。`cleanup` で消す。 */
export async function makeTempDir(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'mt-updater-test-'))
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

export function mtPmSource(version: string): string {
  const [major = '0', minor = '0', patch = '0'] = version.split('.')
  const numeric = `${major}.${minor.padStart(3, '0')}${patch.padStart(3, '0')}`
  return `package MT;
BEGIN {
    ( $VERSION, $SCHEMA_VERSION ) = ( '${numeric}', '${major}.0001' );
    (   $PRODUCT_NAME, $PRODUCT_CODE,   $PRODUCT_VERSION,
        $VERSION_ID,   $RELEASE_NUMBER, $PORTAL_URL,
        $RELEASE_VERSION_ID
        )
        = (
        'Movable Type',   'MT',
        '${version}',              '${version}',
        '${patch}', 'http://www.sixapart.com/movabletype/',
        '__RELEASE_VERSION_ID__',
        );
}
1;
`
}

/** 小さな MT のファイル一式（CHECKSUMS は含まない）。 */
export function mtFiles(version = '9.9.9'): FixtureFile[] {
  return [
    { path: 'mt.cgi', data: `#!/usr/bin/perl\n# ${version}\n`, mode: 0o755 },
    { path: 'mt-config.cgi-original', data: '# sample\n' },
    { path: 'lib/MT.pm', data: mtPmSource(version) },
    { path: 'lib/MT/App.pm', data: `package MT::App; # ${version}\n1;\n` },
    { path: 'mt-static/mt.js', data: `/* ${version} */\n` },
    { path: 'mt-static/css/main.css', data: 'body {}\n' },
    // 実物の配布物と同じく、CGI でもツールでもないのに実行権限が付いているファイル。
    { path: 'php/mt.php', data: `<?php // ${version}\n`, mode: 0o755 },
    { path: 'tools/upgrade', data: '#!/usr/bin/perl\n', mode: 0o755 },
  ]
}

export function manifestOf(files: FixtureFile[]): Manifest {
  return new Map(files.map((file) => [file.path, md5OfBuffer(Buffer.from(file.data))]))
}

export function checksumsOf(files: FixtureFile[]): string {
  return formatChecksums(manifestOf(files))
}

/** `prefix` 以下に置いた形にする（`MT-9.9.9/` のような配布物の先頭ディレクトリ）。 */
export function underDirectory(prefix: string, files: FixtureFile[]): FixtureFile[] {
  return files.map((file) => ({ ...file, path: `${prefix}/${file.path}` }))
}

export async function makeZip(archivePath: string, files: FixtureFile[]): Promise<void> {
  const zip = new yazl.ZipFile()
  for (const file of files) {
    zip.addBuffer(Buffer.from(file.data), file.path, { mode: file.mode ?? 0o100644 })
  }
  zip.end()
  await pipeline(zip.outputStream, createWriteStream(archivePath))
}

/**
 * zip の「作成元の OS」を Unix 以外に書き換える。Windows で作った zip と同じく、
 * パーミッションの記録が無い扱いになる。
 */
export async function stripUnixModes(archivePath: string): Promise<void> {
  const data = await readFile(archivePath)
  // セントラルディレクトリの各エントリ（PK\x01\x02）の「作成元」上位バイトを 0（MS-DOS）にする。
  for (let i = 0; i + 6 <= data.length; i++) {
    if (data[i] === 0x50 && data[i + 1] === 0x4b && data[i + 2] === 0x01 && data[i + 3] === 0x02) {
      data[i + 5] = 0
    }
  }
  await writeFile(archivePath, data)
}

/** zip の中のバイト列を同じ長さの別のバイト列に置き換える（不正なパスを仕込むため）。 */
export async function patchBytes(archivePath: string, from: string, to: string): Promise<void> {
  if (from.length !== to.length) throw new Error('same length required')
  const data = await readFile(archivePath)
  const needle = Buffer.from(from)
  let index = data.indexOf(needle)
  while (index !== -1) {
    data.write(to, index)
    index = data.indexOf(needle, index + needle.length)
  }
  await writeFile(archivePath, data)
}

/** ファイル一式を `treeDir` に書き出す。 */
export async function writeTree(treeDir: string, files: FixtureFile[]): Promise<void> {
  for (const file of files) {
    const target = join(treeDir, file.path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, file.data)
    if (file.mode !== undefined) await chmod(target, file.mode)
  }
}

/** `treeDir` の直下にある `entries` を tar.gz にまとめる。 */
export async function makeTarGz(archivePath: string, treeDir: string, entries: string[]): Promise<void> {
  await createTar({ file: archivePath, cwd: treeDir, gzip: true }, entries)
}

/**
 * 展開済みのパッケージを `rootDir` に作る（アーカイブを経由しない）。
 * `checksums: false` で、CHECKSUMS の無い古いパッケージになる。
 * `unlisted` は、パッケージには入れるが CHECKSUMS には載せないファイル（PLUGIN_VERSIONS）。
 */
export async function makePackage(
  rootDir: string,
  files: FixtureFile[],
  options: { checksums?: boolean; unlisted?: FixtureFile[] } = {},
): Promise<LoadedPackage> {
  const withChecksums = options.checksums ?? true
  const unlisted = options.unlisted ?? []
  await writeTree(rootDir, [
    ...files,
    ...unlisted,
    ...(withChecksums ? [{ path: 'CHECKSUMS', data: checksumsOf(files) }] : []),
  ])
  const mtPm = files.find((file) => file.path === 'lib/MT.pm')
  return {
    root: rootDir,
    // loadPackage と同じく、CHECKSUMS に載らないファイルも一覧には入れる。
    manifest: manifestOf([...files, ...unlisted]),
    manifestSource: withChecksums ? 'checksums' : 'computed',
    version: mtPm ? parseMtVersion(mtPm.data) : undefined,
    executables: new Set(
      files.filter((file) => ((file.mode ?? 0) & 0o111) !== 0 && isExecutableCandidate(file.path)).map((file) => file.path),
    ),
  }
}

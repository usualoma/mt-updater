import { readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadPackage, localPathOf, PackageError } from '../src/core/package.js'
import {
  checksumsOf,
  makeTarGz,
  makeTempDir,
  makeZip,
  manifestOf,
  mtFiles,
  patchBytes,
  stripUnixModes,
  underDirectory,
  writeTree,
  type FixtureFile,
} from './support/fixtures.js'

let dir: string
let cleanup: () => Promise<void>

beforeEach(async () => {
  ;({ dir, cleanup } = await makeTempDir())
})
afterEach(async () => {
  await cleanup()
})

/** CHECKSUMS 付きのパッケージの中身（`MT-9.9.9/` 以下）。 */
function packageFiles(version = '9.9.9'): FixtureFile[] {
  const files = mtFiles(version)
  return underDirectory(`MT-${version}`, [...files, { path: 'CHECKSUMS', data: checksumsOf(files) }])
}

async function expectPackageError(promise: Promise<unknown>, code: PackageError['code']): Promise<void> {
  await expect(promise).rejects.toSatisfy(
    (error: unknown) => error instanceof PackageError && error.code === code,
    `PackageError(${code})`,
  )
}

describe('loadPackage: zip', () => {
  it('先頭ディレクトリを読み飛ばし、CHECKSUMS から一覧を作る', async () => {
    const archive = join(dir, 'MT-9.9.9.zip')
    await makeZip(archive, packageFiles())

    const pkg = await loadPackage(archive, join(dir, 'work'))

    expect(pkg.root).toBe(join(dir, 'work', 'MT-9.9.9'))
    expect(pkg.manifestSource).toBe('checksums')
    expect(pkg.manifest).toEqual(manifestOf(mtFiles()))
    expect(pkg.version).toBe('9.9.9')
    expect([...pkg.executables].sort()).toEqual(['mt.cgi', 'tools/upgrade'])
    expect(await readFile(localPathOf(pkg, 'mt-static/mt.js'), 'utf8')).toBe('/* 9.9.9 */\n')
  })

  it('CHECKSUMS に載らない PLUGIN_VERSIONS も、一覧に加える', async () => {
    const files = mtFiles()
    const pluginVersions = { path: 'PLUGIN_VERSIONS', data: 'Comments\t9.009009\n' }
    const archive = join(dir, 'MT-9.9.9.zip')
    await makeZip(
      archive,
      underDirectory('MT-9.9.9', [...files, pluginVersions, { path: 'CHECKSUMS', data: checksumsOf(files) }]),
    )

    const pkg = await loadPackage(archive, join(dir, 'work'))

    expect(pkg.manifestSource).toBe('checksums')
    expect(pkg.manifest).toEqual(manifestOf([...files, pluginVersions]))
    expect(pkg.executables.has('PLUGIN_VERSIONS')).toBe(false)
  })

  it('先頭ディレクトリが無いパッケージも読める', async () => {
    const files = mtFiles()
    const archive = join(dir, 'flat.zip')
    await makeZip(archive, [...files, { path: 'CHECKSUMS', data: checksumsOf(files) }])

    const pkg = await loadPackage(archive, join(dir, 'work'))

    expect(pkg.root).toBe(join(dir, 'work'))
    expect(pkg.manifest.size).toBe(files.length)
  })

  it('パーミッションの記録が無い zip では、CGI と tools を実行可能とみなす', async () => {
    const archive = join(dir, 'windows.zip')
    await makeZip(archive, packageFiles())
    await stripUnixModes(archive)

    const pkg = await loadPackage(archive, join(dir, 'work'))

    expect([...pkg.executables].sort()).toEqual(['mt.cgi', 'tools/upgrade'])
  })

  it('CHECKSUMS が無ければ中身から一覧を計算する（.exists は載せない）', async () => {
    const files = mtFiles('7.8.2')
    const archive = join(dir, 'MT7.zip')
    await makeZip(
      archive,
      underDirectory('MT7-R5003', [...files, { path: 'mt-static/support/.exists', data: '' }]),
    )

    const pkg = await loadPackage(archive, join(dir, 'work'))

    expect(pkg.manifestSource).toBe('computed')
    expect(pkg.manifest).toEqual(manifestOf(files))
    expect(pkg.version).toBe('7.8.2')
  })

  it('requireChecksums を付けると、CHECKSUMS の無いパッケージはエラー', async () => {
    const archive = join(dir, 'MT7.zip')
    await makeZip(archive, underDirectory('MT7-R5003', mtFiles('7.8.2')))

    await expectPackageError(
      loadPackage(archive, join(dir, 'work'), { requireChecksums: true }),
      'NO_CHECKSUMS',
    )
  })

  it('CHECKSUMS と内容が合わないパッケージはエラー', async () => {
    const files = mtFiles()
    const tampered = files.map((file) =>
      file.path === 'lib/MT/App.pm' ? { ...file, data: 'tampered\n' } : file,
    )
    const archive = join(dir, 'broken.zip')
    await makeZip(archive, [...tampered, { path: 'CHECKSUMS', data: checksumsOf(files) }])

    await expectPackageError(loadPackage(archive, join(dir, 'work')), 'CORRUPTED')
  })

  it('CHECKSUMS に載っているファイルが欠けていればエラー', async () => {
    const files = mtFiles()
    const archive = join(dir, 'missing.zip')
    await makeZip(archive, [
      ...files.filter((file) => file.path !== 'mt-static/css/main.css'),
      { path: 'CHECKSUMS', data: checksumsOf(files) },
    ])

    await expectPackageError(loadPackage(archive, join(dir, 'work')), 'CORRUPTED')
  })

  it('CHECKSUMS に載っていない余分なファイルは一覧に入らない', async () => {
    const files = mtFiles()
    const archive = join(dir, 'extra.zip')
    await makeZip(archive, [
      ...files,
      { path: 'CHECKSUMS', data: checksumsOf(files) },
      { path: 'README.local', data: 'extra\n' },
    ])

    const pkg = await loadPackage(archive, join(dir, 'work'))

    expect(pkg.manifest.has('README.local')).toBe(false)
  })

  it('MT のパッケージでなければエラー', async () => {
    const archive = join(dir, 'other.zip')
    await makeZip(archive, [{ path: 'hello/README.txt', data: 'hi\n' }])

    await expectPackageError(loadPackage(archive, join(dir, 'work')), 'NOT_MT_PACKAGE')
  })

  it('MT が複数入っていればエラー', async () => {
    const archive = join(dir, 'double.zip')
    await makeZip(archive, [...packageFiles('9.9.8'), ...packageFiles('9.9.9')])

    await expectPackageError(loadPackage(archive, join(dir, 'work')), 'NOT_MT_PACKAGE')
  })

  it('展開先の外を指すパスを含む zip は展開しない', async () => {
    const archive = join(dir, 'slip.zip')
    await makeZip(archive, [...packageFiles(), { path: 'xx/evil.txt', data: 'evil\n' }])
    await patchBytes(archive, 'xx/evil.txt', '../evil.txt')

    await expectPackageError(loadPackage(archive, join(dir, 'work')), 'INVALID_ARCHIVE')
    await expect(readFile(join(dir, 'evil.txt'))).rejects.toThrow()
  })

  it('zip 内のシンボリックリンクは展開しない', async () => {
    const archive = join(dir, 'link.zip')
    await makeZip(archive, [
      ...packageFiles(),
      { path: 'MT-9.9.9/link', data: '/etc/passwd', mode: 0o120777 },
    ])

    const pkg = await loadPackage(archive, join(dir, 'work'))

    await expect(readFile(join(pkg.root, 'link'))).rejects.toThrow()
  })
})

describe('loadPackage: tar.gz', () => {
  it('先頭ディレクトリを読み飛ばし、CHECKSUMS から一覧を作る', async () => {
    const tree = join(dir, 'tree')
    await writeTree(tree, packageFiles())
    const archive = join(dir, 'MT-9.9.9.tar.gz')
    await makeTarGz(archive, tree, ['MT-9.9.9'])

    const pkg = await loadPackage(archive, join(dir, 'work'))

    expect(pkg.root).toBe(join(dir, 'work', 'MT-9.9.9'))
    expect(pkg.manifestSource).toBe('checksums')
    expect(pkg.manifest).toEqual(manifestOf(mtFiles()))
    expect(pkg.version).toBe('9.9.9')
  })

  // Windows のファイルシステムには実行権限が無いので、tar に記録されない。
  it('実行権限を付けるのは CGI と tools だけ（PHP に付いていても対象外）', async () => {
    const tree = join(dir, 'tree')
    await writeTree(tree, packageFiles())
    const archive = join(dir, 'MT-9.9.9.tar.gz')
    await makeTarGz(archive, tree, ['MT-9.9.9'])

    const pkg = await loadPackage(archive, join(dir, 'work'))

    expect([...pkg.executables].sort()).toEqual(['mt.cgi', 'tools/upgrade'])
  })

  // Windows のファイルシステムには実行権限が無いので、tar に記録されない。
  it.skipIf(process.platform === 'win32')('候補でも、実行権限が付いていなければ対象外', async () => {
    const files = [...mtFiles(), { path: 'tools/README', data: 'readme\n' }]
    const tree = join(dir, 'tree')
    await writeTree(
      tree,
      underDirectory('MT-9.9.9', [...files, { path: 'CHECKSUMS', data: checksumsOf(files) }]),
    )
    const archive = join(dir, 'MT-9.9.9.tar.gz')
    await makeTarGz(archive, tree, ['MT-9.9.9'])

    const pkg = await loadPackage(archive, join(dir, 'work'))

    expect(pkg.executables.has('tools/upgrade')).toBe(true)
    expect(pkg.executables.has('tools/README')).toBe(false)
  })

  it('CHECKSUMS が無ければ中身から一覧を計算する', async () => {
    const files = mtFiles('8.0.0')
    const tree = join(dir, 'tree')
    await writeTree(tree, underDirectory('MT-8.0.0', files))
    const archive = join(dir, 'MT-8.0.0.tar.gz')
    await makeTarGz(archive, tree, ['MT-8.0.0'])

    const pkg = await loadPackage(archive, join(dir, 'work'))

    expect(pkg.manifestSource).toBe('computed')
    expect(pkg.manifest).toEqual(manifestOf(files))
  })

  it.skipIf(process.platform === 'win32')('tar 内のシンボリックリンクは展開しない', async () => {
    const tree = join(dir, 'tree')
    await writeTree(tree, packageFiles())
    await symlink('/etc/passwd', join(tree, 'MT-9.9.9', 'link'))
    const archive = join(dir, 'link.tar.gz')
    await makeTarGz(archive, tree, ['MT-9.9.9'])

    const pkg = await loadPackage(archive, join(dir, 'work'))

    await expect(readFile(join(pkg.root, 'link'))).rejects.toThrow()
  })
})

describe('loadPackage: 形式の判定', () => {
  it('zip でも tar.gz でもないファイルはエラー', async () => {
    const file = join(dir, 'MT-9.9.9.zip')
    await writeFile(file, 'this is not an archive')

    await expectPackageError(loadPackage(file, join(dir, 'work')), 'UNKNOWN_FORMAT')
  })

  it('拡張子ではなく中身で判定する', async () => {
    const archive = join(dir, 'upload.bin')
    await makeZip(archive, packageFiles())

    const pkg = await loadPackage(archive, join(dir, 'work'))

    expect(pkg.version).toBe('9.9.9')
  })

  it('壊れたアーカイブはエラー', async () => {
    const file = join(dir, 'broken.tar.gz')
    await writeFile(file, Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x01, 0x02, 0x03, 0x04]))

    await expectPackageError(loadPackage(file, join(dir, 'work')), 'INVALID_ARCHIVE')
  })
})

describe('localPathOf', () => {
  it('ルートの外を指すパスは拒否する', () => {
    expect(() => localPathOf({ root: '/tmp/pkg' }, '../outside')).toThrow(PackageError)
    expect(() => localPathOf({ root: '/tmp/pkg' }, '/etc/passwd')).toThrow(PackageError)
  })
})

import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PrepareError, prepareUpdate, type PrepareErrorCode } from '../src/core/prepare-update.js'
import { makePackage, makeTempDir, manifestOf, mtFiles, type FixtureFile } from './support/fixtures.js'
import { install } from './support/install.js'
import { MemoryRemoteFs } from './support/memory-remote-fs.js'

let dir: string
let cleanup: () => Promise<void>

beforeEach(async () => {
  ;({ dir, cleanup } = await makeTempDir())
})
afterEach(async () => {
  await cleanup()
})

const layout = { mtDir: '/www/mt', staticDir: '/www/mt/mt-static' }

const oldFiles = (): FixtureFile[] => [
  ...mtFiles('9.9.8'),
  { path: 'lib/MT/Gone.pm', data: 'gone\n' },
  { path: 'plugins/Old/config.yaml', data: 'name: Old\n' },
  { path: 'plugins/Old/lib/Old.pm', data: 'package Old;\n' },
  { path: 'plugins/Kept/config.yaml', data: 'name: Kept\n' },
  { path: 'plugins/Kept/old.txt', data: 'old\n' },
]

const newFiles = (): FixtureFile[] => [
  ...mtFiles('9.9.9'),
  { path: 'lib/MT/New.pm', data: 'new\n' },
  { path: 'plugins/Kept/config.yaml', data: 'name: Kept\n' },
]

async function expectPrepareError(promise: Promise<unknown>, code: PrepareErrorCode): Promise<PrepareError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  expect(error).toBeInstanceOf(PrepareError)
  expect((error as PrepareError).code).toBe(code)
  return error as PrepareError
}

describe('prepareUpdate', () => {
  it('接続先の CHECKSUMS と新しいパッケージから、更新の内容を決める', async () => {
    const fs = new MemoryRemoteFs()
    install(fs, layout, oldFiles())
    const newPackage = await makePackage(join(dir, 'new'), newFiles())

    const prepared = await prepareUpdate({ fs, mtDir: '/www/mt/', newPackage })

    expect(prepared.layout).toEqual(layout)
    expect(prepared.staticDirSource).toBe('default')
    expect(prepared.oldManifestSource).toBe('server')
    expect(prepared.oldManifest).toEqual(manifestOf(oldFiles()))
    expect(prepared.remoteChecksums?.toString()).toBe(fs.content('/www/mt/CHECKSUMS'))
    expect(prepared.remoteVersion).toBe('9.9.8')
    expect(prepared.newVersion).toBe('9.9.9')
    expect(prepared.plan).toEqual({
      replace: ['lib/MT.pm', 'lib/MT/App.pm', 'mt-static/mt.js', 'mt.cgi', 'php/mt.php'],
      add: ['lib/MT/New.pm'],
      remove: ['lib/MT/Gone.pm', 'plugins/Kept/old.txt', 'plugins/Old/config.yaml', 'plugins/Old/lib/Old.pm'],
      unchangedCount: 4,
    })
  })

  it('接続先には何も書き込まない', async () => {
    const fs = new MemoryRemoteFs()
    install(fs, layout, oldFiles())
    const newPackage = await makePackage(join(dir, 'new'), newFiles())

    await prepareUpdate({ fs, mtDir: '/www/mt', newPackage })

    const readOnly = new Set(['stat', 'list', 'readFile'])
    expect(fs.operations.filter((operation) => !readOnly.has(operation.op))).toEqual([])
  })

  it('MT のディレクトリでなければエラー', async () => {
    const fs = new MemoryRemoteFs().put('/www/index.html', '<html>')
    const newPackage = await makePackage(join(dir, 'new'), newFiles())

    await expectPrepareError(prepareUpdate({ fs, mtDir: '/www', newPackage }), 'NOT_MT_DIRECTORY')
  })

  it('更新の途中で止まって mt.cgi や lib/MT.pm が欠けていても、CHECKSUMS があれば続けられる', async () => {
    const fs = new MemoryRemoteFs()
    install(fs, layout, oldFiles())
    await fs.remove('/www/mt/mt.cgi')
    await fs.remove('/www/mt/lib/MT.pm')
    const newPackage = await makePackage(join(dir, 'new'), newFiles())

    const prepared = await prepareUpdate({ fs, mtDir: '/www/mt', newPackage })

    expect(prepared.remoteVersion).toBeUndefined()
    expect(prepared.plan.replace).toContain('mt.cgi')
  })

  it('接続先の CHECKSUMS が壊れていればエラー', async () => {
    const fs = new MemoryRemoteFs()
    install(fs, layout, oldFiles())
    fs.put('/www/mt/CHECKSUMS', 'not a checksums file\n')
    const newPackage = await makePackage(join(dir, 'new'), newFiles())

    await expectPrepareError(prepareUpdate({ fs, mtDir: '/www/mt', newPackage }), 'INVALID_REMOTE_CHECKSUMS')
  })
})

describe('prepareUpdate: 接続先に CHECKSUMS が無いとき', () => {
  it('旧パッケージが無ければ、設置済みのバージョンを添えて求める', async () => {
    const fs = new MemoryRemoteFs()
    install(fs, layout, oldFiles(), { checksums: false })
    const newPackage = await makePackage(join(dir, 'new'), newFiles())

    const error = await expectPrepareError(
      prepareUpdate({ fs, mtDir: '/www/mt', newPackage }),
      'OLD_PACKAGE_REQUIRED',
    )
    expect(error.details.remoteVersion).toBe('9.9.8')
  })

  it('旧パッケージの一覧を使う', async () => {
    const fs = new MemoryRemoteFs()
    install(fs, layout, oldFiles(), { checksums: false })
    const newPackage = await makePackage(join(dir, 'new'), newFiles())
    const oldPackage = await makePackage(join(dir, 'old'), oldFiles(), { checksums: false })

    const prepared = await prepareUpdate({ fs, mtDir: '/www/mt', newPackage, oldPackage })

    expect(prepared.oldManifestSource).toBe('package')
    expect(prepared.remoteChecksums).toBeUndefined()
    expect(prepared.plan.remove).toContain('lib/MT/Gone.pm')
  })

  it('旧パッケージが設置済みのものと違えば止める', async () => {
    const fs = new MemoryRemoteFs()
    install(fs, layout, oldFiles(), { checksums: false })
    const newPackage = await makePackage(join(dir, 'new'), newFiles())
    const wrongPackage = await makePackage(join(dir, 'old'), mtFiles('9.9.7'), { checksums: false })

    const error = await expectPrepareError(
      prepareUpdate({ fs, mtDir: '/www/mt', newPackage, oldPackage: wrongPackage }),
      'OLD_PACKAGE_MISMATCH',
    )
    expect(error.details).toEqual({ remoteVersion: '9.9.8', packageVersion: '9.9.7' })
    expect(error.message).toContain('9.9.8')
  })

  it('前回の更新が lib/MT.pm を置いた後で止まっていても、同じ旧パッケージで続けられる', async () => {
    const fs = new MemoryRemoteFs()
    install(fs, layout, oldFiles(), { checksums: false })
    const newPackage = await makePackage(join(dir, 'new'), newFiles())
    const oldPackage = await makePackage(join(dir, 'old'), oldFiles(), { checksums: false })
    fs.put('/www/mt/lib/MT.pm', newFiles().find((file) => file.path === 'lib/MT.pm')?.data ?? '')

    const prepared = await prepareUpdate({ fs, mtDir: '/www/mt', newPackage, oldPackage })

    expect(prepared.oldManifestSource).toBe('package')
    expect(prepared.plan.replace).toContain('lib/MT.pm')
  })

  it('CHECKSUMS も lib/MT.pm も無ければ、MT のディレクトリとはみなさない', async () => {
    const fs = new MemoryRemoteFs()
    install(fs, layout, oldFiles(), { checksums: false })
    await fs.remove('/www/mt/lib/MT.pm')
    const newPackage = await makePackage(join(dir, 'new'), newFiles())
    const oldPackage = await makePackage(join(dir, 'old'), oldFiles(), { checksums: false })

    await expectPrepareError(prepareUpdate({ fs, mtDir: '/www/mt', newPackage, oldPackage }), 'NOT_MT_DIRECTORY')
  })

  it('旧パッケージに mt-config.cgi が入っていても、削除対象にしない', async () => {
    const fs = new MemoryRemoteFs()
    install(fs, layout, oldFiles(), { checksums: false, mtConfig: 'DBPassword secret\n' })
    const newPackage = await makePackage(join(dir, 'new'), newFiles())
    // 設置済みのディレクトリをそのまま固めたものが指定された場合。
    const oldPackage = await makePackage(
      join(dir, 'old'),
      [...oldFiles(), { path: 'mt-config.cgi', data: 'DBPassword secret\n' }],
      { checksums: false },
    )

    const prepared = await prepareUpdate({ fs, mtDir: '/www/mt', newPackage, oldPackage })

    expect(prepared.plan.remove).not.toContain('mt-config.cgi')
  })
})

describe('prepareUpdate: mt-static の場所', () => {
  const secret = 'DBPassword hunter2-secret\n'

  it('StaticFilePath の先頭が接続上のパスと違っても見つける', async () => {
    const fs = new MemoryRemoteFs()
    const split = { mtDir: '/cgi-bin/mt', staticDir: '/htdocs/mt-static' }
    install(fs, split, oldFiles(), {
      mtConfig: `${secret}StaticFilePath /home/example/htdocs/mt-static\n`,
    })
    const newPackage = await makePackage(join(dir, 'new'), newFiles())

    const prepared = await prepareUpdate({ fs, mtDir: '/cgi-bin/mt', newPackage })

    expect(prepared.layout).toEqual(split)
    expect(prepared.staticDirSource).toBe('config-mapped')
  })

  it('mt-config.cgi の内容は、結果にもエラーにも含めない', async () => {
    const fs = new MemoryRemoteFs()
    const split = { mtDir: '/cgi-bin/mt', staticDir: '/htdocs/mt-static' }
    install(fs, split, oldFiles(), { mtConfig: `${secret}StaticFilePath /home/example/htdocs/mt-static\n` })
    const newPackage = await makePackage(join(dir, 'new'), newFiles())

    const prepared = await prepareUpdate({ fs, mtDir: '/cgi-bin/mt', newPackage })
    const serialized = JSON.stringify({
      ...prepared,
      oldManifest: [...prepared.oldManifest],
      remoteChecksums: prepared.remoteChecksums?.toString(),
    })
    expect(serialized).not.toContain('hunter2')

    // 見つからない場合のエラーには StaticFilePath だけが入る。
    fs.put('/cgi-bin/mt/mt-config.cgi', `${secret}StaticFilePath /nowhere/mt-static\n`)
    const error = await expectPrepareError(
      prepareUpdate({ fs, mtDir: '/cgi-bin/mt', newPackage }),
      'STATIC_DIR_NOT_FOUND',
    )
    expect(error.details).toEqual({ staticFilePath: '/nowhere/mt-static' })
    expect(error.message).not.toContain('hunter2')
    // mt-config.cgi は、ファイルにダウンロードしない。
    expect(fs.operations.filter((operation) => operation.op === 'download')).toEqual([])
  })

  it('利用者が指定した場所を優先する', async () => {
    const fs = new MemoryRemoteFs()
    const split = { mtDir: '/cgi-bin/mt', staticDir: '/assets/static' }
    install(fs, split, oldFiles())
    const newPackage = await makePackage(join(dir, 'new'), newFiles())

    await expectPrepareError(prepareUpdate({ fs, mtDir: '/cgi-bin/mt', newPackage }), 'STATIC_DIR_NOT_FOUND')

    const prepared = await prepareUpdate({ fs, mtDir: '/cgi-bin/mt', newPackage, staticDir: '/assets/static/' })
    expect(prepared.layout).toEqual(split)
    expect(prepared.staticDirSource).toBe('user')
  })

  it('利用者が指定した場所に mt-static が無ければエラー', async () => {
    const fs = new MemoryRemoteFs()
    install(fs, layout, oldFiles())
    const newPackage = await makePackage(join(dir, 'new'), newFiles())

    await expectPrepareError(
      prepareUpdate({ fs, mtDir: '/www/mt', newPackage, staticDir: '/www/elsewhere' }),
      'STATIC_DIR_NOT_FOUND',
    )
  })
})

describe('prepareUpdate: 警告', () => {
  it('plugins／addons 直下のディレクトリが丸ごと消えるときに警告する', async () => {
    const fs = new MemoryRemoteFs()
    install(fs, layout, [...oldFiles(), { path: 'addons/Gone.pack/config.yaml', data: 'gone\n' }])
    const newPackage = await makePackage(join(dir, 'new'), newFiles())

    const prepared = await prepareUpdate({ fs, mtDir: '/www/mt', newPackage })

    // plugins/Kept は一部のファイルが消えるだけなので、警告しない。
    expect(prepared.warnings).toEqual([
      { type: 'directory-removed', directory: 'addons/Gone.pack', fileCount: 1 },
      { type: 'directory-removed', directory: 'plugins/Old', fileCount: 2 },
    ])
  })

  it('古いバージョンへの更新を警告する', async () => {
    const fs = new MemoryRemoteFs()
    install(fs, layout, mtFiles('9.10.0'))
    const newPackage = await makePackage(join(dir, 'new'), mtFiles('9.9.9'))

    const prepared = await prepareUpdate({ fs, mtDir: '/www/mt', newPackage })

    expect(prepared.warnings).toEqual([{ type: 'downgrade', from: '9.10.0', to: '9.9.9' }])
  })

  it('同じバージョンや新しいバージョンへの更新は警告しない', async () => {
    const fs = new MemoryRemoteFs()
    install(fs, layout, mtFiles('9.9.8'))
    const newPackage = await makePackage(join(dir, 'new'), mtFiles('9.9.9'))

    expect((await prepareUpdate({ fs, mtDir: '/www/mt', newPackage })).warnings).toEqual([])
  })
})

describe('prepareUpdate: CHECKSUMS に載らないファイル（PLUGIN_VERSIONS）', () => {
  const oldVersions = { path: 'PLUGIN_VERSIONS', data: 'Comments\t9.009008\n' }
  const newVersions = { path: 'PLUGIN_VERSIONS', data: 'Comments\t9.009009\n' }

  it('接続先のものと内容が違えば、置き換える', async () => {
    const fs = new MemoryRemoteFs()
    install(fs, layout, oldFiles())
    fs.put('/www/mt/PLUGIN_VERSIONS', oldVersions.data)
    const newPackage = await makePackage(join(dir, 'new'), newFiles(), { unlisted: [newVersions] })

    const prepared = await prepareUpdate({ fs, mtDir: '/www/mt', newPackage })

    expect(prepared.plan.replace).toContain('PLUGIN_VERSIONS')
    // 照合で「内容が違っていた」とならないよう、接続先の今の内容を一覧に入れる。
    expect(prepared.oldManifest).toEqual(manifestOf([...oldFiles(), oldVersions]))
  })

  it('接続先のものと同じ内容なら、何もしない', async () => {
    const fs = new MemoryRemoteFs()
    install(fs, layout, oldFiles())
    fs.put('/www/mt/PLUGIN_VERSIONS', newVersions.data)
    const newPackage = await makePackage(join(dir, 'new'), newFiles(), { unlisted: [newVersions] })

    const { plan } = await prepareUpdate({ fs, mtDir: '/www/mt', newPackage })

    expect([...plan.replace, ...plan.add, ...plan.remove]).not.toContain('PLUGIN_VERSIONS')
    expect(plan.unchangedCount).toBe(5)
  })

  it('CHECKSUMS が新しいパッケージと同じでも、PLUGIN_VERSIONS が古ければ置き換える', async () => {
    const fs = new MemoryRemoteFs()
    install(fs, layout, newFiles())
    fs.put('/www/mt/PLUGIN_VERSIONS', oldVersions.data)
    const newPackage = await makePackage(join(dir, 'new'), newFiles(), { unlisted: [newVersions] })

    const { plan } = await prepareUpdate({ fs, mtDir: '/www/mt', newPackage })

    expect(plan).toMatchObject({ replace: ['PLUGIN_VERSIONS'], add: [], remove: [] })
  })

  it('接続先に無ければ、追加する', async () => {
    const fs = new MemoryRemoteFs()
    install(fs, layout, oldFiles())
    const newPackage = await makePackage(join(dir, 'new'), newFiles(), { unlisted: [newVersions] })

    const { plan } = await prepareUpdate({ fs, mtDir: '/www/mt', newPackage })

    expect(plan.add).toContain('PLUGIN_VERSIONS')
  })

  it('新しいパッケージに無ければ、接続先のものを削除する', async () => {
    const fs = new MemoryRemoteFs()
    install(fs, layout, oldFiles())
    fs.put('/www/mt/PLUGIN_VERSIONS', oldVersions.data)
    const newPackage = await makePackage(join(dir, 'new'), newFiles())

    const { plan } = await prepareUpdate({ fs, mtDir: '/www/mt', newPackage })

    expect(plan.remove).toContain('PLUGIN_VERSIONS')
  })

  it('接続先に CHECKSUMS が無いときは、旧パッケージのものと比べる', async () => {
    const fs = new MemoryRemoteFs()
    install(fs, layout, oldFiles(), { checksums: false })
    fs.put('/www/mt/PLUGIN_VERSIONS', oldVersions.data)
    const newPackage = await makePackage(join(dir, 'new'), newFiles(), { unlisted: [newVersions] })
    const oldPackage = await makePackage(join(dir, 'old'), [...oldFiles(), oldVersions], { checksums: false })

    const prepared = await prepareUpdate({ fs, mtDir: '/www/mt', newPackage, oldPackage })

    expect(prepared.oldManifestSource).toBe('package')
    expect(prepared.plan.replace).toContain('PLUGIN_VERSIONS')
  })
})

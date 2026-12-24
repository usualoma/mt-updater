import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { isRemoteFsError, RemoteFsError } from '../src/core/remote-fs.js'
import { makeTempDir } from './support/fixtures.js'
import { MemoryRemoteFs } from './support/memory-remote-fs.js'
import { remoteFsContract } from './support/remote-fs-contract.js'

let dir: string
let cleanup: () => Promise<void>

beforeEach(async () => {
  ;({ dir, cleanup } = await makeTempDir())
})
afterEach(async () => {
  await cleanup()
})

async function expectCode(promise: Promise<unknown>, code: RemoteFsError['code']): Promise<void> {
  await expect(promise).rejects.toSatisfy((error: unknown) => isRemoteFsError(error, code), code)
}

describe('MemoryRemoteFs', () => {
  it('stat と list', async () => {
    const fs = new MemoryRemoteFs().put('/mt/mt.cgi', 'x', 0o755).put('/mt/lib/MT.pm', 'yy')

    expect(await fs.stat('/mt/mt.cgi')).toEqual({ type: 'file', size: 1, mode: 0o755 })
    expect((await fs.stat('/mt/lib'))?.type).toBe('directory')
    expect(await fs.stat('/mt/none')).toBeNull()
    expect((await fs.list('/mt')).map((entry) => `${entry.type}:${entry.name}`)).toEqual([
      'directory:lib',
      'file:mt.cgi',
    ])
    await expectCode(fs.list('/none'), 'ENOENT')
  })

  it('download と upload は手元のファイルとやり取りする', async () => {
    const fs = new MemoryRemoteFs().put('/mt/mt.cgi', 'old', 0o700)
    const local = join(dir, 'file')

    await fs.download('/mt/mt.cgi', local)
    expect(await readFile(local, 'utf8')).toBe('old')

    await writeFile(local, 'new')
    await fs.upload(local, '/mt/mt.cgi')
    expect(fs.content('/mt/mt.cgi')).toBe('new')
    // 上書きでは元のパーミッションが残る。
    expect(fs.modeOf('/mt/mt.cgi')).toBe(0o700)

    await fs.upload(local, '/mt/new.cgi')
    expect(fs.modeOf('/mt/new.cgi')).toBe(0o644)

    await expectCode(fs.upload(local, '/mt/nodir/x'), 'ENOENT')
    await expectCode(fs.download('/mt/none', local), 'ENOENT')
  })

  it('rename は既定で上書きし、設定すれば EEXIST で拒否する', async () => {
    const fs = new MemoryRemoteFs().put('/mt/a.tmp', 'new').put('/mt/a', 'old')
    await fs.rename('/mt/a.tmp', '/mt/a')
    expect(fs.content('/mt/a')).toBe('new')
    expect(fs.has('/mt/a.tmp')).toBe(false)

    const strict = new MemoryRemoteFs({ renameOverwrites: false }).put('/mt/a.tmp', 'new').put('/mt/a', 'old')
    await expectCode(strict.rename('/mt/a.tmp', '/mt/a'), 'EEXIST')
    expect(strict.content('/mt/a')).toBe('old')
  })

  it('mkdir は親も作り、rmdir は空のときだけ消す', async () => {
    const fs = new MemoryRemoteFs()
    await fs.mkdir('/mt/a/b')
    await fs.mkdir('/mt/a/b')
    expect(fs.has('/mt/a')).toBe(true)

    await expectCode(fs.rmdir('/mt/a'), 'ENOTEMPTY')
    await fs.rmdir('/mt/a/b')
    await fs.rmdir('/mt/a')
    expect(fs.has('/mt/a')).toBe(false)
  })

  it('remove と chmod', async () => {
    const fs = new MemoryRemoteFs().put('/mt/a', 'x')
    await fs.chmod('/mt/a', 0o755)
    expect(fs.modeOf('/mt/a')).toBe(0o755)
    await fs.remove('/mt/a')
    await expectCode(fs.remove('/mt/a'), 'ENOENT')

    const noChmod = new MemoryRemoteFs({ chmodSupported: false }).put('/mt/a', 'x')
    await expectCode(noChmod.chmod('/mt/a', 0o755), 'ENOTSUP')
  })

  it('操作を記録し、失敗を差し込める', async () => {
    const fs = new MemoryRemoteFs().put('/mt/a', 'x').put('/mt/b', 'y')
    fs.failWith = (operation) =>
      operation.op === 'remove' && operation.path === '/mt/b'
        ? new RemoteFsError('ECONNECTION', '切断されました')
        : undefined

    await fs.remove('/mt/a')
    await expectCode(fs.remove('/mt/b'), 'ECONNECTION')
    expect(fs.has('/mt/b')).toBe(true)
    expect(fs.operations).toEqual([
      { op: 'remove', path: '/mt/a' },
      { op: 'remove', path: '/mt/b' },
    ])
  })
})

describe('RemoteFs の取り決め：偽の接続先', () => {
  remoteFsContract(async () => {
    const fs = new MemoryRemoteFs()
    await fs.mkdir('/site/work')
    return { fs, root: '/site/work', renameOverwrites: true, dispose: async () => undefined }
  })
})

describe('RemoteFs の取り決め：偽の接続先（上書きの改名を拒む）', () => {
  remoteFsContract(async () => {
    const fs = new MemoryRemoteFs({ renameOverwrites: false })
    await fs.mkdir('/site/work')
    return { fs, root: '/site/work', renameOverwrites: false, dispose: async () => undefined }
  })
})

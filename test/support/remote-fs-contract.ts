import { randomBytes } from 'node:crypto'
import { access, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { isRemoteFsError, type RemoteFs, type RemoteFsErrorCode } from '../../src/core/remote-fs.js'
import { makeTempDir } from './fixtures.js'

export interface ContractTarget {
  fs: RemoteFs
  /** このテストだけが使う、空のディレクトリ（接続上のパス） */
  root: string
  /** 既にあるファイルへの改名で、上書きするか（しなければ `EEXIST`） */
  renameOverwrites: boolean
  /** テストの後片付け */
  dispose: () => Promise<void>
}

async function expectCode(promise: Promise<unknown>, code: RemoteFsErrorCode): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  )
  expect(isRemoteFsError(error) ? error.code : error).toBe(code)
}

/**
 * `RemoteFs` の取り決め。偽の接続先と実サーバーの両方が、同じテストを通ることを確かめる。
 * 更新と復元の処理は、ここで確かめている振る舞いを当てにしている。
 */
export function remoteFsContract(open: () => Promise<ContractTarget>): void {
  let target: ContractTarget
  let fs: RemoteFs
  let root: string
  let local: string
  let cleanup: () => Promise<void>

  beforeEach(async () => {
    ;({ dir: local, cleanup } = await makeTempDir())
    target = await open()
    ;({ fs, root } = target)
  })
  afterEach(async () => {
    await target.dispose()
    await cleanup()
  })

  const put = async (name: string, data: string | Uint8Array): Promise<string> => {
    const localPath = join(local, 'upload')
    await writeFile(localPath, data)
    await fs.upload(localPath, `${root}/${name}`)
    return `${root}/${name}`
  }
  const read = async (name: string): Promise<string> => (await fs.readFile(`${root}/${name}`)).toString('utf8')

  it('stat：ファイル、ディレクトリ、無いもの', async () => {
    await fs.mkdir(`${root}/lib`)
    await put('mt.cgi', 'hello')

    expect(await fs.stat(`${root}/mt.cgi`)).toMatchObject({ type: 'file', size: 5 })
    expect(await fs.stat(`${root}/lib`)).toMatchObject({ type: 'directory' })
    expect(await fs.stat(`${root}/none`)).toBeNull()
    expect(await fs.stat(`${root}/none/deeper/file`)).toBeNull()
    expect(await fs.stat(`${root}/mt.cgi/child`)).toBeNull()
  })

  it('list：直下の一覧を、種類・大きさ・パーミッションとともに返す', async () => {
    await fs.mkdir(`${root}/lib/MT`)
    await put('mt.cgi', 'hello')
    await put('lib/MT.pm', 'x')

    const entries = (await fs.list(root)).sort((a, b) => a.name.localeCompare(b.name))
    expect(entries.map((entry) => `${entry.type}:${entry.name}`)).toEqual(['directory:lib', 'file:mt.cgi'])
    expect(entries[1]).toMatchObject({ size: 5, mode: 0o644 })
    expect((await fs.list(`${root}/lib`)).map((entry) => entry.name).sort()).toEqual(['MT', 'MT.pm'])
    expect(await fs.list(`${root}/lib/MT`)).toEqual([])
    await expectCode(fs.list(`${root}/none`), 'ENOENT')
  })

  it('アップロードした内容を、そのまま読み出せる（バイナリ、空、大きめのファイル）', async () => {
    const binary = Buffer.from(Array.from({ length: 256 }, (_, index) => index))
    const large = randomBytes(700_000)
    await put('binary.bin', binary)
    await put('empty', '')
    await put('large.bin', large)

    expect((await fs.readFile(`${root}/binary.bin`)).equals(binary)).toBe(true)
    expect((await fs.readFile(`${root}/empty`)).length).toBe(0)
    expect((await fs.stat(`${root}/large.bin`))?.size).toBe(large.length)

    const downloaded = join(local, 'downloaded')
    await fs.download(`${root}/large.bin`, downloaded)
    expect((await readFile(downloaded)).equals(large)).toBe(true)
    await fs.download(`${root}/empty`, downloaded)
    expect((await readFile(downloaded)).length).toBe(0)
  })

  it('空白や日本語を含む名前を扱える', async () => {
    await fs.mkdir(`${root}/my plugins/日本語`)
    await put('my plugins/日本語/設定 ファイル.yaml', 'name: テスト\n')

    expect((await fs.list(`${root}/my plugins/日本語`)).map((entry) => entry.name)).toEqual(['設定 ファイル.yaml'])
    expect(await read('my plugins/日本語/設定 ファイル.yaml')).toBe('name: テスト\n')
    expect(await fs.stat(`${root}/my plugins/日本語/設定 ファイル.yaml`)).toMatchObject({ type: 'file' })
    await fs.rename(`${root}/my plugins/日本語/設定 ファイル.yaml`, `${root}/my plugins/改名 後.yaml`)
    await fs.remove(`${root}/my plugins/改名 後.yaml`)
    await fs.rmdir(`${root}/my plugins/日本語`)
    expect(await fs.list(`${root}/my plugins`)).toEqual([])
  })

  it('上書きのアップロードでは、内容が入れ替わり、パーミッションは元のまま残る', async () => {
    const path = await put('mt.cgi', 'old content, longer than the new one')
    await fs.chmod(path, 0o700)

    await put('mt.cgi', 'new')

    expect(await read('mt.cgi')).toBe('new')
    expect((await fs.stat(path))?.mode).toBe(0o700)
  })

  it('無いものへの操作は ENOENT', async () => {
    const localPath = join(local, 'file')
    await writeFile(localPath, 'x')

    await expectCode(fs.upload(localPath, `${root}/nodir/file`), 'ENOENT')
    await expectCode(fs.readFile(`${root}/none`), 'ENOENT')
    await expectCode(fs.remove(`${root}/none`), 'ENOENT')
    await expectCode(fs.rename(`${root}/none`, `${root}/other`), 'ENOENT')
    await expectCode(fs.rmdir(`${root}/none`), 'ENOENT')
    await expectCode(fs.chmod(`${root}/none`, 0o644), 'ENOENT')

    // ダウンロードに失敗したときは、手元に書きかけのファイルを残さない。
    const downloaded = join(local, 'downloaded')
    await expectCode(fs.download(`${root}/none`, downloaded), 'ENOENT')
    await expect(access(downloaded)).rejects.toThrow()
  })

  it('ディレクトリのある場所へのアップロードは EEXIST', async () => {
    await fs.mkdir(`${root}/lib`)
    const localPath = join(local, 'file')
    await writeFile(localPath, 'x')

    await expectCode(fs.upload(localPath, `${root}/lib`), 'EEXIST')
    expect(await fs.stat(`${root}/lib`)).toMatchObject({ type: 'directory' })
  })

  it('rename：新しい名前へ移す', async () => {
    await put('a.tmp', 'new')
    await fs.chmod(`${root}/a.tmp`, 0o755)

    await fs.rename(`${root}/a.tmp`, `${root}/a`)

    expect(await read('a')).toBe('new')
    expect(await fs.stat(`${root}/a.tmp`)).toBeNull()
    // パーミッションは、改名するファイルのものが付いていく。
    expect((await fs.stat(`${root}/a`))?.mode).toBe(0o755)
  })

  it('rename：既にある名前へは、上書きするか EEXIST で断る', async () => {
    await put('a', 'old')
    await put('a.tmp', 'new')

    if (target.renameOverwrites) {
      await fs.rename(`${root}/a.tmp`, `${root}/a`)
      expect(await read('a')).toBe('new')
      expect(await fs.stat(`${root}/a.tmp`)).toBeNull()
    } else {
      await expectCode(fs.rename(`${root}/a.tmp`, `${root}/a`), 'EEXIST')
      expect(await read('a')).toBe('old')
      expect(await read('a.tmp')).toBe('new')
    }
  })

  it('mkdir：親も作り、既にあれば何もしない。ファイルのある場所には作れない', async () => {
    await fs.mkdir(`${root}/a/b/c`)
    await fs.mkdir(`${root}/a/b/c`)
    await fs.mkdir(`${root}/a`)
    expect(await fs.stat(`${root}/a/b/c`)).toMatchObject({ type: 'directory' })

    await put('file', 'x')
    await expectCode(fs.mkdir(`${root}/file`), 'EEXIST')
  })

  it('mkdir：同じ親を持つディレクトリを、並行して作れる', async () => {
    await Promise.all(Array.from({ length: 6 }, (_, index) => fs.mkdir(`${root}/shared/deep/dir-${index}`)))

    expect((await fs.list(`${root}/shared/deep`)).map((entry) => entry.name).sort()).toEqual(
      Array.from({ length: 6 }, (_, index) => `dir-${index}`),
    )
  })

  it('rmdir：空のときだけ消す。空でなければ ENOTEMPTY で、中身には触れない', async () => {
    await fs.mkdir(`${root}/a/b`)
    await put('a/keep.txt', 'mine')

    await expectCode(fs.rmdir(`${root}/a`), 'ENOTEMPTY')
    expect(await read('a/keep.txt')).toBe('mine')
    expect(await fs.stat(`${root}/a/b`)).toMatchObject({ type: 'directory' })

    await fs.rmdir(`${root}/a/b`)
    expect(await fs.stat(`${root}/a/b`)).toBeNull()
    await fs.remove(`${root}/a/keep.txt`)
    await fs.rmdir(`${root}/a`)
    expect(await fs.stat(`${root}/a`)).toBeNull()
  })

  it('chmod：パーミッションを変え、stat と list に反映される', async () => {
    const path = await put('mt.cgi', 'x')

    await fs.chmod(path, 0o755)
    expect((await fs.stat(path))?.mode).toBe(0o755)
    await fs.chmod(path, 0o600)
    expect((await fs.list(root))[0]).toMatchObject({ name: 'mt.cgi', mode: 0o600 })
  })

  it('多くのファイルを並行して扱える', async () => {
    const names = Array.from({ length: 24 }, (_, index) => `file-${String(index).padStart(2, '0')}`)
    await fs.mkdir(`${root}/many`)
    await Promise.all(
      names.map(async (name) => {
        const localPath = join(local, name)
        await writeFile(localPath, `content of ${name}\n`.repeat(50))
        await fs.upload(localPath, `${root}/many/${name}`)
      }),
    )

    expect((await fs.list(`${root}/many`)).map((entry) => entry.name).sort()).toEqual(names)
    await Promise.all(
      names.map(async (name) => {
        const localPath = join(local, `back-${name}`)
        await fs.download(`${root}/many/${name}`, localPath)
        expect(await readFile(localPath, 'utf8')).toBe(`content of ${name}\n`.repeat(50))
      }),
    )
    await Promise.all(names.map((name) => fs.remove(`${root}/many/${name}`)))
    expect(await fs.list(`${root}/many`)).toEqual([])
  })

  // FTPS では、空のファイルの転送は、データ接続の TLS が確立した直後に終わる。終わらせるのが
  // 早すぎると、サーバーが数 % の割合でエラーを返す（Linux から ProFTPD につないだときに起きた）。
  // 1 回では見つからないので、続けて何度も行う。
  it('空のファイルを、続けて何度もアップロードできる', async () => {
    const localPath = join(local, 'empty')
    await writeFile(localPath, '')
    await fs.mkdir(`${root}/empty`)

    const failures: string[] = []
    let next = 0
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        while (next < 120) {
          const index = next++
          await fs.upload(localPath, `${root}/empty/file-${index % 10}`).catch((error: unknown) => {
            failures.push(String(error))
          })
        }
      }),
    )

    expect(failures).toEqual([])
    expect((await fs.list(`${root}/empty`)).map((entry) => entry.size)).toEqual(Array.from({ length: 10 }, () => 0))
  })
}

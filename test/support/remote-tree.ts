import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { md5OfBuffer } from '../../src/core/checksums.js'
import { mapLimit } from '../../src/core/concurrency.js'
import { isRemoteFsError, type RemoteFs } from '../../src/core/remote-fs.js'
import { joinRemotePath, remoteDirname, remotePathFor, type RemoteLayout } from '../../src/core/remote-path.js'
import { checksumsOf, type FixtureFile } from './fixtures.js'
import type { InstallOptions } from './install.js'

/**
 * 接続先に MT を設置する。偽の接続先でも実サーバーでも使えるよう、`RemoteFs` の操作だけで行う。
 * `scratchDir` は、アップロードするファイルを一時的に置く手元のディレクトリ。
 */
export async function installOn(
  fs: RemoteFs,
  layout: RemoteLayout,
  files: FixtureFile[],
  scratchDir: string,
  options: InstallOptions = {},
): Promise<void> {
  const targets: Array<{ remotePath: string; data: string | Uint8Array; mode: number | undefined }> = files.map(
    (file) => ({ remotePath: remotePathFor(layout, file.path), data: file.data, mode: file.mode }),
  )
  if (options.checksums ?? true) {
    targets.push({ remotePath: joinRemotePath(layout.mtDir, 'CHECKSUMS'), data: checksumsOf(files), mode: undefined })
  }
  if (options.mtConfig !== undefined) {
    targets.push({ remotePath: joinRemotePath(layout.mtDir, 'mt-config.cgi'), data: options.mtConfig, mode: undefined })
  }

  for (const dir of new Set(targets.map((target) => remoteDirname(target.remotePath)))) await fs.mkdir(dir)
  await mapLimit(targets, 4, async (target, index) => {
    const local = join(scratchDir, 'install', String(index))
    await mkdir(dirname(local), { recursive: true })
    await writeFile(local, target.data)
    await fs.upload(local, target.remotePath)
    if (target.mode !== undefined) await fs.chmod(target.remotePath, target.mode)
  })
}

/** 1 つのファイルを置く。親ディレクトリも作る。 */
export async function putOn(fs: RemoteFs, remotePath: string, data: string, scratchDir: string): Promise<void> {
  const local = join(scratchDir, `put-${md5OfBuffer(Buffer.from(remotePath))}`)
  await writeFile(local, data)
  await fs.mkdir(remoteDirname(remotePath))
  await fs.upload(local, remotePath)
}

/**
 * `root` 以下の全体の状態（ファイルの内容とパーミッション、ディレクトリ）。前後を比べるために使う。
 */
export async function snapshotOf(fs: RemoteFs, root: string): Promise<Record<string, string>> {
  const state: Record<string, string> = {}
  const walk = async (dir: string): Promise<void> => {
    state[`${dir}/`] = 'directory'
    for (const entry of await fs.list(dir)) {
      const path = joinRemotePath(dir, entry.name)
      if (entry.type === 'directory') await walk(path)
      else state[path] = `${entry.mode?.toString(8) ?? '?'} ${md5OfBuffer(await fs.readFile(path))}`
    }
  }
  await walk(root)
  return state
}

/** テストが作ったディレクトリを、中身ごと片付ける。 */
export async function clearTree(fs: RemoteFs, path: string): Promise<void> {
  let entries
  try {
    entries = await fs.list(path)
  } catch (error) {
    if (isRemoteFsError(error, 'ENOENT')) return
    throw error
  }
  for (const entry of entries) {
    const child = joinRemotePath(path, entry.name)
    if (entry.type === 'directory') await clearTree(fs, child)
    else await fs.remove(child)
  }
  await fs.rmdir(path)
}

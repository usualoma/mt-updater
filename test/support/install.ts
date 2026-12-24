import { joinRemotePath, remotePathFor, type RemoteLayout } from '../../src/core/remote-path.js'
import { checksumsOf, type FixtureFile } from './fixtures.js'
import type { MemoryRemoteFs } from './memory-remote-fs.js'

export interface InstallOptions {
  /** false にすると CHECKSUMS を置かない（MT 8.0.1 以前の設置）。 */
  checksums?: boolean
  /** mt-config.cgi の内容。省略すると置かない。 */
  mtConfig?: string
}

/** 偽の接続先に MT を設置する。パーミッションは `files` の `mode`（無ければ 644）。 */
export function install(
  fs: MemoryRemoteFs,
  layout: RemoteLayout,
  files: FixtureFile[],
  options: InstallOptions = {},
): void {
  for (const file of files) fs.put(remotePathFor(layout, file.path), file.data, file.mode ?? 0o644)
  if (options.checksums ?? true) fs.put(joinRemotePath(layout.mtDir, 'CHECKSUMS'), checksumsOf(files))
  if (options.mtConfig !== undefined) fs.put(joinRemotePath(layout.mtDir, 'mt-config.cgi'), options.mtConfig)
}

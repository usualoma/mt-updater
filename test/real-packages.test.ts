import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { applyUpdate } from '../src/core/apply-update.js'
import { md5OfBuffer } from '../src/core/checksums.js'
import { planUpdate } from '../src/core/diff.js'
import { loadPackage, localPathOf, type LoadedPackage } from '../src/core/package.js'
import { prepareUpdate } from '../src/core/prepare-update.js'
import { remotePathFor, type RemoteLayout } from '../src/core/remote-path.js'
import { restoreUpdate } from '../src/core/restore-update.js'
import { pickStaticProbes } from '../src/core/static-path.js'
import { makeTempDir } from './support/fixtures.js'
import { MemoryRemoteFs } from './support/memory-remote-fs.js'

/**
 * 配布されている実物のパッケージでの確認。パッケージは再配布できないのでリポジトリには含めず、
 * 置いてあるディレクトリを環境変数で指定したときだけ実行する。
 *
 *   MT_PACKAGES_DIR=~/Downloads npm test -- real-packages
 *
 * 必要なファイル: MT-8.0.0.tar.gz, MT-8.8.7.tar.gz, MT-8.8.8.tar.gz
 * MT-9.2.1.zip と MT-9.3.1.tar.gz もあれば、MT 9 での確認も実行する。
 */
const packagesDir = process.env.MT_PACKAGES_DIR
const required = ['MT-8.0.0.tar.gz', 'MT-8.8.7.tar.gz', 'MT-8.8.8.tar.gz']
const requiredForMt9 = ['MT-9.2.1.zip', 'MT-9.3.1.tar.gz']
const has = (names: string[]): boolean =>
  packagesDir !== undefined && names.every((name) => existsSync(join(packagesDir, name)))
const available = has(required)
const mt9Available = available && has(requiredForMt9)

describe.skipIf(!available)('実物の MT パッケージ', () => {
  let dir: string
  let cleanup: () => Promise<void>
  const packages = new Map<string, LoadedPackage>()

  beforeAll(async () => {
    ;({ dir, cleanup } = await makeTempDir())
    for (const version of ['8.0.0', '8.8.7', '8.8.8']) {
      const archive = join(packagesDir as string, `MT-${version}.tar.gz`)
      packages.set(version, await loadPackage(archive, join(dir, version)))
    }
  }, 120_000)

  afterAll(async () => {
    await cleanup()
  })

  const pkg = (version: string): LoadedPackage => packages.get(version) as LoadedPackage

  it('8.8.8: CHECKSUMS の全ファイルが展開した中身と一致する', () => {
    expect(pkg('8.8.8').manifestSource).toBe('checksums')
    expect(pkg('8.8.8').manifest.size).toBe(5979)
    expect(pkg('8.8.8').version).toBe('8.8.8')
  })

  it('8.8.8: CGI とツールが実行可能として検出される', () => {
    const executables = pkg('8.8.8').executables
    expect(executables.has('mt.cgi')).toBe(true)
    expect(executables.has('mt-upgrade.cgi')).toBe(true)
    expect(executables.has('tools/upgrade')).toBe(true)
    expect(executables.has('lib/MT.pm')).toBe(false)
    expect(executables.has('mt-config.cgi-original')).toBe(false)
    // 配布物では PHP や画像にも実行権限が付いている（全部で 900 個）が、対象は CGI 9 個とツール 24 個だけ。
    expect(executables.size).toBe(33)
    expect(executables.has('php/lib/block.mttoplevelfolder.php')).toBe(false)
    expect(executables.has('mt-static/jqueryui/jquery-ui.min.js')).toBe(false)
  })

  it('8.8.8: mt-static の場所の確認に使うファイルを選べる', () => {
    const probes = pickStaticProbes(pkg('8.8.8').manifest)
    expect(probes).toHaveLength(3)
    for (const probe of probes) expect(pkg('8.8.8').manifest.has(`mt-static/${probe}`)).toBe(true)
  })

  it('8.8.7 → 8.8.8: 置き換え 10 件、追加と削除は無い', () => {
    const plan = planUpdate(pkg('8.8.7').manifest, pkg('8.8.8').manifest)
    expect(plan.replace).toHaveLength(10)
    expect(plan.add).toEqual([])
    expect(plan.remove).toEqual([])
    expect(plan.unchangedCount).toBe(5969)
  })

  it('8.0.0: CHECKSUMS が無いので、中身から一覧を計算する', () => {
    expect(pkg('8.0.0').manifestSource).toBe('computed')
    expect(pkg('8.0.0').version).toBe('8.0.0')
    expect(pkg('8.0.0').manifest.size).toBeGreaterThan(5000)
    expect(pkg('8.0.0').manifest.has('CHECKSUMS')).toBe(false)
  })

  it('8.0.0 → 8.8.8: 計算した一覧からでも差分を出せる', () => {
    const plan = planUpdate(pkg('8.0.0').manifest, pkg('8.8.8').manifest)
    const total = plan.replace.length + plan.add.length + plan.unchangedCount
    expect(total).toBe(5979)
    expect(plan.replace).toContain('lib/MT.pm')
    // 設定ファイルや利用者のデータにあたるものが削除対象に入っていないこと。
    expect(plan.remove).not.toContain('mt-config.cgi')
    expect(plan.remove.filter((path) => path.endsWith('.exists'))).toEqual([])
  })

  // ---- 更新エンジンを、偽の接続先に設置した実物に対して動かす ----

  const layout: RemoteLayout = { mtDir: '/home/example/cgi-bin/mt', staticDir: '/home/example/htdocs/mt-static' }

  /** パッケージの中身を、偽の接続先にそのまま設置する。 */
  async function installPackage(fs: MemoryRemoteFs, source: LoadedPackage): Promise<void> {
    for (const path of source.manifest.keys()) {
      const mode = source.executables.has(path) ? 0o755 : 0o644
      fs.put(remotePathFor(layout, path), await readFile(localPathOf(source, path)), mode)
    }
    if (source.manifestSource === 'checksums') {
      fs.put(`${layout.mtDir}/CHECKSUMS`, await readFile(join(source.root, 'CHECKSUMS')))
    }
    fs.put(`${layout.mtDir}/mt-config.cgi`, `DBPassword secret\nStaticFilePath ${layout.staticDir}\n`, 0o600)
    fs.put(`${layout.mtDir}/plugins/Mine/config.yaml`, 'name: Mine\n')
    fs.put(`${layout.staticDir}/support/.exists`, '')
  }

  /** 接続先が、`target` をそのまま設置した状態と同じ内容になっていること。 */
  async function expectSameAs(fs: MemoryRemoteFs, target: LoadedPackage): Promise<void> {
    const expected = new Set<string>([
      `${layout.mtDir}/CHECKSUMS`,
      `${layout.mtDir}/mt-config.cgi`,
      `${layout.mtDir}/plugins/Mine/config.yaml`,
      `${layout.staticDir}/support/.exists`,
    ])
    const wrong: string[] = []
    for (const [path, md5] of target.manifest) {
      const remotePath = remotePathFor(layout, path)
      expected.add(remotePath)
      const data = fs.has(remotePath) ? await fs.readFile(remotePath) : undefined
      if (!data || md5OfBuffer(data) !== md5) wrong.push(path)
    }
    expect(wrong).toEqual([])
    // 余計なファイル（消し残しや一時ファイル）が無いこと。
    expect(fs.filePaths().filter((path) => !expected.has(path))).toEqual([])
    expect(await fs.readFile(`${layout.mtDir}/CHECKSUMS`)).toEqual(await readFile(join(target.root, 'CHECKSUMS')))
    expect(fs.content(`${layout.mtDir}/mt-config.cgi`)).toContain('DBPassword secret')
  }

  it('8.8.7 を設置した接続先を 8.8.8 に更新し、復元で 8.8.7 に戻す', async () => {
    const fs = new MemoryRemoteFs()
    await installPackage(fs, pkg('8.8.7'))
    const before = fs.snapshot()

    const prepared = await prepareUpdate({ fs, mtDir: layout.mtDir, newPackage: pkg('8.8.8') })
    expect(prepared.layout).toEqual(layout)
    expect(prepared.warnings).toEqual([])
    const result = await applyUpdate({
      fs,
      prepared,
      newPackage: pkg('8.8.8'),
      runDir: join(dir, 'run-887'),
      concurrency: 8,
    })

    expect(result).toMatchObject({ uploaded: 10, removed: 0, mismatches: [], warnings: [], restorable: true })
    await expectSameAs(fs, pkg('8.8.8'))
    expect(fs.modeOf(`${layout.mtDir}/mt.cgi`)).toBe(0o755)

    const restored = await restoreUpdate({ fs, runDir: join(dir, 'run-887'), concurrency: 8 })

    expect(restored).toMatchObject({ restored: 10, removed: 0, skipped: [], checksums: 'restored', warnings: [] })
    expect(fs.snapshot()).toEqual(before)
  }, 120_000)

  it('CHECKSUMS の無い 8.0.0 を、旧パッケージを指定して 8.8.8 に更新し、復元で 8.0.0 に戻す', async () => {
    const fs = new MemoryRemoteFs()
    await installPackage(fs, pkg('8.0.0'))
    const before = fs.snapshot()
    const plan = planUpdate(pkg('8.0.0').manifest, pkg('8.8.8').manifest)

    const prepared = await prepareUpdate({
      fs,
      mtDir: layout.mtDir,
      newPackage: pkg('8.8.8'),
      oldPackage: pkg('8.0.0'),
    })
    expect(prepared.oldManifestSource).toBe('package')
    const result = await applyUpdate({
      fs,
      prepared,
      newPackage: pkg('8.8.8'),
      runDir: join(dir, 'run-800'),
      concurrency: 8,
    })

    expect(result).toMatchObject({
      uploaded: plan.replace.length + plan.add.length,
      removed: plan.remove.length,
      mismatches: [],
      warnings: [],
    })
    await expectSameAs(fs, pkg('8.8.8'))

    const restored = await restoreUpdate({ fs, runDir: join(dir, 'run-800'), concurrency: 8 })

    expect(restored).toMatchObject({
      restored: plan.replace.length + plan.remove.length,
      removed: plan.add.length,
      skipped: [],
      checksums: 'removed',
      warnings: [],
    })
    // 更新前に無かった CHECKSUMS も消え、ファイル・パーミッション・ディレクトリのすべてが元どおり。
    expect(fs.snapshot()).toEqual(before)
  }, 120_000)

  it.skipIf(!mt9Available)(
    '9.2.1 を設置した接続先を 9.3.1 に更新すると PLUGIN_VERSIONS も置き換わり、復元で 9.2.1 に戻る',
    async () => {
      const installed = await loadPackage(join(packagesDir as string, 'MT-9.2.1.zip'), join(dir, '9.2.1'))
      const target = await loadPackage(join(packagesDir as string, 'MT-9.3.1.tar.gz'), join(dir, '9.3.1'))
      // CHECKSUMS の 6,193 ファイルと、CHECKSUMS に載らない PLUGIN_VERSIONS。
      expect(target.manifest.size).toBe(6194)
      expect(target.manifest.has('PLUGIN_VERSIONS')).toBe(true)

      const fs = new MemoryRemoteFs()
      await installPackage(fs, installed)
      const before = fs.snapshot()

      const prepared = await prepareUpdate({ fs, mtDir: layout.mtDir, newPackage: target })
      expect(prepared.plan.replace).toContain('PLUGIN_VERSIONS')
      expect(prepared.plan.replace).toHaveLength(675)
      expect(prepared.plan.add).toHaveLength(59)
      expect(prepared.plan.remove).toHaveLength(21)
      const result = await applyUpdate({
        fs,
        prepared,
        newPackage: target,
        runDir: join(dir, 'run-921'),
        concurrency: 8,
      })

      expect(result).toMatchObject({ uploaded: 734, removed: 21, mismatches: [], warnings: [] })
      await expectSameAs(fs, target)
      expect(await fs.readFile(`${layout.mtDir}/PLUGIN_VERSIONS`)).toEqual(
        await readFile(join(target.root, 'PLUGIN_VERSIONS')),
      )

      await restoreUpdate({ fs, runDir: join(dir, 'run-921'), concurrency: 8 })

      expect(fs.snapshot()).toEqual(before)
    },
    240_000,
  )

  it('8.8.8 から 8.8.7 に戻す更新は、ダウングレードとして警告する', async () => {
    const fs = new MemoryRemoteFs()
    await installPackage(fs, pkg('8.8.8'))

    const prepared = await prepareUpdate({ fs, mtDir: layout.mtDir, newPackage: pkg('8.8.7') })

    expect(prepared.warnings).toEqual([{ type: 'downgrade', from: '8.8.8', to: '8.8.7' }])
  }, 120_000)
})

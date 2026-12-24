import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { m } from '../src/app/messages.js'
import { createApp } from '../src/app/server.js'
import { Session } from '../src/app/session.js'
import { Store } from '../src/app/store.js'
import type { RemoteFs } from '../src/core/remote-fs.js'
import { joinRemotePath } from '../src/core/remote-path.js'
import { appClient, fileOf, TEST_HOST, textOf, trustFieldsOf, type AppClient } from './support/app-client.js'
import { checksumsOf, makeTempDir, makeZip, mtFiles, underDirectory, type FixtureFile } from './support/fixtures.js'
import { clearTree, installOn, putOn, snapshotOf } from './support/remote-tree.js'
import {
  approvedConfigOf,
  connectTo,
  proftpdServer,
  sftpServer,
  TEST_SERVERS_ENABLED,
  vsftpdImplicitServer,
  vsftpdServer,
  type TestServer,
} from './support/servers.js'

/**
 * 画面からの操作を、Docker で動かす実サーバーに対して通す。
 * 接続の確認（ホスト鍵・証明書の承認）から、更新、復元まで。
 */

const TOKEN = 'test-token'

const oldFiles = (): FixtureFile[] => [
  ...mtFiles('9.9.8').map((file) => (file.path === 'mt.cgi' ? { ...file, mode: 0o700 } : file)),
  { path: 'lib/MT/Gone.pm', data: 'gone\n' },
  { path: 'lib/MT/Empty.pm', data: '' },
  { path: 'mt-static/old/a.js', data: '/* old */\n' },
]
const newFiles = (): FixtureFile[] => [
  ...mtFiles('9.9.9'),
  { path: 'mt-new.cgi', data: '#!/usr/bin/perl\n# new\n', mode: 0o755 },
  { path: 'lib/MT/New.pm', data: 'new\n' },
  { path: 'lib/MT/NewEmpty.pm', data: '' },
]

let dir: string
let cleanup: () => Promise<void>
let store: Store
let sessions: Session[]
/** 確認と後始末に使う、画面とは別の接続 */
let direct: RemoteFs | undefined
let root: string | undefined

beforeEach(async () => {
  ;({ dir, cleanup } = await makeTempDir())
  store = new Store(join(dir, 'home'))
  sessions = []
})
afterEach(async () => {
  for (const session of sessions) await session.dispose()
  if (direct && root) await clearTree(direct, root).catch(() => undefined)
  await direct?.close()
  direct = undefined
  root = undefined
  await cleanup()
})

function open(): { session: Session; client: AppClient } {
  const session = new Session({ store, retryDelayMs: 20 })
  sessions.push(session)
  return { session, client: appClient(createApp({ session, token: TOKEN, hosts: [TEST_HOST] })) }
}

/** 接続の画面に入れる内容。 */
function fieldsOf(server: TestServer): Record<string, string> {
  const { config } = server
  const password = config.protocol === 'sftp' ? (config.auth as { password: string }).password : config.password
  return {
    protocol: config.protocol,
    host: config.host,
    port: String(config.port),
    username: config.username,
    authType: 'password',
    password,
    ...(config.protocol === 'ftps' && config.implicit ? { implicit: '1' } : {}),
  }
}

describe.skipIf(!TEST_SERVERS_ENABLED)('画面からの操作：実サーバー', () => {
  for (const server of [sftpServer, vsftpdServer, proftpdServer]) {
    it(`${server.name}：フィンガープリントを承認して接続し、更新して、元に戻す`, async () => {
      direct = await connectTo(server)
      root = joinRemotePath(server.home, 'work', `t-${randomBytes(6).toString('hex')}`)
      const layout = { mtDir: `${root}/cgi-bin/mt`, staticDir: `${root}/htdocs/mt-static` }
      // FTP の接続先は利用者のホームより上が見えないので、mt-config.cgi に書かれた
      // サーバー上のパスは、接続上のパスと先頭が違う。
      const realStaticDir = server.config.protocol === 'ftps' ? `/home/mt${layout.staticDir}` : layout.staticDir
      await installOn(direct, layout, oldFiles(), dir, {
        mtConfig: `StaticFilePath ${realStaticDir}\nDBPassword not-a-real-password\n`,
      })
      await putOn(direct, `${layout.mtDir}/plugins/Mine/config.yaml`, 'name: Mine\n', dir)
      const before = await snapshotOf(direct, root)
      const fingerprint = (await approvedConfigOf(server as TestServer)) as { trustedHostKey?: string; trustedCertificate?: string }
      const { session, client } = open()
      await client.open(TOKEN)

      // 初めての接続では、サーバーが示したフィンガープリントを見せて止まる。
      const trust = await client.post('/connect', fieldsOf(server))
      const isSftp = server.config.protocol === 'sftp'
      expect(trust).toContain(isSftp ? m.trust.hostKeyHeading : m.trust.certificateHeading)
      expect(trust).toContain((fingerprint.trustedHostKey ?? fingerprint.trustedCertificate) as string)
      if (!isSftp) expect(textOf(trust)).toContain(m.trust.reasons.DEPTH_ZERO_SELF_SIGNED_CERT as string)

      // 承認すると、接続した直後のディレクトリから場所を選べる。
      const location = await client.post('/trust/approve', trustFieldsOf(trust))
      expect(location).toContain(`<code id="current-path">${server.home}</code>`)
      const found = await client.post('/location/browse', { path: layout.mtDir })
      expect(found).toContain(m.location.looksLikeMt)
      const packages = await client.post('/location/choose', { path: layout.mtDir })
      expect(packages).toContain('<dd id="installed-version">9.9.8</dd>')

      const archive = join(dir, 'MT-9.9.9.zip')
      await makeZip(
        archive,
        underDirectory('MT-9.9.9', [...newFiles(), { path: 'CHECKSUMS', data: checksumsOf(newFiles()) }]),
      )
      const confirm = await client.post('/packages', { newPackage: await fileOf(archive) })
      expect(confirm).toContain('<dd id="version-change">9.9.8 → 9.9.9</dd>')
      expect(confirm).toContain(`<code>${layout.staticDir}</code>`)
      expect(await snapshotOf(direct, root)).toEqual(before)

      await client.post('/confirm/start')
      await session.settled()
      const done = await client.page()
      expect(done).toContain(m.job.updateCompleted)
      // 警告は出ない（パーミッションの変更も、どのサーバーでもできる）。
      expect(session.job?.warningCount).toBe(0)

      const after = await snapshotOf(direct, root)
      expect((await direct.readFile(`${layout.mtDir}/CHECKSUMS`)).toString()).toBe(checksumsOf(newFiles()))
      expect((await direct.readFile(`${layout.mtDir}/lib/MT/New.pm`)).toString()).toBe('new\n')
      expect(after[`${layout.mtDir}/lib/MT/Gone.pm`]).toBeUndefined()
      expect(after[`${layout.mtDir}/mt.cgi`]).toMatch(/^700 /)
      expect(after[`${layout.mtDir}/mt-new.cgi`]).toMatch(/^700 /)
      expect(after[`${layout.mtDir}/plugins/Mine/config.yaml`]).toBe(before[`${layout.mtDir}/plugins/Mine/config.yaml`])
      expect(after[`${layout.mtDir}/mt-config.cgi`]).toBe(before[`${layout.mtDir}/mt-config.cgi`])

      const runId = done.match(/name="run" value="([^"]+)"/)?.[1] as string
      await client.post('/restore/request', { run: runId })
      await client.post('/restore/start')
      await session.settled()
      expect(await client.page()).toContain(m.job.restoreCompleted)
      expect(await snapshotOf(direct, root)).toEqual(before)

      // 起動し直した後は、フィンガープリントの確認なしで、同じ場所まで進む。
      await session.dispose()
      const second = open()
      await second.client.open(TOKEN)
      const again = await second.client.post('/connect', fieldsOf(server))
      expect(again).toContain(m.packages.heading)
      expect(textOf(again)).toContain(m.packages.runStatus.restored)
    }, 60_000)
  }

  it('暗黙的 FTPS でも、証明書を承認して接続できる', async () => {
    const { client } = open()
    await client.open(TOKEN)

    const trust = await client.post('/connect', fieldsOf(vsftpdImplicitServer))
    expect(trust).toContain(m.trust.certificateHeading)

    const location = await client.post('/trust/approve', trustFieldsOf(trust))
    expect(location).toContain(m.location.heading)
    expect((await store.loadConfig()).profiles[0]).toMatchObject({ protocol: 'ftps', port: 42990, implicit: true })
  })

  it('パスワードが違えば、接続の画面に戻って知らせる', async () => {
    const { client } = open()
    await client.open(TOKEN)
    const trust = await client.post('/connect', fieldsOf(sftpServer))

    await client.post('/trust/approve', trustFieldsOf(trust))
    await client.post('/disconnect')
    const html = await client.post('/connect', { ...fieldsOf(sftpServer), password: 'wrong' })

    expect(html).toContain(m.connect.heading)
    expect(html).toContain('class="alert error"')
  })
})

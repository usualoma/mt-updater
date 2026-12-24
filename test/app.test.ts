import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { m } from '../src/app/messages.js'
import { createApp, PROBE_PATH } from '../src/app/server.js'
import { Session } from '../src/app/session.js'
import { Store } from '../src/app/store.js'
import { RemoteFsError } from '../src/core/remote-fs.js'
import type { RemoteLayout } from '../src/core/remote-path.js'
import { ConnectError } from '../src/remote/errors.js'
import type { ConnectionConfig, SftpConfig } from '../src/remote/index.js'
import { appClient, fileOf, TEST_HOST, textOf, type AppClient } from './support/app-client.js'
import { checksumsOf, makeTempDir, makeZip, mtFiles, underDirectory, type FixtureFile } from './support/fixtures.js'
import { install } from './support/install.js'
import { MemoryRemoteFs } from './support/memory-remote-fs.js'

const TOKEN = 'test-token'
const PASSWORD = 'correct horse battery staple'
const FINGERPRINT = `SHA256:${'k'.repeat(43)}`
const layout: RemoteLayout = { mtDir: '/home/mt/www/cgi-bin/mt', staticDir: '/home/mt/www/mt-static' }

const oldFiles = (): FixtureFile[] => [
  ...mtFiles('9.9.8').map((file) => (file.path === 'mt.cgi' ? { ...file, mode: 0o700 } : file)),
  { path: 'lib/MT/Gone.pm', data: 'gone\n' },
  { path: 'mt-static/old/a.js', data: '/* old */\n' },
]
const newFiles = (): FixtureFile[] => [
  ...mtFiles('9.9.9'),
  { path: 'mt-new.cgi', data: '#!/usr/bin/perl\n# new\n', mode: 0o755 },
  { path: 'lib/MT/New.pm', data: 'new\n' },
]

let dir: string
let cleanup: () => Promise<void>
let fs: MemoryRemoteFs
let store: Store
let session: Session
let client: AppClient
/** 接続のたびに渡された設定 */
let connections: ConnectionConfig[]
/** サーバーが示すホスト鍵の指紋 */
let hostKey: string
let quitCalls: number

async function archiveOf(name: string, files: FixtureFile[], options: { checksums?: boolean } = {}): Promise<File> {
  const path = join(dir, `${name}.zip`)
  const all = (options.checksums ?? true) ? [...files, { path: 'CHECKSUMS', data: checksumsOf(files) }] : files
  await makeZip(path, underDirectory(name, all))
  return fileOf(path)
}

const connectFields = (overrides: Record<string, string> = {}): Record<string, string> => ({
  protocol: 'sftp',
  host: 'mt.example.com',
  port: '',
  username: 'mt',
  authType: 'password',
  password: PASSWORD,
  ...overrides,
})

/** 偽のサーバー。ホスト鍵とパスワードを確かめる。 */
async function fakeConnect(config: ConnectionConfig): Promise<MemoryRemoteFs> {
  connections.push(config)
  const sftp = config as SftpConfig
  if (sftp.trustedHostKey === undefined) {
    throw new ConnectError('HOST_KEY_UNKNOWN', '未承認', { fingerprint: hostKey, keyType: 'ssh-ed25519' })
  }
  if (sftp.trustedHostKey !== hostKey) {
    throw new ConnectError('HOST_KEY_CHANGED', '違う鍵', { fingerprint: hostKey, expected: sftp.trustedHostKey })
  }
  if (sftp.auth.type !== 'password' || sftp.auth.password !== PASSWORD) {
    throw new ConnectError('AUTH_FAILED', '認証に失敗しました')
  }
  return fs
}

function newSession(): void {
  session = new Session({ store, connect: fakeConnect, retryDelayMs: 0 })
  client = appClient(
    createApp({ session, token: TOKEN, hosts: [TEST_HOST], onQuit: () => quitCalls++ }),
  )
}

beforeEach(async () => {
  ;({ dir, cleanup } = await makeTempDir())
  fs = new MemoryRemoteFs()
  fs.homeDirectory = async () => '/home/mt'
  install(fs, layout, oldFiles(), {
    mtConfig: `StaticFilePath /var/www/vhosts/example${layout.staticDir}\nDBPassword db-secret\n`,
  })
  fs.put(`${layout.mtDir}/plugins/Mine/config.yaml`, 'name: Mine\n')
  store = new Store(join(dir, 'home'))
  connections = []
  hostKey = FINGERPRINT
  quitCalls = 0
  newSession()
  await client.open(TOKEN)
})
afterEach(async () => {
  await session.dispose()
  await cleanup()
})

/** 承認画面のフォームが一緒に送る項目。ブラウザーと同じように、画面に出ている内容をそのまま送り返す。 */
function trustFieldsOf(html: string): Record<string, string> {
  const hidden = /<input type="hidden" name="(destination|fingerprint)" value="([^"]*)"\/?>/g
  const fields: Record<string, string> = {}
  for (const [, name, value] of html.matchAll(hidden)) fields[name as string] = value as string
  return fields
}

/** 接続して、出てきた承認画面から指紋を承認する。 */
async function connectAndApprove(): Promise<string> {
  const trust = await client.post('/connect', connectFields())
  return client.post('/trust/approve', trustFieldsOf(trust))
}

/** 接続して、指紋を承認し、MT の場所を選ぶところまで進める。 */
async function connectAndLocate(): Promise<string> {
  await connectAndApprove()
  return client.post('/location/choose', { path: layout.mtDir })
}

async function finished(): Promise<string> {
  await session.settled()
  return client.page()
}

describe('画面を開けるのは、起動した本人のブラウザーだけ', () => {
  it('合い言葉の無いアクセスは断る', async () => {
    const stranger = appClient(createApp({ session, token: TOKEN, hosts: [TEST_HOST] }))

    const response = await stranger.request('/')

    expect(response.status).toBe(403)
    expect(await response.text()).toContain(m.app.forbidden)
  })

  it('どの画面にも、公式のツールではないことを出す', async () => {
    const stranger = appClient(createApp({ session, token: TOKEN, hosts: [TEST_HOST] }))
    const visitor = appClient(createApp({ session, token: TOKEN, hosts: [TEST_HOST] }))
    await visitor.open(TOKEN)

    expect(await (await stranger.request('/')).text()).toContain(m.app.unofficial)
    expect(await visitor.page()).toContain(m.app.unofficial)
  })

  it('合い言葉が違えば断る', async () => {
    const stranger = appClient(createApp({ session, token: TOKEN, hosts: [TEST_HOST] }))

    expect((await stranger.open('wrong')).status).toBe(403)
    expect((await stranger.request('/')).status).toBe(403)
  })

  it('合い言葉が合えば Cookie を渡し、合い言葉の無い URL に移す', async () => {
    const visitor = appClient(createApp({ session, token: TOKEN, hosts: [TEST_HOST] }))

    const response = await visitor.open(TOKEN)

    // 303 ではなく、自分のページから移る（転送用のファイルから開いても、Cookie が送られるように）。
    expect(response.status).toBe(200)
    const html = await response.text()
    expect(visitor.home).toMatch(/^\/s\/[0-9a-f]{32}\/$/)
    expect(html).toContain(`location.replace("${visitor.home}")`)
    expect(html).toContain(`<meta http-equiv="refresh" content="0;url=${visitor.home}"`)
    expect(html).not.toContain(TOKEN)
    expect(response.headers.get('set-cookie')).toMatch(/HttpOnly/i)
    expect(response.headers.get('set-cookie')).toMatch(/SameSite=Strict/i)
    expect((await visitor.request('/')).status).toBe(200)
  })

  it('Cookie は、起動のたびに変わる経路にだけ結び付け、画面も操作も、その経路の下にだけ置く', async () => {
    const visitor = appClient(createApp({ session, token: TOKEN, hosts: [TEST_HOST] }))
    const again = appClient(createApp({ session, token: TOKEN, hosts: [TEST_HOST] }))
    const name = `mt_updater_${TEST_HOST.split(':')[1]}`

    const response = await visitor.open(TOKEN)
    await again.open(TOKEN)

    // Cookie はポートを区別しない。経路を限らないと、127.0.0.1 のほかのポートのサーバーにも送られる。
    expect(response.headers.get('set-cookie')).toContain(`Path=${visitor.home};`)
    expect(again.home).not.toBe(visitor.home)
    // ブラウザーは、経路の外への要求には Cookie を付けない。
    expect((await visitor.raw('/')).status).toBe(403)
    expect((await visitor.raw(`${again.home}`)).status).toBe(403)
    // 合い言葉を知っていても、経路の外には何も無い。
    const cookie = { cookie: `${name}=${TOKEN}` }
    expect((await visitor.raw('/', { headers: cookie })).status).toBe(404)
    expect((await visitor.raw('/events', { headers: cookie })).status).toBe(404)
    expect((await visitor.raw('/connect', { method: 'POST', headers: cookie })).status).toBe(404)
    expect((await visitor.raw((visitor.home as string).replace(/\/$/, ''), { headers: cookie })).status).toBe(404)
  })

  it('画面のフォームの送信先とリンクは、相対パスで書く', async () => {
    // `/` で始めると、Cookie の付かない、経路の外を指す。
    await connectAndLocate()
    await client.page()

    for (const html of client.pages) {
      expect(html).not.toMatch(/(?:action|formaction|href|src)="\//)
    }
    expect(client.pages.join('')).toContain('<form method="post" action="disconnect">')
    expect(await readFile(new URL('../src/app/views.tsx', import.meta.url), 'utf8')).not.toMatch(
      /(?:action|formaction|href)="\//,
    )
  })

  it('同じ名前の Cookie をほかのページに置かれても、本人のブラウザーは断らない', async () => {
    const visitor = appClient(createApp({ session, token: TOKEN, hosts: [TEST_HOST] }))
    await visitor.open(TOKEN)
    const name = `mt_updater_${TEST_HOST.split(':')[1]}`

    const planted = await visitor.request('/', { headers: { cookie: `${name}=planted; ${name}=${TOKEN}` } })
    const onlyPlanted = await visitor.request('/', { headers: { cookie: `${name}=planted` } })

    expect(planted.status).toBe(200)
    expect(onlyPlanted.status).toBe(403)
  })

  it('名前で届くかを確かめるための画像は、合い言葉が無くても返す', async () => {
    const stranger = appClient(createApp({ session, token: TOKEN, hosts: [TEST_HOST] }))

    const response = await stranger.request(PROBE_PATH)

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/gif')
    expect(response.headers.get('set-cookie')).toBeNull()
  })

  it('合い言葉を受け取ったら、キャッシュに残った以前の応答を捨てさせ、Service Worker を外してから移る', async () => {
    const visitor = appClient(createApp({ session, token: TOKEN, hosts: [TEST_HOST] }))

    const response = await visitor.open(TOKEN)

    // 同じポートで以前に動いていたサーバーのものが、ブラウザーに残っていることがある。
    expect(response.headers.get('clear-site-data')).toBe('"cache"')
    const html = await response.text()
    expect(html).toContain('getRegistrations()')
    // 片付けが終わる前に移ってしまわないよう、スクリプトが動かないときだけ自動で移る。
    expect(html).toMatch(/<noscript><meta http-equiv="refresh" content="0;url=\/s\/[0-9a-f]{32}\/"\/?><\/noscript>/)
    // ほかの画面では、キャッシュを捨てさせない（毎回やると遅くなる）。
    expect((await visitor.request('/')).headers.get('clear-site-data')).toBeNull()
  })

  it('この起動だけの名前でも、127.0.0.1 でも開ける', async () => {
    const privateHost = `${'a'.repeat(32)}.localhost:${TEST_HOST.split(':')[1]}`
    const app = createApp({ session, token: TOKEN, hosts: [TEST_HOST], privateHost })
    const shared = appClient(app)
    const own = appClient(app, privateHost)
    await shared.open(TOKEN)
    await own.open(TOKEN)

    expect((await shared.request('/')).status).toBe(200)
    expect((await own.request('/')).status).toBe(200)
    // Cookie を経路に結び付けたので、127.0.0.1 で開いた画面にも、注意は要らない。
    expect(await shared.page()).not.toContain('class="alert warn"')
  })

  it('ほかの名前（Host）でのアクセスは断る', async () => {
    const response = await client.request('/', { headers: { host: 'attacker.example:45678' } })

    expect(response.status).toBe(403)
  })

  it('ほかのサイトから送られたフォームは断る', async () => {
    const body = new URLSearchParams(connectFields())

    const foreign = await client.request('/connect', { method: 'POST', body, headers: { origin: 'https://attacker.example' } })
    const missing = await client.request('/connect', { method: 'POST', body, headers: { origin: '' } })
    const crossSite = await client.request('/connect', {
      method: 'POST',
      body,
      headers: { 'sec-fetch-site': 'cross-site' },
    })

    expect([foreign.status, missing.status, crossSite.status]).toEqual([403, 403, 403])
    expect(connections).toEqual([])
  })

  it('外部の読み込みやインラインの実行を許さないヘッダーを付ける', async () => {
    const response = await client.request('/')

    const csp = response.headers.get('content-security-policy') ?? ''
    expect(csp).toContain("default-src 'none'")
    expect(csp).toMatch(/script-src 'nonce-[^']+'/)
    expect(csp).toContain("frame-ancestors 'none'")
    expect(response.headers.get('cache-control')).toBe('no-store')
    // 自分のフォームの送信に Origin が付くようにする（no-referrer では null になる）。
    expect(response.headers.get('referrer-policy')).toBe('same-origin')
  })
})

describe('接続', () => {
  it('パスワードを、ブラウザーに保存しないよう伝える', async () => {
    const html = await client.page()

    // 保存を止める指定は付けるが、ブラウザーが従うとは限らないので、言葉でも伝える。
    expect(html).toMatch(/<input type="password" id="password" name="password" autocomplete="off"/)
    expect(html).toContain(m.connect.browserSaveNote)
  })

  it('初めてのサーバーでは、ホスト鍵の指紋を見せて承認を求める', async () => {
    const html = await client.post('/connect', connectFields())

    expect(html).toContain(m.trust.hostKeyHeading)
    expect(html).toContain(FINGERPRINT)
    expect(html).toContain('ssh-ed25519')
    expect((await store.loadConfig()).trusted).toEqual({})
  })

  it('承認すると指紋を保存して接続し、MT の場所を選ぶ画面に進む', async () => {
    const html = await connectAndApprove()

    expect(html).toContain(m.location.heading)
    // 接続した直後のディレクトリから始まる。
    expect(html).toContain('<code id="current-path">/home/mt</code>')
    expect((await store.loadConfig()).trusted['sftp://mt.example.com:22']?.fingerprint).toBe(FINGERPRINT)
    expect((connections.at(-1) as SftpConfig).trustedHostKey).toBe(FINGERPRINT)
  })

  it('承認のフォームは、画面に出した接続先と指紋を送り返す', async () => {
    const html = await client.post('/connect', connectFields())

    expect(trustFieldsOf(html)).toEqual({ destination: 'sftp://mt@mt.example.com:22', fingerprint: FINGERPRINT })
  })

  it('別のタブで接続し直して指紋が変わったら、古い承認画面からは承認できない', async () => {
    const other = `SHA256:${'x'.repeat(43)}`
    const first = await client.post('/connect', connectFields())
    expect(first).toContain(FINGERPRINT)
    // 別のタブから接続し直すと、別の鍵が示された。
    hostKey = other
    const second = await client.post('/connect', connectFields())
    expect(second).toContain(other)

    // 古いタブに出ているのは、前の指紋。
    const html = await client.post('/trust/approve', trustFieldsOf(first))
    expect((await store.loadConfig()).trusted).toEqual({})
    expect(connections).toHaveLength(2)
    expect(html).toContain(m.trust.changedSinceShown)
    expect(html).toContain(m.trust.hostKeyHeading)
    expect(html).toContain(other)

    // 出し直した画面の指紋を確かめれば、承認できる。
    await client.post('/trust/approve', trustFieldsOf(html))
    expect((await store.loadConfig()).trusted['sftp://mt.example.com:22']?.fingerprint).toBe(other)
  })

  it('別のタブで別のサーバーに接続し直したら、指紋が同じでも、古い承認画面からは承認できない', async () => {
    const first = await client.post('/connect', connectFields())
    const second = await client.post('/connect', connectFields({ host: 'other.example.com' }))
    expect(second).toContain('other.example.com')

    const html = await client.post('/trust/approve', trustFieldsOf(first))
    expect((await store.loadConfig()).trusted).toEqual({})
    expect(connections).toHaveLength(2)
    expect(html).toContain(m.trust.changedSinceShown)
  })

  it('見た指紋を送り返さない承認は、受け付けない', async () => {
    await client.post('/connect', connectFields())

    const html = await client.post('/trust/approve')
    expect((await store.loadConfig()).trusted).toEqual({})
    expect(connections).toHaveLength(1)
    expect(html).toContain(m.trust.changedSinceShown)
  })

  it('別のタブで接続し直して指紋が変わったら、古い画面からは前回の指紋を消せない', async () => {
    await connectAndLocate()
    await client.post('/disconnect')
    hostKey = `SHA256:${'x'.repeat(43)}`
    const first = await client.post('/connect', connectFields())
    expect(first).toContain(m.trust.changedHostKeyHeading)
    hostKey = `SHA256:${'y'.repeat(43)}`
    const second = await client.post('/connect', connectFields())
    expect(second).toContain(hostKey)

    const html = await client.post('/trust/forget', { confirmed: '1', ...trustFieldsOf(first) })
    expect((await store.loadConfig()).trusted['sftp://mt.example.com:22']?.fingerprint).toBe(FINGERPRINT)
    expect(html).toContain(m.trust.changedSinceShown)
    expect(html).toContain(m.trust.changedHostKeyHeading)
  })

  it('承認しなければ、指紋を保存せず、接続もしない', async () => {
    await client.post('/connect', connectFields())

    const html = await client.post('/trust/cancel')

    expect(html).toContain(m.connect.heading)
    expect((await store.loadConfig()).trusted).toEqual({})
    expect(connections).toHaveLength(1)
  })

  it('ホスト鍵が前回と違えば止める。承認のやり直しは、確かめたことのチェックが要る', async () => {
    await connectAndLocate()
    await client.post('/disconnect')
    hostKey = `SHA256:${'x'.repeat(43)}`

    const changed = await client.post('/connect', connectFields())
    expect(changed).toContain(m.trust.changedHostKeyHeading)
    expect(changed).toContain(FINGERPRINT)
    expect(changed).toContain(hostKey)

    // そのまま承認することはできない。
    await client.post('/trust/approve', trustFieldsOf(changed))
    expect((await store.loadConfig()).trusted['sftp://mt.example.com:22']?.fingerprint).toBe(FINGERPRINT)
    const unchecked = await client.post('/trust/forget', trustFieldsOf(changed))
    expect(unchecked).toContain(m.trust.forgetRequired)
    expect((await store.loadConfig()).trusted['sftp://mt.example.com:22']?.fingerprint).toBe(FINGERPRINT)

    // 前回の指紋を消すと、初めてのサーバーと同じ確認からやり直す。
    const again = await client.post('/trust/forget', { confirmed: '1', ...trustFieldsOf(changed) })
    expect(again).toContain(m.trust.hostKeyHeading)
    expect(again).toContain(hostKey)
    expect((await store.loadConfig()).trusted).toEqual({})
  })

  it('認証に失敗したら、入力した内容（パスワード以外）を残して知らせる', async () => {
    await connectAndLocate()
    await client.post('/disconnect')

    const html = await client.post('/connect', connectFields({ password: 'wrong-password' }))

    expect(html).toContain(m.connect.heading)
    expect(html).toContain('認証に失敗しました')
    expect(html).toContain('value="mt.example.com"')
    expect(html).not.toContain('wrong-password')
  })

  it('入力の誤りを知らせる', async () => {
    expect(await client.post('/connect', connectFields({ host: ' ' }))).toContain(m.connect.hostRequired)
    expect(await client.post('/connect', connectFields({ password: '' }))).toContain(m.connect.passwordRequired)
    expect(await client.post('/connect', connectFields({ port: '70000' }))).toContain(m.connect.portInvalid)
    expect(await client.post('/connect', connectFields({ concurrency: '9' }))).toContain(m.connect.concurrencyInvalid)
    expect(await client.post('/connect', connectFields({ authType: 'key', keyPath: join(dir, 'no-such-key') }))).toContain(
      '秘密鍵のファイルを読めません',
    )
    expect(connections).toEqual([])
  })

  it('秘密鍵はファイルから読み、パスフレーズと一緒に接続へ渡す', async () => {
    const keyPath = join(dir, 'test-key')
    const { writeFile } = await import('node:fs/promises')
    await writeFile(keyPath, 'PRIVATE KEY CONTENT')

    await client.post('/connect', connectFields({ authType: 'key', keyPath, passphrase: 'phrase', password: '' }))

    expect((connections[0] as SftpConfig).auth).toEqual({
      type: 'key',
      privateKey: Buffer.from('PRIVATE KEY CONTENT'),
      passphrase: 'phrase',
    })
  })

  it('FTPS では、同時に処理する数だけ接続を開く設定を渡す', async () => {
    await client.post('/connect', connectFields({ protocol: 'ftps', implicit: '1', concurrency: '2' }))

    expect(connections[0]).toMatchObject({
      protocol: 'ftps',
      host: 'mt.example.com',
      port: 990,
      implicit: true,
      connections: 2,
      password: PASSWORD,
    })
  })

  it('2 回目からは、保存した設定と指紋を使って、パッケージの画面まで進む', async () => {
    await connectAndLocate()
    await client.post('/disconnect')
    newSession()
    await client.open(TOKEN)

    const form = await client.page()
    expect(form).toContain('value="mt.example.com"')
    expect(textOf(form)).toContain(`sftp://mt@mt.example.com:22 ${layout.mtDir}`)

    const html = await client.post('/connect', connectFields())

    expect(html).toContain(m.packages.heading)
    expect(html).toContain('<dd id="installed-version">9.9.8</dd>')
  })
})

describe('MT の場所', () => {
  beforeEach(async () => {
    await connectAndApprove()
  })

  it('ディレクトリをたどって選べる', async () => {
    const home = await client.page()
    expect(home).toContain('value="/home/mt/www"')

    const www = await client.post('/location/browse', { path: '/home/mt/www' })
    expect(www).toContain('value="/home/mt/www/cgi-bin"')
    expect(www).toContain('value="/home/mt/www/mt-static"')
    expect(www).not.toContain(m.location.looksLikeMt)

    const mt = await client.post('/location/browse', { path: layout.mtDir })
    expect(mt).toContain(m.location.looksLikeMt)

    const chosen = await client.post('/location/choose', { path: layout.mtDir })
    expect(chosen).toContain(m.packages.heading)
    expect((await store.loadConfig()).profiles[0]?.mtDir).toBe(layout.mtDir)
  })

  it('MT が無いディレクトリは選べない', async () => {
    const html = await client.post('/location/choose', { path: '/home/mt/www' })

    expect(html).toContain(m.location.heading)
    expect(textOf(html)).toContain(m.location.notMt('/home/mt/www'))
  })

  it('開けないディレクトリは、理由を知らせて元の場所にとどまる', async () => {
    const html = await client.post('/location/browse', { path: '/no/such/dir' })

    expect(textOf(html)).toContain('/no/such/dir を開けません')
    expect(html).toContain('<code id="current-path">/home/mt</code>')
  })
})

describe('更新と復元', () => {
  it('パッケージを選ぶと更新内容を示し、更新して、元に戻せる', async () => {
    const before = fs.snapshot()
    await connectAndLocate()

    const confirm = await client.post('/packages', { newPackage: await archiveOf('MT-9.9.9', newFiles()), staticDir: '' })

    expect(confirm).toContain(m.confirm.heading)
    expect(confirm).toContain('<dd id="version-change">9.9.8 → 9.9.9</dd>')
    expect(confirm).toContain(layout.staticDir)
    expect(textOf(confirm)).toContain(m.confirm.staticSources['config-mapped'] as string)
    expect(confirm).toContain('<li>lib/MT/New.pm</li>')
    expect(confirm).toContain('<li>lib/MT/Gone.pm</li>')
    // 調べただけでは、接続先を変えない。
    expect(fs.snapshot()).toEqual(before)

    await client.post('/confirm/start')
    const done = await finished()

    expect(done).toContain(m.job.updateCompleted)
    expect(textOf(done)).toContain(m.job.updateSummary('9.9.9'))
    expect(fs.content(`${layout.mtDir}/lib/MT/New.pm`)).toBe('new\n')
    expect(fs.has(`${layout.mtDir}/lib/MT/Gone.pm`)).toBe(false)
    expect(fs.content(`${layout.mtDir}/CHECKSUMS`)).toBe(checksumsOf(newFiles()))
    expect(fs.modeOf(`${layout.mtDir}/mt.cgi`)).toBe(0o700)
    expect(fs.content(`${layout.mtDir}/plugins/Mine/config.yaml`)).toBe('name: Mine\n')

    // 結果の画面から、元に戻せる。
    const runId = done.match(/name="run" value="([^"]+)"/)?.[1] as string
    const restore = await client.post('/restore/request', { run: runId })
    expect(restore).toContain(m.restore.heading)
    expect(restore).toContain(`<dd id="restore-versions">${m.restore.versionChange('9.9.8', '9.9.9')}</dd>`)

    await client.post('/restore/start')
    const restored = await finished()

    expect(restored).toContain(m.job.restoreCompleted)
    expect(fs.snapshot()).toEqual(before)

    // 記録に残り、復元済みと表示される。
    const list = await client.post('/job/close')
    expect(list).toContain('<dd id="installed-version">9.9.8</dd>')
    expect(textOf(list)).toContain(m.packages.runStatus.restored)
  })

  it('パスワードを、画面にもファイルにも残さない', async () => {
    await connectAndLocate()
    await client.post('/packages', { newPackage: await archiveOf('MT-9.9.9', newFiles()) })
    await client.post('/confirm/start')
    await finished()

    for (const html of client.pages) expect(html).not.toContain(PASSWORD)
    const files = await readdir(store.baseDir, { recursive: true })
    for (const name of files) {
      const path = join(store.baseDir, name)
      if (!(await stat(path)).isFile()) continue
      const content = await readFile(path, 'latin1')
      expect(content.includes(PASSWORD), name).toBe(false)
      // mt-config.cgi の中身（データベースのパスワード）も保存しない。
      expect(content.includes('db-secret'), name).toBe(false)
    }
    const config = JSON.parse(await readFile(join(store.baseDir, 'config.json'), 'utf8')) as { profiles: object[] }
    expect(Object.keys(config.profiles[0] as object).sort()).toEqual(
      ['authType', 'host', 'lastUsedAt', 'mtDir', 'port', 'protocol', 'username'].sort(),
    )
  })

  it.skipIf(process.platform === 'win32')('保存するファイルは、本人だけが読める', async () => {
    await connectAndLocate()

    expect((await stat(join(store.baseDir, 'config.json'))).mode & 0o777).toBe(0o600)
    expect((await stat(store.baseDir)).mode & 0o777).toBe(0o700)
  })

  it('パッケージでないファイルは、理由を知らせて受け付けない', async () => {
    await connectAndLocate()

    const html = await client.post('/packages', { newPackage: new File(['not an archive'], 'note.txt') })

    expect(html).toContain(m.packages.heading)
    expect(html).toContain('class="alert error"')
  })

  it('CHECKSUMS の無いパッケージは、新しい側として受け付けない', async () => {
    await connectAndLocate()

    const html = await client.post('/packages', {
      newPackage: await archiveOf('MT-9.9.9', newFiles(), { checksums: false }),
    })

    expect(textOf(html)).toContain('パッケージに CHECKSUMS がありません')
  })

  it('接続先が既に同じ内容なら、更新を始めさせない', async () => {
    await connectAndLocate()

    const html = await client.post('/packages', { newPackage: await archiveOf('MT-9.9.8', oldFiles()) })

    expect(html).toContain(m.confirm.nothingToDo)
    expect(html).not.toContain('action="confirm/start"')
    await client.post('/confirm/start')
    expect(session.job).toBeUndefined()
  })

  it('古いバージョンへの入れ替えは、確かめたことのチェックが無ければ始めない', async () => {
    await connectAndLocate()
    const older = mtFiles('9.9.7')

    const confirm = await client.post('/packages', { newPackage: await archiveOf('MT-9.9.7', older) })
    expect(textOf(confirm)).toContain(m.confirm.downgrade('9.9.8', '9.9.7'))

    const refused = await client.post('/confirm/start')
    expect(refused).toContain(m.confirm.acknowledgeRequired)
    expect(session.job).toBeUndefined()

    await client.post('/confirm/start', { acknowledged: 'downgrade' })
    expect(await finished()).toContain(m.job.updateCompleted)
  })

  it('途中で止まったら理由を示し、〔続きから実行する〕で最後まで進む', async () => {
    await connectAndLocate()
    await client.post('/packages', { newPackage: await archiveOf('MT-9.9.9', newFiles()) })
    fs.failWith = (operation) =>
      operation.op === 'upload' && operation.path.includes('/lib/MT/')
        ? new RemoteFsError('EACCES', '書き込めません')
        : undefined

    await client.post('/confirm/start')
    const failed = await finished()

    expect(failed).toContain(m.job.updateFailed)
    expect(textOf(failed)).toContain('書き込めません')
    const firstRun = session.job?.runDir

    fs.failWith = undefined
    await client.post('/job/retry')
    const done = await finished()

    expect(done).toContain(m.job.updateCompleted)
    expect(session.job?.runDir).toBe(firstRun)
    expect(fs.content(`${layout.mtDir}/CHECKSUMS`)).toBe(checksumsOf(newFiles()))
    expect(await readdir(store.runsDir)).toHaveLength(1)
  })

  it('起動し直しても、同じパッケージを選べば、前回の続きから進む', async () => {
    await connectAndLocate()
    await client.post('/packages', { newPackage: await archiveOf('MT-9.9.9', newFiles()) })
    fs.failWith = (operation) =>
      operation.op === 'remove' ? new RemoteFsError('EACCES', '消せません') : undefined
    await client.post('/confirm/start')
    expect(await finished()).toContain(m.job.updateFailed)
    fs.failWith = undefined
    await session.dispose()

    newSession()
    await client.open(TOKEN)
    const list = await client.post('/connect', connectFields())
    expect(textOf(list)).toContain(m.packages.runStatus.failed)
    expect(textOf(list)).toContain(m.packages.notRestorable.NOT_COMPLETED)

    const confirm = await client.post('/packages', { newPackage: await archiveOf('MT-9.9.9', newFiles()) })
    expect(confirm).toContain(m.confirm.resumeNote)

    await client.post('/confirm/start')
    expect(await finished()).toContain(m.job.updateCompleted)
    expect(await readdir(store.runsDir)).toHaveLength(1)
    // 続きから完了させた更新も、最初に取ったバックアップで元に戻せる。
    const runs = await store.listRuns()
    expect(runs[0]?.record).toMatchObject({ status: 'completed', backupComplete: true, fromVersion: '9.9.8' })
  })

  it('実行中は進み具合を送り、〔中断する〕で止められる', async () => {
    await connectAndLocate()
    await client.post('/packages', { newPackage: await archiveOf('MT-9.9.9', newFiles()) })
    // アップロードを止めておく。
    let release = (): void => undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    const upload = fs.upload.bind(fs)
    fs.upload = async (...args) => {
      await gate
      return upload(...args)
    }

    const running = await client.post('/confirm/start')
    expect(running).toContain(m.job.updateHeading)
    expect(running).toContain('data-running="true"')
    // 実行中は、切断や終了のボタンを出さない。
    expect(running).not.toContain('action="quit"')

    const events = await client.request('/events')
    expect(events.headers.get('content-type')).toContain('text/event-stream')
    const reader = (events.body as ReadableStream<Uint8Array>).getReader()
    /** その文字が現れるまで読む。 */
    const readUntil = async (text: string): Promise<string> => {
      let received = ''
      while (!received.includes(text)) {
        const { value, done } = await reader.read()
        if (done) throw new Error(`「${text}」が届く前に、接続が閉じました:\n${received}`)
        received += new TextDecoder().decode(value)
      }
      return received
    }
    // 送信の段階に入るまでの進み具合も届くので、その段階の表示が届くまで読む。
    expect(await readUntil('data-phase=\\"upload\\"')).toContain('event: progress\ndata: ')

    // 実行中に別の操作はできない。
    expect(await client.post('/disconnect')).toContain(m.job.alreadyRunning)

    await client.post('/job/abort')
    release()
    await readUntil('event: finished')
    await reader.cancel()

    const aborted = await finished()
    expect(aborted).toContain(m.job.updateAborted)
    expect(aborted).toContain('action="job/retry"')
  })
})

describe('接続先に CHECKSUMS が無いとき', () => {
  beforeEach(() => {
    fs = new MemoryRemoteFs()
    install(fs, { mtDir: layout.mtDir, staticDir: `${layout.mtDir}/mt-static` }, oldFiles(), { checksums: false })
  })

  it('設置済みのバージョンのパッケージも選んでもらう', async () => {
    const page = await connectAndLocate()
    expect(page).toContain('name="oldPackage"')
    expect(textOf(page)).toContain(m.packages.oldPackageHelp('9.9.8'))

    const missing = await client.post('/packages', { newPackage: await archiveOf('MT-9.9.9', newFiles()) })
    expect(missing).toContain(m.packages.oldRequired)
    // 読み込んだ新しいパッケージは、選び直さなくてよい。
    expect(textOf(missing)).toContain(m.packages.loaded('MT-9.9.9.zip', '9.9.9'))

    const wrong = await client.post('/packages', {
      oldPackage: await archiveOf('MT-9.9.7', mtFiles('9.9.7'), { checksums: false }),
    })
    expect(textOf(wrong)).toContain('指定されたパッケージは、設置済みの Movable Type と一致しません')

    const confirm = await client.post('/packages', {
      oldPackage: await archiveOf('MT-9.9.8', oldFiles(), { checksums: false }),
    })
    expect(confirm).toContain(m.confirm.heading)
    expect(textOf(confirm)).toContain(m.confirm.oldSources.package)

    await client.post('/confirm/start')
    expect(await finished()).toContain(m.job.updateCompleted)
    expect(fs.content(`${layout.mtDir}/CHECKSUMS`)).toBe(checksumsOf(newFiles()))
  })
})

describe('mt-static の場所が分からないとき', () => {
  it('接続上の場所を入力してもらう', async () => {
    const elsewhere = { mtDir: layout.mtDir, staticDir: '/home/mt/assets/static' }
    fs = new MemoryRemoteFs()
    install(fs, elsewhere, oldFiles())
    await connectAndLocate()

    const asked = await client.post('/packages', { newPackage: await archiveOf('MT-9.9.9', newFiles()) })
    expect(asked).toContain(m.packages.heading)
    expect(textOf(asked)).toContain(m.packages.staticDirNeeded(undefined))

    const wrong = await client.post('/packages', { staticDir: '/home/mt/assets' })
    expect(textOf(wrong)).toContain('/home/mt/assets に mt-static が見つかりません')

    const confirm = await client.post('/packages', { staticDir: elsewhere.staticDir })
    expect(confirm).toContain(m.confirm.heading)
    expect(textOf(confirm)).toContain(m.confirm.staticSources.user as string)
    // 入力した場所は、次回のために保存する。
    expect((await store.loadConfig()).profiles[0]?.staticDir).toBe(elsewhere.staticDir)
  })
})

describe('開いている画面とのつながり', () => {
  /** 最初に届く分だけを読んで、接続を閉じる。 */
  const firstEvents = async (response: Response): Promise<string> => {
    const reader = (response.body as ReadableStream<Uint8Array>).getReader()
    let received = ''
    while (!received.includes('event: finished')) {
      const { value, done } = await reader.read()
      if (done) break
      received += new TextDecoder().decode(value)
    }
    await reader.cancel()
    return received
  }

  it('画面とつないだままにして、最初に、この起動を見分ける値を名乗る', async () => {
    const html = await client.page()
    const instance = html.match(/<html lang="ja" data-instance="([0-9a-f]{32})">/)?.[1]
    expect(instance).toBeDefined()

    // 処理を実行していなくても、閉じない（終了したときに切れることで、画面が終了を知る）。
    const received = await firstEvents(await client.request('/events'))

    expect(received.startsWith(`event: hello\ndata: {"instance":"${instance}"}`)).toBe(true)
    expect(received).toContain('event: finished')
  })

  it('この起動を見分ける値は、起動のたびに違い、合い言葉が無ければ教えない', async () => {
    const other = appClient(createApp({ session, token: TOKEN, hosts: [TEST_HOST] }))
    const stranger = appClient(createApp({ session, token: TOKEN, hosts: [TEST_HOST] }))
    await other.open(TOKEN)
    const instanceOf = (html: string): string | undefined => html.match(/data-instance="([^"]+)"/)?.[1]

    expect(instanceOf(await other.page())).not.toBe(instanceOf(await client.page()))
    const refused = await stranger.request('/events')
    expect(refused.status).toBe(403)
    expect(await refused.text()).not.toContain('data-instance')
  })

  it('画面のスクリプトは、接続が切れたら入力を止め、つなぎ直さない', async () => {
    const html = await client.page()

    expect(html).toContain('source.onerror = retire;')
    expect(html).toContain('if (retired || !verified) { event.preventDefault(); return; }')
    expect(html).toContain(JSON.stringify(m.app.disconnected))
  })
})

describe('終了', () => {
  it('〔終了する〕で、終了の処理を呼ぶ', async () => {
    const html = await client.post('/quit')

    expect(html).toContain(m.app.quitDone)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(quitCalls).toBe(1)
  })
})

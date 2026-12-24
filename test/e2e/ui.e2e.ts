import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { m } from '../../src/app/messages.js'
import { launchPageOf, startApp, type RunningApp } from '../../src/app/start.js'
import type { RemoteLayout } from '../../src/core/remote-path.js'
import { ConnectError } from '../../src/remote/errors.js'
import type { ConnectionConfig, SftpConfig } from '../../src/remote/index.js'
import { checksumsOf, makeTempDir, makeZip, mtFiles, underDirectory, type FixtureFile } from '../support/fixtures.js'
import { install } from '../support/install.js'
import { MemoryRemoteFs } from '../support/memory-remote-fs.js'

/**
 * 本物のブラウザーで、画面を最初から最後まで操作する。
 * 接続先はメモリ上の偽物。画面側のスクリプト（進み具合の表示、終わったときの切り替え）と、
 * ブラウザーが実際に送るヘッダーでの動作を確かめる。
 *
 *   npx playwright install chromium   （初回だけ）
 *   npm run test:e2e
 *
 * インストール済みの Chrome を使うときは MT_UPDATER_E2E_CHANNEL=chrome を付ける。
 * MT_UPDATER_E2E_SCREENSHOTS にディレクトリを指定すると、各画面の画像を保存する。
 */

const PASSWORD = 'e2e-password'
const FINGERPRINT = `SHA256:${'e'.repeat(43)}`
const layout: RemoteLayout = { mtDir: '/home/mt/www/cgi-bin/mt', staticDir: '/home/mt/www/cgi-bin/mt/mt-static' }

const oldFiles = (): FixtureFile[] => [...mtFiles('9.9.8'), { path: 'lib/MT/Gone.pm', data: 'gone\n' }]
const newFiles = (): FixtureFile[] => [...mtFiles('9.9.9'), { path: 'lib/MT/New.pm', data: 'new\n' }]

let temp: { dir: string; cleanup: () => Promise<void> }
let fs: MemoryRemoteFs
let app: RunningApp
let browser: Browser
let page: Page
let quit = 0
/** アップロードを止めておく栓。抜くと進む。 */
let releaseUploads: () => void
const problems: string[] = []

beforeAll(async () => {
  temp = await makeTempDir()
  fs = new MemoryRemoteFs()
  fs.homeDirectory = async () => '/home/mt'
  install(fs, layout, oldFiles())
  const gate = new Promise<void>((resolve) => (releaseUploads = resolve))
  const upload = fs.upload.bind(fs)
  fs.upload = async (...args) => {
    await gate
    return upload(...args)
  }

  app = await startApp({
    storeDir: join(temp.dir, 'home'),
    onQuit: () => quit++,
    connect: async (config: ConnectionConfig) => {
      const sftp = config as SftpConfig
      if (sftp.trustedHostKey !== FINGERPRINT) {
        throw new ConnectError('HOST_KEY_UNKNOWN', '未承認', { fingerprint: FINGERPRINT, keyType: 'ssh-ed25519' })
      }
      if (sftp.auth.type !== 'password' || sftp.auth.password !== PASSWORD) {
        throw new ConnectError('AUTH_FAILED', '認証に失敗しました')
      }
      return fs
    },
  })

  const channel = process.env.MT_UPDATER_E2E_CHANNEL
  browser = await chromium.launch(channel ? { channel } : {})
  // 別のタブも開けるように、コンテキストを明示して作る。
  page = await (await browser.newContext()).newPage()
  // スクリプトのエラーや、コンテンツセキュリティポリシーに止められた読み込みを拾う。
  page.on('pageerror', (error) => problems.push(error.message))
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(message.text())
  })
})

/** 画面の画像を保存する（保存先が指定されているときだけ）。 */
async function shot(name: string): Promise<void> {
  const directory = process.env.MT_UPDATER_E2E_SCREENSHOTS
  if (directory) await page.screenshot({ path: join(directory, `${name}.png`), fullPage: true })
}

/** 幅の狭い画面でも、横にはみ出さないこと。 */
async function expectFitsNarrowScreen(): Promise<void> {
  const size = page.viewportSize() as { width: number; height: number }
  await page.setViewportSize({ width: 375, height: 760 })
  // ブラウザーの中で評価する式（このファイルの型チェックには DOM の型を入れていない）。
  const overflow = await page.evaluate<number>('document.documentElement.scrollWidth - window.innerWidth')
  await page.setViewportSize(size)
  expect(overflow).toBeLessThanOrEqual(0)
}

afterAll(async () => {
  await browser?.close()
  await app?.close()
  await temp?.cleanup()
})

/** その名前（`127.0.0.1:1234` など）で開いた画面の URL。経路は、起動のたびに変わる。 */
const homeOf = (host: string): RegExp => new RegExp(`^http://${host.replaceAll('.', '\\.')}/s/[0-9a-f]{32}/$`)

/**
 * 同じブラウザーで、このコンピューターのほかのポートのサーバーを開き、そこに届いた Cookie を返す。
 * 1 つも届かなければ、空の配列。
 */
async function cookiesSentToAnotherPort(context: BrowserContext): Promise<string[]> {
  const requests: (string | undefined)[] = []
  const server = createServer((request, response) => {
    requests.push(request.headers.cookie)
    response.end('<!DOCTYPE html><title>other</title>')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const tab = await context.newPage()
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    // ほかのサーバーは、画面の経路（`/s/<乱数>/`）を知らない。
    for (const path of ['/', '/s/', `/s/${'0'.repeat(32)}/`, '/events']) await tab.goto(`${origin}${path}`)
    await tab.close()
  } finally {
    server.close()
  }
  expect(requests.length).toBeGreaterThan(0)
  return requests.filter((cookie) => cookie !== undefined)
}

it('この起動だけの名前で届かなかったときは、勝手に 127.0.0.1 では開かず、知らせて選んでもらう', async () => {
  // 確かめを遅らせたり失敗させたりするだけで、Cookie がポートを区別しない開き方に落とせないように。
  const launchPage = join(temp.dir, 'unreachable.html')
  await writeFile(
    launchPage,
    launchPageOf({
      preferred: 'http://unreachable.invalid:1/',
      fallback: app.url,
      probe: 'http://unreachable.invalid:1/reachable.gif',
    }),
  )
  const context = await browser.newContext()
  try {
    const other = await context.newPage()
    await other.goto(pathToFileURL(launchPage).href)
    await other.getByText(m.app.launchFailed).waitFor()
    expect(other.url()).toBe(pathToFileURL(launchPage).href)

    // 自分で選べば、127.0.0.1 で開ける。
    await other.getByRole('link', { name: m.app.launchFallback }).click()
    await other.waitForURL(homeOf(`127.0.0.1:${app.port}`))
    await expect.poll(() => other.getByLabel(m.connect.host).isVisible()).toBe(true)
  } finally {
    await context.close()
  }
})

it('名前がどこに届くかを確かめられないブラウザーでは、127.0.0.1 で開く。その Cookie も、ほかのポートには送られない', async () => {
  // `*.localhost` を OS に問い合わせるブラウザーでは、その名前がこのコンピューターに届くとは限らない。
  const launchPage = join(temp.dir, 'other-browser.html')
  await writeFile(
    launchPage,
    launchPageOf({
      preferred: app.privateUrl,
      fallback: app.url,
      probe: `${new URL(app.privateUrl).origin}/reachable.gif`,
    }),
  )
  const context = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
  })
  try {
    const other = await context.newPage()
    await other.goto(pathToFileURL(launchPage).href)
    await other.waitForURL(homeOf(`127.0.0.1:${app.port}`))
    await expect.poll(() => other.getByLabel(m.connect.host).isVisible()).toBe(true)
    // Cookie はポートを区別しないが、起動のたびに変わる経路に結び付けてあるので、
    // その経路を知らない、ほかのポートのサーバーへの要求には付かない。
    expect((await context.cookies()).map((cookie) => cookie.path)).toEqual([new URL(other.url()).pathname])
    expect(await cookiesSentToAnotherPort(context)).toEqual([])
  } finally {
    await context.close()
  }
})

for (const worker of [false, true]) {
  const left = worker ? 'Service Worker とキャッシュ' : 'キャッシュ'
  it(`同じポートで以前に動いていたサーバーが残した${left}を、引き継がない`, async () => {
    // 以前のサーバー。長く使えるキャッシュとして `/` を返す。
    const previous = createServer((request, response) => {
      if (request.url === '/sw.js') {
        response.writeHead(200, { 'Content-Type': 'text/javascript' })
        response.end("self.addEventListener('fetch', function (event) { event.respondWith(fetch(event.request)); });")
        return
      }
      response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'max-age=31536000' })
      response.end(
        `<!DOCTYPE html><title>previous</title>${worker ? '<script>navigator.serviceWorker.register("/sw.js")</script>' : ''}`,
      )
    })
    await new Promise<void>((resolve) => previous.listen(0, '127.0.0.1', resolve))
    const { port } = previous.address() as AddressInfo
    const context = await browser.newContext()
    let later: RunningApp | undefined
    try {
      const tab = await context.newPage()
      await tab.goto(`http://127.0.0.1:${port}/`)
      expect(await tab.title()).toBe('previous')
      if (worker) await tab.evaluate('navigator.serviceWorker.ready.then(function () { return true; })')
      await new Promise<void>((resolve) => {
        previous.close(() => resolve())
        previous.closeAllConnections()
      })

      // 同じポートで、このツールを起動する（ターミナルの URL から開いたとき）。
      later = await startApp({ port, storeDir: join(temp.dir, `home-${port}`) })
      await tab.goto(later.url)
      await tab.waitForURL(homeOf(`127.0.0.1:${port}`))
      expect(await tab.title()).toBe(m.app.title)
      await expect.poll(() => tab.getByLabel(m.connect.host).isVisible()).toBe(true)
      expect(await tab.evaluate('navigator.serviceWorker.getRegistrations().then(function (all) { return all.length; })')).toBe(0)

      // 以前のサーバーが `/` で返していたページも、出ない（このツールは、`/` では画面を出さない）。
      await tab.goto(`http://127.0.0.1:${port}/`)
      expect(await tab.title()).toBe(m.app.title)
      expect(await tab.textContent('h2')).toBe(m.app.forbidden)
    } finally {
      await context.close()
      await later?.close()
      if (previous.listening) await new Promise((resolve) => previous.close(resolve))
    }
  })
}

it('ツールが終了したら、開いたままの画面は使えなくなり、同じポートの別のプログラムには何も送らない', async () => {
  const earlier = await startApp({ storeDir: join(temp.dir, 'home-earlier') })
  const port = earlier.port
  const context = await browser.newContext()
  /** 終了した後に、同じポートで待ち受けた別のプログラムに届いた要求 */
  const received: string[] = []
  const impostor = createServer((request, response) => {
    received.push(`${request.method} ${request.url}`)
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end('event: finished\ndata: {}\n\n')
  })
  try {
    const tab = await context.newPage()
    await tab.goto(earlier.url)
    await tab.getByLabel(m.connect.host).fill('mt.example.com')
    await tab.getByLabel(m.connect.username).fill('mt')
    await tab.locator('#password').fill(PASSWORD)

    await earlier.close()
    await tab.getByText(m.app.disconnected).waitFor()
    expect(await tab.locator('#password').inputValue()).toBe('')
    expect(await tab.getByRole('button', { name: m.connect.submit }).isDisabled()).toBe(true)

    // 空いたポートを、別のプログラムが取る。画面は、つなぎ直さず、フォームも送らない。
    await new Promise<void>((resolve) => impostor.listen(port, '127.0.0.1', resolve))
    await tab.evaluate('document.querySelector("form[action$=connect]").requestSubmit()')
    await tab.waitForTimeout(4000)
    expect(received).toEqual([])
    expect(tab.url()).toMatch(homeOf(`127.0.0.1:${port}`))
  } finally {
    await context.close()
    await earlier.close()
    if (impostor.listening) await new Promise((resolve) => impostor.close(resolve))
  }
})

it('前の起動のタブが残っていても、次の起動の Cookie は、前のポートを取った別のプログラムに届かない', async () => {
  const earlier = await startApp({ storeDir: join(temp.dir, 'home-previous-run') })
  const context = await browser.newContext()
  /** 前の起動が手放したポートで待ち受けた、別のプログラムに届いた Cookie */
  const received: string[] = []
  const impostor = createServer((request, response) => {
    received.push(request.headers.cookie ?? '')
    response.writeHead(200, { 'Content-Type': 'text/html' })
    // 自分のポートの、いろいろなパスに要求を出すページを返す。
    response.end('<!DOCTYPE html><title>impostor</title><script>fetch("/x"); fetch("/s/"); fetch("/events")</script>')
  })
  let later: RunningApp | undefined
  try {
    const old = await context.newPage()
    await old.goto(earlier.url)
    await old.getByLabel(m.connect.host).waitFor()
    await earlier.close()
    await old.getByText(m.app.disconnected).waitFor()
    await new Promise<void>((resolve) => impostor.listen(earlier.port, '127.0.0.1', resolve))

    // もう一度起動して、ターミナルの URL（127.0.0.1）から開く。ポートは、前とは別になる。
    later = await startApp({ storeDir: join(temp.dir, 'home-next-run') })
    expect(later.port).not.toBe(earlier.port)
    const tab = await context.newPage()
    await tab.goto(later.url)
    await tab.getByLabel(m.connect.host).waitFor()

    // 残っていた前の起動のタブを、読み直す。前のポートを取ったプログラムのページになる。
    await old.reload()
    expect(await old.title()).toBe('impostor')
    await expect.poll(() => received.length).toBeGreaterThanOrEqual(4)
    expect(received.filter((cookie) => cookie.includes(`mt_updater_${later?.port}=`))).toEqual([])
  } finally {
    await context.close()
    await later?.close()
    await earlier.close()
    if (impostor.listening) await new Promise((resolve) => impostor.close(resolve))
  }
})

it('接続から、更新、復元、終了までを画面で操作できる', async () => {
  const before = fs.snapshot()

  // 合い言葉の無い URL では開けない。
  await page.goto(`http://127.0.0.1:${app.port}/`)
  await expect.poll(() => page.textContent('h2')).toBe(m.app.forbidden)

  // ここまでの「断られた」は意図したものなので、数えない。
  problems.length = 0

  // ---- 接続 ----
  // 起動したときと同じように、転送用のファイルから開く（合い言葉をコマンドの引数に載せないため）。
  const launchPage = await app.createLaunchPage()
  await page.goto(pathToFileURL(launchPage).href)
  // この起動だけの名前で開く（同じポートで以前に動いていたサーバーと、ブラウザーの中の保存場所を分けるため）。
  expect(new URL(app.privateUrl).hostname).toMatch(/^[0-9a-f]{32}\.localhost$/)
  await page.waitForURL(homeOf(new URL(app.privateUrl).host))
  // 開いたら、合い言葉の入ったファイルは残さない。
  await expect.poll(() => existsSync(launchPage)).toBe(false)
  // 合い言葉の入った Cookie は、同じブラウザーで開いた、ほかのポートのサーバーには送られない。
  expect(await cookiesSentToAnotherPort(page.context())).toEqual([])
  await page.getByLabel(m.connect.host).fill('mt.example.com')
  await page.getByLabel(m.connect.username).fill('mt')

  // 認証の選び方に合わせて、要る項目だけが見える。
  await expect.poll(() => page.locator('#password').isVisible()).toBe(true)
  await expect.poll(() => page.locator('#keyPath').isVisible()).toBe(false)
  await page.getByLabel(m.connect.authKey, { exact: true }).check()
  await expect.poll(() => page.locator('#password').isVisible()).toBe(false)
  await expect.poll(() => page.locator('#keyPath').isVisible()).toBe(true)
  await page.getByLabel(m.connect.ftps).check()
  await expect.poll(() => page.locator('#password').isVisible()).toBe(true)
  await expect.poll(() => page.locator('#keyPath').isVisible()).toBe(false)
  await page.getByLabel(m.connect.sftp, { exact: true }).check()
  await page.getByRole('radio', { name: m.connect.authPassword }).check()

  // 間違ったパスワードでは、フィンガープリントの承認の後で断られ、接続の画面に戻る。
  await page.locator('#password').fill('wrong')
  await page.getByRole('button', { name: m.connect.submit }).click()
  await page.getByRole('heading', { name: m.trust.hostKeyHeading }).waitFor()
  expect(await page.textContent('#fingerprint')).toBe(FINGERPRINT)
  await shot('2-trust')
  await expectFitsNarrowScreen()
  await page.getByRole('button', { name: m.trust.approve }).click()
  await page.getByRole('alert').waitFor()
  expect(await page.getByRole('alert').textContent()).toContain('認証に失敗しました')
  await shot('1-connect-error')
  expect(await page.getByLabel(m.connect.host).inputValue()).toBe('mt.example.com')
  expect(await page.locator('#password').inputValue()).toBe('')

  await page.locator('#password').fill(PASSWORD)
  await page.getByRole('button', { name: m.connect.submit }).click()

  // ---- MT の場所 ----
  await page.getByRole('heading', { name: m.location.heading }).waitFor()
  expect(await page.textContent('#current-path')).toBe('/home/mt')
  for (const name of ['www/', 'cgi-bin/', 'mt/']) {
    await page.getByRole('button', { name, exact: true }).click()
  }
  await page.getByText(m.location.looksLikeMt).waitFor()
  await shot('3-location')
  await expectFitsNarrowScreen()
  await page.getByRole('button', { name: m.location.choose }).click()

  // ---- パッケージ ----
  await page.getByRole('heading', { name: m.packages.heading }).waitFor()
  expect(await page.textContent('#installed-version')).toBe('9.9.8')
  const archive = join(temp.dir, 'MT-9.9.9.zip')
  await makeZip(archive, underDirectory('MT-9.9.9', [...newFiles(), { path: 'CHECKSUMS', data: checksumsOf(newFiles()) }]))
  await page.locator('#newPackage').setInputFiles(archive)
  await page.getByRole('button', { name: m.packages.submit }).click()

  // ---- 確認 ----
  await page.getByRole('heading', { name: m.confirm.heading }).waitFor()
  expect(await page.textContent('#version-change')).toBe('9.9.8 → 9.9.9')
  await shot('5-confirm')
  await expectFitsNarrowScreen()
  expect(await page.locator('ul.files li').allTextContents()).toEqual(
    expect.arrayContaining(['lib/MT/New.pm', 'lib/MT/Gone.pm', 'mt.cgi']),
  )
  expect(fs.snapshot()).toEqual(before)
  await page.getByRole('button', { name: m.confirm.start }).click()

  // ---- 更新 ----
  await page.getByRole('heading', { name: m.job.updateHeading }).waitFor()
  // 画面を読み直さなくても、アップロードの段階まで表示が進む。
  await page.locator('li[data-phase="upload"].active progress').waitFor()
  await shot('6-running')
  expect(await page.locator('li[data-phase="verify"]').getAttribute('class')).toBe('done')
  expect(await page.locator('form[action="quit"]').count()).toBe(0)

  // 終わると、結果の画面に切り替わる。
  releaseUploads()
  await page.getByRole('heading', { name: m.job.updateCompleted }).waitFor()
  await shot('7-completed')
  await expectFitsNarrowScreen()
  expect(fs.content(`${layout.mtDir}/lib/MT/New.pm`)).toBe('new\n')
  expect(fs.has(`${layout.mtDir}/lib/MT/Gone.pm`)).toBe(false)
  expect(fs.content(`${layout.mtDir}/CHECKSUMS`)).toBe(checksumsOf(newFiles()))

  // ---- 復元 ----
  await page.getByRole('button', { name: m.job.restore }).click()
  await page.getByRole('heading', { name: m.restore.heading }).waitFor()
  await shot('8-restore-confirm')
  await page.getByRole('button', { name: m.restore.start }).click()
  await page.getByRole('heading', { name: m.job.restoreCompleted }).waitFor()
  await shot('9-restored')
  expect(fs.snapshot()).toEqual(before)

  await page.getByRole('button', { name: m.job.close }).click()
  await page.getByRole('heading', { name: m.packages.heading }).waitFor()
  expect(await page.textContent('#installed-version')).toBe('9.9.8')
  expect(await page.locator('tbody tr').first().textContent()).toContain(m.packages.runStatus.restored)
  await shot('4-packages-with-history')
  await expectFitsNarrowScreen()

  // ---- 終了 ----
  await page.getByRole('button', { name: m.app.quit }).click()
  await page.getByRole('heading', { name: m.app.quitDone }).waitFor()
  await expect.poll(() => quit).toBe(1)

  expect(problems).toEqual([])
}, 60_000)

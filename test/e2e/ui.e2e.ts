import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium, type Browser, type Page } from 'playwright'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { m } from '../../src/app/messages.js'
import { startApp, type RunningApp } from '../../src/app/start.js'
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
  page = await browser.newPage()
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
  await page.waitForURL(`http://127.0.0.1:${app.port}/`)
  // 開いたら、合い言葉の入ったファイルは残さない。
  await expect.poll(() => existsSync(launchPage)).toBe(false)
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

  // 間違ったパスワードでは、指紋の承認の後で断られ、接続の画面に戻る。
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
  expect(await page.locator('form[action="/quit"]').count()).toBe(0)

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

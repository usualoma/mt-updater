import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { launchPageOf, startApp, type RunningApp } from '../src/app/start.js'
import { makeTempDir } from './support/fixtures.js'

/**
 * 起動したときにブラウザーへ渡すもの。
 *
 * 合い言葉を含む URL をコマンドの引数に渡すと、同じコンピューターのほかの利用者から
 * プロセスの一覧で見えてしまう。本人だけが読めるファイルに書いて、それを開かせる。
 */

let temp: Awaited<ReturnType<typeof makeTempDir>>
let app: RunningApp

beforeEach(async () => {
  temp = await makeTempDir()
  app = await startApp({ storeDir: temp.dir })
})

afterEach(async () => {
  await app.close()
  await temp.cleanup()
})

describe('ブラウザーに開かせる、転送用のファイル', () => {
  it('合い言葉つきの URL に移る内容で、本人だけが読める', async () => {
    const path = await app.createLaunchPage()

    const html = await readFile(path, 'utf8')
    expect(html).toContain(`<meta http-equiv="refresh" content="0;url=${app.url}">`)
    expect(html).toContain(`<a href="${app.url}">`)
    // 保存先の中に置く（ほかの利用者が書ける、共有の一時ディレクトリには置かない）。
    expect(path.startsWith(temp.dir)).toBe(true)
    // Windows には、このパーミッションの考え方が無い（ホームディレクトリの権限で守られる）。
    if (process.platform !== 'win32') {
      expect((await stat(path)).mode & 0o777).toBe(0o600)
      expect((await stat(dirname(path))).mode & 0o777).toBe(0o700)
    }
  })

  it('ファイルの場所には、合い言葉を含めない', async () => {
    const path = await app.createLaunchPage()

    const token = new URL(app.url).searchParams.get('token') as string
    expect(token.length).toBeGreaterThan(20)
    expect(path).not.toContain(token)
  })

  it('画面が開かれたら消す', async () => {
    const path = await app.createLaunchPage()

    const response = await fetch(app.url, { redirect: 'manual' })

    expect(response.status).toBe(200)
    await expect.poll(() => existsSync(path)).toBe(false)
  })

  it('合い言葉が違うアクセスでは消さない', async () => {
    const path = await app.createLaunchPage()

    const response = await fetch(`http://127.0.0.1:${app.port}/?token=wrong`)

    expect(response.status).toBe(403)
    expect(existsSync(path)).toBe(true)
  })

  it('開かれないまま終了するときも消す', async () => {
    const path = await app.createLaunchPage()

    await app.close()

    expect(existsSync(dirname(path))).toBe(false)
  })
})

describe('転送用の HTML', () => {
  it('URL を、属性の値として書く', () => {
    const html = launchPageOf('http://127.0.0.1:1/?a=1&b="<x>')

    expect(html).toContain('content="0;url=http://127.0.0.1:1/?a=1&amp;b=&quot;&lt;x>"')
    expect(html).not.toContain('"<x>')
  })
})

import { existsSync } from 'node:fs'
import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { readFile, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { m } from '../src/app/messages.js'
import { launchPageOf, openCommandOf, startApp, type RunningApp } from '../src/app/start.js'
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
    const privateOrigin = new URL(app.privateUrl).origin
    // この起動だけの名前で届くことを確かめてから、その名前で開く。
    expect(html).toContain(`var preferred = "${app.privateUrl}";`)
    expect(html).toContain(`var probe = "${privateOrigin}/reachable.gif";`)
    expect(html).toContain('image.onload = function () { clearTimeout(timer); go(preferred); };')
    // その名前がどこに届くかを確かめられないブラウザーと、スクリプトが動かないブラウザーでは、127.0.0.1 で開く。
    expect(html).toContain(`var fallback = "${app.url}";`)
    expect(html).toContain('{ go(fallback); return; }')
    expect(html).toContain(`<noscript><meta http-equiv="refresh" content="0;url=${app.url}"></noscript>`)
    // 届かなかったときは、勝手に 127.0.0.1 では開かない。知らせて、選んでもらう。
    expect(html.match(/go\(fallback\)/g)).toHaveLength(1)
    expect(html).toContain(`<div id="failed" hidden>\n<p>${m.app.launchFailed}</p>`)
    expect(html).toContain(`<p><a href="${app.url}">${m.app.launchFallback}</a></p>`)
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

describe('この起動だけの名前', () => {
  /** Host ヘッダーを指定して送る（名前を引けない環境でも確かめられるように）。 */
  const get = (host: string, path: string): Promise<{ status: number; cookies: string[] }> =>
    new Promise((resolve, reject) => {
      request({ host: '127.0.0.1', port: app.port, path, headers: { host } }, (response) => {
        response.resume()
        response.on('end', () =>
          resolve({ status: response.statusCode ?? 0, cookies: response.headers['set-cookie'] ?? [] }),
        )
      })
        .on('error', reject)
        .end()
    })

  it('ほかの利用者には分からない、起動のたびに違う名前にする', async () => {
    const other = await startApp({ storeDir: temp.dir })
    try {
      const { hostname, port } = new URL(app.privateUrl)
      expect(hostname).toMatch(/^[0-9a-f]{32}\.localhost$/)
      expect(Number(port)).toBe(app.port)
      expect(new URL(other.privateUrl).hostname).not.toBe(hostname)
    } finally {
      await other.close()
    }
  })

  it('その名前で開けて、Cookie はその名前だけに結び付く', async () => {
    const { host, pathname, search } = new URL(app.privateUrl)

    const opened = await get(host, pathname + search)

    expect(opened.status).toBe(200)
    expect(opened.cookies).toHaveLength(1)
    // Domain を付けると、上位の名前（localhost）のサーバーにも送られてしまう。
    expect(opened.cookies[0]).not.toMatch(/domain=/i)
    expect(opened.cookies[0]).toMatch(/SameSite=Strict/i)
  })

  it('ほかの起動の名前では開けない', async () => {
    const { pathname, search } = new URL(app.privateUrl)

    const response = await get(`${'0'.repeat(32)}.localhost:${app.port}`, pathname + search)

    expect(response.status).toBe(403)
    expect(response.cookies).toHaveLength(0)
  })
})

describe('待ち受けるアドレス', () => {
  /** このコンピューターで ::1 を使えるか（使えない環境では、確かめられない）。 */
  const hasIpv6Loopback = (): Promise<boolean> =>
    new Promise((resolve) => {
      const probe = createServer()
      probe.once('error', () => resolve(false))
      probe.listen({ host: '::1', port: 0, ipv6Only: true }, () => probe.close(() => resolve(true)))
    })

  it('::1 の同じポートも自分で押さえて、この起動だけの名前がどちらに届いても応える', async (context) => {
    if (!(await hasIpv6Loopback())) return context.skip()
    const { host } = new URL(app.privateUrl)

    // ブラウザーによっては、`<乱数>.localhost` を ::1 に向ける。
    const status = await new Promise<number>((resolve, reject) => {
      request({ host: '::1', port: app.port, path: '/reachable.gif', headers: { host } }, (response) => {
        response.resume()
        response.on('end', () => resolve(response.statusCode ?? 0))
      })
        .on('error', reject)
        .end()
    })

    expect(status).toBe(200)
  })

  it('::1 の同じポートをほかのプログラムが使っていたら、起動しない', async (context) => {
    if (!(await hasIpv6Loopback())) return context.skip()
    const other = createServer()
    await new Promise<void>((resolve) => other.listen({ host: '::1', port: 0, ipv6Only: true }, resolve))
    try {
      const { port } = other.address() as AddressInfo

      // そこで待ち受けている相手に、合い言葉の入った要求が届いてしまう。
      await expect(startApp({ storeDir: temp.dir, port })).rejects.toMatchObject({ code: 'EADDRINUSE' })
      // 127.0.0.1 の側を、つかんだままにしない。
      const again = createServer()
      await new Promise<void>((resolve, reject) => {
        again.once('error', reject)
        again.listen(port, '127.0.0.1', resolve)
      })
      await new Promise((resolve) => again.close(resolve))
    } finally {
      await new Promise((resolve) => other.close(resolve))
    }
  })

  it('終了すると、どちらのアドレスでも待ち受けをやめる', async (context) => {
    if (!(await hasIpv6Loopback())) return context.skip()
    const other = await startApp({ storeDir: temp.dir })

    await other.close()

    for (const host of ['127.0.0.1', '::1']) {
      const again = createServer()
      await new Promise<void>((resolve, reject) => {
        again.once('error', reject)
        again.listen({ host, port: other.port, ipv6Only: true }, resolve)
      })
      await new Promise((resolve) => again.close(resolve))
    }
  })
})

describe('転送用の HTML', () => {
  it('URL を、属性の値やスクリプトの文字列として書く', () => {
    const tricky = 'http://127.0.0.1:1/?a=1&b="</script><x>'
    const html = launchPageOf({ preferred: tricky, fallback: tricky, probe: tricky })

    expect(html).toContain('content="0;url=http://127.0.0.1:1/?a=1&amp;b=&quot;&lt;/script>&lt;x>"')
    expect(html).toContain('var preferred = "http://127.0.0.1:1/?a=1&b=\\"\\u003c/script>\\u003cx>";')
    // 書いたもの以外に、タグが増えていない。
    expect(html.match(/<\/script>/g)).toHaveLength(1)
    expect(html).not.toContain('<x>')
  })
})

describe('ブラウザーを開くコマンド', () => {
  const path = '/home/me/.mt-updater/tmp/1-abc/open.html'

  it('合い言葉の無い、ファイルの場所だけを渡す', () => {
    expect(openCommandOf(path, 'darwin', {})).toEqual(['open', [path]])
    expect(openCommandOf(path, 'linux', {})).toEqual(['xdg-open', [path]])
  })

  it('Windows では、Windows のディレクトリにある explorer.exe を、場所を付けて起動する', () => {
    const file = 'C:\\Users\\me\\.mt-updater\\tmp\\1-abc\\open.html'

    // 名前だけで起動すると、コマンドを実行したディレクトリにある同じ名前のファイルが動きうる。
    expect(openCommandOf(file, 'win32', { SystemRoot: 'D:\\WINNT' })).toEqual(['D:\\WINNT\\explorer.exe', [file]])
    expect(openCommandOf(file, 'win32', { windir: 'C:\\Windows' })).toEqual(['C:\\Windows\\explorer.exe', [file]])
    expect(openCommandOf(file, 'win32', {})).toEqual(['C:\\Windows\\explorer.exe', [file]])
  })
})

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import type { Server } from 'node:http'
import type { AddressInfo, ListenOptions } from 'node:net'
import { join, win32 } from 'node:path'
import { createAdaptorServer } from '@hono/node-server'
import type { Hono } from 'hono'
import { m } from './messages.js'
import { createApp, createToken, PROBE_PATH } from './server.js'
import { Session, type SessionOptions } from './session.js'
import { defaultStoreDir, Store } from './store.js'

export interface StartOptions {
  /** 待ち受けるポート。省くと、空いているポートを使う。 */
  port?: number | undefined
  /** 保存先。省くと `~/.mt-updater`（環境変数 MT_UPDATER_HOME で変えられる）。 */
  storeDir?: string | undefined
  /** 接続の方法の差し替え（テスト用） */
  connect?: SessionOptions['connect']
  /** 〔終了する〕が押されたときに呼ばれる。 */
  onQuit?: () => void
}

export interface RunningApp {
  /** 画面を開く URL（合い言葉を含む）。ターミナルに出す。どのブラウザーでも開ける。 */
  url: string
  /**
   * この起動だけの名前（`<乱数>.localhost`）で画面を開く URL（合い言葉を含む）。
   *
   * Cookie はポートを区別しないので、`127.0.0.1` で開くと、同じブラウザーで開いた
   * `127.0.0.1` のほかのポートのサーバーにも、合い言葉の入った Cookie が送られる。
   * 名前は区別するので、ほかの誰も知らない名前で開けば、ほかのサーバーには送られない。
   * 起動のたびに名前が変わるので、同じポートで以前に動いていたサーバーが、ブラウザーに
   * 残したもの（Service Worker など）を引き継ぐこともない。
   *
   * この名前がどこに届くかは、ブラウザーが決める。自分でこのコンピューターに向けると
   * 分かっているブラウザーでだけ使うよう、転送用のファイルが確かめる（`launchPageOf`）。
   */
  privateUrl: string
  port: number
  session: Session
  /**
   * ブラウザーに開かせる、転送用のファイルを作って、その場所を返す。開くと `privateUrl` に
   * （その名前を使えないブラウザーでは `url` に）移る。
   *
   * 合い言葉を含む URL をコマンドの引数に渡すと、同じコンピューターのほかの利用者から、
   * プロセスの一覧で見えてしまう。そこで、本人だけが読めるファイルに書いて、それを開かせる。
   * ファイルは、画面が開かれたとき（合い言葉を受け取ったとき）と、終了するときに消す。
   */
  createLaunchPage(): Promise<string>
  /** 実行中の処理を中断し、接続を閉じて、待ち受けをやめる。 */
  close(): Promise<void>
}

/**
 * 手元のサーバーを起動する。このコンピューターの中（127.0.0.1 と ::1）からしかつながらない。
 */
export async function startApp(options: StartOptions = {}): Promise<RunningApp> {
  const store = new Store(options.storeDir ?? defaultStoreDir())
  await store.removeStaleWorkDirs()
  const session = new Session({ store, ...(options.connect ? { connect: options.connect } : {}) })
  const token = createToken()

  // 受け付ける Host はポートが決まってから分かるので、待ち受けを始めてからアプリを作る。
  let app: Hono<{ Variables: { nonce: string } }> | undefined
  const servers = await listenOnLoopback(
    (request) => (app ? app.fetch(request) : new Response(null, { status: 503 })),
    options.port,
  )
  const { port } = (servers[0] as Server).address() as AddressInfo
  const url = `http://127.0.0.1:${port}/?token=${token}`
  // ほかの利用者には分からない名前にする（待ち受けているアドレスとポートは、誰にでも見える）。
  const privateHost = `${randomBytes(16).toString('hex')}.localhost:${port}`
  const privateUrl = `http://${privateHost}/?token=${token}`

  let launchDir: Promise<string> | undefined
  const removeLaunchPage = async (): Promise<void> => {
    const dir = launchDir
    launchDir = undefined
    if (dir) await dir.then((path) => store.removeWorkDir(path)).catch(() => undefined)
  }

  app = createApp({
    session,
    token,
    hosts: [`127.0.0.1:${port}`, `localhost:${port}`],
    privateHost,
    onOpened: () => void removeLaunchPage(),
    ...(options.onQuit ? { onQuit: options.onQuit } : {}),
  })

  let closing: Promise<void> | undefined
  return {
    url,
    privateUrl,
    port,
    session,
    createLaunchPage: async () => {
      // 展開先と同じ、本人だけが入れるディレクトリに置く（異常終了で残っても、次の起動で消える）。
      const path = join(await (launchDir ??= store.createWorkDir()), LAUNCH_FILE)
      const page = launchPageOf({ preferred: privateUrl, fallback: url, probe: `http://${privateHost}${PROBE_PATH}` })
      await writeFile(path, page, { mode: 0o600 })
      return path
    },
    close: () =>
      (closing ??= (async () => {
        await removeLaunchPage()
        await session.dispose()
        await Promise.all(servers.map(closeServer))
      })()),
  }
}

type Fetch = (request: Request) => Response | Promise<Response>

/** 空いているポートを選ぶときに、選び直す回数の上限 */
const MAX_PORT_ATTEMPTS = 10

/**
 * このコンピューターの中からだけつながる 2 つのアドレス（127.0.0.1 と ::1）の、同じポートで待ち受ける。
 *
 * `<乱数>.localhost` が 2 つのどちらに届くかは、ブラウザーが決める。片方しか押さえていないと、
 * もう片方の同じポートで待ち受けたほかの利用者に、合い言葉の入った要求が届いてしまう。
 */
async function listenOnLoopback(fetch: Fetch, port: number | undefined): Promise<Server[]> {
  for (let attempt = 1; ; attempt++) {
    const v4 = await listen(fetch, { host: '127.0.0.1', port: port ?? 0 })
    try {
      const v6 = await listen(fetch, { host: '::1', port: (v4.address() as AddressInfo).port, ipv6Only: true })
      return [v4, v6]
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      // IPv6 を使えないコンピューターでは、::1 では誰も待ち受けられない。
      if (code === 'EADDRNOTAVAIL' || code === 'EAFNOSUPPORT') return [v4]
      await closeServer(v4)
      // ::1 の側だけがふさがっている。ポートが決められているときは、使えないと知らせる。
      if (port || code !== 'EADDRINUSE' || attempt >= MAX_PORT_ATTEMPTS) throw error
    }
  }
}

function listen(fetch: Fetch, options: ListenOptions): Promise<Server> {
  const server = createAdaptorServer({ fetch }) as Server
  return new Promise<Server>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options, () => {
      server.off('error', reject)
      resolve(server)
    })
  })
}

function closeServer(server: Server): Promise<void> {
  return new Promise<void>((resolve) => {
    server.close(() => resolve())
    // 進み具合を送り続けている接続が残っていると、いつまでも閉じない。
    server.closeAllConnections()
  })
}

const LAUNCH_FILE = 'open.html'

/** `probe` を読み込めるかを確かめる回数と、1 回に待つ時間、やり直すまでの間 */
const PROBE_ATTEMPTS = 3
const PROBE_TIMEOUT_MS = 2000
const PROBE_RETRY_MS = 300

export interface LaunchTargets {
  /** できればここに移る（この起動だけの名前） */
  preferred: string
  /** `preferred` を使えないブラウザーで移る先（127.0.0.1） */
  fallback: string
  /** `preferred` と同じ名前で届くかを確かめる画像の URL */
  probe: string
}

/**
 * 開くと、画面へ移る HTML。
 *
 * `preferred` の名前（`<乱数>.localhost`）がどこに届くかは、ブラウザーが決める。そこで、DNS に
 * 問い合わせずに、自分でこのコンピューターに向けると分かっているブラウザーでだけ `preferred` を使う。
 * そのほかのブラウザーと、スクリプトが動かないブラウザーでは、すぐに `fallback` に移る。
 *
 * `preferred` を使えるはずのブラウザーで `probe` を読み込めなかったときは、勝手に `fallback` には
 * 移らない（確かめを遅らせたり失敗させたりするだけで、Cookie がポートを区別しない開き方に
 * 落とせてしまうため）。開けなかったことを知らせて、どうするかを選んでもらう。
 */
export function launchPageOf(targets: LaunchTargets): string {
  const attribute = (value: string): string =>
    value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
  // </script> などで、スクリプトの外に出られないようにする。
  const literal = (value: string): string => JSON.stringify(value).replaceAll('<', '\\u003c')
  const fallback = attribute(targets.fallback)
  return [
    '<!DOCTYPE html>',
    '<html lang="ja">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="referrer" content="no-referrer">',
    `<noscript><meta http-equiv="refresh" content="0;url=${fallback}"></noscript>`,
    `<title>${m.app.title}</title>`,
    '</head>',
    '<body>',
    `<noscript><p><a href="${fallback}">${m.app.launchLink}</a></p></noscript>`,
    '<div id="failed" hidden>',
    `<p>${m.app.launchFailed}</p>`,
    `<p><button type="button" id="retry">${m.app.launchRetry}</button></p>`,
    `<p><a href="${fallback}">${m.app.launchFallback}</a></p>`,
    `<p>${m.app.launchFallbackNote}</p>`,
    '</div>',
    '<script>',
    '(function () {',
    `  var preferred = ${literal(targets.preferred)};`,
    `  var fallback = ${literal(targets.fallback)};`,
    `  var probe = ${literal(targets.probe)};`,
    '  var moved = false;',
    '  function go(url) { if (!moved) { moved = true; location.replace(url); } }',
    // Chromium 系（Chrome、Edge など）と Firefox 84 以降は、`*.localhost` を自分でループバックに向ける。
    '  var ua = navigator.userAgent;',
    '  var firefox = /Firefox\\/(\\d+)/.exec(ua);',
    '  var chromium = /(?:Chrome|Chromium)\\/\\d/.test(ua) && !/Edge\\//.test(ua);',
    '  if (!chromium && !(firefox && Number(firefox[1]) >= 84)) { go(fallback); return; }',
    `  var left = ${PROBE_ATTEMPTS};`,
    '  function attempt() {',
    '    var settled = false;',
    '    var image = new Image();',
    '    function failed() {',
    '      if (settled) return;',
    '      settled = true;',
    '      clearTimeout(timer);',
    `      if (--left > 0) setTimeout(attempt, ${PROBE_RETRY_MS});`,
    "      else if (!moved) document.getElementById('failed').hidden = false;",
    '    }',
    `    var timer = setTimeout(failed, ${PROBE_TIMEOUT_MS});`,
    // 遅れて読み込めたときも、この起動だけの名前で開く。
    '    image.onload = function () { clearTimeout(timer); go(preferred); };',
    '    image.onerror = failed;',
    "    image.src = probe + '?' + left;",
    '  }',
    "  document.getElementById('retry').onclick = function () { location.reload(); };",
    '  attempt();',
    '})();',
    '</script>',
    '</body>',
    '</html>',
    '',
  ].join('\n')
}

/**
 * 手元の HTML ファイル（`createLaunchPage` で作ったもの）を、既定のブラウザーで開く。
 * 開けなくても、エラーにはしない（URL はターミナルに出してある）。
 *
 * 引数はほかの利用者からも見えるので、合い言葉を含む URL をここに渡してはいけない。
 */
export function openInBrowser(path: string): void {
  const [command, args] = openCommandOf(path)
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true })
    child.on('error', () => undefined)
    child.unref()
  } catch {
    // 何もしない
  }
}

/**
 * 手元のファイルを既定のブラウザーで開くための、コマンドと引数。
 */
export function openCommandOf(
  path: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): [command: string, args: string[]] {
  if (platform === 'darwin') return ['open', [path]]
  if (platform !== 'win32') return ['xdg-open', [path]]
  // cmd の `start` は、パスに `&` などがあると別のコマンドとして解釈してしまうので使わない。
  //
  // 名前だけで起動すると、Windows では、コマンドを実行したディレクトリにある同じ名前の
  // ファイルが先に見つかることがある。Windows のディレクトリにあるものを、場所を付けて指定する。
  const root = env.SystemRoot || env.SYSTEMROOT || env.windir || 'C:\\Windows'
  return [win32.join(root, 'explorer.exe'), [path]]
}

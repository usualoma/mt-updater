import { spawn } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { createAdaptorServer } from '@hono/node-server'
import type { Hono } from 'hono'
import { m } from './messages.js'
import { createApp, createToken } from './server.js'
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
  /** 画面を開く URL（合い言葉を含む） */
  url: string
  port: number
  session: Session
  /**
   * ブラウザーに開かせる、転送用のファイルを作って、その場所を返す。開くと `url` に移る。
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
 * 手元のサーバーを起動する。このコンピューターの中（127.0.0.1）からしかつながらない。
 */
export async function startApp(options: StartOptions = {}): Promise<RunningApp> {
  const store = new Store(options.storeDir ?? defaultStoreDir())
  await store.removeStaleWorkDirs()
  const session = new Session({ store, ...(options.connect ? { connect: options.connect } : {}) })
  const token = createToken()

  // 受け付ける Host はポートが決まってから分かるので、待ち受けを始めてからアプリを作る。
  let app: Hono<{ Variables: { nonce: string } }> | undefined
  const server = createAdaptorServer({
    fetch: (request) => (app ? app.fetch(request) : new Response(null, { status: 503 })),
  }) as Server
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const { port } = server.address() as AddressInfo
  const url = `http://127.0.0.1:${port}/?token=${token}`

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
    onOpened: () => void removeLaunchPage(),
    ...(options.onQuit ? { onQuit: options.onQuit } : {}),
  })

  let closing: Promise<void> | undefined
  return {
    url,
    port,
    session,
    createLaunchPage: async () => {
      // 展開先と同じ、本人だけが入れるディレクトリに置く（異常終了で残っても、次の起動で消える）。
      const path = join(await (launchDir ??= store.createWorkDir()), LAUNCH_FILE)
      await writeFile(path, launchPageOf(url), { mode: 0o600 })
      return path
    },
    close: () =>
      (closing ??= (async () => {
        await removeLaunchPage()
        await session.dispose()
        await new Promise<void>((resolve) => {
          server.close(() => resolve())
          // 進み具合を送り続けている接続が残っていると、いつまでも閉じない。
          server.closeAllConnections()
        })
      })()),
  }
}

const LAUNCH_FILE = 'open.html'

/** 開くと、すぐに `url` へ移る HTML。 */
export function launchPageOf(url: string): string {
  const href = url.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
  return [
    '<!DOCTYPE html>',
    '<html lang="ja">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="referrer" content="no-referrer">',
    `<meta http-equiv="refresh" content="0;url=${href}">`,
    `<title>${m.app.title}</title>`,
    '</head>',
    '<body>',
    `<p><a href="${href}">${m.app.launchLink}</a></p>`,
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
  const [command, args] =
    process.platform === 'darwin'
      ? ['open', [path]]
      : process.platform === 'win32'
        ? // cmd の `start` は、パスに `&` などがあると別のコマンドとして解釈してしまうので使わない。
          ['explorer.exe', [path]]
        : ['xdg-open', [path]]
  try {
    const child = spawn(command as string, args as string[], { stdio: 'ignore', detached: true })
    child.on('error', () => undefined)
    child.unref()
  } catch {
    // 何もしない
  }
}

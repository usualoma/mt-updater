import { spawn } from 'node:child_process'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createAdaptorServer } from '@hono/node-server'
import type { Hono } from 'hono'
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
  app = createApp({
    session,
    token,
    hosts: [`127.0.0.1:${port}`, `localhost:${port}`],
    ...(options.onQuit ? { onQuit: options.onQuit } : {}),
  })

  let closing: Promise<void> | undefined
  return {
    url: `http://127.0.0.1:${port}/?token=${token}`,
    port,
    session,
    close: () =>
      (closing ??= (async () => {
        await session.dispose()
        await new Promise<void>((resolve) => {
          server.close(() => resolve())
          // 進み具合を送り続けている接続が残っていると、いつまでも閉じない。
          server.closeAllConnections()
        })
      })()),
  }
}

/** 既定のブラウザーで URL を開く。開けなくても、エラーにはしない（URL はターミナルに出してある）。 */
export function openInBrowser(url: string): void {
  const [command, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '', url]]
        : ['xdg-open', [url]]
  try {
    const child = spawn(command as string, args as string[], { stdio: 'ignore', detached: true })
    child.on('error', () => undefined)
    child.unref()
  } catch {
    // 何もしない
  }
}

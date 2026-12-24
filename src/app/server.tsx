import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as WebReadableStream } from 'node:stream/web'
import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { setCookie } from 'hono/cookie'
import type { Child } from 'hono/jsx'
import { streamSSE } from 'hono/streaming'
import { m } from './messages.js'
import { Session, SessionError, type ConnectInput, type PackageInput, type ShownTrust, type Step } from './session.js'
import {
  ConfirmView,
  ConnectView,
  EnterPage,
  JobProgress,
  JobView,
  LocationView,
  MessagePage,
  PackageView,
  Page,
  RestoreView,
  TrustView,
} from './views.js'

export interface AppOptions {
  session: Session
  /**
   * この画面を開くための合い言葉。起動時に作り、ターミナルに出す URL に含める。
   * 手元のほかのプログラムや、ブラウザーで開いているほかのサイトから操作されないようにする。
   */
  token: string
  /**
   * 受け付ける Host ヘッダー（`127.0.0.1:12345` など）。DNS リバインディングへの対策。
   * Cookie は、開かれた名前だけに結び付く（Domain を付けない）。
   */
  hosts: string[]
  /** この起動だけの名前（`<乱数>.localhost:12345`）。これも受け付ける。 */
  privateHost?: string
  /** 合い言葉つきの URL が開かれたときに呼ばれる。 */
  onOpened?: () => void
  /** 〔終了する〕が押されたときに呼ばれる。 */
  onQuit?: () => void
}

/**
 * アップロードできるパッケージの大きさの上限（2 つ合わせて）。MT のパッケージは 30 MB ほど。
 * 受け取った内容はいったんメモリに載るので、大きくしすぎない。
 */
const MAX_UPLOAD_BYTES = 300 * 1024 ** 2

const STEP_INDEX: Partial<Record<Step, number>> = { connect: 0, trust: 0, location: 1, package: 2, confirm: 3 }

/**
 * その名前でこのサーバーに届くかを、転送用のファイルが確かめるための画像（1×1 の GIF）。
 * `<乱数>.localhost` のような名前を引けないブラウザーがあるので、開く前に確かめる。
 */
export const PROBE_PATH = '/reachable.gif'
const PROBE_IMAGE = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')

type Env = { Variables: { nonce: string } }

export function createToken(): string {
  return randomBytes(32).toString('base64url')
}

export function createApp(options: AppOptions): Hono<Env> {
  const { session, token } = options
  const privateHost = options.privateHost?.toLowerCase()
  const hosts = new Set([...options.hosts, ...(privateHost ? [privateHost] : [])].map((host) => host.toLowerCase()))
  const origins = new Set([...hosts].map((host) => `http://${host}`))
  // ポートごとに名前を変える（Cookie はポートを区別しないので、同時に動かした別の起動と混ざらないように）。
  const cookieName = `mt_updater_${options.hosts[0]?.split(':')[1] ?? '0'}`
  // この起動を見分ける値。合い言葉を持つ画面にだけ教える（画面が、つないだ相手を確かめるのに使う）。
  const instance = randomBytes(16).toString('hex')
  // 画面と操作は、起動のたびに変わる経路の下に置き、Cookie もその経路にだけ結び付ける。
  //
  // Cookie はポートを区別しない。経路を限らないと、同じ名前（127.0.0.1 など）のほかのポートで動く
  // サーバーへの要求にも、合い言葉が付く（このツールの前の起動が手放したポートを、ほかの利用者が
  // 取った場合も含む）。ほかのサーバーはこの経路を知らないので、自分あての要求に Cookie を
  // 付けさせられない。経路は合い言葉ではない（アドレス欄と履歴に残る）。知っていても、Cookie が
  // 無ければ操作できない。
  const base = `/s/${randomBytes(16).toString('hex')}`
  /** 画面の URL。どの画面もここで表示し、フォームの送信先は、ここからの相対パスで書く（`views.tsx`）。 */
  const home = `${base}/`
  const at = (path: string): string => base + path
  const app = new Hono<Env>()

  const render = async (c: Context<Env>, node: Child, status: 200 | 403 | 404 = 200): Promise<Response> =>
    c.html(`<!DOCTYPE html>${await Promise.resolve(String(await node))}`, status)

  app.use(async (c, next) => {
    const nonce = randomBytes(16).toString('base64')
    c.set('nonce', nonce)
    await next()
    c.header('Cache-Control', 'no-store')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('X-Frame-Options', 'DENY')
    // no-referrer にすると、ブラウザーは自分のフォームの送信にも `Origin: null` を付けるので、
    // 下の「ほかのサイトからの送信を断る」確認で、自分の画面まで断ってしまう。
    c.header('Referrer-Policy', 'same-origin')
    c.header(
      'Content-Security-Policy',
      `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; ` +
        `form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
    )
  })

  // ブラウザーが自動で取りに来るアイコン。無いことだけを伝える。
  app.get('/favicon.ico', (c) => c.body(null, 204))
  // 中身に意味は無いので、合い言葉が無くても返す。
  app.get(PROBE_PATH, (c) => c.body(PROBE_IMAGE, 200, { 'Content-Type': 'image/gif' }))

  // 起動した本人のブラウザーからの操作だけを受け付ける。
  app.use(async (c, next) => {
    const forbidden = (): Promise<Response> =>
      render(c, <MessagePage nonce={c.get('nonce')} heading={m.app.forbidden} />, 403)

    if (!hosts.has((c.req.header('host') ?? '').toLowerCase())) return forbidden()

    if (c.req.method === 'GET' && c.req.path === '/' && c.req.query('token') !== undefined) {
      if (!sameToken(c.req.query('token'), token)) return forbidden()
      setCookie(c, cookieName, token, { httpOnly: true, sameSite: 'Strict', path: home })
      // 同じポートで以前に動いていたサーバーの応答が、ブラウザーのキャッシュに残っていても使わせない
      // （`127.0.0.1:<ポート>` は、ポートが同じなら、ほかのサーバーと同じ保存場所になる）。
      // 画面の URL は起動のたびに変わるので、以前のサーバーの応答が、その URL で残っていることはない。
      c.header('Clear-Site-Data', '"cache"')
      options.onOpened?.()
      // 合い言葉を、アドレス欄と履歴に残さないよう、合い言葉の無い URL に移す。
      //
      // 303 では移さない。起動のときは手元の転送用のファイルからここに来るので、ブラウザーは
      // 「ほかのサイトから始まった移動」として扱い、303 の先にも SameSite=Strict の Cookie を
      // 送らない。この画面（自分のサイト）から移れば、Cookie が送られる。
      return render(c, <EnterPage nonce={c.get('nonce')} home={home} />)
    }
    if (!cookieValues(c.req.header('cookie'), cookieName).some((value) => sameToken(value, token))) return forbidden()

    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      // ほかのサイトのページから送られたフォームを受け付けない。
      const origin = c.req.header('origin')
      if (origin === undefined || !origins.has(origin.toLowerCase())) return forbidden()
      const site = c.req.header('sec-fetch-site')
      if (site !== undefined && site !== 'same-origin') return forbidden()
    }
    return next()
  })

  app.get(home, async (c) => {
    const nonce = c.get('nonce')
    const error = session.takeError()
    const page = (children: Child, stepIndex = STEP_INDEX[session.step]): Promise<Response> =>
      render(
        c,
        <Page
          nonce={nonce}
          instance={instance}
          stepIndex={stepIndex}
          destination={session.destination}
          controls={session.job?.status !== 'running'}
          error={error}
        >
          {children}
        </Page>,
      )

    switch (session.step) {
      case 'trust':
        if (session.pendingTrust) return page(<TrustView pending={session.pendingTrust} />)
        break
      case 'location':
        if (session.browse) return page(<LocationView browse={session.browse} />)
        break
      case 'package':
        if (session.location) {
          return page(
            <PackageView
              location={session.location}
              newPackage={session.newPackage}
              oldPackage={session.oldPackage}
              staticDir={session.staticDir}
              staticDirNeeded={session.staticDirNeeded}
              runs={await session.runs()}
            />,
          )
        }
        break
      case 'confirm':
        if (session.prepared) return page(<ConfirmView session={session} />)
        break
      case 'restore':
        if (session.restoreTarget) return page(<RestoreView run={session.restoreTarget} />, undefined)
        break
      case 'job':
        if (session.job) return page(<JobView job={session.job} />, session.job.kind === 'update' ? 4 : undefined)
        break
    }

    const profiles = await session.savedProfiles().catch(() => [])
    const selected = Number(c.req.query('profile') ?? Number.NaN)
    const draft = profiles[selected] ?? session.connectDraft ?? profiles[0]
    return page(<ConnectView draft={draft} profiles={profiles} />, 0)
  })

  /** 操作を行って、画面に戻る。問題は、次の画面で 1 度だけ見せる。 */
  const action =
    (handler: (c: Context<Env>) => Promise<void> | void) =>
    async (c: Context<Env>): Promise<Response> => {
      try {
        await handler(c)
      } catch (error) {
        session.error =
          error instanceof SessionError ? error.message : m.app.unexpected(error instanceof Error ? error.message : String(error))
      }
      return c.redirect(home, 303)
    }

  const fieldsOf = async (c: Context<Env>): Promise<Record<string, string>> => {
    const fields: Record<string, string> = {}
    for (const [key, value] of Object.entries(await c.req.parseBody())) {
      if (typeof value === 'string') fields[key] = value
    }
    return fields
  }

  app.post(
    at('/connect'),
    action(async (c) => {
      const fields = await fieldsOf(c)
      const input: ConnectInput = {
        protocol: fields.protocol === 'ftps' ? 'ftps' : 'sftp',
        host: fields.host ?? '',
        port: numberOf(fields.port),
        username: fields.username ?? '',
        authType: fields.authType === 'key' ? 'key' : fields.authType === 'agent' ? 'agent' : 'password',
        password: fields.password || undefined,
        keyPath: fields.keyPath || undefined,
        passphrase: fields.passphrase || undefined,
        implicit: fields.implicit === '1',
        concurrency: numberOf(fields.concurrency),
      }
      await session.connect(input)
    }),
  )
  /** 承認画面のフォームが送り返す、画面に出した内容。 */
  const shownTrustIn = (fields: Record<string, string>): ShownTrust => ({
    destination: fields.destination ?? '',
    fingerprint: fields.fingerprint ?? '',
  })
  app.post(at('/trust/approve'), action(async (c) => session.approveTrust(shownTrustIn(await fieldsOf(c)))))
  app.post(
    at('/trust/forget'),
    action(async (c) => {
      const fields = await fieldsOf(c)
      await session.forgetTrust(fields.confirmed === '1', shownTrustIn(fields))
    }),
  )
  app.post(at('/trust/cancel'), action(() => session.cancelTrust()))
  app.post(at('/disconnect'), action(() => session.disconnect()))

  app.post(at('/location/browse'), action(async (c) => session.browseTo((await fieldsOf(c)).path || '/')))
  app.post(at('/location/choose'), action(async (c) => session.chooseLocation((await fieldsOf(c)).path || '/')))
  app.post(at('/location/change'), action(() => session.changeLocation()))

  app.post(
    at('/packages'),
    bodyLimit({
      maxSize: MAX_UPLOAD_BYTES,
      onError: (c) => {
        session.error = m.packages.tooLarge
        return c.redirect(home, 303)
      },
    }),
    action(async (c) => {
      const body = await c.req.parseBody()
      const save = async (value: unknown): Promise<PackageInput | undefined> => {
        if (!(value instanceof File) || value.size === 0) return undefined
        const path = await session.uploadPath()
        await pipeline(
          Readable.fromWeb(value.stream() as unknown as WebReadableStream),
          createWriteStream(path, { mode: 0o600 }),
        )
        // 名前は画面に出すだけ。保存先には使わない。
        return { path, fileName: value.name.replace(/^.*[\\/]/, '').slice(0, 200) }
      }
      await session.selectPackages({
        newPackage: await save(body.newPackage),
        oldPackage: await save(body.oldPackage),
        staticDir: typeof body.staticDir === 'string' ? body.staticDir : undefined,
      })
    }),
  )

  app.post(
    at('/confirm/start'),
    action(async (c) => {
      const body = await c.req.parseBody({ all: true })
      const values = body.acknowledged
      const acknowledged = (Array.isArray(values) ? values : [values]).filter((value) => typeof value === 'string')
      await session.startUpdate(new Set(acknowledged))
    }),
  )
  app.post(at('/confirm/back'), action(() => session.backToPackages()))

  app.post(at('/job/abort'), action(() => session.abort()))
  app.post(at('/job/retry'), action(() => session.retry()))
  app.post(at('/job/close'), action(() => session.backToPackages()))

  app.post(at('/restore/request'), action(async (c) => session.requestRestore((await fieldsOf(c)).run ?? '')))
  app.post(at('/restore/start'), action(() => session.startRestore()))
  app.post(at('/restore/cancel'), action(() => session.backToPackages()))

  // 開いている画面と、つないだままにする。実行中の処理があれば、進み具合を送り続ける。
  //
  // このプロセスが終了すると、接続が切れる。画面はそれを見て、自分を使えなくする（終了した後に
  // 同じポートで待ち受けた別のプログラムへ、入力を送ってしまわないように）。後から待ち受けた
  // 相手は、切れた接続をつなぎ直せないし、最初に送る `instance` も知らない。
  app.get(at('/events'), (c) =>
    streamSSE(c, async (stream) => {
      let wake: (() => void) | undefined
      const unsubscribe = session.subscribe(() => wake?.())
      stream.onAbort(() => wake?.())
      try {
        await stream.writeSSE({ event: 'hello', data: JSON.stringify({ instance }) })
        let idle = false
        for (;;) {
          const snapshot = session.snapshot()
          if (snapshot?.status === 'running') {
            const html = String(await (<JobProgress snapshot={snapshot} />))
            await stream.writeSSE({ event: 'progress', data: JSON.stringify({ html }) })
            idle = false
          } else {
            // 実行中の処理が無い。処理を表示している画面は、これを受け取って読み直す。
            // 2 度目からは、つながっていることが分かるように送るだけ。
            await stream.writeSSE({ event: idle ? 'ping' : 'finished', data: '{}' })
            idle = true
          }
          if (stream.aborted || stream.closed) return
          // 知らせが無くても、つながっていることが分かるように、ときどき送る。
          let timer: NodeJS.Timeout | undefined
          await new Promise<void>((resolve) => {
            wake = resolve
            timer = setTimeout(resolve, 15_000)
          })
          clearTimeout(timer)
          if (stream.aborted || stream.closed) return
        }
      } finally {
        unsubscribe()
      }
    }),
  )

  app.post(at('/quit'), async (c) => {
    if (session.job?.status === 'running') {
      session.error = m.job.alreadyRunning
      return c.redirect(home, 303)
    }
    // 応答を返してから終了する。
    setTimeout(() => options.onQuit?.(), 200).unref()
    return render(c, <MessagePage nonce={c.get('nonce')} heading={m.app.quitDone} detail={m.app.quitDoneDetail} />)
  })

  app.notFound((c) => render(c, <MessagePage nonce={c.get('nonce')} heading={m.app.notFound} />, 404))

  return app
}

/**
 * その名前の Cookie の値をすべて返す。
 *
 * 同じ名前の Cookie は、複数届くことがある（ほかのポートや、上位の名前 `localhost` で動く
 * ページが、同じ名前のものを置ける）。先頭の 1 つだけを見ると、それを置かれただけで本人の
 * ブラウザーまで断ってしまうので、どれかが合っていればよいことにする。
 */
function cookieValues(header: string | undefined, name: string): string[] {
  const values: string[] = []
  for (const pair of (header ?? '').split(';')) {
    const index = pair.indexOf('=')
    if (index !== -1 && pair.slice(0, index).trim() === name) values.push(pair.slice(index + 1).trim())
  }
  return values
}

function sameToken(given: string | undefined, expected: string): boolean {
  if (given === undefined) return false
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** 空なら undefined、数でなければ NaN（入力の誤りとして、後で知らせる）。 */
function numberOf(value: string | undefined): number | undefined {
  const text = value?.trim()
  if (!text) return undefined
  return /^\d+$/.test(text) ? Number(text) : Number.NaN
}

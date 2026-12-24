import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import type { Hono } from 'hono'

export const TEST_HOST = '127.0.0.1:45678'

export interface AppClient {
  /** 受け取った HTML のすべて（秘密が画面に出ていないことを確かめるため） */
  readonly pages: string[]
  /**
   * 画面の経路（`/s/<乱数>`）の下へのリクエスト。経路は `open` で知る。まだ知らなければ、`raw` と同じ。
   */
  request(path: string, init?: RequestInit & { headers?: Record<string, string> }): Promise<Response>
  /** 書いたとおりのパスへのリクエスト。 */
  raw(path: string, init?: RequestInit & { headers?: Record<string, string> }): Promise<Response>
  /** 合い言葉つきの URL を開いて、Cookie と、画面の経路を受け取る。 */
  open(token: string): Promise<Response>
  /** 画面の URL のパス（`/s/<乱数>/`）。`open` の前は undefined。 */
  readonly home: string | undefined
  /** 今の画面の HTML */
  page(): Promise<string>
  /** フォームを送り、戻った先の画面の HTML を返す。 */
  post(path: string, fields?: Record<string, string | string[] | File>): Promise<string>
}

/**
 * ブラウザーの代わりに、アプリへ直接リクエストを送る。Cookie を覚え、Host と Origin を付ける。
 * Cookie は、ブラウザーと同じように、Path の合うリクエストにだけ付ける。
 */
export function appClient(app: Hono<any>, host = TEST_HOST): AppClient {
  let cookie: { pair: string; path: string } | undefined
  let home: string | undefined
  const pages: string[] = []

  const raw: AppClient['raw'] = async (path, init = {}) => {
    const headers = new Headers(init.headers)
    if (!headers.has('host')) headers.set('host', host)
    if (cookie && path.startsWith(cookie.path) && !headers.has('cookie')) headers.set('cookie', cookie.pair)
    if (init.method === 'POST' && !headers.has('origin')) headers.set('origin', `http://${host}`)
    if (headers.get('origin') === '') headers.delete('origin')
    const response = await app.request(`http://${host}${path}`, { ...init, headers })
    const setCookie = response.headers.get('set-cookie')
    if (setCookie) {
      cookie = { pair: setCookie.split(';')[0] as string, path: /;\s*Path=([^;]+)/i.exec(setCookie)?.[1] ?? '/' }
    }
    return response
  }

  const request: AppClient['request'] = (path, init) => raw(`${home?.replace(/\/$/, '') ?? ''}${path}`, init)

  const page = async (): Promise<string> => {
    const response = await request('/')
    const html = await response.text()
    pages.push(html)
    return html
  }

  return {
    pages,
    request,
    raw,
    get home() {
      return home
    },
    open: async (token) => {
      const response = await raw(`/?token=${token}`)
      home = /location\.replace\("(\/s\/[0-9a-f]{32}\/)"\)/.exec(await response.clone().text())?.[1] ?? home
      return response
    },
    page,
    post: async (path, fields = {}) => {
      const hasFile = Object.values(fields).some((value) => value instanceof File)
      let body: FormData | URLSearchParams
      if (hasFile) {
        body = new FormData()
        for (const [key, value] of Object.entries(fields)) {
          for (const item of Array.isArray(value) ? value : [value]) body.append(key, item)
        }
      } else {
        body = new URLSearchParams()
        for (const [key, value] of Object.entries(fields)) {
          for (const item of Array.isArray(value) ? value : [value]) body.append(key, item as string)
        }
      }
      const response = await request(path, { method: 'POST', body })
      if (response.status !== 303) {
        const html = await response.text()
        pages.push(html)
        return html
      }
      return page()
    },
  }
}

/** 手元のファイルを、フォームで選んだファイルにする。 */
export async function fileOf(path: string): Promise<File> {
  return new File([await readFile(path)], basename(path))
}

/** 承認画面のフォームが一緒に送る項目。ブラウザーと同じように、画面に出ている内容をそのまま送り返す。 */
export function trustFieldsOf(html: string): Record<string, string> {
  const hidden = /<input type="hidden" name="(destination|fingerprint)" value="([^"]*)"\/?>/g
  const fields: Record<string, string> = {}
  for (const [, name, value] of html.matchAll(hidden)) fields[name as string] = value as string
  return fields
}

/** HTML から、タグを除いた文字だけを取り出す（文言の確認用）。 */
export function textOf(html: string): string {
  return html
    .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
}

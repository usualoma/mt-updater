import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import type { Hono } from 'hono'

export const TEST_HOST = '127.0.0.1:45678'

export interface AppClient {
  /** 受け取った HTML のすべて（秘密が画面に出ていないことを確かめるため） */
  readonly pages: string[]
  request(path: string, init?: RequestInit & { headers?: Record<string, string> }): Promise<Response>
  /** 合い言葉つきの URL を開いて、Cookie を受け取る。 */
  open(token: string): Promise<Response>
  /** 今の画面の HTML */
  page(): Promise<string>
  /** フォームを送り、戻った先の画面の HTML を返す。 */
  post(path: string, fields?: Record<string, string | string[] | File>): Promise<string>
}

/** ブラウザーの代わりに、アプリへ直接リクエストを送る。Cookie を覚え、Host と Origin を付ける。 */
export function appClient(app: Hono<any>, host = TEST_HOST): AppClient {
  let cookie: string | undefined
  const pages: string[] = []

  const request: AppClient['request'] = async (path, init = {}) => {
    const headers = new Headers(init.headers)
    if (!headers.has('host')) headers.set('host', host)
    if (cookie && !headers.has('cookie')) headers.set('cookie', cookie)
    if (init.method === 'POST' && !headers.has('origin')) headers.set('origin', `http://${host}`)
    if (headers.get('origin') === '') headers.delete('origin')
    const response = await app.request(`http://${host}${path}`, { ...init, headers })
    const setCookie = response.headers.get('set-cookie')
    if (setCookie) cookie = setCookie.split(';')[0]
    return response
  }

  const page = async (): Promise<string> => {
    const response = await request('/')
    const html = await response.text()
    pages.push(html)
    return html
  }

  return {
    pages,
    request,
    open: (token) => request(`/?token=${token}`),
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

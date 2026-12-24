import fs from 'node:fs'

/**
 * 手元のファイルを「同じ番号で 2 回閉じた」ことを見つける。
 *
 * 開いたファイルや接続は OS が番号で管理していて、閉じた番号はすぐ次に開くものに使われる。
 * 同じ番号を 2 回閉じると、2 回目は、その間に開いた無関係のもの（つなぎ直した接続や、並行する
 * 別の転送のファイル）を閉じてしまう。害が出るかどうかはタイミング次第で、出たときは、操作が
 * 止まる、Node.js が異常終了する、といった原因の分かりにくい形になる。そこで、害ではなく
 * 「2 回閉じたこと」そのものを見つける。
 *
 * この見張りは、読み込まれた時点で node:fs の open と close を包む。読み込み時に close を
 * 控えるライブラリ（basic-ftp）も見張れるよう、テストの最初で読み込む。
 */

/** 閉じた後、まだ開き直されていない番号と、閉じた場所 */
const closed = new Map<number, string>()
let doubleCloses: string[] | undefined

function caller(): string {
  return (new Error().stack ?? '')
    .split('\n')
    .slice(3, 8)
    .map((line) => line.trim().replace(/^at /, ''))
    .join(' < ')
}

function opened(fd: unknown): void {
  if (typeof fd === 'number') closed.delete(fd)
}

type AnyFunction = (...args: unknown[]) => unknown
const original = {
  open: fs.open as AnyFunction,
  openSync: fs.openSync as AnyFunction,
  close: fs.close as AnyFunction,
  closeSync: fs.closeSync as AnyFunction,
}

function closing(fd: unknown): void {
  if (typeof fd !== 'number') return
  const from = caller()
  const before = closed.get(fd)
  if (before !== undefined) doubleCloses?.push(`${fd}: ${from} （先に閉じたのは ${before}）`)
  closed.set(fd, from)
}

const patched = fs as unknown as Record<keyof typeof original, AnyFunction>
patched.open = function (this: unknown, ...args: unknown[]): unknown {
  const callback = args.at(-1)
  if (typeof callback !== 'function') return original.open.apply(this, args)
  return original.open.apply(this, [
    ...args.slice(0, -1),
    (error: unknown, fd: unknown) => {
      if (!error) opened(fd)
      ;(callback as AnyFunction)(error, fd)
    },
  ])
}
patched.openSync = function (this: unknown, ...args: unknown[]): unknown {
  const fd = original.openSync.apply(this, args)
  opened(fd)
  return fd
}
patched.close = function (this: unknown, ...args: unknown[]): unknown {
  closing(args[0])
  return original.close.apply(this, args)
}
patched.closeSync = function (this: unknown, ...args: unknown[]): unknown {
  closing(args[0])
  return original.closeSync.apply(this, args)
}

/**
 * 手元のファイルを読んでいる（書いている）最中に、一度だけ `action` を呼ぶ。
 * 「転送の途中で接続が切れた」という状況を、タイミングに頼らずに作るために使う。
 *
 * - read：ファイルから読み出す直前
 * - write：先の書き込みが終わらないうちに、次の書き込みが届いた直後
 */
export function duringLocalFileIo(kind: 'read' | 'write', action: () => void): { stop(): void } {
  let fired = false
  const fire = (): void => {
    if (fired) return
    fired = true
    action()
  }

  if (kind === 'read') {
    const prototype = fs.ReadStream.prototype as unknown as { _read: AnyFunction }
    const read = prototype._read
    prototype._read = function (this: unknown, ...args: unknown[]): unknown {
      fire()
      return read.apply(this, args)
    }
    return { stop: () => void (prototype._read = read) }
  }

  // write は Writable から受け継いでいるので、WriteStream の側に置いて、外すときは消す。
  const prototype = fs.WriteStream.prototype as unknown as { write?: AnyFunction }
  const write = prototype.write as AnyFunction
  prototype.write = function (this: { writableLength: number }, ...args: unknown[]): unknown {
    const busy = this.writableLength > 0
    const result = write.apply(this, args)
    if (busy) fire()
    return result
  }
  return { stop: () => void delete prototype.write }
}

/** 見張りを始める。`stop()` は、始めてからの間に 2 回閉じた記録を返す。 */
export function watchDoubleCloses(): { stop(): string[] } {
  const found: string[] = []
  doubleCloses = found
  return {
    stop() {
      if (doubleCloses === found) doubleCloses = undefined
      return found
    },
  }
}

import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ChecksumsFormatError,
  formatChecksums,
  md5OfBuffer,
  md5OfFile,
  parseChecksums,
  unsafeRelativePathReason,
} from '../src/core/checksums.js'
import { makeTempDir } from './support/fixtures.js'

const A = 'a'.repeat(32)
const B = 'b'.repeat(32)

describe('parseChecksums', () => {
  it('MD5 とパスをタブ区切りで読む', () => {
    const manifest = parseChecksums(`${A}\tmt.cgi\n${B}\tlib/MT.pm\n`)
    expect([...manifest]).toEqual([
      ['mt.cgi', A],
      ['lib/MT.pm', B],
    ])
  })

  it('コメント行と空行を読み飛ばし、CRLF も受け付ける', () => {
    const manifest = parseChecksums(`# comment\r\n\r\n${A}\tmt.cgi\r\n   \n`)
    expect([...manifest]).toEqual([['mt.cgi', A]])
  })

  it('最後に改行が無くても読める', () => {
    expect(parseChecksums(`${A}\tmt.cgi`).get('mt.cgi')).toBe(A)
  })

  it('MD5 は小文字にそろえる', () => {
    expect(parseChecksums(`${'AB'.repeat(16)}\tmt.cgi\n`).get('mt.cgi')).toBe('ab'.repeat(16))
  })

  it('同じパスが複数あれば後の行が有効', () => {
    expect(parseChecksums(`${A}\tmt.cgi\n${B}\tmt.cgi\n`).get('mt.cgi')).toBe(B)
  })

  it('空白を含むパスを読める', () => {
    expect(parseChecksums(`${A}\tmt-static/some file.png\n`).has('mt-static/some file.png')).toBe(true)
  })

  it('CHECKSUMS 自身の行は無視する', () => {
    expect(parseChecksums(`${A}\tCHECKSUMS\n${B}\tmt.cgi\n`).size).toBe(1)
  })

  it('Uint8Array も受け付ける', () => {
    expect(parseChecksums(Buffer.from(`${A}\tmt.cgi\n`)).get('mt.cgi')).toBe(A)
  })

  it.each([
    ['タブが無い', `${A} mt.cgi\n`],
    ['MD5 が短い', `abc\tmt.cgi\n`],
    ['MD5 が 16 進でない', `${'z'.repeat(32)}\tmt.cgi\n`],
    ['パスが空', `${A}\t\n`],
    ['上の階層を指す', `${A}\t../etc/passwd\n`],
    ['途中で上の階層を指す', `${A}\tlib/../../etc/passwd\n`],
    ['絶対パス', `${A}\t/etc/passwd\n`],
    ['バックスラッシュ', `${A}\tlib\\MT.pm\n`],
    ['ドライブ名', `${A}\tC:/Windows/win.ini\n`],
    ['空の階層', `${A}\tlib//MT.pm\n`],
    ['タブを含むパス', `${A}\tlib/MT.pm\textra\n`],
  ])('不正な行はエラーにする: %s', (_name, content) => {
    expect(() => parseChecksums(`${B}\tok.txt\n${content}`)).toThrow(ChecksumsFormatError)
  })

  it('エラーに行番号が入る', () => {
    try {
      parseChecksums(`${A}\tmt.cgi\nbroken\n`)
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(ChecksumsFormatError)
      expect((error as ChecksumsFormatError).line).toBe(2)
    }
  })
})

describe('unsafeRelativePathReason', () => {
  it('通常の相対パスは安全', () => {
    expect(unsafeRelativePathReason('mt-static/css/main.css')).toBeUndefined()
    expect(unsafeRelativePathReason('lib/MT/..hidden')).toBeUndefined()
  })
})

describe('formatChecksums', () => {
  it('パスの昇順で書き出し、読み戻すと同じ内容になる', () => {
    const manifest = new Map([
      ['mt.cgi', A],
      ['lib/MT.pm', B],
      ['addons/x.yaml', A],
    ])
    const text = formatChecksums(manifest)
    expect(text).toBe(`${A}\taddons/x.yaml\n${B}\tlib/MT.pm\n${A}\tmt.cgi\n`)
    expect(parseChecksums(text)).toEqual(manifest)
  })
})

describe('md5', () => {
  let cleanup: (() => Promise<void>) | undefined
  afterEach(async () => {
    await cleanup?.()
    cleanup = undefined
  })

  it('バッファとファイルで同じ値になる', async () => {
    const temp = await makeTempDir()
    cleanup = temp.cleanup
    const file = join(temp.dir, 'hello.txt')
    await writeFile(file, 'hello\n')

    // `printf 'hello\n' | md5` の値
    expect(md5OfBuffer(Buffer.from('hello\n'))).toBe('b1946ac92492d2347c6235b4d2611184')
    expect(await md5OfFile(file)).toBe('b1946ac92492d2347c6235b4d2611184')
  })
})

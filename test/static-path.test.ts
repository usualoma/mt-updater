import { describe, expect, it } from 'vitest'
import { joinRemotePath, normalizeRemotePath, remoteDirname, remotePathFor } from '../src/core/remote-path.js'
import {
  parseStaticFilePath,
  pickStaticProbes,
  resolveStaticDir,
  staticDirCandidates,
} from '../src/core/static-path.js'
import { MemoryRemoteFs } from './support/memory-remote-fs.js'

describe('parseStaticFilePath', () => {
  it('StaticFilePath の値を取り出す', () => {
    const config = [
      '# Movable Type configuration',
      'CGIPath /cgi-bin/mt/',
      'StaticWebPath /mt-static/',
      'StaticFilePath /home/user/www/mt-static',
      'DBPassword secret',
    ].join('\n')
    expect(parseStaticFilePath(config)).toBe('/home/user/www/mt-static')
  })

  it('無ければ undefined', () => {
    expect(parseStaticFilePath('CGIPath /cgi-bin/mt/\nDBPassword secret\n')).toBeUndefined()
  })

  it('コメントにした行は読まない', () => {
    expect(parseStaticFilePath('#StaticFilePath /old/mt-static\n')).toBeUndefined()
    expect(parseStaticFilePath('#======\n# StaticFilePath /old\n')).toBeUndefined()
  })

  it('項目名の大文字小文字を区別せず、前後の空白と CRLF を除く', () => {
    expect(parseStaticFilePath('  staticfilepath \t /var/www/mt-static  \r\n')).toBe('/var/www/mt-static')
  })

  it('複数あれば後の行が有効', () => {
    expect(parseStaticFilePath('StaticFilePath /a\nStaticFilePath /b\n')).toBe('/b')
  })

  it('空白を含むパスを読める', () => {
    expect(parseStaticFilePath('StaticFilePath C:\\Program Files\\mt\\mt-static\n')).toBe(
      'C:\\Program Files\\mt\\mt-static',
    )
  })

  it('StaticWebPath など似た名前の項目とは混同しない', () => {
    expect(parseStaticFilePath('StaticWebPath /mt-static/\nStaticFilePathX /x\n')).toBeUndefined()
  })
})

describe('staticDirCandidates', () => {
  it('そのままのパスから始めて、先頭の階層を 1 つずつ削る', () => {
    expect(staticDirCandidates('/cgi-bin/mt', '/home/user/www/mt-static')).toEqual([
      '/home/user/www/mt-static',
      '/user/www/mt-static',
      '/www/mt-static',
      '/mt-static',
    ])
  })

  it('末尾のスラッシュや Windows 形式のパスを正規化する', () => {
    expect(staticDirCandidates('/mt', '/var/www/mt-static/')).toEqual([
      '/var/www/mt-static',
      '/www/mt-static',
      '/mt-static',
    ])
    expect(staticDirCandidates('/mt', 'C:\\inetpub\\mt-static')).toEqual(['/inetpub/mt-static', '/mt-static'])
  })

  it('相対パスは MT のディレクトリからの相対として扱う', () => {
    expect(staticDirCandidates('/www/cgi-bin/mt', '../../mt-static')).toEqual(['/www/mt-static'])
  })
})

describe('pickStaticProbes', () => {
  it('mt-static 以下から階層の浅いファイルを選ぶ', () => {
    const manifest = new Map(
      ['lib/MT.pm', 'mt-static/css/main.css', 'mt-static/mt.js', 'mt-static/a/b/c.js', 'mt-static/js/tc.js'].map(
        (path) => [path, '0'.repeat(32)] as const,
      ),
    )
    expect(pickStaticProbes(manifest)).toEqual(['mt.js', 'css/main.css', 'js/tc.js'])
    expect(pickStaticProbes(manifest, 1)).toEqual(['mt.js'])
  })

  it('mt-static のファイルが無ければ空', () => {
    expect(pickStaticProbes(new Map([['lib/MT.pm', '0'.repeat(32)]]))).toEqual([])
  })
})

describe('resolveStaticDir', () => {
  const probes = ['mt.js', 'css/main.css']

  it('StaticFilePath が無ければ MT 直下の mt-static', async () => {
    const fs = new MemoryRemoteFs().put('/cgi-bin/mt/mt-static/mt.js', 'x')
    expect(await resolveStaticDir(fs, { mtDir: '/cgi-bin/mt', staticFilePath: undefined, probes })).toEqual({
      path: '/cgi-bin/mt/mt-static',
      source: 'default',
    })
  })

  it('StaticFilePath が無く、MT 直下にも無ければ null', async () => {
    const fs = new MemoryRemoteFs().put('/cgi-bin/mt/mt.cgi', 'x')
    expect(await resolveStaticDir(fs, { mtDir: '/cgi-bin/mt', staticFilePath: undefined, probes })).toBeNull()
  })

  it('StaticFilePath がそのまま通ればそれを使う', async () => {
    const fs = new MemoryRemoteFs().put('/home/user/www/mt-static/mt.js', 'x')
    expect(
      await resolveStaticDir(fs, { mtDir: '/home/user/cgi/mt', staticFilePath: '/home/user/www/mt-static', probes }),
    ).toEqual({ path: '/home/user/www/mt-static', source: 'config' })
  })

  it('接続上のパスの先頭が違うときは、削りながら探す', async () => {
    const fs = new MemoryRemoteFs().put('/www/mt-static/css/main.css', 'x')
    expect(
      await resolveStaticDir(fs, { mtDir: '/cgi/mt', staticFilePath: '/home/user/www/mt-static', probes }),
    ).toEqual({ path: '/www/mt-static', source: 'config-mapped' })
  })

  it('StaticFilePath があるときは、MT 直下に残っている mt-static より優先する', async () => {
    const fs = new MemoryRemoteFs()
      .put('/cgi/mt/mt-static/mt.js', 'leftover')
      .put('/www/mt-static/mt.js', 'x')
    expect(
      await resolveStaticDir(fs, { mtDir: '/cgi/mt', staticFilePath: '/home/user/www/mt-static', probes }),
    ).toEqual({ path: '/www/mt-static', source: 'config-mapped' })
  })

  it('ディレクトリがあっても既知のファイルが無ければ採用しない', async () => {
    const fs = new MemoryRemoteFs().put('/www/mt-static/unrelated.txt', 'x')
    expect(
      await resolveStaticDir(fs, { mtDir: '/cgi/mt', staticFilePath: '/home/user/www/mt-static', probes }),
    ).toBeNull()
  })

  it('調べるファイルが無いときはディレクトリの存在で判断する', async () => {
    const fs = new MemoryRemoteFs().put('/cgi/mt/mt-static/anything', 'x')
    expect(await resolveStaticDir(fs, { mtDir: '/cgi/mt', staticFilePath: undefined, probes: [] })).toEqual({
      path: '/cgi/mt/mt-static',
      source: 'default',
    })
  })
})

describe('remote-path', () => {
  it('normalizeRemotePath', () => {
    expect(normalizeRemotePath('/a//b/./c/')).toBe('/a/b/c')
    expect(normalizeRemotePath('a/b')).toBe('/a/b')
    expect(normalizeRemotePath('/a/b/../c')).toBe('/a/c')
    expect(normalizeRemotePath('/../..')).toBe('/')
    expect(normalizeRemotePath('')).toBe('/')
  })

  it('joinRemotePath と remoteDirname', () => {
    expect(joinRemotePath('/cgi-bin/mt/', 'lib/MT.pm')).toBe('/cgi-bin/mt/lib/MT.pm')
    expect(joinRemotePath('/', 'mt.cgi')).toBe('/mt.cgi')
    expect(remoteDirname('/a/b/c.txt')).toBe('/a/b')
    expect(remoteDirname('/c.txt')).toBe('/')
    expect(remoteDirname('/')).toBe('/')
  })

  it('remotePathFor は mt-static 以下だけを mt-static の場所に振り向ける', () => {
    const layout = { mtDir: '/cgi-bin/mt', staticDir: '/www/mt-static' }
    expect(remotePathFor(layout, 'lib/MT.pm')).toBe('/cgi-bin/mt/lib/MT.pm')
    expect(remotePathFor(layout, 'mt-static/css/main.css')).toBe('/www/mt-static/css/main.css')
    expect(remotePathFor(layout, 'mt-static-extra/x.js')).toBe('/cgi-bin/mt/mt-static-extra/x.js')
    expect(remotePathFor(layout, 'plugins/A/mt-static/x.js')).toBe('/cgi-bin/mt/plugins/A/mt-static/x.js')
  })
})

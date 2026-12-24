import { describe, expect, it } from 'vitest'
import { compareMtVersions, parseMtVersion } from '../src/core/mt-version.js'
import { mtPmSource } from './support/fixtures.js'

describe('parseMtVersion', () => {
  it('製品バージョンを読む', () => {
    expect(parseMtVersion(mtPmSource('8.8.8'))).toBe('8.8.8')
    expect(parseMtVersion(Buffer.from(mtPmSource('9.2.0')))).toBe('9.2.0')
  })

  it('製品バージョンが埋め込まれていなければ数値のバージョンから求める', () => {
    const source = `
    ( $VERSION, $SCHEMA_VERSION ) = ( '8.008008', '8.0003' );
    (   $PRODUCT_NAME, $PRODUCT_CODE,   $PRODUCT_VERSION,
        $VERSION_ID,   $RELEASE_NUMBER, $PORTAL_URL,
        $RELEASE_VERSION_ID
        )
        = (
        '__PRODUCT_NAME__',   'MT',
        '__PRODUCT_VERSION__',              '__PRODUCT_VERSION_ID__',
`
    expect(parseMtVersion(source)).toBe('8.8.8')
  })

  it('数値のバージョンは小数部が 6 桁のときだけ読む', () => {
    expect(parseMtVersion(`( $VERSION, $SCHEMA_VERSION ) = ( '9.002000', '9.0002' );`)).toBe('9.2.0')
    expect(parseMtVersion(`( $VERSION, $SCHEMA_VERSION ) = ( '7.9', '7.0055' );`)).toBeUndefined()
  })

  it('読み取れなければ undefined', () => {
    expect(parseMtVersion('package MT; 1;')).toBeUndefined()
  })
})

describe('compareMtVersions', () => {
  it('数値として比べる（文字列の順ではない）', () => {
    expect(compareMtVersions('8.8.8', '8.10.0')).toBeLessThan(0)
    expect(compareMtVersions('9.2.0', '8.8.8')).toBeGreaterThan(0)
    expect(compareMtVersions('8.8.8', '8.8.8')).toBe(0)
  })

  it('桁数が違っても比べられる', () => {
    expect(compareMtVersions('9.2', '9.2.0')).toBe(0)
    expect(compareMtVersions('9.2', '9.2.1')).toBeLessThan(0)
  })
})

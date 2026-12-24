/**
 * lib/MT.pm の内容から製品バージョン（`8.8.8` など）を取り出す。読み取れなければ undefined。
 */
export function parseMtVersion(mtPm: string | Uint8Array): string | undefined {
  const source = typeof mtPm === 'string' ? mtPm : Buffer.from(mtPm).toString('utf8')

  // ( $PRODUCT_NAME, $PRODUCT_CODE, $PRODUCT_VERSION, ... ) = ( 'Movable Type', 'MT', '8.8.8', ... )
  const product = source.match(
    /\$PRODUCT_NAME\s*,\s*\$PRODUCT_CODE\s*,\s*\$PRODUCT_VERSION\b[^=]*=\s*\(\s*'[^']*'\s*,\s*'[^']*'\s*,\s*'([^']*)'/,
  )
  if (product?.[1] && /^\d+(\.\d+)+$/.test(product[1])) return product[1]

  // ビルド前のソースでは製品バージョンが埋め込まれていないので、数値のバージョンから求める。
  // ( $VERSION, $SCHEMA_VERSION ) = ( '8.008008', '8.0003' ) → 8.8.8
  // 小数部が 6 桁（3 桁ずつ）でない古い表記は、推測せずに「不明」とする。
  const numeric = source.match(/\$VERSION\s*,\s*\$SCHEMA_VERSION\s*\)\s*=\s*\(\s*'(\d+)\.(\d{3})(\d{3})'/)
  if (numeric?.[1] && numeric[2] && numeric[3]) {
    return `${Number(numeric[1])}.${Number(numeric[2])}.${Number(numeric[3])}`
  }
  return undefined
}

/**
 * `8.8.8` 形式のバージョンを比べる。`a` が古ければ負、同じなら 0、新しければ正。
 * 桁数が違うときは、足りない桁を 0 とみなす。
 */
export function compareMtVersions(a: string, b: string): number {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

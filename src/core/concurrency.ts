/**
 * 同時実行数を `limit` に抑えて `fn` を全要素に適用する。結果は入力と同じ順。
 * どれかが失敗したら、新しい要素には着手せず、実行中のものが終わるのを待ってから
 * 最初のエラーで reject する（呼び出し側が戻った後に、処理が裏で動き続けないようにする）。
 */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  let failed = false
  let firstError: unknown

  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const index = next++
      try {
        results[index] = await fn(items[index] as T, index)
      } catch (error) {
        if (!failed) firstError = error
        failed = true
      }
    }
  }

  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker)
  await Promise.all(workers)
  if (failed) throw firstError
  return results
}

import { describe, expect, it } from 'vitest'
import { mapLimit } from '../src/core/concurrency.js'

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

describe('mapLimit', () => {
  it('結果は入力と同じ順で、同時実行数は上限を超えない', async () => {
    let running = 0
    let peak = 0
    const results = await mapLimit([1, 2, 3, 4, 5, 6], 2, async (value) => {
      peak = Math.max(peak, ++running)
      await tick()
      running--
      return value * 10
    })

    expect(results).toEqual([10, 20, 30, 40, 50, 60])
    expect(peak).toBe(2)
  })

  it('失敗したら新しい要素には着手せず、実行中のものが終わってから最初のエラーを返す', async () => {
    const started: number[] = []
    const finished: number[] = []
    const promise = mapLimit([1, 2, 3, 4, 5], 2, async (value) => {
      started.push(value)
      if (value === 1) throw new Error('boom')
      await tick()
      await tick()
      finished.push(value)
    })

    await expect(promise).rejects.toThrow('boom')
    expect(started).toEqual([1, 2])
    expect(finished).toEqual([2])
  })

  it('空の入力では何もしない', async () => {
    expect(await mapLimit([], 4, async () => 1)).toEqual([])
  })
})

import { describe, expect, it } from 'vitest'
import { planUpdate } from '../src/core/diff.js'

const hash = (char: string): string => char.repeat(32)

describe('planUpdate', () => {
  const oldManifest = new Map([
    ['same.txt', hash('1')],
    ['changed.txt', hash('2')],
    ['removed.txt', hash('3')],
    ['a/removed.txt', hash('4')],
  ])
  const newManifest = new Map([
    ['same.txt', hash('1')],
    ['changed.txt', hash('9')],
    ['z/added.txt', hash('5')],
    ['added.txt', hash('6')],
  ])

  it('ハッシュが違うものを置き換え、新規を追加し、無くなったものを削除する', () => {
    expect(planUpdate(oldManifest, newManifest)).toEqual({
      replace: ['changed.txt'],
      add: ['added.txt', 'z/added.txt'],
      remove: ['a/removed.txt', 'removed.txt'],
      unchangedCount: 1,
    })
  })

  it('同じ一覧なら何もしない', () => {
    expect(planUpdate(oldManifest, new Map(oldManifest))).toEqual({
      replace: [],
      add: [],
      remove: [],
      unchangedCount: 4,
    })
  })

  it('旧側が空なら全部が追加になり、削除は無い', () => {
    const plan = planUpdate(new Map(), newManifest)
    expect(plan.add).toHaveLength(4)
    expect(plan.replace).toEqual([])
    expect(plan.remove).toEqual([])
  })

  it('どちらの一覧にも無いファイルは計画に現れない', () => {
    const plan = planUpdate(oldManifest, newManifest)
    const all = [...plan.replace, ...plan.add, ...plan.remove]
    expect(all).not.toContain('plugins/MyPlugin/config.yaml')
  })
})

describe('planUpdate: 触らないファイル', () => {
  it('mt-config.cgi は、一覧に載っていても削除・置き換え・追加のどれにもならない', () => {
    const withConfig = new Map([...oldManifest(), ['mt-config.cgi', hash('a')]])

    expect(planUpdate(withConfig, new Map(oldManifest())).remove).toEqual([])
    expect(planUpdate(new Map(oldManifest()), withConfig).add).toEqual([])
    expect(planUpdate(withConfig, new Map([...oldManifest(), ['mt-config.cgi', hash('b')]])).replace).toEqual([])
  })

  function oldManifest(): [string, string][] {
    return [
      ['mt.cgi', hash('1')],
      ['mt-config.cgi-original', hash('2')],
    ]
  }
})

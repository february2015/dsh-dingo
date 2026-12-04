/**
 * 待处理标记的存储解析（`src/client/pending.ts` 纯逻辑）。
 *
 * 浏览器行为（localStorage 读写、BroadcastChannel 同步）不在这里测；
 * node 环境下没有 localStorage，顺带验证读取是安全的空表。
 */
import { describe, expect, it } from 'vitest'
import {
  PENDING_LIMIT,
  hasPendingMark,
  normalizePendingStore,
  prunePendingItems,
  readPendingMarks,
} from '../src/client/pending.ts'

describe('待处理表规范化', () => {
  it('坏数据一律当空表', () => {
    expect(normalizePendingStore(null)).toEqual({ v: 1, items: {} })
    expect(normalizePendingStore('nope')).toEqual({ v: 1, items: {} })
    expect(normalizePendingStore({ v: 2, items: {} })).toEqual({ v: 1, items: {} })
    expect(normalizePendingStore({ items: {} })).toEqual({ v: 1, items: {} })
    expect(normalizePendingStore({ v: 1, items: [] })).toEqual({ v: 1, items: {} })
  })

  it('只保留带合法 markedAt 的条目，标题空串不落盘', () => {
    const store = normalizePendingStore({
      v: 1,
      items: {
        a: { markedAt: 10, title: '标题', workspace: 'dsh-dingo' },
        b: { markedAt: 20, title: '', workspace: '  ' },
        c: { title: '没有时间' },
        d: { markedAt: Number.NaN },
        e: { markedAt: 30 },
      },
    })
    expect(store.items).toEqual({
      a: { markedAt: 10, title: '标题', workspace: 'dsh-dingo' },
      b: { markedAt: 20 },
      e: { markedAt: 30 },
    })
  })

  it('超过上限只留最新 N 条（丢最旧的）', () => {
    const items = {
      old: { markedAt: 1 },
      mid: { markedAt: 2 },
      new: { markedAt: 3 },
    }
    expect(Object.keys(prunePendingItems(items, 2)).sort()).toEqual(['mid', 'new'])
    expect(Object.keys(prunePendingItems(items, 10)).sort()).toEqual(['mid', 'new', 'old'])
  })

  it('默认上限是 50', () => {
    expect(PENDING_LIMIT).toBe(50)
  })
})

describe('无 localStorage 时', () => {
  it('读取返回空表、查询返回 false，不抛错', () => {
    expect(readPendingMarks()).toEqual({})
    expect(hasPendingMark('whatever')).toBe(false)
  })
})

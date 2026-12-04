/**
 * 待处理标记的纯逻辑（`src/pending-core.ts`）：规范化、上限、迁移标记。
 */
import { describe, expect, it } from 'vitest'
import {
  PENDING_LIMIT,
  normalizePendingStore,
  prunePendingItems,
} from '../src/pending-core.ts'

describe('待处理表规范化', () => {
  it('坏数据一律当空表（migrated=false）', () => {
    expect(normalizePendingStore(null)).toEqual({ v: 1, items: {}, migrated: false })
    expect(normalizePendingStore('nope')).toEqual({ v: 1, items: {}, migrated: false })
    expect(normalizePendingStore({ v: 2, items: {} })).toEqual({ v: 1, items: {}, migrated: false })
    expect(normalizePendingStore({ items: {} })).toEqual({ v: 1, items: {}, migrated: false })
    expect(normalizePendingStore({ v: 1, items: [] })).toEqual({ v: 1, items: {}, migrated: false })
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

  it('识别 migrated 字段（只认 true）', () => {
    expect(normalizePendingStore({ v: 1, items: {}, migrated: true }).migrated).toBe(true)
    expect(normalizePendingStore({ v: 1, items: {}, migrated: 'yes' }).migrated).toBe(false)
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

/**
 * client 侧待处理门面（`src/client/pending.ts`）：host 为准、localStorage 只作缓存/迁移源。
 *
 * 模块级状态 + 依赖 localStorage，所以每个用例都 `resetModules` 后动态 import，
 * 并用可编程的 fake transport 扮演 `/dingo pending`。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PendingMark } from '../src/pending-core.ts'
import type { RpcCall } from '../src/client/rpc.ts'

type PendingValue = { v: number; items: Record<string, PendingMark>; migrated: boolean } & Record<string, unknown>

type Request = { action: string; [key: string]: unknown }

/** 可编程的 RPC 面：handler 按请求返回 value（或失败）。 */
function fakeRpc(handler: (request: Request) => { ok: boolean; value?: unknown }) {
  const calls: Request[] = []
  const rpc: RpcCall = {
    async call(_channel, endpoint, payload) {
      if (endpoint !== 'pending') return { ok: false, error: { message: `unexpected endpoint ${endpoint}` } }
      const request = payload as Request
      calls.push(request)
      const response = handler(request)
      return response.ok
        ? { ok: true, value: response.value }
        : { ok: false, error: { code: 'host-error', message: 'boom' } }
    },
  }
  return { rpc, calls }
}

interface PendingModule {
  configurePendingStore: typeof import('../src/client/pending.ts')['configurePendingStore']
  hydratePendingStore: typeof import('../src/client/pending.ts')['hydratePendingStore']
  refreshPendingStore: typeof import('../src/client/pending.ts')['refreshPendingStore']
  readPendingMarks: typeof import('../src/client/pending.ts')['readPendingMarks']
  hasPendingMark: typeof import('../src/client/pending.ts')['hasPendingMark']
  setPendingMark: typeof import('../src/client/pending.ts')['setPendingMark']
  clearPendingMark: typeof import('../src/client/pending.ts')['clearPendingMark']
  updatePendingMeta: typeof import('../src/client/pending.ts')['updatePendingMeta']
  subscribePendingStore: typeof import('../src/client/pending.ts')['subscribePendingStore']
}

async function load(): Promise<PendingModule> {
  vi.resetModules()
  return (await import('../src/client/pending.ts')) as PendingModule
}

/** 预置缓存（模拟 2.7 用户浏览器里已有的标记）。 */
function seedCache(items: Record<string, PendingMark>): void {
  localStorage.setItem('dsh-dingo.pending.v1', JSON.stringify({ v: 1, items }))
}

beforeEach(() => {
  vi.stubGlobal('localStorage', new MapStorage())
  vi.stubGlobal('BroadcastChannel', undefined)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** 最小的 localStorage 实现（Node 环境）。 */
class MapStorage implements Storage {
  #map = new Map<string, string>()
  get length(): number { return this.#map.size }
  clear(): void { this.#map.clear() }
  getItem(key: string): string | null { return this.#map.get(key) ?? null }
  key(index: number): string | null { return [...this.#map.keys()][index] ?? null }
  removeItem(key: string): void { this.#map.delete(key) }
  setItem(key: string, value: string): void { this.#map.set(key, String(value)) }
}
vi.stubGlobal('Storage', MapStorage)

describe('hydratePendingStore', () => {
  it('host 已迁移：直接应用 host 状态并写回缓存', async () => {
    const pending = await load()
    const host = fakeRpc(() => ({
      ok: true,
      value: { v: 1, items: { s1: { markedAt: 10, title: 'host' } }, migrated: true },
    }))
    pending.configurePendingStore(host.rpc)
    await pending.hydratePendingStore()

    expect(pending.readPendingMarks()).toEqual({ s1: { markedAt: 10, title: 'host' } })
    expect(host.calls.map((c) => c.action)).toEqual(['list'])
    expect(JSON.parse(localStorage.getItem('dsh-dingo.pending.v1')!)).toMatchObject({
      migrated: true,
      items: { s1: { title: 'host' } },
    })
  })

  it('host 未迁移：把本地缓存一次性 migrate 上去，并采用 host 的返回', async () => {
    seedCache({ old: { markedAt: 5, title: '旧标记' } })
    const pending = await load()
    const host = fakeRpc((request) => request.action === 'list'
      ? { ok: true, value: { v: 1, items: {}, migrated: false } }
      : {
          ok: true,
          value: {
            v: 1,
            items: { old: { markedAt: 5, title: '旧标记' }, hostOnly: { markedAt: 9 } },
            migrated: true,
          },
        })
    pending.configurePendingStore(host.rpc)
    await pending.hydratePendingStore()

    expect(host.calls.map((c) => c.action)).toEqual(['list', 'migrate'])
    expect(host.calls[1]).toMatchObject({ items: { old: { markedAt: 5, title: '旧标记' } } })
    expect(pending.readPendingMarks()).toEqual({
      old: { markedAt: 5, title: '旧标记' },
      hostOnly: { markedAt: 9 },
    })
  })

  it('host 不可达：保留本地缓存，不抛错', async () => {
    seedCache({ keep: { markedAt: 1 } })
    const pending = await load()
    const host = fakeRpc(() => ({ ok: false }))
    pending.configurePendingStore(host.rpc)
    await expect(pending.hydratePendingStore()).resolves.toBeUndefined()
    expect(pending.readPendingMarks()).toEqual({ keep: { markedAt: 1 } })
  })
})

describe('refreshPendingStore', () => {
  it('host 内容变化时通知订阅者；内容相同时不重复通知', async () => {
    const pending = await load()
    let items: Record<string, PendingMark> = {}
    const host = fakeRpc(() => ({ ok: true, value: { v: 1, items, migrated: true } }))
    pending.configurePendingStore(host.rpc)
    const listener = vi.fn()
    pending.subscribePendingStore(listener)

    await pending.refreshPendingStore()
    expect(listener).toHaveBeenCalledTimes(1) // migrated false → true 也是变化
    listener.mockClear()
    await pending.refreshPendingStore()
    expect(listener).toHaveBeenCalledTimes(0) // 空 → 空，无变化
    items = { s1: { markedAt: 2 } }
    await pending.refreshPendingStore()
    expect(listener).toHaveBeenCalledTimes(1)
    await pending.refreshPendingStore()
    expect(listener).toHaveBeenCalledTimes(1) // 相同
    expect(pending.hasPendingMark('s1')).toBe(true)
  })

  it('未注入 transport 时是空操作', async () => {
    const pending = await load()
    await expect(pending.refreshPendingStore()).resolves.toBeUndefined()
    expect(pending.readPendingMarks()).toEqual({})
  })
})

describe('写操作', () => {
  it('setPendingMark 走 host set，成功后更新本地', async () => {
    const pending = await load()
    const host = fakeRpc((request) => ({
      ok: true,
      value: {
        v: 1,
        result: 'ok',
        items: { [request['sessionId'] as string]: { markedAt: 7, title: request['title'] } },
        migrated: true,
      },
    }))
    pending.configurePendingStore(host.rpc)
    await expect(pending.setPendingMark('s1', { title: '标题' })).resolves.toBe('ok')
    expect(host.calls[0]).toEqual({ action: 'set', sessionId: 's1', title: '标题' })
    expect(pending.readPendingMarks()['s1']).toEqual({ markedAt: 7, title: '标题' })
  })

  it('上限与 host 失败分别返回 limit / error', async () => {
    const pending = await load()
    const host = fakeRpc((request) => request['sessionId'] === 'full'
      ? { ok: true, value: { v: 1, result: 'limit', items: {}, migrated: true } }
      : { ok: false })
    pending.configurePendingStore(host.rpc)
    await expect(pending.setPendingMark('full')).resolves.toBe('limit')
    await expect(pending.setPendingMark('broken')).resolves.toBe('error')
    expect(pending.readPendingMarks()).toEqual({})
  })

  it('未注入 transport 时写入一律失败（不静默落本地）', async () => {
    const pending = await load()
    await expect(pending.setPendingMark('s1')).resolves.toBe('error')
    await expect(pending.clearPendingMark('s1')).resolves.toBe(false)
    await expect(pending.updatePendingMeta('s1', { title: 'x' })).resolves.toBe(false)
    expect(pending.readPendingMarks()).toEqual({})
    expect(localStorage.getItem('dsh-dingo.pending.v1')).toBeNull()
  })

  it('clearPendingMark 返回 host 的 cleared 标记', async () => {
    seedCache({ s1: { markedAt: 1 } })
    const pending = await load()
    const host = fakeRpc(() => ({ ok: true, value: { v: 1, cleared: true, items: {}, migrated: true } }))
    pending.configurePendingStore(host.rpc)
    await expect(pending.clearPendingMark('s1')).resolves.toBe(true)
    expect(pending.hasPendingMark('s1')).toBe(false)
    expect(host.calls[0]).toEqual({ action: 'clear', sessionId: 's1' })
  })

  it('updatePendingMeta 返回 changed', async () => {
    const pending = await load()
    const host = fakeRpc(() => ({
      ok: true,
      value: { v: 1, changed: true, items: { s1: { markedAt: 1, title: 't', workspace: 'w' } }, migrated: true },
    }))
    pending.configurePendingStore(host.rpc)
    await expect(pending.updatePendingMeta('s1', { title: 't', workspace: 'w' })).resolves.toBe(true)
    expect(host.calls[0]).toEqual({ action: 'update', sessionId: 's1', title: 't', workspace: 'w' })
  })
})

describe('缓存容错', () => {
  it('缓存坏 JSON → 空表启动', async () => {
    localStorage.setItem('dsh-dingo.pending.v1', '{not json')
    const pending = await load()
    expect(pending.readPendingMarks()).toEqual({})
  })

  it('缓存里的非规范条目被过滤', async () => {
    localStorage.setItem('dsh-dingo.pending.v1', JSON.stringify({
      v: 1,
      items: { good: { markedAt: 3 }, bad: { title: '无时间' } },
    }))
    const pending = await load()
    expect(pending.readPendingMarks()).toEqual({ good: { markedAt: 3 } })
  })
})

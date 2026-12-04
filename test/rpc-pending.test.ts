/**
 * `/dingo.pending` 端点：host 持久化的待处理表（2.8）。
 *
 * 直接装配真实 PendingHostStore（临时目录），走 fake 请求/响应，覆盖
 * list/set/clear/update/migrate、上限，以及请求校验。
 */
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PendingHostStore } from '../src/pending-store.ts'
import { installDingoRpc } from '../src/rpc.ts'

interface Route {
  handler: (req: unknown, res: unknown) => Promise<void>
}

interface Captured {
  status?: number
  body?: string
}

/** 最小 node:http 请求（url 固定 /dingo/pending）。 */
function fakeReq(payload: string): unknown {
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>()
  const req = {
    method: 'POST',
    url: '/dingo/pending',
    headers: { 'content-type': 'application/json' },
    on(event: string, listener: (...args: unknown[]) => void): unknown {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      if (event === 'end') {
        queueMicrotask(() => {
          for (const fn of listeners.get('data') ?? []) fn(Buffer.from(payload))
          for (const fn of listeners.get('end') ?? []) fn()
        })
      }
      return req
    },
  }
  return req
}

function fakeRes(captured: Captured): unknown {
  return {
    writeHead(status: number): unknown {
      captured.status = status
      return this
    },
    end(body?: string | Buffer): unknown {
      captured.body = body === undefined ? '' : String(body)
      return this
    },
  }
}

function setup(deps: Parameters<typeof installDingoRpc>[1]): { route: () => Route } {
  let captured: Route | undefined
  const webServer = {
    register(candidate: unknown): () => void {
      captured = candidate as Route
      return () => { captured = undefined }
    },
  }
  const ctx = {
    get: (name: string) => (name === 'webServer' ? webServer : undefined),
    inject: (_deps: string[], callback: (scope: unknown) => void) => callback(ctx),
    effect: (fn: () => unknown) => fn(),
  }
  installDingoRpc(ctx as never, deps)
  return {
    route: () => {
      if (captured === undefined) throw new Error('route not registered')
      return captured
    },
  }
}

async function tempStore(limit?: number): Promise<PendingHostStore> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-dingo-rpc-pending-'))
  const store = new PendingHostStore({
    filePath: join(dir, 'pending.json'),
    ...(limit !== undefined ? { limit } : {}),
  })
  await store.whenReady()
  return store
}

/** 发一条 pending RPC，返回信封里的 result。 */
async function callPending(
  route: Route,
  payload: unknown,
): Promise<{ ok: boolean; value?: Record<string, unknown>; error?: { code: string; message: string } }> {
  const body = JSON.stringify({ type: 'client-request', rpcId: 'r1', method: 'pending', payload })
  const response: Captured = {}
  await route.handler(fakeReq(body), fakeRes(response))
  expect(response.status).toBe(200)
  const parsed = JSON.parse(String(response.body)) as {
    result: { ok: boolean; value?: Record<string, unknown>; error?: { code: string; message: string } }
  }
  return parsed.result
}

describe('/dingo.pending', () => {
  it('list 返回空快照（v=1, migrated=false）', async () => {
    const { route } = setup({ feedback: {} as never, pending: await tempStore() })
    const result = await callPending(route(), { action: 'list' })
    expect(result.ok).toBe(true)
    expect(result.value).toEqual({ v: 1, items: {}, migrated: false })
  })

  it('set 成功返回 result=ok 与新快照；重复 set 返回 exists', async () => {
    const { route } = setup({ feedback: {} as never, pending: await tempStore() })
    const rpc = route()
    const first = await callPending(rpc, { action: 'set', sessionId: 's1', title: '标题', workspace: 'repo' })
    expect(first.ok).toBe(true)
    expect(first.value).toMatchObject({ result: 'ok', items: { s1: { title: '标题', workspace: 'repo' } } })

    const again = await callPending(rpc, { action: 'set', sessionId: 's1' })
    expect(again.value).toMatchObject({ result: 'exists' })
  })

  it('上限时返回 result=limit，清单不丢', async () => {
    const { route } = setup({ feedback: {} as never, pending: await tempStore(1) })
    const rpc = route()
    await callPending(rpc, { action: 'set', sessionId: 'a' })
    const full = await callPending(rpc, { action: 'set', sessionId: 'b' })
    expect(full.value).toMatchObject({ result: 'limit' })
    expect(Object.keys((full.value?.['items'] ?? {}) as Record<string, unknown>)).toEqual(['a'])
  })

  it('clear / update 返回 changed 标记', async () => {
    const { route } = setup({ feedback: {} as never, pending: await tempStore() })
    const rpc = route()
    await callPending(rpc, { action: 'set', sessionId: 's1' })

    const updated = await callPending(rpc, { action: 'update', sessionId: 's1', title: '新标题' })
    expect(updated.value).toMatchObject({ changed: true, items: { s1: { title: '新标题' } } })
    const noop = await callPending(rpc, { action: 'update', sessionId: 's1', title: '新标题' })
    expect(noop.value).toMatchObject({ changed: false })

    const cleared = await callPending(rpc, { action: 'clear', sessionId: 's1' })
    expect(cleared.value).toMatchObject({ cleared: true, items: {} })
    const again = await callPending(rpc, { action: 'clear', sessionId: 's1' })
    expect(again.value).toMatchObject({ cleared: false })
  })

  it('migrate 只接受一次（第二次 accepted=false）', async () => {
    const { route } = setup({ feedback: {} as never, pending: await tempStore() })
    const rpc = route()
    const first = await callPending(rpc, { action: 'migrate', items: { old: { markedAt: 1, title: '旧' } } })
    expect(first.value).toMatchObject({ accepted: true, migrated: true, items: { old: { title: '旧' } } })
    const second = await callPending(rpc, { action: 'migrate', items: { newer: { markedAt: 2 } } })
    expect(second.value).toMatchObject({ accepted: false, migrated: true })
    expect(second.value?.['items']).toEqual({ old: { markedAt: 1, title: '旧' } })
  })

  it('请求校验：未知 action / 缺 sessionId / 坏 items 都返回可读错误', async () => {
    const { route } = setup({ feedback: {} as never, pending: await tempStore() })
    const rpc = route()

    const badAction = await callPending(rpc, { action: 'explode' })
    expect(badAction.ok).toBe(false)
    expect(badAction.error?.message).toContain('action 非法')

    const noId = await callPending(rpc, { action: 'set' })
    expect(noId.ok).toBe(false)
    expect(noId.error?.message).toContain('sessionId')

    const badItems = await callPending(rpc, { action: 'migrate', items: [] })
    expect(badItems.ok).toBe(false)
    expect(badItems.error?.message).toContain('items')
  })

  it('宿主未提供 pending store（旧宿主/未接线）时返回可读错误', async () => {
    const { route } = setup({ feedback: {} as never })
    const result = await callPending(route(), { action: 'list' })
    expect(result.ok).toBe(false)
    expect(result.error?.message).toContain('pending store 未启用')
  })
})

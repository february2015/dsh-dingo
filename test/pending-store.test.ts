/**
 * host 侧待处理表（`src/pending-store.ts`）：落盘、上限、迁移、坏文件恢复。
 */
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PendingHostStore } from '../src/pending-store.ts'

const dirs: string[] = []

async function tempFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-dingo-pending-'))
  dirs.push(dir)
  return join(dir, 'pending.json')
}

afterEach(() => {
  dirs.length = 0
})

describe('PendingHostStore', () => {
  it('空文件启动 → 空表；写入后新实例能读回', async () => {
    const filePath = await tempFile()
    const store = new PendingHostStore({ filePath })
    await store.whenReady()
    expect(store.snapshot()).toEqual({ v: 1, items: {}, migrated: false })

    const set = await store.set('s1', { title: '会话一', workspace: 'proj' })
    expect(set.result).toBe('ok')
    expect(set.store.items['s1']).toMatchObject({ title: '会话一', workspace: 'proj' })

    const reloaded = new PendingHostStore({ filePath })
    await reloaded.whenReady()
    expect(reloaded.snapshot().items['s1']?.title).toBe('会话一')
  })

  it('重复标记返回 exists 且不刷新 markedAt', async () => {
    const filePath = await tempFile()
    let now = 1000
    const store = new PendingHostStore({ filePath, now: () => now })
    await store.whenReady()
    await store.set('s1')
    now = 2000
    const again = await store.set('s1')
    expect(again.result).toBe('exists')
    expect(again.store.items['s1']?.markedAt).toBe(1000)
  })

  it('达到上限时返回 limit，不丢已有条目', async () => {
    const filePath = await tempFile()
    const store = new PendingHostStore({ filePath, limit: 2, now: () => 1 })
    await store.whenReady()
    await store.set('a')
    await store.set('b')
    const third = await store.set('c')
    expect(third.result).toBe('limit')
    expect(Object.keys(third.store.items).sort()).toEqual(['a', 'b'])
  })

  it('clear / updateMeta 只在确有变化时写', async () => {
    const filePath = await tempFile()
    const store = new PendingHostStore({ filePath })
    await store.whenReady()
    expect((await store.clear('missing')).cleared).toBe(false)
    await store.set('s1', { title: '旧标题' })
    expect((await store.updateMeta('s1', { title: '旧标题' })).changed).toBe(false)
    const updated = await store.updateMeta('s1', { title: '新标题' })
    expect(updated.changed).toBe(true)
    expect(updated.store.items['s1']?.title).toBe('新标题')
    expect((await store.clear('s1')).cleared).toBe(true)
    expect((await store.clear('s1')).cleared).toBe(false)
  })

  it('migrate 只接收一次，之后 migrated=true', async () => {
    const filePath = await tempFile()
    const store = new PendingHostStore({ filePath })
    await store.whenReady()

    const first = await store.migrate({ a: { markedAt: 1, title: 'A' } })
    expect(first.accepted).toBe(true)
    expect(first.store.migrated).toBe(true)
    expect(first.store.items['a']?.title).toBe('A')

    const second = await store.migrate({ b: { markedAt: 2, title: 'B' } })
    expect(second.accepted).toBe(false)
    expect(second.store.items['b']).toBeUndefined()
    expect(second.store.migrated).toBe(true)
  })

  it('migrate 遇到 host 已有条目：保留 host 的，但置 migrated=true', async () => {
    const filePath = await tempFile()
    const store = new PendingHostStore({ filePath })
    await store.whenReady()
    await store.set('host')
    const migrated = await store.migrate({ old: { markedAt: 1 } })
    expect(migrated.accepted).toBe(false)
    expect(Object.keys(migrated.store.items)).toEqual(['host'])
    expect(migrated.store.migrated).toBe(true)
  })

  it('坏 JSON → 备份为 .corrupt-* 并降级空表', async () => {
    const filePath = await tempFile()
    await writeFile(filePath, 'not json', 'utf8')
    const store = new PendingHostStore({ filePath })
    await store.whenReady()
    expect(store.snapshot().items).toEqual({})
    const entries = await readdir(join(filePath, '..'))
    expect(entries.some((name) => name.startsWith('pending.json.corrupt-'))).toBe(true)

    // 恢复正常写入
    await store.set('after')
    const raw = await readFile(filePath, 'utf8')
    expect(JSON.parse(raw)).toMatchObject({ v: 1, items: { after: { markedAt: expect.any(Number) } } })
  })
})

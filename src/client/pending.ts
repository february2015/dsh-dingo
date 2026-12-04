/**
 * dsh-dingo 2.8 — 「待处理」标记的 client 侧门面。
 *
 * 2.8 起权威副本在 host（`src/pending-store.ts`），所有客户端（Chrome、
 * DSH-Lite 的 WKWebView、手机浮层）共享同一份状态：
 *
 * - 读：模块内内存快照；首屏先用 localStorage 缓存（`dsh-dingo.pending.v1`），
 *   随后 `hydratePendingStore()` / 每秒的 `refreshPendingStore()` 用 host 覆盖；
 * - 写：全部走 `/dingo pending` RPC，成功才更新本地快照并通知订阅者；
 *   host 不可达时返回 `'error'`，不静默写本地（避免"看起来标上了"的假象）；
 * - 迁移：host 尚未迁移（`migrated=false`）时，把本地缓存全量交给 host 一次；
 *   之后 localStorage 只作缓存，旧缓存不会再覆盖 host 的新状态。
 *
 * @module dsh-dingo/client/pending
 */
import type { RpcCall } from './rpc.ts'
import {
  normalizePendingStore,
  PENDING_INVENTORY_CAP,
  PENDING_LIMIT,
  prunePendingItems,
  type PendingMark,
  type PendingStore,
} from '../pending-core.ts'

export { PENDING_INVENTORY_CAP, PENDING_LIMIT, normalizePendingStore, prunePendingItems }
export type { PendingMark, PendingStore }

/** localStorage 键：全量待处理标记（2.8 起仅作缓存 + 迁移源）。 */
export const PENDING_STORE_KEY = 'dsh-dingo.pending.v1'

/** `setPendingMark` 的结果（`'error'` = host 不可达/返回失败，未写入）。 */
export type PendingSetOutcome = 'ok' | 'exists' | 'limit' | 'error'

/** 当前内存快照（模块级，同页所有组件共享）。 */
let marks: Record<string, PendingMark> = readCachedMarks()
/** host 是否已完成迁移（只用于缓存写回与调试）。 */
let migrated = false
/** RPC 调用面（client apply 时注入）。 */
let transport: RpcCall | undefined
/** 进行中的首次同步（hydrate 去重）。 */
let hydration: Promise<void> | undefined
/** 进行中的周期性同步（refresh 去重）。 */
let refreshing: Promise<void> | undefined
/** 变更订阅者。 */
const listeners = new Set<() => void>()

/** 取 localStorage（无浏览器 / 隐私模式异常时返回 undefined）。 */
function cacheStorage(): Storage | undefined {
  try {
    return typeof localStorage === 'undefined' ? undefined : localStorage
  } catch {
    return undefined
  }
}

/** 从缓存读全表（坏数据 → 空表），不碰模块状态。 */
function readCachedMarks(): Record<string, PendingMark> {
  const storage = cacheStorage()
  if (storage === undefined) return {}
  try {
    const raw = storage.getItem(PENDING_STORE_KEY)
    if (raw === null) return {}
    return { ...normalizePendingStore(JSON.parse(raw) as unknown).items }
  } catch {
    return {}
  }
}

/** 写缓存（配额/隐私模式失败时静默；host 才是权威副本）。 */
function writeCache(items: Readonly<Record<string, PendingMark>>, migratedFlag: boolean): void {
  const storage = cacheStorage()
  if (storage === undefined) return
  try {
    storage.setItem(
      PENDING_STORE_KEY,
      JSON.stringify({ v: 1, items, migrated: migratedFlag } satisfies PendingStore),
    )
  } catch {
    // 配额满/隐私模式：缓存丢失不影响 host 上的标记
  }
}

/** 通知本页订阅者。 */
function notify(): void {
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // 单个组件异常不影响其它订阅者
    }
  }
}

/** 两套表内容是否一致（避免每秒刷新都触发重渲染）。 */
function sameMarks(
  a: Readonly<Record<string, PendingMark>>,
  b: Readonly<Record<string, PendingMark>>,
): boolean {
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    const left = a[key]
    const right = b[key]
    if (right === undefined) return false
    if (left?.markedAt !== right.markedAt || left?.title !== right.title || left?.workspace !== right.workspace) {
      return false
    }
  }
  return true
}

/** 应用一份 host 快照（`{v, items, migrated}` 或带额外字段的 RPC value）。 */
function applyHostStore(value: unknown): void {
  if (value === null || typeof value !== 'object') return
  const record = value as Record<string, unknown>
  const store = normalizePendingStore({ v: 1, items: record['items'], migrated: record['migrated'] })
  const nextMigrated = store.migrated
  if (sameMarks(store.items, marks) && nextMigrated === migrated) return
  marks = { ...store.items }
  migrated = nextMigrated
  writeCache(marks, migrated)
  notify()
}

/** 从 RPC 响应里取 `{items, migrated}` 形状。 */
function storeOf(value: unknown): { items: unknown; migrated: unknown } {
  const record = (value !== null && typeof value === 'object' ? value : {}) as Record<string, unknown>
  return { items: record['items'], migrated: record['migrated'] }
}

/**
 * 注入 `/dingo` RPC 调用面（client apply 时调用；重复调用无副作用）。
 * @param call - `connection.rpc`。
 */
export function configurePendingStore(call: RpcCall): void {
  transport = call
}

/**
 * 首次与 host 同步；host 尚未迁移时把本地缓存一次性交上去。
 *
 * 幂等：同一时刻只跑一次；host 不可达时保留本地缓存，等后续 refresh 重试。
 * @returns 完成信号（永不 reject）。
 */
export function hydratePendingStore(): Promise<void> {
  if (hydration !== undefined) return hydration
  hydration = syncWithHost()
    .catch(() => {})
    .finally(() => {
      hydration = undefined
    })
  return hydration
}

/**
 * 周期性与 host 同步（Rail 每秒 poll 调一次；in-flight 去重）。
 * @returns 完成信号（永不 reject）。
 */
export function refreshPendingStore(): Promise<void> {
  if (refreshing !== undefined) return refreshing
  refreshing = syncWithHost()
    .catch(() => {})
    .finally(() => {
      refreshing = undefined
    })
  return refreshing
}

/** 拉 host 全量；未迁移时走 migrate（本地缓存 = 迁移源）。 */
async function syncWithHost(): Promise<void> {
  const call = transport
  if (call === undefined) return
  const response = await call.call('/dingo', 'pending', { action: 'list' })
  if (!response.ok || response.value === undefined) return
  const { migrated: hostMigrated } = storeOf(response.value)
  if (hostMigrated === true) {
    applyHostStore(response.value)
    return
  }
  // host 还没迁移：把本地缓存交给它（host 只在空表且未迁移时接受）。
  const local = readCachedMarks()
  const migration = await call.call('/dingo', 'pending', { action: 'migrate', items: local })
  if (!migration.ok || migration.value === undefined) return
  applyHostStore(migration.value)
}

/** 某会话是否已标记（读内存快照）。 */
export function hasPendingMark(sessionId: string): boolean {
  return marks[sessionId] !== undefined
}

/** 读全表快照（浅拷贝；同步，供首屏渲染）。 */
export function readPendingMarks(): Record<string, PendingMark> {
  return { ...marks }
}

/**
 * 标记一个会话（host 写成功后更新本地快照并通知）。
 *
 * @param sessionId - 会话 id。
 * @param meta - 可选的标题/工作区快照（头部按钮拿不到标题时省略）。
 * @returns `'ok'` / `'exists'` / `'limit'`；host 不可达或写入失败时 `'error'`。
 */
export async function setPendingMark(
  sessionId: string,
  meta?: { title?: string; workspace?: string },
): Promise<PendingSetOutcome> {
  if (sessionId === '') return 'exists'
  const call = transport
  if (call === undefined) return 'error'
  try {
    const response = await call.call('/dingo', 'pending', {
      action: 'set',
      sessionId,
      ...(meta?.title !== undefined ? { title: meta.title } : {}),
      ...(meta?.workspace !== undefined ? { workspace: meta.workspace } : {}),
    })
    if (!response.ok || response.value === undefined) return 'error'
    applyHostStore(response.value)
    const result = (response.value as { result?: unknown }).result
    return result === 'ok' || result === 'exists' || result === 'limit' ? result : 'error'
  } catch {
    return 'error'
  }
}

/**
 * 移出待处理（host 写成功后更新本地快照并通知）。
 * @param sessionId - 会话 id。
 * @returns 是否真的移除了（本来就没标记 / host 失败 → false）。
 */
export async function clearPendingMark(sessionId: string): Promise<boolean> {
  const call = transport
  if (call === undefined) return false
  try {
    const response = await call.call('/dingo', 'pending', { action: 'clear', sessionId })
    if (!response.ok || response.value === undefined) return false
    applyHostStore(response.value)
    return (response.value as { cleared?: unknown }).cleared === true
  } catch {
    return false
  }
}

/**
 * 补全/更新标题与工作区（面板拿到最新快照后用，只写真正变化的字段）。
 * @param sessionId - 会话 id。
 * @param meta - 新快照。
 * @returns 是否发生了写入。
 */
export async function updatePendingMeta(
  sessionId: string,
  meta: { title?: string; workspace?: string },
): Promise<boolean> {
  const call = transport
  if (call === undefined) return false
  try {
    const response = await call.call('/dingo', 'pending', {
      action: 'update',
      sessionId,
      ...(meta.title !== undefined ? { title: meta.title } : {}),
      ...(meta.workspace !== undefined ? { workspace: meta.workspace } : {}),
    })
    if (!response.ok || response.value === undefined) return false
    applyHostStore(response.value)
    return (response.value as { changed?: unknown }).changed === true
  } catch {
    return false
  }
}

/**
 * 监听待处理表的变更（同页所有实例；跨客户端同步由每秒 refresh 驱动）。
 * @param listener - 变更回调（调用方自行 `readPendingMarks()`）。
 * @returns 取消订阅函数。
 */
export function subscribePendingStore(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

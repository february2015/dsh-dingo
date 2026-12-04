/**
 * dsh-dingo — 「待处理」标记的本地持久化（纯浏览器侧，不新增 host 协议）。
 *
 * 设计见 `docs/pending-status-design.md`：
 * - 一个会话一个标记，只由用户完成/取消、归档/删除结束；
 * - localStorage 单键存全量，读-改-写，最多 {@link PENDING_LIMIT} 条；
 * - 同一标签页的多个组件实例（头部书签按钮 / 卡片面板）以及其它标签页之间，
 *   通过 `BroadcastChannel` + `storage` 事件同步。
 *
 * @module dsh-dingo/client/pending
 */

/** localStorage 键：全量待处理标记。 */
export const PENDING_STORE_KEY = 'dsh-dingo.pending.v1'

/** 同源实例间的变更广播频道（storage 事件不投递给自己所在的文档）。 */
export const PENDING_CHANNEL = 'dsh-dingo-pending'

/** 待处理条目上限：超了拒绝新增（不是静默丢最旧的一条）。 */
export const PENDING_LIMIT = 50

/**
 * `/dingo.sessions` 的返回上限（host 侧 `SESSION_LIST_CAP`）。
 *
 * 清理幽灵标记前必须确认清单「没有截断」：正好等于上限时可能是被截断的，
 * 不能据此判定会话不存在。
 */
export const PENDING_INVENTORY_CAP = 200

/** 一条待处理标记。 */
export interface PendingMark {
  /** 标记时间（epoch ms）：区块内按它升序（最早标的最早做）。 */
  readonly markedAt: number
  /** 标记时的对话标题（快照再也拿不到时，灰卡上显示它）。 */
  readonly title?: string
  /** 标记时的工作区名（同上）。 */
  readonly workspace?: string
}

/** 落盘结构（带版本号，方便以后迁移）。 */
export interface PendingStore {
  readonly v: 1
  readonly items: Readonly<Record<string, PendingMark>>
}

/** 空表常量（每次返回新对象，避免调用方改到共享状态）。 */
function emptyStore(): PendingStore {
  return { v: 1, items: {} }
}

/**
 * 只保留最新的 `limit` 条（旧记录先丢）。
 * @param items - 待处理表。
 * @param limit - 上限。
 * @returns 规范化后的表。
 */
export function prunePendingItems(
  items: Readonly<Record<string, PendingMark>>,
  limit = PENDING_LIMIT,
): Record<string, PendingMark> {
  const ids = Object.keys(items)
  if (ids.length <= limit) {
    const copy: Record<string, PendingMark> = {}
    for (const id of ids) {
      const mark = items[id]
      if (mark !== undefined) copy[id] = mark
    }
    return copy
  }
  const keep = ids
    .map((id) => ({ id, at: items[id]?.markedAt ?? 0 }))
    .sort((a, b) => a.at - b.at)
    .slice(Math.max(0, ids.length - limit))
  const out: Record<string, PendingMark> = {}
  for (const entry of keep) {
    const mark = items[entry.id]
    if (mark !== undefined) out[entry.id] = mark
  }
  return out
}

/**
 * 把任意落盘值规范成 {@link PendingStore}（坏数据一律当空表，绝不抛）。
 * @param raw - `JSON.parse` 后的值。
 * @returns 规范化结果。
 */
export function normalizePendingStore(raw: unknown): PendingStore {
  if (raw === null || typeof raw !== 'object') return emptyStore()
  const record = raw as Record<string, unknown>
  if (record.v !== 1 || record.items === null || typeof record.items !== 'object') return emptyStore()
  const items: Record<string, PendingMark> = {}
  for (const [sessionId, value] of Object.entries(record.items as Record<string, unknown>)) {
    if (sessionId === '' || value === null || typeof value !== 'object') continue
    const mark = value as Record<string, unknown>
    const markedAt = mark.markedAt
    if (typeof markedAt !== 'number' || !Number.isFinite(markedAt)) continue
    const title = typeof mark.title === 'string' ? mark.title.trim() : ''
    const workspace = typeof mark.workspace === 'string' ? mark.workspace.trim() : ''
    items[sessionId] = {
      markedAt,
      ...(title !== '' ? { title } : {}),
      ...(workspace !== '' ? { workspace } : {}),
    }
  }
  return { v: 1, items: prunePendingItems(items) }
}

/** 读全表（无 localStorage / 坏数据 → 空表）。 */
export function readPendingMarks(): Record<string, PendingMark> {
  if (typeof localStorage === 'undefined') return {}
  try {
    const raw = localStorage.getItem(PENDING_STORE_KEY)
    if (raw === null) return {}
    return { ...normalizePendingStore(JSON.parse(raw) as unknown).items }
  } catch {
    return {}
  }
}

/** 通知本页其它实例与其它标签页（失败静默）。 */
function broadcastChange(): void {
  if (typeof BroadcastChannel === 'function') {
    try {
      const channel = new BroadcastChannel(PENDING_CHANNEL)
      channel.postMessage({ type: 'pending-changed' })
      channel.close()
      return
    } catch {
      // 隐私模式等：继续走 storage 之外的本页 CustomEvent
    }
  }
}

/** 写全表：配额/隐私模式失败时静默（标记只活在内存里的代价可以接受）。 */
function writePendingMarks(items: Record<string, PendingMark>): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(PENDING_STORE_KEY, JSON.stringify({ v: 1, items } satisfies PendingStore))
  } catch {
    // 配额满/隐私模式：不持久化而已，调用方仍会刷新内存态
  }
  broadcastChange()
}

/** 某会话是否已标记。 */
export function hasPendingMark(sessionId: string): boolean {
  return readPendingMarks()[sessionId] !== undefined
}

/**
 * 标记一个会话。
 *
 * @param sessionId - 会话 id。
 * @param meta - 可选的标题/工作区快照（头部按钮拿不到标题时省略）。
 * @returns `'ok'`；已标记或达到上限时返回 `'exists'` / `'limit'`（不改动存储）。
 */
export function setPendingMark(
  sessionId: string,
  meta?: { title?: string; workspace?: string },
): 'ok' | 'exists' | 'limit' {
  if (sessionId === '') return 'exists'
  const items = readPendingMarks()
  if (items[sessionId] !== undefined) return 'exists'
  if (Object.keys(items).length >= PENDING_LIMIT) return 'limit'
  const title = meta?.title?.trim()
  const workspace = meta?.workspace?.trim()
  items[sessionId] = {
    markedAt: Date.now(),
    ...(title !== undefined && title !== '' ? { title } : {}),
    ...(workspace !== undefined && workspace !== '' ? { workspace } : {}),
  }
  writePendingMarks(items)
  return 'ok'
}

/** 移出待处理（不存在时什么都不写）。 */
export function clearPendingMark(sessionId: string): void {
  const items = readPendingMarks()
  if (items[sessionId] === undefined) return
  delete items[sessionId]
  writePendingMarks(items)
}

/**
 * 补全/更新标题与工作区（面板拿到最新快照后用，只写真正变化的字段）。
 * @param sessionId - 会话 id。
 * @param meta - 新快照。
 * @returns 是否发生了写入。
 */
export function updatePendingMeta(
  sessionId: string,
  meta: { title?: string; workspace?: string },
): boolean {
  const items = readPendingMarks()
  const mark = items[sessionId]
  if (mark === undefined) return false
  const title = meta.title?.trim()
  const workspace = meta.workspace?.trim()
  const nextTitle = title !== undefined && title !== '' ? title : mark.title
  const nextWorkspace = workspace !== undefined && workspace !== '' ? workspace : mark.workspace
  if (nextTitle === mark.title && nextWorkspace === mark.workspace) return false
  items[sessionId] = {
    markedAt: mark.markedAt,
    ...(nextTitle !== undefined && nextTitle !== '' ? { title: nextTitle } : {}),
    ...(nextWorkspace !== undefined && nextWorkspace !== '' ? { workspace: nextWorkspace } : {}),
  }
  writePendingMarks(items)
  return true
}

/**
 * 监听待处理表的变更（同页其它实例 + 其它标签页）。
 * @param listener - 变更回调（调用方自行重读 localStorage）。
 * @returns 取消订阅函数。
 */
export function subscribePendingStore(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const onStorage = (event: StorageEvent): void => {
    if (event.key === null || event.key === PENDING_STORE_KEY) listener()
  }
  window.addEventListener('storage', onStorage)
  let channel: BroadcastChannel | undefined
  if (typeof BroadcastChannel === 'function') {
    try {
      channel = new BroadcastChannel(PENDING_CHANNEL)
      channel.onmessage = () => listener()
    } catch {
      channel = undefined
    }
  }
  return () => {
    window.removeEventListener('storage', onStorage)
    try {
      channel?.close()
    } catch {
      // 已关闭
    }
  }
}

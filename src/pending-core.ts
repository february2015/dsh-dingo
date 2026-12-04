/**
 * dsh-dingo — 「待处理」标记的纯逻辑（host 与 client 共用，不含 I/O）。
 *
 * 设计见 `docs/pending-status-design.md`：
 * - 一个会话一个标记，只由用户完成/取消、归档/删除结束；
 * - 全表最多 {@link PENDING_LIMIT} 条，超出时丢最旧的（规范化时用）；
 * - 2.8 起标记的权威副本在 host（`src/pending-store.ts`），client 只保留
 *   localStorage 缓存与一次性迁移源。
 *
 * @module dsh-dingo/pending-core
 */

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
  /**
   * 是否已完成 2.7 → 2.8 的一次性迁移。
   *
   * host 用它判断「还能不能接收旧客户端的 localStorage 全量」；迁移完成后
   * 永远为 true，旧缓存不会再覆盖 host 上的新状态。
   */
  readonly migrated: boolean
}

/** 空表（每次返回新对象，避免调用方改到共享状态）。 */
export function emptyPendingStore(): PendingStore {
  return { v: 1, items: {}, migrated: false }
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
  if (raw === null || typeof raw !== 'object') return emptyPendingStore()
  const record = raw as Record<string, unknown>
  if (record.v !== 1 || record.items === null || typeof record.items !== 'object' || Array.isArray(record.items)) {
    return emptyPendingStore()
  }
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
  return { v: 1, items: prunePendingItems(items), migrated: record.migrated === true }
}

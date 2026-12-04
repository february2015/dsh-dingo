/**
 * dsh-dingo 2.8 — host 侧「待处理」持久化。
 *
 * 为什么搬到 host：2.7 的标记在 `localStorage`，跟着浏览器 profile 走。
 * DSH-Lite（Tauri WKWebView）、手机浮层、不同浏览器各有自己的 WebView 存储，
 * 页面同源也不共享，所以「在 Chrome 里标的书签，Lite 里看不见」。
 * 2.8 把权威副本放到宿主进程：所有客户端调同一份 `/dingo pending`，
 * localStorage 只作首屏缓存与 2.7 → 2.8 的一次性迁移源。
 *
 * 存储：`${DSH_HOME:-~/.dsh}/dsh-dingo/pending.json`（单个 JSON 文件，不引入依赖）。
 * 写：临时文件 + rename 原子替换；所有写操作串行，避免并发覆盖。
 *
 * @module dsh-dingo/pending-store
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  emptyPendingStore,
  normalizePendingStore,
  prunePendingItems,
  PENDING_LIMIT,
  type PendingMark,
  type PendingStore,
} from './pending-core.ts'

/** 默认存储位置：`${DSH_HOME:-~/.dsh}/dsh-dingo/pending.json`。 */
export function defaultPendingStorePath(): string {
  const home = process.env['DSH_HOME']?.trim() || join(homedir(), '.dsh')
  return join(home, 'dsh-dingo', 'pending.json')
}

/** `set` 的结果：成功 / 已存在 / 达到上限。 */
export interface PendingSetOutcome {
  readonly result: 'ok' | 'exists' | 'limit'
  readonly store: PendingStore
}

/** `clear` 的结果。 */
export interface PendingClearOutcome {
  readonly cleared: boolean
  readonly store: PendingStore
}

/** `update` 的结果（只有真正写入才算 changed）。 */
export interface PendingUpdateOutcome {
  readonly changed: boolean
  readonly store: PendingStore
}

/** `migrate` 的结果（accepted = 本次确实接收了旧客户端的全量）。 */
export interface PendingMigrateOutcome {
  readonly accepted: boolean
  readonly store: PendingStore
}

/** 构造参数。 */
export interface PendingHostStoreOptions {
  /** JSON 文件路径。 */
  readonly filePath: string
  /** 条目上限（默认 {@link PENDING_LIMIT}）。 */
  readonly limit?: number
  /** 时钟（测试可注入）。 */
  readonly now?: () => number
  /** 日志（可选）。 */
  readonly logger?: (message: string) => void
}

/** 把标题/工作区规范化成标记字段（空串不落盘）。 */
function markOf(markedAt: number, meta?: { title?: string; workspace?: string }): PendingMark {
  const title = meta?.title?.trim()
  const workspace = meta?.workspace?.trim()
  return {
    markedAt,
    ...(title !== undefined && title !== '' ? { title } : {}),
    ...(workspace !== undefined && workspace !== '' ? { workspace } : {}),
  }
}

/** 拷贝一份快照，调用方改不到内部状态。 */
function cloneStore(store: PendingStore): PendingStore {
  const items: Record<string, PendingMark> = {}
  for (const [sessionId, mark] of Object.entries(store.items)) items[sessionId] = { ...mark }
  return { v: 1, items, migrated: store.migrated }
}

/**
 * host 侧待处理表。
 *
 * 所有公开写方法都是异步且串行的：先落盘、成功后才更新内存并返回新快照，
 * 失败时抛给 RPC 层（客户端显示「同步失败」，不会假装成功）。
 */
export class PendingHostStore {
  readonly #filePath: string
  readonly #limit: number
  readonly #now: () => number
  readonly #logger: (message: string) => void
  #store: PendingStore = emptyPendingStore()
  #ready: Promise<void>
  /** 写操作串行链：写全量文件，不能并发。 */
  #chain: Promise<unknown> = Promise.resolve()

  constructor(options: PendingHostStoreOptions) {
    this.#filePath = options.filePath
    this.#limit = options.limit ?? PENDING_LIMIT
    this.#now = options.now ?? (() => Date.now())
    this.#logger = options.logger ?? (() => {})
    // load 自身吞掉所有错误（坏文件备份后当空表），whenReady 永不 reject。
    this.#ready = this.#load()
  }

  /** 等首次加载完成。 */
  whenReady(): Promise<void> {
    return this.#ready
  }

  /** 当前快照（只读拷贝）。 */
  snapshot(): PendingStore {
    return cloneStore(this.#store)
  }

  /** 标记一个会话（host 时钟赋 markedAt）。 */
  set(
    sessionId: string,
    meta?: { title?: string; workspace?: string },
  ): Promise<PendingSetOutcome> {
    return this.#enqueue(async () => {
      const current = this.#store
      if (sessionId === '' || current.items[sessionId] !== undefined) {
        return { result: 'exists', store: cloneStore(current) }
      }
      if (Object.keys(current.items).length >= this.#limit) {
        return { result: 'limit', store: cloneStore(current) }
      }
      const items = prunePendingItems(
        { ...current.items, [sessionId]: markOf(this.#now(), meta) },
        this.#limit,
      )
      return { result: 'ok', store: await this.#commit({ v: 1, items, migrated: current.migrated }) }
    })
  }

  /** 移出待处理（不存在时什么都不写）。 */
  clear(sessionId: string): Promise<PendingClearOutcome> {
    return this.#enqueue(async () => {
      const current = this.#store
      if (current.items[sessionId] === undefined) {
        return { cleared: false, store: cloneStore(current) }
      }
      const items = { ...current.items }
      delete items[sessionId]
      return { cleared: true, store: await this.#commit({ v: 1, items, migrated: current.migrated }) }
    })
  }

  /** 补全/更新标题与工作区（只写真正变化的字段）。 */
  updateMeta(
    sessionId: string,
    meta: { title?: string; workspace?: string },
  ): Promise<PendingUpdateOutcome> {
    return this.#enqueue(async () => {
      const current = this.#store
      const mark = current.items[sessionId]
      if (mark === undefined) return { changed: false, store: cloneStore(current) }
      const title = meta.title?.trim()
      const workspace = meta.workspace?.trim()
      const nextTitle = title !== undefined && title !== '' ? title : mark.title
      const nextWorkspace = workspace !== undefined && workspace !== '' ? workspace : mark.workspace
      if (nextTitle === mark.title && nextWorkspace === mark.workspace) {
        return { changed: false, store: cloneStore(current) }
      }
      const items = {
        ...current.items,
        [sessionId]: markOf(mark.markedAt, { title: nextTitle, workspace: nextWorkspace }),
      }
      return { changed: true, store: await this.#commit({ v: 1, items, migrated: current.migrated }) }
    })
  }

  /**
   * 接收 2.7 客户端 localStorage 里的一次性全量迁移。
   *
   * 只在 host 尚未迁移时接受；host 已有条目时保留 host 的（accepted=false），
   * 但同样把 `migrated` 置为 true，避免另一份旧缓存稍后覆盖。
   */
  migrate(items: Readonly<Record<string, PendingMark>> | unknown): Promise<PendingMigrateOutcome> {
    return this.#enqueue(async () => {
      const current = this.#store
      if (current.migrated) return { accepted: false, store: cloneStore(current) }
      const incoming = prunePendingItems(normalizePendingStore({ v: 1, items }).items, this.#limit)
      const hadItems = Object.keys(current.items).length > 0
      const next = await this.#commit({
        v: 1,
        items: hadItems ? { ...current.items } : incoming,
        migrated: true,
      })
      return { accepted: !hadItems, store: next }
    })
  }

  /** 首次加载：ENOENT → 空表；坏 JSON → 备份后空表。 */
  async #load(): Promise<void> {
    try {
      const raw = await readFile(this.#filePath, 'utf8')
      const store = normalizePendingStore(JSON.parse(raw) as unknown)
      this.#store = {
        v: 1,
        items: prunePendingItems(store.items, this.#limit),
        migrated: store.migrated,
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.#store = emptyPendingStore()
        return
      }
      await this.#backupCorrupt()
      this.#store = emptyPendingStore()
    }
  }

  /** 坏文件另存一份 `.corrupt-<ts>`，便于事后人工找回。 */
  async #backupCorrupt(): Promise<void> {
    const backup = `${this.#filePath}.corrupt-${this.#now()}`
    try {
      await rename(this.#filePath, backup)
      this.#logger(`[dingo] 待处理存储损坏，已备份到 ${backup}`)
    } catch {
      // 文件本来就不存在（ENOENT）等：没有可备份的
    }
  }

  /** 串行执行写任务。 */
  #enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#chain.then(task)
    this.#chain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /** 原子落盘并更新内存（失败时内存不变）。 */
  async #commit(store: PendingStore): Promise<PendingStore> {
    const next = cloneStore(store)
    await mkdir(dirname(this.#filePath), { recursive: true })
    const tmp = `${this.#filePath}.tmp-${process.pid}-${this.#now()}`
    await writeFile(tmp, `${JSON.stringify(next)}\n`, 'utf8')
    await rename(tmp, this.#filePath)
    this.#store = next
    return cloneStore(next)
  }
}

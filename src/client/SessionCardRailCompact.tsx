/**
 * dsh-dingo 2.0 — 会话卡片 Rail（紧凑统计 + 悬浮详细面板）。
 *
 * 挂在侧边栏底部 `sidebar.footer.action`（设置上方，hero 首页也可见）。
 *
 * 内嵌只保留一个小统计：
 * - 有未处理异常 → 红色闪烁；
 * - 无异常但有未处理疑问 → 橙色闪烁；
 * - 无异常/疑问但有待阅读结论 → 绿色闪烁；
 * - 全部处理完 → 不闪烁。
 * 鼠标悬停/点击后向上滑出详细卡片面板，显示完整工作区名、对话名和状态颜色。
 * 侧边栏收起为 56px rail 时（wide=false）压成小点 + 数字的紧凑图标。
 *
 * @module dsh-dingo/client/SessionCardRailCompact
 */
import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { SessionListState } from '@deepseek-ai/dsh-client-runtime/client'
import type { RpcCall } from './rpc.ts'
import { resolveToneUrl, type ToneStyle } from './tones.ts'
import type { DingoSessionSummary } from '../types.ts'
import { useAppearance, useColorScheme } from './theme.ts'
import { resolveScheme, themeVars } from './theme-palette.ts'
import {
  PENDING_INVENTORY_CAP,
  PENDING_LIMIT,
  clearPendingMark,
  readPendingMarks,
  refreshPendingStore,
  setPendingMark,
  subscribePendingStore,
  updatePendingMeta,
  type PendingMark,
} from './pending.ts'

/** `/dingo.feedback` 返回的插播项视图（host 形状的子集，声音层继续用）。 */
export interface AnnouncementView {
  id: string
  category: 'need-confirm' | 'task-done' | 'task-error' | 'normal'
  priority: number
  tone: 'ding' | 'ding-ding' | 'dong' | 'none'
  text: string
  state: 'pending' | 'deferred' | 'speaking' | 'spoken'
  sessionId?: string
  own?: boolean
  workspaceTitle?: string
  sessionTitle?: string
  source: string
  createdAt: number
  replayable: boolean
}

/** × 关闭一张合成卡后，同一种 summary 状态下不再立刻重新合成的时间窗（5 分钟）。 */
const SYNTHETIC_DISMISS_SUPPRESS_MS = 5 * 60_000

/**
 * 草稿 GC 的确认轮数：连续 N 次"清单刷新后仍未命中"才删键。
 *
 * 宿主清单同步周期 5s，2 轮 ≈ 10s——新会话从打开到进清单最多一个周期，
 * 两轮足够避免误删；再保守一点也要留 2。
 */
const STALE_DRAFT_STRIKES = 2

/** 面板空闲自动关闭（ms）：鼠标停着不动、也没在面板里操作时的兜底。 */
const PANEL_IDLE_CLOSE_MS = 5_000

/** 鼠标离开（胶囊与面板都出去了）后延迟关闭（ms）：给"移回面板"留一点时间。 */
const PANEL_LEAVE_CLOSE_MS = 2_000

/** 手机浮动胶囊位置存储键（localStorage；同 origin 内跨刷新保留）。 */
const PILL_POS_KEY = 'dsh-dingo.pill-pos'

/** 拖拽判定阈值（px）：位移小于它算"点击"，不算拖拽。 */
const DRAG_THRESHOLD_PX = 6

/**
 * 手机浮层默认位置：与对话头部的 view tab 行（「对话 / 轨迹」那一排）同高、右侧留 10px。
 *
 * 数值来自 DSH 的会话头部几何：`.header` 高 76px = 10px 上内边距 + 标题行 + 10px 间距
 * + 25px 的 view 行，所以那行从 y≈51 开始；药丸 24px 高，居中即 52。
 * 想上下挪就改这里。
 */
const PILL_DEFAULT_TOP = 52
const PILL_DEFAULT_RIGHT = 10

/** 胶囊在视口里的位置（左上角坐标，px）。 */
export interface PillPosition {
  readonly x: number
  readonly y: number
}

/**
 * 把胶囊位置夹进视口（四边各留 margin）。
 * @param pos - 目标位置。
 * @param viewport - 视口尺寸。
 * @param size - 胶囊自身尺寸。
 * @param margin - 边缘留白（px）。
 * @returns 合法位置。
 */
export function clampPillPosition(
  pos: { x: number; y: number },
  viewport: { width: number; height: number },
  size: { width: number; height: number },
  margin = 4,
): PillPosition {
  const maxX = Math.max(margin, viewport.width - size.width - margin)
  const maxY = Math.max(margin, viewport.height - size.height - margin)
  return {
    x: Math.min(Math.max(pos.x, margin), maxX),
    y: Math.min(Math.max(pos.y, margin), maxY),
  }
}

/** 浮层面板几何（相对药丸左上角的偏移 + 尺寸 + 朝向）。 */
export interface PanelGeometry {
  /** 面板左边相对药丸左边的偏移（px，负数=向左伸）。 */
  readonly left: number
  /** 面板宽度（px）。 */
  readonly width: number
  /** 面板最大高度（px，按该侧可用空间夹紧）。 */
  readonly maxHeight: number
  /** true = 向上弹（药丸下方空间不够时）。 */
  readonly openUpward: boolean
}

/**
 * 按药丸落点算出面板该摆哪：水平夹进视口、垂直按剩余空间选方向并限高。
 *
 * 之前只按"左/右半屏"二分，面板宽 86vw 时拖到中间必有一侧出界；这里改成
 * 以像素为准：面板左边缘被夹在 [margin, 视口宽 - 面板宽 - margin] 内，
 * 再换算成"相对药丸左边"的偏移。纵向同理，先看下方够不够，不够就向上弹，
 * 并把 maxHeight 限制在该侧实际可用高度内，保证整块面板永远在屏幕里。
 * @param input - 药丸位置/尺寸、视口、期望最大高度。
 * @returns 面板几何。
 */
export function computePanelGeometry(input: {
  pillLeft: number
  pillTop: number
  pillHeight: number
  viewport: { width: number; height: number }
  /** 期望的最大高度（默认 60% 屏高、上限 420）。 */
  preferredMaxHeight?: number
  /** 距屏幕边缘的留白（默认 8）。 */
  margin?: number
}): PanelGeometry {
  const margin = input.margin ?? 8
  const viewportWidth = Math.max(input.viewport.width, 1)
  const viewportHeight = Math.max(input.viewport.height, 1)
  // 宽度取 86% 屏宽但不超过 320，并在小屏上不低于 240（再窄也没法读）。
  const width = Math.min(Math.max(viewportWidth * 0.86, Math.min(240, viewportWidth - margin * 2)), 320)
  const desiredLeft = Math.min(
    Math.max(input.pillLeft, margin),
    Math.max(margin, viewportWidth - width - margin),
  )
  const preferred = input.preferredMaxHeight ?? Math.min(viewportHeight * 0.6, 420)
  const spaceBelow = viewportHeight - (input.pillTop + input.pillHeight) - margin
  const spaceAbove = input.pillTop - margin
  const openUpward = spaceBelow < Math.min(preferred, 200) && spaceAbove > spaceBelow
  const available = openUpward ? spaceAbove : spaceBelow
  return {
    left: desiredLeft - input.pillLeft,
    width,
    maxHeight: Math.max(120, Math.min(preferred, available)),
    openUpward,
  }
}

/** 读上次拖到的位置（无记录/坏数据 → undefined = 默认右上角）。 */
export function readStoredPillPosition(): PillPosition | undefined {
  if (typeof localStorage === 'undefined') return undefined
  try {
    const raw = localStorage.getItem(PILL_POS_KEY)
    if (raw === null) return undefined
    const parsed: unknown = JSON.parse(raw)
    if (parsed === null || typeof parsed !== 'object') return undefined
    const record = parsed as Record<string, unknown>
    return typeof record.x === 'number' && typeof record.y === 'number' && Number.isFinite(record.x) && Number.isFinite(record.y)
      ? { x: record.x, y: record.y }
      : undefined
  } catch {
    return undefined
  }
}

/** 存下胶囊位置（存储不可用时静默忽略）。 */
function storePillPosition(pos: PillPosition): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(PILL_POS_KEY, JSON.stringify(pos))
  } catch {
    // 配额/隐私模式：位置不持久化而已，不影响功能
  }
}

/** 2.0 会话卡片状态。 */
export type SessionCardStatus = 'running' | 'answered' | 'question' | 'error' | 'normal'

/** 2.0 会话卡片视图（client 渲染数据源）。 */
export interface SessionCardView {
  sessionId: string
  status: SessionCardStatus
  workspaceTitle?: string
  sessionTitle?: string
  createdAt: number
  updatedAt: number
  conclusionAt?: number
  /** 执行中是否已经产生中间输出（有内容但未最终完成）。 */
  hasIntermediate?: boolean
  /** 该会话是否有 TaskSwarm 蜂群批次仍在运行。 */
  hasSwarm?: boolean
  /** 该会话 TaskSwarm 蜂群中各 Wave 未完成的 lane 数量（如 [3, 2]）。 */
  swarmWaveCounts?: number[]
}

/** `/dingo.feedback {action:'announcements'}` 响应快照。 */
export interface FeedbackSnapshotView {
  enabled: boolean
  dnd: boolean
  confirmNeverSilent: boolean
  quietNow: boolean
  activeSessionId?: string
  toneStyle?: ToneStyle
  queue: AnnouncementView[]
  history: AnnouncementView[]
  cards: SessionCardView[]
  /**
   * 已归档会话 id（宿主 2.6.1+ 回传；旧宿主缺省 = 空）。
   *
   * 归档会话在宿主侧已经不生成卡片了，但它的 `dsh.conversation.*` 草稿键还在——
   * 客户端要拿这份集合做两件事：合成卡跳过归档会话，以及草稿 GC 时保留它。
   */
  archivedSessionIds?: string[]
  lastSpoken?: AnnouncementView
}

/** 轮询间隔（ms）：状态变化到卡片上屏的感知延迟。 */
const POLL_INTERVAL_MS = 1000

/** 取文本前 max 个字（超长加省略号）。 */
function truncate(text: string, max: number): string {
  const t = (text ?? '').trim()
  if (t === '') return ''
  return t.length <= max ? t : `${t.slice(0, max)}…`
}

/** 从路径取最后一段作为工作区名兜底。 */
function basename(path?: string): string | undefined {
  if (!path) return undefined
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1] : undefined
}

/**
 * DSH 的会话草稿存储前缀。
 *
 * 客户端把每个会话的输入框内容持久化在 `localStorage['dsh.conversation.<sessionId>']`
 * 的 `draft` 字段里（键名来自 `@deepseek-ai/dsh-client-ui-conversation` 的 `stores.ts`），
 * 所以这里**不需要 retain 任何会话**就能读到"所有会话的草稿"，也能跨标签页、跨刷新。
 */
const DRAFT_STORE_PREFIX = 'dsh.conversation.'

/**
 * 从持久化值里挖出草稿正文（兼容三种形状）。
 *
 * - 旧版：字符串本身就是正文；
 * - 现版：`{ draft: { text, references, ... } }`；
 * - 兜底：任意层级的 `{ draft }` / `{ text }` 递归。
 * @param value - `JSON.parse` 后的存储值。
 * @returns 草稿正文（无内容 → 空串）。
 */
export function draftTextFrom(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || typeof value !== 'object') return ''
  const record = value as Record<string, unknown>
  if ('draft' in record) return draftTextFrom(record.draft)
  if (typeof record.text === 'string') return record.text
  return ''
}

/**
 * 待处理补卡的显示标题：实时标题优先，标记快照只兜底。
 *
 * 待处理标记里的 `title` 是"标记那一刻"的快照；会话之后在宿主侧被重命名时，
 * 清单必须跟着宿主走，否则会出现"改名了但 dingo 清单还是老名字"。会话已
 * 从清单消失（灰卡）时没有实时标题，才回退到快照。
 * @param liveTitle - 当前宿主/客户端 store 的实时标题。
 * @param snapshotTitle - 标记时存下的标题快照。
 * @returns 展示用标题。
 */
export function pendingCardTitle(
  liveTitle: string | undefined,
  snapshotTitle: string | undefined,
): string | undefined {
  return liveTitle ?? snapshotTitle
}

/**
 * 读所有会话的草稿（sessionId → 正文）。
 *
 * 只回非空草稿；读不到/坏 JSON 一律跳过——草稿是辅助信息，不能因为它把轮询搞挂。
 * @returns 有内容的草稿表。
 */
export function readAllDrafts(): Record<string, string> {
  const out: Record<string, string> = {}
  if (typeof localStorage === 'undefined') return out
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)
      if (key === null || !key.startsWith(DRAFT_STORE_PREFIX)) continue
      const raw = localStorage.getItem(key)
      if (raw === null) continue
      let text = ''
      try {
        text = draftTextFrom(JSON.parse(raw) as unknown)
      } catch {
        continue
      }
      if (text.trim() !== '') out[key.slice(DRAFT_STORE_PREFIX.length)] = text
    }
  } catch {
    return out
  }
  return out
}

/**
 * 找出「该清理」的草稿会话 id：既不在活跃清单、也不在归档集里。
 *
 * DSH 归档/删除会话时从不清理 localStorage 里的 `dsh.conversation.*`，而这些键
 * 恰好是 Dingo 补卡的主要判据——不清就会给已经不存在的会话永远补一张草稿卡。
 * 归档集里的要保留（归档 ≠ 失效，取消归档时草稿还得在）；当前的会话要保留
 * （防止清单还没加载完/RPC 瞬时失败时误删用户正在写的字）。
 *
 * @param draftSessionIds - localStorage 里出现过的会话 id。
 * @param liveIds - 当前活跃会话 id（客户端 store ∪ 宿主清单）。
 * @param archivedIds - 已归档会话 id。
 * @param keepSessionId - 当前打开的会话（永不清）。
 * @returns 需要删除草稿键的会话 id。
 */
export function staleDraftSessionIds(
  draftSessionIds: readonly string[],
  liveIds: ReadonlySet<string>,
  archivedIds: ReadonlySet<string>,
  keepSessionId?: string,
): readonly string[] {
  return draftSessionIds.filter((sessionId) => {
    if (sessionId === '' || sessionId === keepSessionId) return false
    return !liveIds.has(sessionId) && !archivedIds.has(sessionId)
  })
}

/**
 * 面板锁定态（模块级：宽屏与窄屏两个实例、组件重挂载后都保持）。
 *
 * 锁定 = 不自动收起（移开鼠标、点面板外、5s 空闲都不收）；点胶囊或再点一次
 * "锁定"按钮才收。读它一律用这个模块变量，不用 React state——state 更新是异步的，
 * 收起判断里读到旧值会造成"锁了还在自动关"。
 */
let panelLocked = false

/** 2.0 状态图标：执行中=spinner；有答案=绿方块；有疑问=橙问号；有异常=红感叹号；正常=灰圆点。 */
function SessionStatusIcon({ status }: { status: SessionCardStatus }): JSX.Element {
  switch (status) {
    case 'running':
      return <span style={styles.iconRunning} aria-label="正在执行" />
    case 'answered':
      return <span style={styles.iconDone} aria-label="有答案" />
    case 'question':
      return <span style={styles.iconConfirm}>?</span>
    case 'error':
      return <span style={styles.iconError}>!</span>
    default:
      return <span style={styles.iconNormal} aria-label="正常" />
  }
}

/** 播放一段内置提示音（data URL；失败静默；按档位选音）。 */
function playTone(tone: AnnouncementView['tone'], style: ToneStyle | undefined): void {
  if (tone === 'none') return
  const url = resolveToneUrl(style, tone)
  if (!url) return
  const audio = new Audio(url)
  void audio.play().catch(() => {})
}

/** 注入一次卡片 hover / spinner / pulse / 呼吸样式（内联 style 不支持 :hover / keyframes）。 */
let stylesInjected = false
function ensureStyles(): void {
  if (stylesInjected || typeof document === 'undefined') return
  stylesInjected = true
  const style = document.createElement('style')
  style.textContent = [
    '.lv-fb__full { transition: background 0.15s ease, border-color 0.15s ease; }',
    // 悬停提亮按档位取值：深色提亮（1.15），浅色轻微压暗（0.97）——浅底上再提亮只会更白。
    '.lv-fb__full:hover { filter: brightness(var(--lv-fb-hover-brightness, 1.15)); }',
    // 图钉按钮：悬停提亮，键盘 Tab 到时有明确焦点环（内联样式做不了 :hover）。
    '.lv-fb-pin:hover { filter: brightness(var(--lv-fb-hover-brightness, 1.3)); }',
    '.lv-fb-fs:hover { filter: brightness(var(--lv-fb-hover-brightness, 1.3)); }',
    '.lv-fb-fs:focus-visible { outline: 2px solid var(--lv-fb-brand, #60a5fa); outline-offset: 1px; }',
    '.lv-fb-pin:focus-visible { outline: 2px solid var(--lv-fb-warn, #f59e0b); outline-offset: 1px; }',
    // 卡片右侧动作区：默认只在悬停/键盘聚焦时出现；已标记的书签/完成常驻。
    '.lv-fb-actions { display: inline-flex; align-items: center; gap: 2px; flex: none; }',
    '.lv-fb-act { opacity: 0; transition: opacity 0.12s ease; }',
    '.lv-fb__full:hover .lv-fb-act, .lv-fb-act:focus-visible, .lv-fb-act--on { opacity: 1; }',
    // 触摸设备没有 hover：动作区常显，否则手机上根本没法标记/完成。
    '@media (hover: none) { .lv-fb-act { opacity: 1; } }',
    '.lv-fb-bookmark { color: var(--lv-fb-text-dim); }',
    '.lv-fb-bookmark[aria-pressed="true"] { color: var(--lv-fb-bookmark); }',
    '.lv-fb-menu-item:hover { filter: brightness(var(--lv-fb-hover-brightness, 1.15)); }',
    '@keyframes lv-fb-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }',
    '@keyframes lv-fb-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.25; } }',
    '@keyframes lv-fb-border-pulse { 0%, 100% { box-shadow: 0 0 4px var(--lv-fb-pulse-color, transparent); } 50% { box-shadow: 0 0 14px var(--lv-fb-pulse-color, transparent); } }',
    // 胶囊本体呼吸：scale + opacity，把注意力拉回侧边栏底部（普通档）。
    '@keyframes lv-fb-breathe { 0%, 100% { transform: scale(1); opacity: 1; } 50% { transform: scale(1.06); opacity: 0.85; } }',
    // 异常档：更快、幅度更大，最需要被看见。
    '@keyframes lv-fb-breathe-fast { 0%, 100% { transform: scale(1); opacity: 1; } 50% { transform: scale(1.1); opacity: 0.72; } }',
    // 尊重系统减弱动态：停掉胶囊、圆点、spinner 的一切动画与过渡。
    '@media (prefers-reduced-motion: reduce) { .lv-fb-rail, .lv-fb-rail * { animation: none !important; transition: none !important; } }',
  ].join('\n')
  document.head.appendChild(style)
}

/** 向上找最近的 flex-row 容器（footer 操作行；绕过可能存在的条目包装层）。 */
function findRowAncestor(el: HTMLElement | null): HTMLElement | null {
  let node: HTMLElement | null = el?.parentElement ?? null
  while (node) {
    const style = getComputedStyle(node)
    if (style.display.includes('flex') && (style.flexDirection === 'row' || style.flexDirection === 'row-reverse')) {
      return node
    }
    node = node.parentElement
  }
  return null
}

/**
 * SessionCardRailCompact 注入面：/dingo RPC 调用器 + 会话跳转 + 会话快照（框架注入）。
 * 挂在 `sidebar.footer.action`（list, root scope）：owner 只传 wide 折叠态；
 * 标准 props 提供 useSessions / useWorkspaces（root 槽通用），无 useInput ——
 * 当前会话草稿改由 getDraftBySession 直读输入快照。
 */
export interface SessionCardRailCompactProps {
  rpc: RpcCall
  /** 打开指定会话（卡片点击跳转；由 apply 注入，内部走 sessions.open）。 */
  openSession?: (sessionId: string) => void
  /**
   * 框架标准钩子：读取全局会话列表快照（标准 selector 形状）。
   * - `current`：当前打开的对话；
   * - `byId`：各会话 displayTitle（与侧边栏同一数据源，卡片标题兜底）。
   */
  useSessions?: <T>(selector: (s: SessionListState) => T) => T | undefined
  /** 读取任意会话的未发送草稿（由 client 入口注入）。 */
  getDraftBySession?: (sessionId: string) => string
  /** 侧边栏折叠态（false = 56px rail；此时压成紧凑小图标）。 */
  wide?: boolean
  /**
   * 挂载位置：
   * - 'footer'（默认）侧栏底部，宽屏用；
   * - 'overlay' `shell.overlay` 浮层，窄屏（手机）用 —— 侧栏是抽屉，
   *   footer 槽位在窄屏根本不会挂载，只能走全局浮层。
   */
  variant?: 'footer' | 'overlay'
}

/** 统计互斥桶（与卡片配色、折叠条计数共用）。 */
export type SummaryBucket =
  | 'error'
  | 'question'
  | 'draft'
  | 'answered'
  | 'pending'
  | 'waiting'
  | 'intermediate'
  | 'running'
  | 'normal'

/**
 * 排序：异常 > 疑问 > 待阅读 > 草稿 > 待处理 > 等待后台/子任务 > 中间输出 > 执行中 > 正常。
 *
 * 当前对话不参与"草稿/等待"这两档（提醒维度，你正看着它）；但"待处理"是你
 * 自己标的，当前对话也照常参与——否则你正在看的那个被标会话会从待处理区块消失。
 * @param card - 卡片。
 * @param isDraftFor - 该会话是否有未发送草稿。
 * @param isWaiting - 该会话是否还有后台/子任务在跑。
 * @param currentSessionId - 当前打开的会话（不参与提醒类排序）。
 * @param isPending - 该会话是否被标为待处理。
 * @returns 排序权重（越小越靠前）。
 */
export function cardRank(
  card: SessionCardView,
  isDraftFor?: (sessionId: string) => boolean,
  isWaiting?: (sessionId: string) => boolean,
  currentSessionId?: string,
  isPending?: (sessionId: string) => boolean,
): number {
  const isCurrent = card.sessionId === currentSessionId
  const isDraft = !isCurrent && (isDraftFor?.(card.sessionId) ?? false)
  const waiting = !isCurrent && (isWaiting?.(card.sessionId) ?? false)
  const pending = isPending?.(card.sessionId) ?? false
  switch (card.status) {
    case 'error':
      return 0
    case 'question':
      return 1
    case 'answered':
      return 2
    case 'running':
      return isDraft ? 3 : pending ? 4 : card.hasIntermediate ? 6 : 7
    case 'normal':
      return isDraft ? 3 : pending ? 4 : waiting ? 5 : 8
    default:
      return 9
  }
}

/**
 * 统计互斥归桶：每个会话只进一个桶。
 *
 * 规则分两类：
 * - **提醒类**（异常/疑问/草稿/待阅读/等待后台）：当前对话不参与——你正看着它，
 *   红/橙/紫/绿这些"去看一眼"的信号没有意义，统一落中性 `normal`。
 * - **活动类**（执行中/中间输出）：当前对话**照实计入**。"它在跑"是客观状态而不是
 *   提醒，把它算成已读的话，侧栏底部就永远看不到当前会话在转（本次修正的正是这个）。
 * @param card - 卡片。
 * @param currentSessionId - 当前打开的会话。
 * @param isDraftFor - 该会话是否有未发送草稿。
 * @param isWaiting - 该会话是否还有后台/子任务在跑。
 * @returns 所属统计桶。
 */
export function summaryBucket(
  card: SessionCardView,
  currentSessionId?: string,
  isDraftFor?: (sessionId: string) => boolean,
  isWaiting?: (sessionId: string) => boolean,
  isPending?: (sessionId: string) => boolean,
): SummaryBucket | undefined {
  const isCurrent = card.sessionId === currentSessionId
  const pending = isPending?.(card.sessionId) ?? false
  // 当前对话：待处理是你自己标的，照常计数（否则被标的当前会话会从区块里消失）；
  // 其余提醒类信号你已经看见了，统一落中性 normal。
  if (isCurrent) {
    if (pending) return 'pending'
    if (card.status !== 'running') return 'normal'
  }
  if (card.status === 'error') return 'error'
  if (card.status === 'question') return 'question'
  if (card.status === 'answered') return 'answered'
  // 草稿挂在"待阅读"之下、"待处理/已读/运行中"之上：它是提醒，但弱于"有结论要你看"。
  if (!isCurrent && (isDraftFor?.(card.sessionId) ?? false)) return 'draft'
  // 待处理高于等待/执行：标记过的卡不再被机器活动顶到更下面。
  if (pending) return 'pending'
  if (!isCurrent && (isWaiting?.(card.sessionId) ?? false) && card.status === 'normal') return 'waiting'
  if (card.status === 'running') return card.hasIntermediate ? 'intermediate' : 'running'
  if (card.status === 'normal') return 'normal'
  return undefined
}

/**
 * 读 DSH 持久化的"当前会话"选择。
 *
 * 键名与形状是小版本相关的实现细节（`dsh.sessions.current`，值是
 * `{ sessionId }` 或包了一层 `{ value: { sessionId } }`），所以这里按
 * "扫一遍以 sessions.current 结尾的键、再递归找 sessionId"来容错。
 * @returns 当前会话 id；读不到 → undefined。
 */
function readStoredCurrentSession(): string | undefined {
  try {
    if (typeof localStorage === 'undefined') return undefined
    const pick = (raw: string | null): string | undefined => {
      if (!raw) return undefined
      const parsed = JSON.parse(raw) as unknown
      const seen = new Set<unknown>()
      const dig = (node: unknown, depth: number): string | undefined => {
        if (depth > 4 || node === null || typeof node !== 'object' || seen.has(node)) return undefined
        seen.add(node)
        const record = node as Record<string, unknown>
        if (typeof record.sessionId === 'string' && record.sessionId !== '') return record.sessionId
        for (const value of Object.values(record)) {
          const hit = dig(value, depth + 1)
          if (hit !== undefined) return hit
        }
        return undefined
      }
      return dig(parsed, 0)
    }
    const direct = pick(localStorage.getItem('dsh.sessions.current'))
    if (direct !== undefined) return direct
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i)
      if (key !== null && key.endsWith('sessions.current')) {
        const hit = pick(localStorage.getItem(key))
        if (hit !== undefined) return hit
      }
    }
    return undefined
  } catch {
    return undefined
  }
}

/** 存储读取结果的模块级缓存（渲染期每帧扫 localStorage 太贵，1s 内复用）。 */
let storedCurrentCache: { at: number; value: string | undefined } | undefined
const STORED_CURRENT_TTL_MS = 1000

/** 带缓存的 {@link readStoredCurrentSession}（仅作为 useSessions 缺席时的兜底）。 */
function readStoredCurrentSessionCached(): string | undefined {
  const now = Date.now()
  if (storedCurrentCache !== undefined && now - storedCurrentCache.at < STORED_CURRENT_TTL_MS) {
    return storedCurrentCache.value
  }
  const value = readStoredCurrentSession()
  storedCurrentCache = { at: now, value }
  return value
}

/**
 * 紧凑统计 Rail：内嵌只显示一个统计胶囊，悬停/点击弹出详细卡片面板。
 */
export function SessionCardRailCompact({ rpc, openSession: openTarget, useSessions, getDraftBySession, wide, variant = 'footer' }: SessionCardRailCompactProps): JSX.Element | null {
  /** 宿主明暗（0.2+ 读 theme 服务；旧宿主降级看 body 属性）+ 插件级外观偏好。 */
  const hostScheme = useColorScheme()
  const appearance = useAppearance()
  const scheme = resolveScheme(appearance, hostScheme)
  /** 配置强制 light/dark 时完全脱离宿主 token（见 theme-palette 注释）。 */
  const forced = appearance !== 'auto'
  /** 挂在根节点上的 `--lv-fb-*`：胶囊、面板、卡片全部从这里取色。 */
  const vars = themeVars(scheme, forced) as unknown as React.CSSProperties
  const [snapshot, setSnapshot] = useState<FeedbackSnapshotView | undefined>(undefined)
  /**
   * 当前打开的对话（上报 host 用于"当前对话当/当当"判定 + 卡片上的「当前」标签）。
   *
   * 槽位里挂的实例能拿到框架注入的 `useSessions`；但手机上的浮层实例是我们自己
   * 用 ReactDOM 挂的，拿不到这个 hook —— 那就读 DSH 自己持久化的选中项
   * （`localStorage` 的 `dsh.sessions.current`，就是侧栏那个"当前会话"），
   * 再兜底用 host 快照里回传的 activeSessionId。三层任一命中即可。
   */
  const storedCurrent = readStoredCurrentSessionCached()
  const currentSessionId = useSessions?.((s) => s.current) ?? storedCurrent ?? snapshot?.activeSessionId
  /** 各会话 displayTitle（与侧边栏同一数据源；host 标题缺失时卡片兜底显示）。 */
  const sessionTitles = useSessions?.((s) => s.byId)
  const allSessionIds = useSessions?.((s) => s.ids) ?? []
  /** 各会话后台任务（用于识别“等待后台/子任务”状态）。 */
  const jobsBySession = useSessions?.((s) => s.jobsBySession) ?? {}
  /** 当前会话输入框草稿（root 槽无 useInput，直读输入快照）；其它会话靠 localStorage。 */
  const currentDraft = getDraftBySession?.(String(currentSessionId ?? '')) ?? ''
  /**
   * 所有会话的草稿（sessionId → 正文），每轮 poll 从 localStorage 全量刷新。
   *
   * 不再依赖"本标签页打开过"：DSH 自己就把每个会话的输入提到 localStorage，
   * 所以你在任何会话里留几个字，这里都能立刻看到——这也正是"故意留草稿当 TODO"用法的基础。
   */
  const [drafts, setDrafts] = useState<Record<string, string>>(() => readAllDrafts())
  /**
   * 宿主会话清单（`/dingo.sessions`）。
   *
   * 侧栏槽位有 `useSessions`，但窄屏浮层胶囊是插件自己挂的 ReactDOM 实例，拿不到——
   * 没有这份清单，手机上"只有草稿、没有活跃事件"的会话就补不出来，标题也只剩「未命名」。
   */
  const [hostSessions, setHostSessions] = useState<readonly DingoSessionSummary[]>([])
  /**
   * 已归档会话 id（宿主 `/dingo.feedback` 快照回传）。
   *
   * 归档不删会话、不清草稿，所以客户端必须知道这份集合：合成卡要跳过归档会话，
   * 草稿 GC 要保留它们的草稿（等取消归档时还能接着写）。
   */
  const [archivedIds, setArchivedIds] = useState<readonly string[]>([])
  const archivedSet = useMemo(() => new Set(archivedIds), [archivedIds])
  /** 宿主会话清单的版本号：每成功拉到一份新清单 +1（草稿 GC 按「盘点次数」计 strike）。 */
  const [inventoryVersion, setInventoryVersion] = useState(0)
  /**
   * 待处理标记（localStorage `dsh-dingo.pending.v1`）。
   *
   * 面板区块、折叠条计数、头部书签按钮共用同一份数据；同页多个实例与其它
   * 标签页通过 BroadcastChannel / storage 事件同步（见 pending.ts）。
   */
  const [pendingMarks, setPendingMarks] = useState<Record<string, PendingMark>>(() => readPendingMarks())
  useEffect(() => subscribePendingStore(() => setPendingMarks(readPendingMarks())), [])
  /** 面板内的短提示（目前只有"待处理到上限"这一条）。 */
  const [notice, setNotice] = useState<string | null>(null)
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => {
    if (noticeTimer.current !== undefined) clearTimeout(noticeTimer.current)
  }, [])

  /** 判断某会话是否有后台任务/子任务仍在跑（主对话可能已完成）。 */
  const hasBackgroundWork = (sessionId: string): boolean => {
    const jobs = (jobsBySession as Record<string, readonly { status: string }[]>)[sessionId] ?? []
    if (jobs.some((job) => job.status === 'running' || job.status === 'stopping')) return true
    const summaries = (sessionTitles ?? {}) as Record<string, { parentId?: string; running?: boolean }>
    return Object.values(summaries).some((summary) => summary.parentId === sessionId && summary.running === true)
  }

  /** 某会话未完成后台任务数量（running/stopping）。 */
  const backgroundJobCount = (sessionId: string): number => {
    const jobs = (jobsBySession as Record<string, readonly { status: string }[]>)[sessionId] ?? []
    return jobs.filter((job) => job.status === 'running' || job.status === 'stopping').length
  }

  /**
   * 读取某会话的草稿：当前会话优先用活的输入快照（比落盘更即时），
   * 其它会话用 localStorage 里的持久化值。
   */
  const draftOf = (sessionId: string): string =>
    (sessionId === currentSessionId ? currentDraft : '') || drafts[sessionId] || ''
  const hasDraftFor = (sessionId: string): boolean => draftOf(sessionId).trim().length > 0
  /** 该会话是否被标为待处理（排序/归桶/卡片书签共用）。 */
  const hasPendingFor = (sessionId: string): boolean => pendingMarks[sessionId] !== undefined

  /** poll 轮次计数（决定多久拉一次会话清单）。 */
  const pollTick = useRef(0)
  // 已播放过提示音的 speaking 项（每 id 一次）
  const tonePlayed = useRef(new Set<string>())
  // 见过 speaking 的项（speaking → 消失 的过渡只报一次 spoken）
  const seenSpeaking = useRef(new Set<string>())
  const reportedSpoken = useRef(new Set<string>())
  // × 关闭后的合成卡抑制：sessionId → 关闭时间戳。synth 卡会按
  // summary.running 每轮重新合成，若不加抑制，「× 关闭」看起来永远不好使。
  const syntheticDismissedAt = useRef(new Map<string, number>())
  // 只靠「待处理」标记撑起来的卡（没有 running/草稿/未读等活跃原因）：
  // 对这类卡点 × 等于连标记一起移出，否则下一秒它又被标记补回来。
  const pendingOnlyIds = useRef(new Set<string>())
  // Rail 容器与悬浮面板状态
  const railRef = useRef<HTMLDivElement | null>(null)
  /** 面板节点（折叠态会被 portal 到 body，点外面关闭时要连它一起判）。 */
  const panelRef = useRef<HTMLDivElement | null>(null)
  const [panelOpen, setPanelOpen] = useState(false)
  // 窄屏（手机）：DSH 的侧栏是抽屉，药丸挂在 sidebar.footer 里基本看不到 →
  // 切成右上角固定浮层，点开是同一份跨项目卡片列表。
  const [narrowViewport, setNarrowViewport] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 900px)').matches
      : false,
  )
  const floating = variant === 'overlay' || narrowViewport
  /** 药丸位置（undefined = 默认右上角）。手机上拖过之后用绝对坐标。 */
  const [pillPos, setPillPos] = useState<PillPosition | undefined>(() => readStoredPillPosition())
  /** 拖拽过程状态（pointerId / 起点 / 起点位置 / 是否已越过阈值 / 最新位置）。 */
  const dragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    baseX: number
    baseY: number
    moved: boolean
    latest?: PillPosition
  } | undefined>(undefined)
  /** 刚拖完的那一次 click 要吞掉（否则拖一下就把面板开了/关了）。 */
  const draggedRef = useRef(false)

  /** 药丸尺寸与视口（拖拽/夹取用）。 */
  const pillViewport = (): { viewport: { width: number; height: number }; size: { width: number; height: number } } => {
    const rect = railRef.current?.getBoundingClientRect()
    return {
      viewport: {
        width: typeof window === 'undefined' ? 0 : window.innerWidth,
        height: typeof window === 'undefined' ? 0 : window.innerHeight,
      },
      size: { width: rect?.width ?? 0, height: rect?.height ?? 0 },
    }
  }

  /** 开始拖拽：记住指针与起始坐标，并捕获指针（之后 move/up 都回到这个元素）。 */
  const handlePillPointerDown = (event: React.PointerEvent<HTMLButtonElement>): void => {
    if (!floating) return
    const rect = railRef.current?.getBoundingClientRect()
    if (rect === undefined) return
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      baseX: rect.left,
      baseY: rect.top,
      moved: false,
    }
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // 某些浏览器对非活跃指针会抛：不影响后续 move（没有捕获时靠指针仍在元素上）
    }
  }

  /** 拖动中：越过阈值才算拖拽，随后按位移更新位置（夹在视口内）。 */
  const handlePillPointerMove = (event: React.PointerEvent<HTMLButtonElement>): void => {
    const drag = dragRef.current
    if (drag === undefined || drag.pointerId !== event.pointerId) return
    const dx = event.clientX - drag.startX
    const dy = event.clientY - drag.startY
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) < DRAG_THRESHOLD_PX) return
    if (!drag.moved) {
      drag.moved = true
      // 拖动时不希望面板跟着一起飞：先收掉。
      closePanel()
    }
    const { viewport, size } = pillViewport()
    const next = clampPillPosition({ x: drag.baseX + dx, y: drag.baseY + dy }, viewport, size)
    drag.latest = next
    setPillPos(next)
  }

  /** 结束拖拽：落盘位置；若是拖拽则吞掉随后的 click。 */
  const handlePillPointerUp = (event: React.PointerEvent<HTMLButtonElement>): void => {
    const drag = dragRef.current
    if (drag === undefined) return
    dragRef.current = undefined
    try {
      event.currentTarget.releasePointerCapture(event.pointerId)
    } catch {
      // 已释放
    }
    if (!drag.moved) return
    draggedRef.current = true
    if (drag.latest !== undefined) storePillPosition(drag.latest)
  }

  /** 浏览器是否支持元素全屏（iPhone Safari 对非 video 元素不支持 → 隐藏按钮）。 */
  const fullscreenSupported = typeof document !== 'undefined'
    && ((document as Document & { webkitFullscreenEnabled?: boolean }).fullscreenEnabled === true
      || (document as Document & { webkitFullscreenEnabled?: boolean }).webkitFullscreenEnabled === true)
  /** 视口尺寸（旋转/软键盘会变；浮层面板几何要用它，顺带触发重算）。 */
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>(() => ({
    width: typeof window === 'undefined' ? 0 : window.innerWidth,
    height: typeof window === 'undefined' ? 0 : window.innerHeight,
  }))
  /** 当前是否全屏（用 fullscreenchange 同步，别自己猜）。 */
  const [isFullscreen, setIsFullscreen] = useState(false)
  useEffect(() => {
    if (typeof document === 'undefined') return () => {}
    const doc = document as Document & { webkitFullscreenElement?: Element | null }
    const sync = (): void => setIsFullscreen((doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null) !== null)
    sync()
    doc.addEventListener('fullscreenchange', sync)
    doc.addEventListener('webkitfullscreenchange', sync)
    return () => {
      doc.removeEventListener('fullscreenchange', sync)
      doc.removeEventListener('webkitfullscreenchange', sync)
    }
  }, [])

  /** 切换全屏（必须在用户手势里调用；被拒时静默，状态由 fullscreenchange 决定）。 */
  const toggleFullscreen = async (): Promise<void> => {
    if (typeof document === 'undefined') return
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null
      webkitExitFullscreen?: () => Promise<void> | void
    }
    const root = document.documentElement as Element & {
      webkitRequestFullscreen?: () => Promise<void> | void
    }
    try {
      if ((doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null) !== null) {
        await (doc.exitFullscreen?.() ?? doc.webkitExitFullscreen?.())
      } else {
        await (root.requestFullscreen?.() ?? root.webkitRequestFullscreen?.())
      }
    } catch {
      // 浏览器策略拒绝（iOS 非 video 元素、iframe 未授权等）：保持原状
    }
  }

  // 视口变化（旋转/软键盘）时把药丸夹回可见区域。
  useEffect(() => {
    if (!floating || typeof window === 'undefined') return () => {}
    const onResize = (): void => {
      setViewportSize({ width: window.innerWidth, height: window.innerHeight })
      setPillPos((prev) => {
        if (prev === undefined) return prev
        const { viewport, size } = pillViewport()
        return clampPillPosition(prev, viewport, size)
      })
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [floating])

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {}
    const query = window.matchMedia('(max-width: 900px)')
    const sync = (): void => setNarrowViewport(query.matches)
    sync()
    query.addEventListener('change', sync)
    return () => query.removeEventListener('change', sync)
  }, [])
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  /** 鼠标离开后的延迟关闭定时器（给"移到面板上"留一点时间）。 */
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  /** 锁定态（只用于渲染；判断逻辑一律读模块级 panelLocked）。 */
  const [locked, setLocked] = useState<boolean>(panelLocked)

  /**
   * 鼠标一进入胶囊就展开，没有延迟。
   *
   * 以前是"停留 700ms 才弹"，会让人觉得悬停没反应；现在弹出即时，收起交给三条
   * 明确节奏：移开约 2s、空闲 5s、点面板外立刻收；锁定时都不收。误触弹出也不怕——
   * 点别处（比如账号/设置）就没了。
   */
  const scheduleHoverOpen = (): void => {
    if (panelOpen) return
    cancelLeaveClose()
    openPanel()
  }

  /**
   * 鼠标离开后稍等再收起。
   *
   * 之前是"离开完全不收"，面板就一直挂在 footer 上方，把「设置 / 账号」
   * 那一排挡住点不到。现在移开 ~2s 就收（给手滑留缓冲）；移到面板上则取消这次收起；锁定时不收。
   */
  const scheduleLeaveClose = (): void => {
    if (panelLocked) return
    if (typeof leaveTimer.current !== 'undefined') clearTimeout(leaveTimer.current)
    leaveTimer.current = setTimeout(() => {
      leaveTimer.current = undefined
      closePanel()
    }, PANEL_LEAVE_CLOSE_MS)
  }

  /** 取消"离开关闭"（鼠标进到面板里了）。 */
  const cancelLeaveClose = (): void => {
    if (typeof leaveTimer.current !== 'undefined') {
      clearTimeout(leaveTimer.current)
      leaveTimer.current = undefined
    }
  }

  /** 清掉空闲自动关闭计时。 */
  const clearCloseTimer = (): void => {
    if (closeTimer.current !== undefined) {
      clearTimeout(closeTimer.current)
      closeTimer.current = undefined
    }
  }

  /**
   * 重置空闲自动关闭（锁定时不设）。
   *
   * 只要还有动作（鼠标在胶囊/面板里移动、移进面板）就续期；彻底没动作
   * {@link PANEL_IDLE_CLOSE_MS} 之后自动收起，避免面板长期挂在侧栏上。
   */
  const resetCloseTimer = (): void => {
    clearCloseTimer()
    if (panelLocked) return
    closeTimer.current = setTimeout(() => {
      closeTimer.current = undefined
      setPanelOpen(false)
    }, PANEL_IDLE_CLOSE_MS)
  }

  /** 打开面板并启动空闲关闭（锁定中则保持常开）。 */
  const openPanel = (): void => {
    setPanelOpen(true)
    resetCloseTimer()
  }

  /** 面板开着时的"还在看"续期（关着就什么都不做，避免空转定时器）。 */
  const keepAlive = (): void => {
    if (panelOpen) resetCloseTimer()
  }

  /** 关闭面板并清除自动关闭计时。 */
  const closePanel = (): void => {
    cancelLeaveClose()
    clearCloseTimer()
    setPanelOpen(false)
  }

  /** 锁定/解锁面板：锁定后不再自动收起。 */
  const toggleLock = (): void => {
    panelLocked = !panelLocked
    setLocked(panelLocked)
    if (panelLocked) {
      cancelLeaveClose()
      clearCloseTimer()
    } else {
      resetCloseTimer()
    }
  }

  /** 点击卡片：执行中只跳转；结论态跳转并标记「正常」（已看过）。 */
  const handleOpenSession = (card: SessionCardView): void => {
    if (card.sessionId === undefined || card.sessionId === '') return
    openTarget?.(card.sessionId)
    if (card.status !== 'running') {
      void rpc.call('/dingo', 'feedback', { action: 'mark-seen', sessionId: card.sessionId }).catch(() => {})
    }
    // 锁定时保持展开：这样可以连着点几个会话来回切换，面板不消失。
    if (!panelLocked) closePanel()
  }

  /** 关闭完整面板里的卡片：仅移除本次卡片（并临时抑制合成卡回生）。 */
  const handleDismiss = (sessionId: string): void => {
    syntheticDismissedAt.current.set(String(sessionId), Date.now())
    void rpc.call('/dingo', 'feedback', { action: 'dismiss-card', sessionId }).catch(() => {})
    // 标记是这张卡唯一的存在理由：关掉它就得把标记一起移出，否则立刻回生。
    if (pendingOnlyIds.current.has(String(sessionId))) {
      void clearPendingMark(String(sessionId)).catch(() => {})
    }
  }

  useEffect(() => {
    let stopped = false
    ensureStyles()

    async function poll(): Promise<void> {
      if (stopped) return
      // 会话清单变化慢（宿主 5s 一份），每 5 轮拉一次即可，省 RPC。
      pollTick.current += 1
      if (pollTick.current === 1 || pollTick.current % 5 === 0) {
        void rpc.call('/dingo', 'sessions', {})
          .then((response) => {
            if (stopped || !response.ok || response.value === undefined) return
            const value = response.value as { items?: readonly DingoSessionSummary[] }
            if (Array.isArray(value.items)) {
              setHostSessions(value.items)
              setInventoryVersion((version) => version + 1)
            }
          })
          .catch(() => {})
      }
      // 2.8 待处理书签：每秒与 host 对一次账（in-flight 去重），
      // 在 Chrome / Lite / 手机浮层之间保持 1s 级同步。
      void refreshPendingStore()
      try {
        const result = await rpc.call('/dingo', 'feedback', { action: 'announcements' })
        if (stopped) return
        if (result.ok && result.value !== undefined) {
          const next = result.value as FeedbackSnapshotView
          setSnapshot(next)
          // 归档集随快照每轮刷新（归档/取消归档立刻生效，不用等下一次会话清单）。
          if (Array.isArray(next.archivedSessionIds)) {
            setArchivedIds(next.archivedSessionIds.map(String))
          }
          // 草稿也在同一轮刷新：DSH 把输入落 localStorage，读全量即得"所有会话的草稿"。
          setDrafts(readAllDrafts())
          const speakingIds = new Set(next.queue.filter((item) => item.state === 'speaking').map((item) => item.id))
          // speaking 项 → 首次见播放提示音 + 记录。
          for (const item of next.queue) {
            if (item.state !== 'speaking') continue
            seenSpeaking.current.add(item.id)
            if (item.tone !== 'none' && !tonePlayed.current.has(item.id)) {
              tonePlayed.current.add(item.id)
              // 当前对话固定 crisp；其它对话用配置档位（toneStyle 缺省 soft）。
              playTone(item.tone, item.own === true ? 'crisp' : (next.toneStyle ?? 'soft'))
            }
          }
          // 曾 speaking、本轮已不 speaking（host 超时/上报后移除）→ 补报 spoken
          for (const id of seenSpeaking.current) {
            if (reportedSpoken.current.has(id)) continue
            if (!speakingIds.has(id)) {
              reportedSpoken.current.add(id)
              void rpc.call('/dingo', 'feedback', { action: 'spoken', id })
            }
          }
          // 集合修剪（防无限增长；保留最近 64 个）
          if (seenSpeaking.current.size > 64) {
            const keep = [...seenSpeaking.current].slice(-64)
            seenSpeaking.current = new Set(keep)
            tonePlayed.current = new Set([...tonePlayed.current].filter((id) => keep.includes(id)))
            reportedSpoken.current = new Set([...reportedSpoken.current].filter((id) => keep.includes(id)))
          }
        }
      } catch {
        // 瞬时错误：下一轮重试
      }
    }

    void poll()
    const timer = setInterval(() => void poll(), POLL_INTERVAL_MS)
    // 后台标签页的定时器会被浏览器节流（最狠时 1 分钟一次），一回到前台立刻补查：
    // 否则"切走时到达的提醒"要等下一个周期，那时 speaking 窗口早过了，提示音就丢了。
    const onWake = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      void poll()
    }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onWake)
    if (typeof window !== 'undefined') window.addEventListener('focus', onWake)
    return () => {
      stopped = true
      clearInterval(timer)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onWake)
      if (typeof window !== 'undefined') window.removeEventListener('focus', onWake)
    }
  }, [rpc])

  /**
   * 草稿 GC：清掉「已经不在任何清单里」的会话残留的 `dsh.conversation.*` 键。
   *
   * 为什么要清：DSH 归档/删除会话都不碰 localStorage，这些键又是补卡的主要判据，
   * 残留一份就多一张永远点不掉的草稿卡。
   *
   * 为什么这么保守：
   * - 只在宿主清单真正刷新过（inventoryVersion 变化）时算一次"未命中"，连续 2 次
   *   盘点都未命中才删——新会话从打开到进清单最多一个同步周期（5s），两轮足够；
   * - 归档集里的保留（归档 ≠ 失效），当前会话保留（防止清单没加载完时误删）。
   */
  const lastStrikeVersion = useRef(-1)
  const staleDraftStrikes = useRef(new Map<string, number>())
  useEffect(() => {
    // 一份清单只盘点一次：清单没刷新时再跑（比如快照变化触发的重渲染）不重复计 strike。
    if (inventoryVersion === lastStrikeVersion.current) return
    lastStrikeVersion.current = inventoryVersion
    const live = new Set<string>([
      ...allSessionIds.map(String),
      ...hostSessions.map((item) => item.sessionId),
    ])
    if (live.size === 0) return
    const keep = currentSessionId === undefined ? undefined : String(currentSessionId)
    const stale = staleDraftSessionIds(Object.keys(readAllDrafts()), live, archivedSet, keep)
    const confirmed: string[] = []
    for (const sessionId of stale) {
      const strikes = (staleDraftStrikes.current.get(sessionId) ?? 0) + 1
      staleDraftStrikes.current.set(sessionId, strikes)
      if (strikes >= STALE_DRAFT_STRIKES) confirmed.push(sessionId)
    }
    // 重新出现在清单里的会话清零 strike（避免下次又攒满旧账）。
    for (const sessionId of [...staleDraftStrikes.current.keys()]) {
      if (!stale.includes(sessionId)) staleDraftStrikes.current.delete(sessionId)
    }
    if (confirmed.length === 0) return
    for (const sessionId of confirmed) {
      staleDraftStrikes.current.delete(sessionId)
      try {
        localStorage.removeItem(DRAFT_STORE_PREFIX + sessionId)
      } catch {
        // 隐私模式/配额异常：下一轮再试
      }
    }
    setDrafts(readAllDrafts())
  }, [inventoryVersion, allSessionIds, hostSessions, archivedSet, currentSessionId])

  // 归档会话的待处理标记直接清掉：归档的语义就是"不想再被它提醒"。
  useEffect(() => {
    if (archivedSet.size === 0) return
    const targets = Object.keys(pendingMarks).filter((sessionId) => archivedSet.has(sessionId))
    if (targets.length === 0) return
    // host 写成功后由 subscribePendingStore 通知，pendingMarks 更新后本效果自然收敛。
    void Promise.all(targets.map((sessionId) => clearPendingMark(sessionId))).catch(() => {})
  }, [archivedSet, pendingMarks])

  /**
   * 点面板外的任何地方 → 立刻收起（锁定中不收）。
   *
   * 这正是"点账号/设置"场景的解法：pointerdown 在捕获阶段先收到、先把面板收掉，
   * 随后账号弹层在干净的界面上展开，不会互相遮挡。点卡片跳会话时，卡片在面板内，
   * 由 handleOpenSession 负责收。
   */
  useEffect(() => {
    if (!panelOpen || typeof document === 'undefined') return () => {}
    const onPointerDown = (event: PointerEvent): void => {
      if (panelLocked) return
      const rail = railRef.current
      if (event.target instanceof Node) {
        if (rail !== null && rail.contains(event.target)) return
        // 折叠态面板 portal 到了 body，不在 rail 子树里，必须单独判一次。
        if (panelRef.current !== null && panelRef.current.contains(event.target)) return
      }
      closePanel()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [panelOpen])

  // 上报"当前查看的对话"：host 判定当前对话回复 → 当/当当（crisp 档），
  // 其他对话 → 另一声音（soft 档"叮"）+ 卡片；同时把当前结论态标记为「正常」。
  useEffect(() => {
    void rpc.call('/dingo', 'set-current-session', { sessionId: currentSessionId }).catch(() => {})
  }, [currentSessionId, rpc])

  // 卸载时清理自动关闭计时器。
  useEffect(() => {
    return () => {
      if (closeTimer.current !== undefined) clearTimeout(closeTimer.current)
    }
  }, [])

  const snapshotAvailable = snapshot !== undefined && snapshot.enabled
  const items = snapshot?.cards ?? []

  // 补卡：host 卡片之外，客户端从会话快照补出「仍在活跃」的会话——
  // 执行中（running）、待你回答（pendingInteraction）、已完成未读（completed）、
  // 草稿、后台任务/子任务。重启后 host 卡片为空时，靠这层补卡让雷达立即可见。
  /** 会话信息：客户端 store（侧栏同源）优先，宿主 `/dingo.sessions` 兜底（浮层实例只有后者）。 */
  type SessionInfo = {
    displayTitle?: string
    cwd?: string
    origin?: string
    running?: boolean
    pendingInteraction?: 'approval' | 'plan-review' | 'question'
    completed?: boolean
  }
  const summaries = (sessionTitles ?? {}) as Record<string, SessionInfo>
  const hostById = new Map(hostSessions.map((item) => [item.sessionId, item]))
  const sessionInfoOf = (sessionId: string): SessionInfo | undefined => {
    const local = summaries[sessionId]
    const host = hostById.get(sessionId)
    if (local === undefined && host === undefined) return undefined
    return {
      displayTitle: local?.displayTitle ?? host?.title,
      cwd: local?.cwd ?? host?.cwd,
      origin: local?.origin ?? host?.origin,
      running: local?.running ?? host?.running,
      pendingInteraction: local?.pendingInteraction,
      completed: local?.completed,
    }
  }
  /** 判断是否内部会话（TaskSwarm Worker / 子代理），不参与用户卡片/统计。 */
  const isInternalSession = (sessionId: string): boolean => {
    const info = sessionInfoOf(sessionId)
    return info?.origin === 'subagent'
      || (typeof info?.cwd === 'string' && /[\\/]\.taskswarm[\\/]worktrees[\\/]/.test(info.cwd))
  }

  /** 候选会话 = 客户端列表 ∪ 宿主清单（去重；浮层实例的客户端列表为空）。 */
  const sessionIds = allSessionIds.length > 0
    ? [...new Set([...allSessionIds.map(String), ...hostSessions.map((item) => item.sessionId)])]
    : hostSessions.map((item) => item.sessionId)
  const syntheticCards: SessionCardView[] = []
  for (const sid of sessionIds) {
    const info = sessionInfoOf(sid)
    // 子代理/Worker 会话不进入卡片清单。
    if (isInternalSession(sid)) continue
    // 归档会话不补卡：它已经不在侧栏正常清单里，补出来就是幽灵卡。
    if (archivedSet.has(sid)) continue
    if (items.some((card) => card.sessionId === sid)) continue
    const hasDraft = hasDraftFor(sid)
    const hasJobs = hasBackgroundWork(sid)
    const needsReply = Boolean(info?.pendingInteraction)
    const busy = Boolean(info?.running)
    const doneUnread = Boolean(info?.completed)
    if (!hasDraft && !hasJobs && !needsReply && !busy && !doneUnread) continue
    // × 关闭后的合成卡抑制：summary 未翻转为干净之前，不再立刻把同一张卡
    // 重新合成出来（否则「关闭按钮不好使」——host 卡片删了，客户端又按
    // running 补一张，看起来 × 永远点不掉）。走得到这里说明至少还有一个
    // 活跃原因，所以只需判断抑制窗口是否过期。
    const dismissedAt = syntheticDismissedAt.current.get(sid)
    if (dismissedAt !== undefined) {
      if (Date.now() - dismissedAt < SYNTHETIC_DISMISS_SUPPRESS_MS) continue
      syntheticDismissedAt.current.delete(sid)
    }
    const status: SessionCardStatus = needsReply ? 'question' : busy ? 'running' : doneUnread ? 'answered' : 'normal'
    syntheticCards.push({
      sessionId: sid,
      status,
      workspaceTitle: info?.cwd ? basename(info.cwd) : undefined,
      sessionTitle: info?.displayTitle,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    })
  }
  // 待处理补卡：标记是用户显式状态，必须自己撑起一张卡。会话没有任何活跃事件
  // （running / 草稿 / 未读…）时，标记只存在宿主那一侧——不补卡的话面板里既没有
  // 卡片也不计数，「待处理」区块永远是空的（Chrome / Lite 都一样）。
  const cardedIds = new Set([...items, ...syntheticCards].map((card) => card.sessionId))
  const pendingOnly = new Set<string>()
  for (const [sessionId, mark] of Object.entries(pendingMarks)) {
    if (cardedIds.has(sessionId)) continue
    if (archivedSet.has(sessionId)) continue
    if (isInternalSession(sessionId)) continue
    const dismissedAt = syntheticDismissedAt.current.get(sessionId)
    if (dismissedAt !== undefined && Date.now() - dismissedAt < SYNTHETIC_DISMISS_SUPPRESS_MS) continue
    const info = sessionInfoOf(sessionId)
    syntheticCards.push({
      sessionId,
      status: 'normal',
      workspaceTitle: mark.workspace ?? (info?.cwd ? basename(info.cwd) : undefined),
      sessionTitle: pendingCardTitle(info?.displayTitle, mark.title),
      createdAt: mark.markedAt,
      updatedAt: mark.markedAt,
    })
    cardedIds.add(sessionId)
    pendingOnly.add(sessionId)
  }
  pendingOnlyIds.current = pendingOnly
  /** 卡片标题/工作区兜底表：客户端 store 优先，宿主清单补齐。 */
  const viewSessionInfo: Record<string, { displayTitle?: string; cwd?: string }> = { ...(sessionTitles ?? {}) }
  for (const host of hostSessions) {
    if (viewSessionInfo[host.sessionId] !== undefined) continue
    viewSessionInfo[host.sessionId] = { displayTitle: host.title, cwd: host.cwd }
  }

  // 待处理标题/工作区回填：头部按钮标记时拿不到标题，面板拿到快照后补上；
  // 会话彻底消失后，灰卡就靠这份存储值显示"它以前叫什么"。
  const pendingMetaInFlight = useRef(new Set<string>())
  useEffect(() => {
    if (Object.keys(pendingMarks).length === 0) return
    const tasks: Promise<boolean>[] = []
    for (const [sessionId, mark] of Object.entries(pendingMarks)) {
      if (mark.title !== undefined && mark.workspace !== undefined) continue
      if (pendingMetaInFlight.current.has(sessionId)) continue
      const info = viewSessionInfo[sessionId]
      if (info === undefined) continue
      pendingMetaInFlight.current.add(sessionId)
      tasks.push(updatePendingMeta(sessionId, {
        title: info.displayTitle,
        workspace: info.cwd ? basename(info.cwd) : undefined,
      }).finally(() => {
        pendingMetaInFlight.current.delete(sessionId)
      }))
    }
    if (tasks.length > 0) void Promise.all(tasks).catch(() => {})
  // viewSessionInfo 每轮都是新对象，依赖它的两个数据源即可。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingMarks, hostSessions, sessionTitles])

  /**
   * 幽灵标记清理：会话被删除后，待处理里会剩下点不开的卡。
   *
   * 只在 `/dingo.sessions` 清单可信时判（非空且没被 200 上限截断），连续两轮
   * 都查不到才删——否则 RPC 瞬时失败/清单还没加载完就会误删你标的东西。
   */
  const pendingStaleStrikes = useRef(new Map<string, number>())
  const lastPendingStrikeVersion = useRef(-1)
  useEffect(() => {
    if (inventoryVersion === 0 || inventoryVersion === lastPendingStrikeVersion.current) return
    lastPendingStrikeVersion.current = inventoryVersion
    if (hostSessions.length === 0 || hostSessions.length >= PENDING_INVENTORY_CAP) return
    const live = new Set<string>([
      ...hostSessions.map((item) => item.sessionId),
      ...allSessionIds.map(String),
    ])
    const keepCurrent = currentSessionId === undefined ? undefined : String(currentSessionId)
    const confirmed: string[] = []
    for (const sessionId of Object.keys(pendingMarks)) {
      if (sessionId === keepCurrent || live.has(sessionId)) {
        pendingStaleStrikes.current.delete(sessionId)
        continue
      }
      const strikes = (pendingStaleStrikes.current.get(sessionId) ?? 0) + 1
      if (strikes < 2) {
        pendingStaleStrikes.current.set(sessionId, strikes)
        continue
      }
      pendingStaleStrikes.current.delete(sessionId)
      confirmed.push(sessionId)
    }
    if (confirmed.length > 0) {
      void Promise.all(confirmed.map((sessionId) => clearPendingMark(sessionId))).catch(() => {})
    }
  }, [inventoryVersion, hostSessions, allSessionIds, currentSessionId, pendingMarks])

  /** 面板内 3 秒提示（待处理上限 / 同步失败）。 */
  const showPendingNotice = (message: string): void => {
    setNotice(message)
    if (noticeTimer.current !== undefined) clearTimeout(noticeTimer.current)
    noticeTimer.current = setTimeout(() => {
      noticeTimer.current = undefined
      setNotice(null)
    }, 3000)
  }

  /** 标记/取消标记：把当前快照的标题、工作区一起存下，灰卡时还能认出来。 */
  const handleTogglePending = (card: SessionCardView, mark: boolean): void => {
    void (async () => {
      if (mark) {
        const info = viewSessionInfo[card.sessionId]
        const result = await setPendingMark(card.sessionId, {
          title: info?.displayTitle ?? card.sessionTitle,
          workspace: info?.cwd ? basename(info.cwd) : card.workspaceTitle,
        })
        if (result === 'limit') showPendingNotice(`待处理最多 ${PENDING_LIMIT} 个，先完成一个吧`)
        else if (result === 'error') showPendingNotice('同步待处理失败，稍后再试')
        else setNotice(null)
        return
      }
      const cleared = await clearPendingMark(card.sessionId)
      if (!cleared && pendingMarks[card.sessionId] !== undefined) {
        showPendingNotice('同步待处理失败，稍后再试')
      }
    })().catch(() => {})
  }

  // 防御性去重：避免同一个会话因 host 卡片 + 客户端补卡出现两张。
  const seenPanel = new Set<string>()
  const panelItems = [...items, ...syntheticCards].filter((card) => {
    if (archivedSet.has(card.sessionId)) return false
    if (seenPanel.has(card.sessionId)) return false
    seenPanel.add(card.sessionId)
    return true
  })

  // 等待状态 = 后台任务/子任务，或 TaskSwarm 蜂群批次。
  const isWaiting = (sessionId: string): boolean =>
    hasBackgroundWork(sessionId) || items.some((card) => card.sessionId === sessionId && card.hasSwarm)

  // 空态补位：快照就绪且启用即常显（即使没有活跃卡片）——
  // 刚重启/事件未产生时用灰点 + 0 占住雷达位；会话数由 barHint 反映。
  const showBar = snapshotAvailable

  // 展开态独占一行：找到所在 footer 操作行并允许换行，本胶囊 width:100% 占满首行，
  // Cordis / remote-web-ui 等其它条目自动换到下一行。依赖「条可见」——host 卡片
  // 加载前组件先渲染 null、DOM 未挂载，晚到卡片出现时才真正挂载，效果必须随之重跑。
  useEffect(() => {
    if (!showBar || wide === false) return
    const row = findRowAncestor(railRef.current)
    if (row === null) return
    const prev = row.style.flexWrap
    row.style.flexWrap = 'wrap'
    return () => {
      row.style.flexWrap = prev
    }
  }, [showBar, wide])

  if (!showBar) return null

  /** 某张卡片的统计桶（排序/计数/卡片配色共用同一判据）。 */
  const bucketOf = (card: SessionCardView) =>
    summaryBucket(card, currentSessionId, hasDraftFor, isWaiting, hasPendingFor)

  // 排序：草稿/后台等待/中间输出等 client 侧状态一起参与（当前对话不吃提醒类排序）。
  const sortedItems = [...panelItems].sort(
    (a, b) => cardRank(a, hasDraftFor, isWaiting, currentSessionId, hasPendingFor)
      - cardRank(b, hasDraftFor, isWaiting, currentSessionId, hasPendingFor),
  )

  // 互斥统计：每个会话只归入一个最高优先级桶。
  const counts = { error: 0, question: 0, draft: 0, answered: 0, pending: 0, waiting: 0, intermediate: 0, running: 0, normal: 0 }
  for (const card of panelItems) {
    const bucket = summaryBucket(card, currentSessionId, hasDraftFor, isWaiting, hasPendingFor)
    if (bucket) counts[bucket]++
  }
  const errors = counts.error
  const questions = counts.question
  const answers = counts.answered
  const pendingCount = counts.pending
  const running = counts.running
  const normal = counts.normal
  const waiting = counts.waiting
  const intermediate = counts.intermediate
  const otherDraftCount = counts.draft
  const needsTotal = errors + questions + answers
  const priority = errors > 0 ? 'error' : questions > 0 ? 'question' : answers > 0 ? 'answered' : otherDraftCount > 0 ? 'draft' : undefined
  const priorityCount = priority === 'draft' ? otherDraftCount : needsTotal

  const priorityColor = priority === 'error'
    ? 'var(--lv-fb-error)'
    : priority === 'question'
      ? 'var(--lv-fb-warn)'
      : priority === 'draft'
        ? 'var(--lv-fb-draft)'
        : priority === 'answered'
          ? 'var(--lv-fb-success)'
          : undefined
  const pulse = priority ? 'lv-fb-pulse 1s ease-in-out infinite' : undefined
  // 呼吸动画与辉光脉动叠加：异常档更快更猛，其余优先级普通档。
  const breathing = priority === 'error'
    ? 'lv-fb-breathe-fast 1.2s ease-in-out infinite, lv-fb-border-pulse 0.8s ease-in-out infinite'
    : priority
      ? 'lv-fb-breathe 1.8s ease-in-out infinite, lv-fb-border-pulse 1s ease-in-out infinite'
      : undefined

  /**
   * 浮层面板几何：按药丸真实落点把面板夹进屏幕（水平夹边缘、垂直按剩余空间选方向 + 限高）。
   * 只在面板开着时算，避免每帧读布局。
   */
  const panelGeometry = !floating || !panelOpen
    ? undefined
    : (() => {
        const rect = railRef.current?.getBoundingClientRect()
        return computePanelGeometry({
          pillLeft: rect?.left ?? pillPos?.x ?? Math.max(0, viewportSize.width - PILL_DEFAULT_RIGHT - 96),
          pillTop: rect?.top ?? pillPos?.y ?? PILL_DEFAULT_TOP,
          pillHeight: rect?.height ?? 24,
          viewport: viewportSize,
        })
      })()
  /** 浮层专用面板样式（没算出来就退回原样式，绝不越界）。 */
  const floatingPanelStyle: React.CSSProperties = panelGeometry === undefined
    ? {}
    : {
        left: panelGeometry.left,
        right: 'auto',
        ...(panelGeometry.openUpward
          ? { top: 'auto', bottom: '100%', marginTop: 0, marginBottom: 6 }
          : { top: '100%', bottom: 'auto', marginTop: 6, marginBottom: 0 }),
        minWidth: 0,
        width: panelGeometry.width,
        maxHeight: panelGeometry.maxHeight,
      }

  /**
   * 折叠态（图标栏）面板几何：rail 只有 56px 宽且被侧栏列的 `overflow: hidden`
   * 裁切，绝对定位时 260px 的面板只剩左边一条边可见（放右边会跑出屏幕外）。
   * 所以折叠态改成相对视口的 fixed 定位，按胶囊真实落点水平夹边、垂直选向限高——
   * 与浮层同一套思路，只是宽度保持展开态的 260~300，不缩成小屏浮层。
   */
  const collapsedPanelStyle: React.CSSProperties = (() => {
    if (floating || wide !== false || !panelOpen) return {}
    const rect = railRef.current?.getBoundingClientRect()
    if (rect === undefined) return {}
    const margin = 8
    const width = Math.min(300, Math.max(240, viewportSize.width - margin * 2))
    const left = Math.min(Math.max(rect.left, margin), Math.max(margin, viewportSize.width - width - margin))
    const spaceAbove = rect.top - margin
    const spaceBelow = viewportSize.height - rect.top - rect.height - margin
    const openUpward = spaceAbove >= spaceBelow || spaceBelow < 160
    const maxHeight = Math.max(160, Math.min(420, openUpward ? spaceAbove : spaceBelow))
    return {
      position: 'fixed' as const,
      left,
      right: 'auto' as const,
      ...(openUpward
        ? { top: 'auto' as const, bottom: viewportSize.height - rect.top + 6 }
        : { top: rect.top + rect.height + 6, bottom: 'auto' as const }),
      width,
      minWidth: 0,
      maxHeight,
      marginTop: 0,
      marginBottom: 0,
    }
  })()

  /**
   * 折叠态面板必须挂到 body：侧栏列 `.pI_x6G_sidebarCol` 是
   * `position: relative; z-index: 0; overflow: hidden` 的堆叠上下文，
   * 面板留在里面会同时被裁切（左侧只剩一条边）和被主内容盖住（聊天文字透上来）。
   * 展开态/浮层不需要动，保持原 DOM。
   */
  const panelToBody = wide === false && !floating && typeof document !== 'undefined'
  /** 面板节点：折叠态 portal 到 body，其余原样内联。 */
  const maybePortal = (node: JSX.Element): JSX.Element =>
    panelToBody ? createPortal(node, document.body) : node

  const summaryStyle: React.CSSProperties = {
    // 展开态为独立全宽条（summaryBar）；折叠 rail / 窄屏浮层时缩回紧凑小胶囊。
    ...(wide === false || floating ? styles.summaryRail : styles.summaryBar),
    ...(floating
      ? {
          boxShadow: 'var(--lv-fb-pill-shadow)',
          backdropFilter: 'blur(8px)',
          // 触摸拖拽必需：否则 pointermove 会被浏览器当成滚动/缩放吃掉。
          touchAction: 'none',
          userSelect: 'none',
          WebkitUserSelect: 'none',
          WebkitTouchCallout: 'none',
          cursor: 'grab',
          // 右侧留出全屏按钮的位置（浏览器不支持全屏就不留）。
          paddingRight: fullscreenSupported ? 24 : undefined,
        }
      : {}),
    ...(priorityColor
      ? {
          borderColor: priorityColor,
          boxShadow: `0 0 10px color-mix(in oklab, ${priorityColor} 65%, transparent)`,
          animation: breathing,
          ['--lv-fb-pulse-color' as string]: priorityColor,
        }
      : {}),
  }

  const railStyle: React.CSSProperties = {
    ...styles.rail,
    ...vars,
    // 展开态占满整行（配合 flexWrap 换行），右缘只留 4px 空隙防贴边；
    // 折叠 rail 时 foot 区居中，不右挤；浮层则按自身内容宽。
    width: floating ? 'auto' : wide === false ? undefined : 'calc(100% - 4px)',
    marginLeft: wide === false ? 0 : undefined,
    // 窄屏：脱离侧栏，浮在视口上（默认右上角，拖过之后按落点）。
    ...(floating
      ? {
          position: 'absolute' as const,
          ...(pillPos === undefined
            ? { top: PILL_DEFAULT_TOP, right: PILL_DEFAULT_RIGHT, left: 'auto' }
            : { top: pillPos.y, left: pillPos.x, right: 'auto' }),
          zIndex: 9000,
          // host 容器是 pointer-events:none 的全屏覆层，药丸自己要把点击收回来
          pointerEvents: 'auto' as const,
        }
      : {}),
  }

  return (
    <div
      ref={railRef}
      className="lv-fb-rail"
      style={railStyle}
      onMouseEnter={scheduleHoverOpen}
      onMouseLeave={scheduleLeaveClose}
      // 有动作就续期：鼠标在胶囊/面板上移动都算"还在看"，别把面板收掉。
      onPointerMove={keepAlive}
    >
      <button
        type="button"
        style={summaryStyle}
        title={floating ? '拖动可移动位置；点击查看会话卡片' : '查看全部会话卡片'}
        aria-label="会话卡片统计"
        // 手机上按住可拖动：pointer 事件 + touch-action:none（见 summaryStyle）。
        onPointerDown={floating ? handlePillPointerDown : undefined}
        onPointerMove={floating ? handlePillPointerMove : undefined}
        onPointerUp={floating ? handlePillPointerUp : undefined}
        onPointerCancel={floating ? handlePillPointerUp : undefined}
        onClick={() => {
          // 刚拖完的那次 click 不算点击（否则拖一下就把面板开关了）。
          if (draggedRef.current) {
            draggedRef.current = false
            return
          }
          if (panelOpen) {
            // 显示中点胶囊 = 明确要收起，锁定也一并解除（否则锁定像是卡死了）。
            if (panelLocked) {
              panelLocked = false
              setLocked(false)
            }
            closePanel()
          } else {
            openPanel()
          }
        }}
      >
        {/* 空态补位：没有活跃卡片（如刚重启、事件未产生）时，灰点 + 0 占住雷达位置。 */}
        {panelItems.length === 0 && (
          <span style={styles.unit}>
            <span style={{ ...styles.dot, ...styles.dotNormal }} />
            <span style={styles.count}>0</span>
          </span>
        )}
        {priorityColor && (
          <span style={styles.unit}>
            <span style={{ ...styles.dot, background: priorityColor, animation: pulse }} />
            {priorityCount > 0 && <span style={styles.count}>{priorityCount}</span>}
          </span>
        )}
        {/* 待处理计数：手机药丸宽度紧张，折叠态不显示（展开的面板标题里有）。 */}
        {!floating && pendingCount > 0 && (
          <span style={styles.unit} title="待处理">
            <span style={styles.bookmarkColor}>
              <BookmarkIcon filled />
            </span>
            <span style={styles.count}>{pendingCount}</span>
          </span>
        )}
        {running > 0 && (
          <span style={styles.unit}>
            <span style={styles.spinner} />
            <span style={styles.count}>{running}</span>
          </span>
        )}
        {intermediate > 0 && (
          <span style={styles.unit}>
            <span style={{ ...styles.dot, ...styles.dotIntermediate }} />
            <span style={styles.count}>{intermediate}</span>
          </span>
        )}
        {waiting > 0 && (
          <span style={styles.unit}>
            <span style={{ ...styles.dot, ...styles.dotWaiting }} />
            <span style={styles.count}>{waiting}</span>
          </span>
        )}
        {normal > 0 && (
          <span style={styles.unit}>
            <span style={{ ...styles.dot, ...styles.dotNormal }} />
            <span style={styles.count}>{normal}</span>
          </span>
        )}
        {/* 展开态全宽条：右侧补一个会话总数说明，避免长条留白。 */}
        {/* 「N 个活跃会话」只在侧栏那条宽横条上显示；手机浮层宽度紧张，不写。 */}
        {!floating && wide !== false && <span style={styles.barHint}>{panelItems.length} 个活跃会话</span>}
      </button>
      {/* 手机浮层：药丸最右侧的全屏开关。做成兄弟节点 + 绝对定位——button 里套 button 非法，
          而且这样不会把 pointerdown 传给拖拽逻辑。 */}
      {floating && fullscreenSupported && (
        <button
          type="button"
          className="lv-fb-fs"
          style={styles.fullscreen}
          title={isFullscreen ? '退出全屏' : '进入全屏'}
          aria-label={isFullscreen ? '退出全屏' : '进入全屏'}
          aria-pressed={isFullscreen}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation()
            void toggleFullscreen()
          }}
        >
          <FullscreenIcon active={isFullscreen} />
        </button>
      )}
      {panelOpen && maybePortal((
        // 展开态面板与横条完全等宽（left/right 0 + 去掉 minWidth 撑宽）——
        // 永不越过条的右缘，任何侧边栏宽度下右侧都不会被遮掩/裁切；
        // rail 折叠态锚定小胶囊右缘、固定最小宽。
        <div
          ref={panelRef}
          style={{
            ...styles.panel,
            ...(floating
              ? floatingPanelStyle
              : wide === false
                ? collapsedPanelStyle
                : { left: 0, right: 0, minWidth: 0 }),
            // portal 到 body 后不再继承 rail 根节点上的 --lv-fb-*；body 只有宿主的
            // --dsw-* token，所以必须自己把变量表挂上，并提到主内容之上。
            ...(panelToBody ? { ...vars, zIndex: 9000, pointerEvents: 'auto' as const } : {}),
          }}
          onMouseEnter={() => {
            cancelLeaveClose()
            resetCloseTimer()
          }}
          onMouseLeave={scheduleLeaveClose}
        >
          <div style={styles.panelHeader}>
            <span style={styles.panelHint}>
              {panelItems.length} 个会话
              {pendingCount > 0 ? ` · 待处理 ${pendingCount}` : ''}
            </span>
            <button
              type="button"
              className="lv-fb-pin"
              style={{ ...styles.lock, ...(locked ? styles.lockOn : {}) }}
              title={locked ? '取消锁定（恢复自动收起）' : '锁定面板（一直展开，不自动收起）'}
              aria-label={locked ? '取消锁定' : '锁定面板'}
              aria-pressed={locked}
              onClick={(event) => {
                event.stopPropagation()
                toggleLock()
              }}
            >
              <PinIcon pinned={locked} />
            </button>
          </div>
          {notice !== null && (
            <div style={styles.notice} role="status">{notice}</div>
          )}
          {sortedItems.length === 0 ? (
            <div style={styles.empty}>暂无活跃会话</div>
          ) : (
            sortedItems.map((card, index) => {
              const bucket = bucketOf(card)
              const previous = sortedItems[index - 1]
              const startsPendingBlock = bucket === 'pending'
                && (previous === undefined || bucketOf(previous) !== 'pending')
              return (
                <Fragment key={card.sessionId}>
                  {startsPendingBlock && (
                    <div style={styles.pendingHeader}>
                      <BookmarkIcon filled />
                      <span style={styles.pendingTitle}>待处理</span>
                      <span style={styles.pendingBadge}>{pendingCount}</span>
                    </div>
                  )}
                  <DetailedCard
                    card={card}
                    sessionTitles={viewSessionInfo as Record<string, { displayTitle?: string }> | undefined}
                    isCurrent={card.sessionId === currentSessionId}
                    bucket={bucket}
                    draftText={bucket === 'draft' ? draftOf(card.sessionId) : undefined}
                    marked={hasPendingFor(card.sessionId)}
                    dsJobsCount={backgroundJobCount(card.sessionId)}
                    swarmWaveCounts={card.swarmWaveCounts ?? []}
                    onOpen={handleOpenSession}
                    onDismiss={handleDismiss}
                    onTogglePending={handleTogglePending}
                  />
                </Fragment>
              )
            })
          )}
        </div>
      ))}
    </div>
  )
}

/**
 * 全屏图标：未全屏 = 四角朝外（进入）；全屏中 = 四角朝内（退出）。
 * @param active - 当前是否处于全屏。
 */
function FullscreenIcon({ active }: { active: boolean }): JSX.Element {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true" focusable="false" style={{ display: 'block' }}>
      <path
        d={active
          ? 'M9 4v5H4M15 4v5h5M15 20v-5h5M9 20v-5H4'
          : 'M4 9V4h5M20 9V4h-5M20 15v5h-5M4 15v5h5'}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/**
 * 图钉图标：未锁定 = 空心灰 + 微微歪着；已锁定 = 实心橙 + 钉正。
 *
 * 用内联 SVG 而不是 emoji：📌 在 macOS / Windows 上都是彩色位图，既没法表达
 * "钉上 / 没钉上"两种状态，也不跟随主题色和 currentColor。
 * @param pinned - 是否已锁定。
 */
function PinIcon({ pinned }: { pinned: boolean }): JSX.Element {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
      style={{
        display: 'block',
        transform: pinned ? 'none' : 'rotate(-25deg)',
        transition: 'transform 0.15s ease',
      }}
    >
      <path
        d="M9 3h6l-1 5 3 3v2H7v-2l3-3-1-5z"
        fill={pinned ? 'currentColor' : 'none'}
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinejoin="round"
      />
      <path d="M12 13v8" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  )
}

/**
 * 书签图标：实心 = 已标为待处理；空心 = 可标记。
 *
 * 跟随 currentColor：实心用 `--lv-fb-text`，空心用 `--lv-fb-text-dim`，
 * 与图钉同一个理由——emoji 书签是彩色位图，不跟主题也不能表达两种状态。
 * @param filled - 是否实心。
 * @param size - 边长（px）。
 */
function BookmarkIcon({ filled, size = 10 }: { filled: boolean; size?: number }): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false" style={{ display: 'block' }}>
      <path
        d="M7 4h10a1 1 0 0 1 1 1v16l-6-4-6 4V5a1 1 0 0 1 1-1z"
        fill={filled ? 'currentColor' : 'none'}
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
    </svg>
  )
}

/** 悬浮面板里的详细卡片：彩色、完整工作区名 + 对话名 + 关闭。 */
function DetailedCard({
  card,
  sessionTitles,
  isCurrent,
  bucket,
  draftText,
  marked,
  dsJobsCount,
  swarmWaveCounts,
  onOpen,
  onDismiss,
  onTogglePending,
}: {
  card: SessionCardView
  sessionTitles?: Record<string, { displayTitle?: string; cwd?: string }>
  isCurrent?: boolean
  bucket?: SummaryBucket
  /** 草稿正文（草稿卡上直接显示你留的那几个字，面板即待办清单）。 */
  draftText?: string
  /** 是否已标为待处理（右侧书签实心；再点一次移出）。 */
  marked?: boolean
  dsJobsCount?: number
  swarmWaveCounts?: number[]
  onOpen: (card: SessionCardView) => void
  onDismiss: (sessionId: string) => void
  onTogglePending: (card: SessionCardView, mark: boolean) => void
}): JSX.Element {
  const title = card.sessionTitle ?? sessionTitles?.[card.sessionId]?.displayTitle ?? ''
  const cwd = sessionTitles?.[card.sessionId]?.cwd
  const workspaceTitle = card.workspaceTitle ?? (cwd ? basename(cwd) : undefined)
  /** 右键菜单位置（fixed 坐标；面板 overflow 裁不到它）。 */
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  useEffect(() => {
    if (menu === null) return () => {}
    const close = (event: PointerEvent): void => {
      // 菜单项自己的 pointerdown 也会走到捕获阶段；不排除它的话菜单会在 click 前消失。
      if (event.target instanceof Element && event.target.closest('.lv-fb-menu')) return
      setMenu(null)
    }
    document.addEventListener('pointerdown', close, true)
    return () => document.removeEventListener('pointerdown', close, true)
  }, [menu])
  return (
    <div
      className={`lv-fb__full lv-fb--${card.status}`}
      style={{
        ...styles.full,
        ...bucketCardStyle(bucket, card.status),
      }}
      data-status={card.status}
      data-pending={marked ? 'true' : undefined}
      onClick={() => onOpen(card)}
      onContextMenu={(event) => {
        event.preventDefault()
        event.stopPropagation()
        const width = 132
        const height = 34
        const x = typeof window === 'undefined'
          ? event.clientX
          : Math.min(event.clientX, window.innerWidth - width - 8)
        const y = typeof window === 'undefined'
          ? event.clientY
          : Math.min(event.clientY, window.innerHeight - height - 8)
        setMenu({ x: Math.max(8, x), y: Math.max(8, y) })
      }}
    >
      {isCurrent && <span style={styles.currentBar} />}
      {isCurrent && <span style={styles.currentTag}>当前</span>}
      <SessionStatusIcon status={card.status} />
      <span style={styles.body}>
        <span style={styles.workspace}>
          {truncate(workspaceTitle ?? '', 16) || '（无工作区）'}
          {dsJobsCount ? (
            <>
              <span style={styles.miniSpinner} />
              {dsJobsCount}
            </>
          ) : null}
          {dsJobsCount ? ' · ' : ''}
          {(swarmWaveCounts ?? []).map((count, index) => (
            <span key={index} style={styles.waveSeg}>
              {index > 0 ? '· ' : ''}
              {index === 0 && <span style={styles.miniSpinner} />}
              {count}
            </span>
          ))}
        </span>
        <span style={styles.session}>
          {truncate(title, 20) || '（未命名对话）'}
          {bucket === 'draft' ? ' ✎' : ''}
          {bucket === 'waiting' ? ' ⏳' : ''}
          {bucket === 'intermediate' ? ' ↻' : ''}
        </span>
        {/* 草稿卡多一行：直接显示你留下的内容，扫一眼就知道这条待办是什么。 */}
        {bucket === 'draft' && draftText !== undefined && draftText.trim() !== '' && (
          <span style={styles.draftLine}>✎ {truncate(draftText, 28)}</span>
        )}
      </span>
      <span className="lv-fb-actions" style={styles.actions}>
        <button
          type="button"
          className={`lv-fb-act lv-fb-bookmark${marked ? ' lv-fb-act--on' : ''}`}
          title={marked ? '移出待处理' : '标记为待处理'}
          aria-label={marked ? '移出待处理' : '标记为待处理'}
          aria-pressed={marked === true}
          style={{ ...styles.bookmarkButton, ...(marked ? { color: 'var(--lv-fb-bookmark)' } : {}) }}
          onClick={(event) => {
            event.stopPropagation()
            onTogglePending(card, marked !== true)
          }}
        >
          <BookmarkIcon filled={marked === true} />
        </button>
        <button
          type="button"
          title="关闭"
          aria-label="关闭"
          style={styles.close}
          onClick={(event) => {
            event.stopPropagation()
            onDismiss(card.sessionId)
          }}
        >
          ×
        </button>
      </span>
      {menu !== null && (
        <div
          className="lv-fb-menu"
          style={{ ...styles.menu, left: menu.x, top: menu.y }}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        >
          <button
            type="button"
            className="lv-fb-menu-item"
            style={styles.menuItem}
            onClick={(event) => {
              event.stopPropagation()
              onTogglePending(card, marked !== true)
              setMenu(null)
            }}
          >
            {marked === true ? '移出待处理' : '加入待处理'}
          </button>
        </div>
      )}
    </div>
  )
}

/**
 * 状态 → 卡片边框/背景色。
 *
 * 语义色一律取宿主 token（异常红 / 疑问橙 / 成功绿 / 执行中蓝），背景用
 * `color-mix` 把语义色按比例调进面板色——深浅主题、Bloom 各种变体都自动跟着走，
 * 不再写死"深色玻璃卡片"。
 * @param status - 卡片状态。
 * @returns 边框/背景样式。
 */
function statusCardStyle(status: SessionCardStatus): React.CSSProperties {
  const tone = status === 'running'
    ? 'var(--lv-fb-brand)'
    : status === 'answered'
      ? 'var(--lv-fb-success)'
      : status === 'question'
        ? 'var(--lv-fb-warn)'
        : status === 'error'
          ? 'var(--lv-fb-error)'
          : undefined
  if (tone === undefined) return { borderColor: 'var(--lv-fb-border)', background: 'var(--lv-fb-panel)' }
  return {
    borderColor: `color-mix(in oklab, ${tone} 55%, transparent)`,
    background: `color-mix(in oklab, ${tone} 12%, var(--lv-fb-panel))`,
  }
}

/** 按互斥统计桶决定卡片视觉，保证“统计看到什么颜色，卡片就是什么颜色”。 */
function bucketCardStyle(
  bucket: SummaryBucket | undefined,
  fallback: SessionCardStatus,
): React.CSSProperties {
  // 待处理：书签金。低档位会话在待处理区块里全是没有活跃事件的「正常」卡，
  // 不染色就和普通卡长得一模一样，标记过跟没标记过分不出来。
  if (bucket === 'pending') return tinted('var(--lv-fb-bookmark)', 60)
  if (bucket === 'draft') return tinted('var(--lv-fb-draft)', 65)
  if (bucket === 'waiting') return tinted('var(--lv-fb-waiting)', 65)
  if (bucket === 'intermediate') return tinted('var(--lv-fb-intermediate)', 60)
  return statusCardStyle(bucket ?? fallback)
}

/** 把语义色按比例调进面板色（边框实一点、底色淡一点）。 */
function tinted(tone: string, borderPercent: number): React.CSSProperties {
  return {
    borderColor: `color-mix(in oklab, ${tone} ${borderPercent}%, transparent)`,
    background: `color-mix(in oklab, ${tone} 14%, var(--lv-fb-panel))`,
  }
}

/** 内联样式（无样式系统依赖；宿主样式可覆盖 lv-fb 类）。 */
const styles: Record<string, React.CSSProperties> = {
  rail: {
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
    flex: 'none',
  },
  // 展开态：独立全宽条（footer 操作行换行后独占一行）。
  summaryBar: {
    display: 'inline-flex',
    alignItems: 'center',
    // 单元之间留 8px（数字后面有空隙）；图标与自身数字在同一 unit 内紧贴。
    gap: 8,
    width: '100%',
    boxSizing: 'border-box',
    height: 32,
    minWidth: 0,
    padding: '0 12px',
    borderRadius: 10,
    border: '1px solid var(--lv-fb-border)',
    background: 'var(--lv-fb-surface)',
    color: 'var(--lv-fb-text)',
    fontSize: 13,
    lineHeight: 1,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    justifyContent: 'flex-start',
  },
  /** 一个「图标 + 数字」单元：内部紧贴，单元之间由 summaryBar 的 gap 分隔。 */
  unit: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0,
    flex: 'none',
  },
  /** 折叠 rail（wide=false）时的紧凑形态：更窄的内边距。 */
  summaryRail: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 8,
    height: 24,
    minWidth: 24,
    padding: '0 6px',
    borderRadius: 999,
    border: '1px solid var(--lv-fb-border)',
    background: 'var(--lv-fb-surface)',
    color: 'var(--lv-fb-text)',
    fontSize: 12,
    lineHeight: 1,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
  },
  /** 全宽条右端的会话总数提示（展开态；push 到最右避免留白）。 */
  barHint: {
    marginLeft: 'auto',
    fontSize: 12,
    color: 'var(--lv-fb-text-dim)',
    opacity: 0.75,
    whiteSpace: 'nowrap',
  },
  /** 面板空态文案（无活跃卡片时）。 */
  empty: {
    width: '100%',
    boxSizing: 'border-box',
    padding: '14px 10px',
    textAlign: 'center',
    fontSize: 12,
    color: 'var(--lv-fb-text-dim)',
  },
  /** 面板顶栏：会话数 + 锁定开关。 */
  panelHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    padding: '6px 10px 0',
    flex: 'none',
  },
  panelHint: {
    fontSize: 11,
    color: 'var(--lv-fb-text-dim)',
  },
  /** 药丸右端的全屏按钮（浮层专用，叠在药丸上）。 */
  fullscreen: {
    position: 'absolute',
    top: '50%',
    right: 2,
    transform: 'translateY(-50%)',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 20,
    height: 20,
    padding: 0,
    borderRadius: 999,
    border: 'none',
    background: 'color-mix(in oklab, var(--lv-fb-text-dim) 18%, transparent)',
    color: 'var(--lv-fb-text-dim)',
    lineHeight: 0,
    cursor: 'pointer',
    zIndex: 1,
  },
  /** 图钉按钮：22×22 圆形按钮，图标颜色由 currentColor 决定。 */
  lock: {
    flexShrink: 0,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 22,
    height: 22,
    padding: 0,
    borderRadius: 999,
    // 未锁定也要一眼看见：边框/图标都比原来的淡灰亮一档（深浅两套主题下都清楚）。
    border: '1px solid var(--lv-fb-border-strong)',
    background: 'color-mix(in oklab, var(--lv-fb-text-dim) 12%, transparent)',
    color: 'var(--lv-fb-text-dim)',
    lineHeight: 0,
    cursor: 'pointer',
  },
  /**
   * 已锁定：橙色。
   *
   * 不用蓝色——蓝在本插件里是"执行中"，会误读；橙色是"钉住了 / 需要留意"的语义，
   * 和状态色板里的疑问橙同源（#f59e0b），一眼能看出面板不会自己走。
   */
  lockOn: {
    borderColor: 'color-mix(in oklab, var(--lv-fb-warn) 75%, transparent)',
    background: 'color-mix(in oklab, var(--lv-fb-warn) 15%, transparent)',
    color: 'var(--lv-fb-warn)',
  },
  dot: {
    display: 'inline-block',
    width: 8,
    height: 8,
    borderRadius: '50%',
    flex: 'none',
  },
  dotNormal: {
    background: 'var(--lv-fb-idle)',
  },
  dotWaiting: {
    background: 'var(--lv-fb-waiting)',
  },
  dotIntermediate: {
    background: 'var(--lv-fb-intermediate)',
  },
  spinner: {
    display: 'inline-block',
    width: 10,
    height: 10,
    borderRadius: '50%',
    border: '2px solid color-mix(in oklab, var(--lv-fb-text-dim) 40%, transparent)',
    borderTopColor: 'var(--lv-fb-brand)',
    animation: 'lv-fb-spin 0.8s linear infinite',
    boxSizing: 'border-box',
    flex: 'none',
  },
  count: {
    fontSize: 13,
    fontWeight: 600,
    color: 'var(--lv-fb-text)',
    lineHeight: 1,
  },
  panel: {
    position: 'absolute',
    // 侧边栏底部席位：面板向上弹出（列有 overflow:hidden，向下会被裁）。
    bottom: '100%',
    right: 0,
    marginBottom: 6,
    zIndex: 1200,
    display: 'flex',
    flexDirection: 'column',
    gap: 6,
    minWidth: 260,
    maxHeight: '70vh',
    overflowY: 'auto',
    // 无内边距：卡片撑满到面板边缘，与状态框完全同宽（卡片自身带内边距）。
    padding: 0,
    borderRadius: 10,
    background: 'var(--lv-fb-panel)',
    boxShadow: 'var(--lv-fb-panel-shadow)',
  },
  full: {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    // 自适应面板宽（面板与横条等宽）；rail 折叠态面板用固定 minWidth 时仍可伸展。
    width: '100%',
    minWidth: 0,
    minHeight: 56,
    boxSizing: 'border-box',
    color: 'var(--lv-fb-text)',
    borderRadius: 8,
    padding: '8px 10px',
    fontSize: 13,
    lineHeight: 1.4,
    cursor: 'pointer',
    border: '1px solid transparent',
    userSelect: 'none',
    WebkitUserSelect: 'none',
  },
  currentBar: {
    position: 'absolute',
    left: 0,
    top: 8,
    bottom: 8,
    width: 4,
    borderRadius: 2,
    background: 'var(--lv-fb-brand)',
  },
  currentTag: {
    position: 'absolute',
    top: 4,
    right: 26,
    fontSize: 10,
    fontWeight: 600,
    color: 'var(--lv-fb-brand)',
    background: 'color-mix(in oklab, var(--lv-fb-brand) 15%, transparent)',
    padding: '1px 5px',
    borderRadius: 4,
    pointerEvents: 'none',
  },
  // 状态图标
  iconRunning: {
    flexShrink: 0,
    width: 14,
    height: 14,
    borderRadius: '50%',
    border: '2px solid color-mix(in oklab, var(--lv-fb-text-dim) 40%, transparent)',
    borderTopColor: 'var(--lv-fb-brand)',
    animation: 'lv-fb-spin 0.8s linear infinite',
    boxSizing: 'border-box',
  },
  iconDone: {
    flexShrink: 0,
    width: 14,
    height: 14,
    borderRadius: 3,
    background: 'var(--lv-fb-success)',
  },
  iconConfirm: {
    flexShrink: 0,
    width: 14,
    height: 14,
    borderRadius: '50%',
    background: 'color-mix(in oklab, var(--lv-fb-warn) 90%, transparent)',
    color: '#1a1a1a',
    fontSize: 11,
    fontWeight: 700,
    lineHeight: '14px',
    textAlign: 'center',
  },
  iconError: {
    flexShrink: 0,
    width: 14,
    height: 14,
    borderRadius: '50%',
    background: 'color-mix(in oklab, var(--lv-fb-error) 90%, transparent)',
    color: '#fff',
    fontSize: 11,
    fontWeight: 700,
    lineHeight: '14px',
    textAlign: 'center',
  },
  iconNormal: {
    flexShrink: 0,
    width: 10,
    height: 10,
    borderRadius: '50%',
    background: 'var(--lv-fb-idle)',
  },
  body: {
    flex: 1,
    minWidth: 0,
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
  },
  workspace: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    fontSize: 11,
    color: 'var(--lv-fb-text-dim)',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  miniSpinner: {
    display: 'inline-block',
    width: 8,
    height: 8,
    borderRadius: '50%',
    border: '1.5px solid color-mix(in oklab, var(--lv-fb-text-dim) 40%, transparent)',
    borderTopColor: 'var(--lv-fb-brand)',
    animation: 'lv-fb-spin 0.8s linear infinite',
    boxSizing: 'border-box',
    flex: 'none',
  },
  waveSeg: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 3,
  },
  /** 草稿预览行（紫，配合草稿状态）。 */
  draftLine: {
    fontSize: 11,
    color: 'var(--lv-fb-draft-text)',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  session: {
    fontSize: 13,
    fontWeight: 600,
    color: 'var(--lv-fb-text)',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  close: {
    flexShrink: 0,
    width: 18,
    height: 18,
    borderRadius: 4,
    border: 'none',
    background: 'transparent',
    color: 'var(--lv-fb-text-dim)',
    fontSize: 14,
    lineHeight: '16px',
    cursor: 'pointer',
    padding: 0,
  },
  /** 卡片右侧动作区：完成 / 书签 / 关闭。 */
  actions: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 2,
    flexShrink: 0,
  },
  act: {
    flexShrink: 0,
    width: 20,
    height: 18,
    borderRadius: 4,
    border: 'none',
    background: 'transparent',
    color: 'var(--lv-fb-text-dim)',
    fontSize: 12,
    lineHeight: '18px',
    cursor: 'pointer',
    padding: 0,
  },
  bookmarkButton: {
    flexShrink: 0,
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 20,
    height: 18,
    borderRadius: 4,
    border: 'none',
    background: 'transparent',
    color: 'var(--lv-fb-text-dim)',
    lineHeight: 0,
    cursor: 'pointer',
    padding: 0,
  },
  /** 折叠条上的书签计数：图标取正文色，不用强调色。 */
  bookmarkColor: {
    display: 'inline-flex',
    alignItems: 'center',
    color: 'var(--lv-fb-text)',
  },
  /** 待处理区块标题：书签 + 名称 + 计数，底部一条细分隔线把它和上面的草稿卡分开。 */
  pendingHeader: {
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    flexShrink: 0,
    marginTop: 4,
    padding: '2px 10px 5px',
    borderBottom: '1px solid var(--lv-fb-border)',
    color: 'var(--lv-fb-text)',
  },
  pendingTitle: {
    fontSize: 11,
    fontWeight: 600,
    letterSpacing: '0.02em',
  },
  pendingBadge: {
    fontSize: 10,
    lineHeight: '15px',
    padding: '0 6px',
    borderRadius: 999,
    color: 'var(--lv-fb-text-dim)',
    background: 'color-mix(in oklab, var(--lv-fb-text-dim) 14%, transparent)',
  },
  /** 右键菜单：fixed 定位，逃出面板的 overflow 裁剪。 */
  menu: {
    position: 'fixed',
    zIndex: 2147483000,
    minWidth: 132,
    padding: 4,
    borderRadius: 8,
    border: '1px solid var(--lv-fb-border)',
    background: 'var(--lv-fb-panel)',
    boxShadow: 'var(--lv-fb-pill-shadow)',
  },
  menuItem: {
    display: 'block',
    width: '100%',
    padding: '6px 10px',
    border: 'none',
    borderRadius: 6,
    background: 'transparent',
    color: 'var(--lv-fb-text)',
    fontSize: 12,
    lineHeight: 1.4,
    textAlign: 'left',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
  },
  /** 面板顶部的一次性提示（例如待处理已满 50 条）。 */
  notice: {
    margin: '0 10px',
    padding: '4px 8px',
    borderRadius: 6,
    color: 'var(--lv-fb-text)',
    background: 'color-mix(in oklab, var(--lv-fb-text-dim) 14%, transparent)',
    fontSize: 11,
    lineHeight: 1.4,
    flexShrink: 0,
  },
}

/** 视口是否窄屏（手机）。 */
function useNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState<boolean>(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 900px)').matches
      : false,
  )
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {}
    const query = window.matchMedia('(max-width: 900px)')
    const sync = (): void => setNarrow(query.matches)
    sync()
    query.addEventListener('change', sync)
    return () => query.removeEventListener('change', sync)
  }, [])
  return narrow
}

/**
 * 窄屏浮层入口：由 client 入口用 ReactDOM 挂一个 fixed 容器渲染。
 *
 * 宽屏直接不渲染 —— 那时药丸由侧栏 footer 的那个实例负责，避免同一个插件
 * 起两份轮询、放两次提示音。
 */
export function NarrowFloatingRail(props: SessionCardRailCompactProps): JSX.Element | null {
  const narrow = useNarrowViewport()
  if (!narrow) return null
  return <SessionCardRailCompact {...props} variant="overlay" />
}

/**
 * 宽屏入口：挂在侧栏 `sidebar.footer.action`。
 *
 * 窄屏不渲染 —— 侧栏在手机上是被推到画布外的抽屉，footer 实例照样会挂载并
 * 轮询；两个实例同时跑会重复放提示音、重复上报 spoken。所以这里对称地让
 * 宽屏实例在窄屏下退出。
 */
export function WideFooterRail(props: SessionCardRailCompactProps): JSX.Element | null {
  const narrow = useNarrowViewport()
  if (narrow) return null
  return <SessionCardRailCompact {...props} variant="footer" />
}

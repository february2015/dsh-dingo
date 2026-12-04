/**
 * FR-6 全局插播反馈（跨会话通知语音）—— host 决策与编排层。
 *
 * 职责：五事件源订阅与分类 → 提示音 + 播报模板 → 优先级插播队列 →
 * 暂停/恢复当前正文 → 10s 去重 → DND 免打扰（确认类默认永不静音）。
 *
 * ## 事件源（FR-6.1，见 {@link installFeedback} 的接线）
 *
 * | 事件 | 来源 | 分类 | 提示音 |
 * |---|---|---|---|
 * | 别会话 `turn/end`(completed) + `assistant/message` | `session/event` | task-done | ding |
 * | jobs 域 settled（completed / failed） | `ctx.jobs.onJobDone` | task-done / task-error | ding / dong |
 * | `approval/asked` | `session/event` | need-confirm | ding-ding |
 * | questions 域 `ask()` | 包装 `ctx.userQuestions.ask` | need-confirm | ding-ding |
 *
 * ## 队列（FR-6.3）
 *
 * - 优先级：need-confirm(3) > task-done/task-error(2) > normal(1)；同优先级 FIFO；
 * - 播报当前正文（speaking/broadcasting）时 → `audio.pause()` → 提示音 +
 *   `audio.speak(插播文本)` → 客户端上报播完（`completeSpeech`）→
 *   `audio.resume()` 恢复剩余正文；思考/工具阶段（thinking/tooling）直接插播；
 * - 插播期间 barge-in（T-6 interrupt 调 {@link FeedbackEngine.interruptCurrent}）
 *   → `audio.stop()`、该项放回队列头（保留可重播，1.5s 冷却防循环）；
 * - 多条事件逐条播（tick 串行循环）。
 *
 * ## 去重与 DND（FR-6.3 / FR-6.4）
 *
 * - 去重：同会话同内容事件 10s 窗口去重（窗口可配 `dedupeWindowMs`；
 *   内容指纹 = 摘要文本，不同内容仍各自提示）；
 * - DND：`/dingo dnd on` → 任务类（task-done/task-error/normal）入队但**不发声**
 *   （deferred，关闭后补播）；确认类（need-confirm）默认仍播（`confirmNeverSilent`）；
 * - 静音时段（可配 `quietHours` "HH:mm"）＝自动 DND：任务类只入队不发声，
 *   时段结束后补播。
 *
 * ## 契约（与 T-5/T-6 的接口约定）
 *
 * - 播报控制：`FeedbackAudio`（dsh-dingo 极简实现，见 src/index.ts），
 *   引擎用 `completeSpeech()` 显式接收「播完」信号（生产=客户端经
 *   `/dingo.feedback {action:'spoken'}` 上报；测试=显式调用）；
 * - 提示音：`playTone` 由宿主接 client（FeedbackCard 轮询 speaking 项播放）；
 * - barge-in 停止钩子：客户端 `/dingo.feedback {action:'interrupt'}`。
 *
 * @module dsh-dingo/feedback
 */
import type { Context } from '@deepseek-ai/cordis';
import type { VoiceState } from './types.ts';
import { isQuestionText } from './question.ts';
import { sessionTitleFromCache } from './session-titles.ts';

// ─────────────────────────── 类型与常量 ───────────────────────────

/** 提示音标识（FR-6.2：ding=一声柔和 / ding-ding=两声短促 / dong=低音一声）。 */
export type ToneId = 'ding' | 'ding-ding' | 'dong' | 'none';

/** 插播分类（FR-6.2 提示音区分的基础）。 */
export type FeedbackCategory = 'need-confirm' | 'task-done' | 'task-error' | 'normal';

/** 插播优先级：need-confirm > task-done（含 task-error）> normal（FR-6.3）。 */
export const FEEDBACK_PRIORITY: Readonly<Record<FeedbackCategory, number>> = {
  'need-confirm': 3,
  'task-done': 2,
  'task-error': 2,
  normal: 1,
};

/** 分类 → 提示音（FR-6.2）。 */
export const FEEDBACK_TONE: Readonly<Record<FeedbackCategory, ToneId>> = {
  'need-confirm': 'ding-ding',
  'task-done': 'ding',
  'task-error': 'dong',
  normal: 'none',
};

/** 一条插播项在队列中的生命周期。 */
export type AnnouncementState = 'pending' | 'deferred' | 'speaking' | 'spoken';

/** 队列中的一条插播项（决策层内部表示；对外暴露用 {@link AnnouncementView}）。 */
export interface Announcement {
  readonly id: string;
  readonly category: FeedbackCategory;
  /** 派生：FEEDBACK_PRIORITY[category]。 */
  readonly priority: number;
  /** 派生：FEEDBACK_TONE[category]。 */
  readonly tone: ToneId;
  /** 最终播报文本（按模板拼好）。 */
  text: string;
  /** 去重键：`<sessionId>:<category>:<内容指纹>`（同会话同内容 10s 窗口；不同样各自响）。 */
  readonly dedupeKey: string;
  /** 事件所属会话 id（UI 卡片点击跳转用；可能缺省）。 */
  readonly sessionId?: string;
  /** 是否当前对话（客户端上报的正在查看会话）：只播提示音、不显示卡片。 */
  readonly own?: boolean;
  /** 工作区标题（workspace.title，可能缺省）。 */
  readonly workspaceTitle?: string;
  /** 会话标题（session.title，可能缺省）。 */
  readonly sessionTitle?: string;
  /** 任务名/工具名（task-error 模板用；缺省取 sessionTitle）。 */
  readonly name?: string;
  /** 事件来源标记（调试/UI：'session/turn-end' | 'jobs' | 'approval' | 'questions'）。 */
  readonly source: string;
  /** 入队时间（epoch ms，可注入时钟）。 */
  readonly createdAt: number;
  /** barge-in 后最早可重播时间（epoch ms，防死循环）。 */
  replayAt: number;
  /** barge-in 打断次数（超限丢弃）。 */
  replayCount: number;
  /** 是否可重播（FR-6.3：插播 barge-in 后队列保留）。 */
  readonly replayable: boolean;
  state: AnnouncementState;
}

/** 对外（RPC / client 卡片）的插播项视图。 */
export interface AnnouncementView {
  readonly id: string;
  readonly category: FeedbackCategory;
  readonly priority: number;
  readonly tone: ToneId;
  readonly text: string;
  readonly state: AnnouncementState;
  /** 事件所属会话 id（UI 卡片点击跳转用；可能缺省）。 */
  readonly sessionId?: string;
  /** 是否当前对话：只播提示音、不显示卡片。 */
  readonly own?: boolean;
  readonly workspaceTitle?: string;
  readonly sessionTitle?: string;
  readonly name?: string;
  readonly source: string;
  readonly createdAt: number;
  readonly replayable: boolean;
}

/** 2.0 会话卡片状态：每活跃会话一张，1:1 对应。 */
export type SessionCardStatus = 'running' | 'answered' | 'question' | 'error' | 'normal';

/** 2.0 会话卡片视图（client 渲染数据源）。 */
export interface SessionCardView {
  /** 会话 id（卡片唯一 key；与对话 1:1）。 */
  readonly sessionId: string;
  /** 五态：正在执行 / 有答案 / 有疑问 / 有异常 / 正常（已看过）。 */
  readonly status: SessionCardStatus;
  readonly workspaceTitle?: string;
  readonly sessionTitle?: string;
  /** 卡片创建时间（活跃开始/首次出现）。 */
  readonly createdAt: number;
  /** 最近一次状态/标题更新时间。 */
  readonly updatedAt: number;
  /** 进入结论态的时间（结论态排序用；执行态缺省）。 */
  readonly conclusionAt?: number;
  /** 执行中是否已经产生中间输出（有内容但未最终完成）。 */
  readonly hasIntermediate?: boolean;
  /** 该会话是否有 TaskSwarm 蜂群批次仍在运行（主对话可能已完成）。 */
  readonly hasSwarm?: boolean;
  /** 该会话 TaskSwarm 蜂群中各 Wave 未完成的 lane 数量（如 [3, 2]）。 */
  readonly swarmWaveCounts?: readonly number[];
}

/** 反馈引擎快照（`/dingo.feedback {action:'announcements'}` 与 `/dingo status` 共用）。 */
export interface FeedbackSnapshot {
  readonly enabled: boolean;
  readonly dnd: boolean;
  readonly confirmNeverSilent: boolean;
  readonly dedupeWindowMs: number;
  /** 当前是否处于静音时段（quietHours）。 */
  readonly quietNow: boolean;
  /** 当前「正在听」的会话 id（客户端上报；缺省 = 未知）。 */
  readonly activeSessionId?: string;
  /** 队列中的插播项（pending + deferred + speaking，按优先级序）。 */
  readonly queue: readonly AnnouncementView[];
  /** 最近已播（cap 8）。 */
  readonly history: readonly AnnouncementView[];
  /** 2.0 会话 1:1 卡片快照（排序：结论态在前按 conclusionAt，执行态在后）。 */
  readonly cards: readonly SessionCardView[];
  /**
   * 已归档会话 id（宿主持久化在 workspace domain state 里）。
   *
   * 归档不等于删除：会话日志、投影缓存、客户端 store 的 id 都还在，宿主只是把 id
   * 记进 `archivedSessionIds`。侧栏靠它做显示过滤，插件也必须靠它：
   * 否则归档会话的卡片、以及它残留的 `dsh.conversation.*` 草稿，会一直冒出幽灵卡。
   */
  readonly archivedSessionIds: readonly string[];
  readonly lastSpoken?: AnnouncementView;
  /** T-8 音效打磨：提示音档位（soft 柔和默认 / crisp 清脆）。 */
  readonly toneStyle?: 'soft' | 'crisp';
}

/** 反馈配置（由插件 Config.feedback 派生，见 src/types.ts）。 */
export interface FeedbackConfig {
  /** 总开关（false = 事件只忽略，不产生任何插播）。 */
  readonly enabled: boolean;
  /** DND 免打扰（`/dingo dnd on|off`，live 可变）。 */
  dnd: boolean;
  /** 确认类默认永不静音（FR-6.4）。 */
  readonly confirmNeverSilent: boolean;
  /** 去重窗口（ms，默认 10000：同会话同内容 10s 内不重复提示）。 */
  readonly dedupeWindowMs: number;
  /** 同会话自身事件是否也插播（FR-6.3，默认 false = 不插播）。 */
  readonly announceOwnSessions?: boolean;
  /** 静音时段（"HH:mm" 24h；空串 = 无；start>end 视为跨夜）。 */
  readonly quietHours?: { readonly start: string; readonly end: string };
  /** T-8 音效打磨：提示音档位（soft 柔和默认 / crisp 清脆）。 */
  readonly toneStyle?: 'soft' | 'crisp';
}

/**
 * 播报音频端口（dsh-dingo 极简实现：speak 不发声，仅提示音/完成流程）。
 *
 * 引擎用 `completeSpeech()`/`interruptCurrent()` 显式接收完成/打断信号，
 * 不依赖 speak 的返回值（T-5 状态机 speak 即 fire-and-forget）。
 */
export interface FeedbackAudio {
  /** 当前状态机状态（listening = 用户正在说话，不插播）。 */
  state(): VoiceState;
  /** 暂停当前正文播报（保留播放位置；FR-6.3 插播前）。 */
  pause(): void;
  /** 恢复当前正文播报（插播完成后）。 */
  resume(): void;
  /** 停止一切播报（barge-in / 控制命令）。 */
  stop(): void;
  /** 播插播文本（经 TTS 通道；与正文同通道）。 */
  speak(text: string): void;
  /** 播放提示音（内置 wav，**不占用 TTS 合成通道**）。 */
  playTone(tone: ToneId): void;
}

/** 反馈引擎依赖（index.ts 装配；测试注入 fake）。 */
export interface FeedbackDeps {
  /** 播报音频端口（dsh-dingo 极简实现；测试 = fake）。 */
  readonly audio: FeedbackAudio;
  /** 反馈配置（live 读取；dnd 由 /dingo dnd 切换）。 */
  readonly config: FeedbackConfig;
  /** 会话 → 工作区标题解析（缺省经 ctx.apiProxy.workspace.list()，懒缓存）。 */
  readonly resolveWorkspace?: (sessionId: string, cwd?: string) => Promise<string | undefined>;
  /**
   * 会话 → 会话标题解析（缺省经 ctx.apiProxy.sessions.list() 的
   * `session/title` 投影，懒缓存；不可用 → undefined，模板回落「会话」）。
   */
  readonly resolveSessionTitle?: (sessionId: string) => Promise<string | undefined>;
  /**
   * 会话 → 标题（缺省读宿主投影缓存）。
   *
   * 用于**所有卡片**的标题兜底：事件卡没有 `session/title` 事件、`apiProxy`
   * 又在 0.2 被移除，跨工作区卡也不走 seed，所以统一在生成快照时补。
   */
  readonly resolveCachedSessionTitle?: (sessionId: string) => string | undefined;
  /**
   * 已归档会话 id 读取器（同步；缺省软取 `ctx.workspaceRegistry`，不可用 → 空集）。
   *
   * 卡片快照会按它过滤：归档 = "不想再被提醒"，不能只靠客户端拿到/没拿到卡片。
   */
  readonly archivedSessionIds?: () => readonly string[];
  /** 日志（缺省静默）。 */
  readonly logger?: (message: string) => void;
  /** 新提醒项入队（非去重命中）后回调（host 用它发系统级通知）。 */
  readonly onEnqueue?: (item: AnnouncementView) => void;
  /** 可注入时钟（测试用）。 */
  readonly now?: () => number;
  /** 测试辅助：speak 后自动完成（跳过显式 completeSpeech）。 */
  readonly autoCompleteSpeech?: boolean;
  /** TaskSwarm 活跃批次读取器（可选；用于标记蜂群等待状态）。 */
  readonly resolveTaskswarm?: () => ReadonlyArray<{ ownerSessionId?: string; phase: string; lanes?: ReadonlyArray<{ phase: string; wave?: number }> }>;
}

/** barge-in 打断后重播冷却（ms）。 */
const REPLAY_BACKOFF_MS = 1500;
/** barge-in 打断重播上限（超限丢弃，防死循环）。 */
const MAX_REPLAY_COUNT = 2;
/** 最近已播历史上限。 */
const HISTORY_CAP = 8;
/** 2.0：正常（已看过）卡片在完成超过该时长后自动隐藏。 */
const CARD_HIDE_AFTER_SEEN_MS = 60 * 60 * 1000;
/** 跨工作区 seed 卡的「待阅读」保留时长：超过就不再替别的窗口长期记着。 */
const SEEDED_ANSWERED_TTL_MS = 6 * 60 * 60 * 1000;
/** 用户 × 掉的 seed 卡抑制时长：期间 seed 不再把它加回来。 */
const SEEDED_DISMISS_TTL_MS = 30 * 60 * 1000;
// ─────────────────────────── 播报模板 ───────────────────────────

/**
 * 拼一条插播文本（FR-6.2 模板）。
 *
 * 模板：
 *   - `【叮】X工作区有回复`   —— 对话完成回复（不读正文/摘要，只提醒哪个工作区）
 *   - `【叮叮】X工作区需回答` —— 需要用户交互/确认（同样只提醒工作区，点卡片去看）
 *   - `【咚】X工作区任务失败` —— 任务失败（同样不带摘要/详情，点卡片去看）
 * task-done / need-confirm / task-error 均不带摘要（用户反馈太吵）。
 */
export function formatAnnouncement(
  category: FeedbackCategory,
  parts: { workspaceTitle?: string; sessionTitle?: string; name?: string; summary: string },
): string {
  const ws = parts.workspaceTitle ?? '';
  const session = parts.sessionTitle ? `「${parts.sessionTitle}」` : '「会话」';
  switch (category) {
    case 'need-confirm':
      // 需回答提醒：只说哪个工作区需要回答，不读问题详情（点卡片去看）
      return ws === '' ? '【叮叮】需回答' : `【叮叮】${ws}需回答`;
    case 'task-done':
      // 回复提醒：只说哪个工作区有回复，不读正文/摘要
      return ws === '' ? '【叮】有回复' : `【叮】${ws}有回复`;
    case 'task-error':
      // 失败提醒：只说哪个工作区任务失败，不带摘要/任务名
      return ws === '' ? '【咚】任务失败' : `【咚】${ws}任务失败`;
    default:
      return parts.summary;
  }
}

/** 一句话摘要兜底文本（LLM 不可用/空输入）。 */
const NO_SUMMARY = '（无摘要）';

// ─────────────────────────── 引擎 ───────────────────────────

/** 宿主 sessionController.list() 的一条摘要（0.2+；跨工作区全量）。 */
export interface ExternalSessionSummary {
  readonly sessionId: string;
  readonly cwd?: string;
  readonly running?: boolean;
  readonly blank?: boolean;
  readonly updatedAt?: number;
  readonly parentSessionId?: string;
  readonly origin?: 'subagent';
  /** 标题（宿主从投影缓存补的；缺省时客户端会用 cwd 兜底）。 */
  readonly sessionTitle?: string;
  /**
   * 直接从 `sessionController.list()` 的 projection 里拿到的标题
   * （`projections.values.title`，'title' 投影就是 `session/title` 的最新值）。
   * 这条不依赖文件系统，优先于缓存。
   */
  readonly projectedTitle?: string;
}

/** 跨工作区补卡上限：手机上药丸不能无限长。 */
const EXTERNAL_CARD_CAP = 40;

/** 2.0 会话卡片内部状态（host 维护）。 */
interface SessionCardState {
  readonly sessionId: string;
  status: SessionCardStatus;
  workspaceTitle?: string;
  sessionTitle?: string;
  readonly createdAt: number;
  updatedAt: number;
  conclusionAt?: number;
  hasIntermediate?: boolean;
}

/**
 * 全局插播反馈引擎（host 决策 + 编排层）。
 *
 * 线程模型：事件处理器（session/event、onJobDone、questions wrap）只做
 * 「分类 → 去重 → 入队」；真正的播报由 {@link tick} 串行循环驱动（一次一条，
 * 等 `completeSpeech()` 后再播下一条），避免并发 speak 互相踩踏。所有公开
 * 方法可安全地从任意事件上下文调用。
 */
export class FeedbackEngine {
  /** 队列：按优先级降序、同优先级 FIFO（pending + deferred + speaking）。 */
  private queue: Announcement[] = [];
  /** 去重表：dedupeKey → 最近事件时间（ms）。 */
  private readonly recent = new Map<string, number>();
  /** 最近已播历史（UI 用）。 */
  private readonly history: AnnouncementView[] = [];
  /** 2.0 会话卡片映射：sessionId → 卡片状态（1:1）。 */
  private readonly cards = new Map<string, SessionCardState>();
  /** 由跨工作区 seed 创建的卡片（不是事件流建的），用于过时清理。 */
  private readonly seededCards = new Set<string>();
  /** 用户 × 掉的 seed 卡：sessionId → 关闭时间（抑制期内不再补回）。 */
  private readonly dismissedSeeds = new Map<string, number>();
  /** 正在播报的项。 */
  private active: Announcement | null = null;
  /** tick 是否正在执行（串行闸）。 */
  private busy = false;
  /** 为插播暂停了当前正文（播完需恢复）。 */
  private pausedMain = false;
  /** 当前插播播完等待器（completeSpeech/interruptCurrent 收尾）。 */
  private speechWaiter: { itemId: string; resolve: (ok: boolean) => void } | null = null;
  /** barge-in 代际令牌（每轮 tick 捕获，感知打断）。 */
  private interruptSeq = 0;
  /** 会话标题缓存（session/title 事件）。 */
  private readonly sessionTitles = new Map<string, string>();
  /** 会话最近 assistant 文本（turn/end 时取摘要源）。 */
  private readonly assistantText = new Map<string, string>();
  /** 工作区标题缓存（sessionId → workspaceTitle）。 */
  private readonly workspaceCache = new Map<string, string>();
  /**
   * 列表投影里的标题（sessionId → title）。
   *
   * 来源是 `sessionController.list()` 每条 summary 的 `projections.values.title`
   * —— 不碰文件系统，比读投影缓存可靠。seed 每轮都会刷新（包括当前会话，
   * 即使它不建卡）。
   */
  private readonly listTitles = new Map<string, string>();
  /** 客户端上报的「正在听」会话。 */
  private activeSessionId: string | undefined;
  /**
   * 正在执行中的 turn（`turn/start` 置位；`turn/end` / 对账 / 会话销毁清除）。
   *
   * 用于「提问 → 用户回答 → 恢复执行」：ask_user / questions 把卡片置成
   * question（当前会话还会被压成 normal），但「已回答」不是一个事件，只有
   * 之后的工具调用 / 工具返回 / 中间输出会到达。没有这个集合就分不清
   * 「turn 已结束后的 normal」和「turn 进行中提问被压成的 normal」，卡片会
   * 一直停在「已读」，直到 turn/end。
   */
  private readonly openTurns = new Set<string>();
  /** 冷却到期/去重窗口到期的重查定时器。 */
  private nextTimer: ReturnType<typeof setTimeout> | undefined;
  private seq = 0;

  constructor(private readonly deps: FeedbackDeps) {}

  /** 释放定时器（插件卸载）。 */
  dispose(): void {
    if (this.nextTimer !== undefined) {
      clearTimeout(this.nextTimer);
      this.nextTimer = undefined;
    }
  }

  // ── 只读访问 ──

  /** 当前「正在听」的会话 id（客户端上报；undefined = 未知）。 */
  get currentSession(): string | undefined {
    return this.activeSessionId;
  }

  /** 快照（/dingo.feedback 与 /dingo status 共用）。 */
  snapshot(): FeedbackSnapshot {
    const cfg = this.deps.config;
    return {
      enabled: cfg.enabled,
      dnd: cfg.dnd,
      confirmNeverSilent: cfg.confirmNeverSilent,
      dedupeWindowMs: cfg.dedupeWindowMs,
      quietNow: isQuietNow(cfg.quietHours, this.now()),
      activeSessionId: this.activeSessionId,
      queue: this.queue.map((item) => toView(item)),
      history: [...this.history],
      cards: this.cardViews(),
      archivedSessionIds: [...(this.deps.archivedSessionIds?.() ?? [])],
      lastSpoken: this.history[0],
      toneStyle: cfg.toneStyle ?? 'soft',
    };
  }

  /** 队列（含 deferred/speaking）按优先级序的视图。 */
  pendingViews(): readonly AnnouncementView[] {
    return this.queue.map((item) => toView(item));
  }

  // ── 2.0 会话卡片 ──

  /**
   * 跨工作区种子（DSH 0.2+）：把宿主 `sessionController.list()` 里「引擎还没见过」
   * 的会话补进卡片。
   *
   * 宿主事件本身是全进程的，所以这一层补的是**事件流覆盖不到的那部分**：
   * 插件加载 / DSH 重启前就已开始或刚结束、不会再有新事件的会话。
   *
   * 只补有意义的：running 一律补；刚结束 10 分钟内的记成「待阅读」；
   * 其余留给事件驱动。上限 {@link EXTERNAL_CARD_CAP} 张。
   *
   * 同时做两件清理，避免"永久绿点"和"× 关不掉"：
   * - seed 出来的卡在宿主清单里消失（归档/删除）或已回答超过
   *   {@link SEEDED_ANSWERED_TTL_MS} → 移除；
   * - 用户 × 掉的 seed 卡在 {@link SEEDED_DISMISS_TTL_MS} 内不再补回。
   * @param items - 宿主会话摘要列表。
   */
  seedExternalSessions(items: readonly ExternalSessionSummary[]): void {
    const now = this.now();
    const answeredCutoff = now - 10 * 60_000;
    const present = new Set<string>();
    for (const item of items) {
      if (!item || typeof item.sessionId !== 'string' || item.sessionId === '') continue;
      present.add(item.sessionId);
      // 标题先记下来（不建卡也要记：当前会话就是被跳过的那个）
      const projected = item.projectedTitle ?? item.sessionTitle;
      if (projected !== undefined && projected !== '') this.listTitles.set(item.sessionId, projected);
      if (item.sessionId === this.activeSessionId) continue;
      if (item.parentSessionId !== undefined || item.origin === 'subagent' || item.blank === true) continue;
      const existing = this.cards.get(item.sessionId);
      if (existing !== undefined) {
        // 已在清单里：只刷新标题（DSH 自动改名 / 你手动改名后，药丸要跟着变）。
        // 状态一律以事件流为准，这里不动，避免把「已看过」又翻回未读。
        if (item.sessionTitle !== undefined && existing.sessionTitle !== item.sessionTitle) {
          existing.sessionTitle = item.sessionTitle;
        }
        continue;
      }
      // 用户刚 × 掉：下一个活动周期之前不再补回（否则看起来"关闭不好使"）。
      const dismissedAt = this.dismissedSeeds.get(item.sessionId);
      if (dismissedAt !== undefined) {
        if (now - dismissedAt < SEEDED_DISMISS_TTL_MS) continue;
        this.dismissedSeeds.delete(item.sessionId);
      }
      if (!item.running && (typeof item.updatedAt !== 'number' || item.updatedAt < answeredCutoff)) continue;
      if (this.cards.size >= EXTERNAL_CARD_CAP) break;
      const status: SessionCardStatus = item.running ? 'running' : 'answered';
      this.seededCards.add(item.sessionId);
      this.cards.set(item.sessionId, {
        sessionId: item.sessionId,
        status,
        workspaceTitle: item.cwd ? basename(item.cwd) : undefined,
        sessionTitle: item.sessionTitle ?? this.sessionTitles.get(item.sessionId),
        createdAt: now,
        updatedAt: now,
        conclusionAt: status === 'answered' ? (item.updatedAt ?? now) : undefined,
      });
    }
    // seed 卡的过时清理：宿主清单里没了（归档/删除）→ 移除；
    // 一直是「待阅读」超过 TTL（跨窗口记着的旧提醒）→ 也移除，别让绿点计数永久挂着。
    for (const sessionId of [...this.seededCards]) {
      const card = this.cards.get(sessionId);
      if (card === undefined) {
        this.seededCards.delete(sessionId);
        continue;
      }
      const gone = !present.has(sessionId);
      const stale = card.status === 'answered'
        && now - (card.conclusionAt ?? card.updatedAt) > SEEDED_ANSWERED_TTL_MS;
      if (gone || stale) {
        this.cards.delete(sessionId);
        this.seededCards.delete(sessionId);
      }
    }
    // dismiss 抑制表本身也要有过期清理，避免长跑进程里无界增长。
    for (const [sessionId, at] of this.dismissedSeeds) {
      if (now - at >= SEEDED_DISMISS_TTL_MS) this.dismissedSeeds.delete(sessionId);
    }
  }

  /**
   * 会话卡片快照：三组顺序——需关注（answered/question/error）→ 执行中（running）
   * → 已看过（normal）。正常卡片若已完成超过 1 小时则自动隐藏。
   */
  cardViews(): readonly SessionCardView[] {
    const now = this.now();
    // 归档会话不参与任何卡片/计数：归档 = 用户已经明确"不想再被它提醒"。
    // 过滤放在唯一的出口处，seed 卡、事件卡、当前会话卡一视同仁；取消归档
    // 后同一张卡原地复活（卡片数据没删，只是不展示），不需要补事件。
    const archived = new Set(this.deps.archivedSessionIds?.() ?? []);
    const swarmOwners = new Set<string>();
    const swarmWaveCounts = new Map<string, number[]>();
    for (const batch of this.deps.resolveTaskswarm?.() ?? []) {
      if (!batch.ownerSessionId || batch.phase === 'aborted' || batch.phase === 'complete') continue;
      swarmOwners.add(batch.ownerSessionId);
      const byWave = new Map<number, number>();
      for (const lane of batch.lanes ?? []) {
        if (lane.phase !== 'pending' && lane.phase !== 'running' && lane.phase !== 'review' && lane.phase !== 'conflict') continue;
        const wave = lane.wave ?? 1;
        byWave.set(wave, (byWave.get(wave) ?? 0) + 1);
      }
      const counts = [...byWave.entries()].sort((a, b) => a[0] - b[0]).map(([, count]) => count);
      swarmWaveCounts.set(batch.ownerSessionId, counts);
    }
    // 标题兜底：任何来源的卡片（事件卡 / seed 卡 / 当前会话卡）都补一次。
    // 缓存读有 mtime 判断，轮询每 3 秒调一次也不心疼。
    for (const card of this.cards.values()) {
      if (card.sessionTitle !== undefined && card.sessionTitle !== '') continue;
      const fromList = this.listTitles.get(card.sessionId);
      const cached = fromList ?? this.deps.resolveCachedSessionTitle?.(card.sessionId);
      if (cached !== undefined && cached !== '') card.sessionTitle = cached;
    }
    const views = [...this.cards.values()]
      .filter((card) => !archived.has(card.sessionId))
      .filter((card) => card.status !== 'normal' || now - (card.conclusionAt ?? card.updatedAt) < CARD_HIDE_AFTER_SEEN_MS || swarmOwners.has(card.sessionId))
      .map((card) => ({
        sessionId: card.sessionId,
        status: card.status,
        workspaceTitle: card.workspaceTitle,
        sessionTitle: card.sessionTitle,
        createdAt: card.createdAt,
        updatedAt: card.updatedAt,
        conclusionAt: card.conclusionAt,
        hasIntermediate: card.hasIntermediate,
        hasSwarm: swarmOwners.has(card.sessionId),
        swarmWaveCounts: swarmWaveCounts.get(card.sessionId) ?? [],
      }));
    views.sort((a, b) => {
      const group = (status: SessionCardStatus): number => {
        if (status !== 'running' && status !== 'normal') return 0; // 需关注
        if (status === 'running') return 1;
        return 2; // normal
      };
      const ga = group(a.status);
      const gb = group(b.status);
      if (ga !== gb) return ga - gb;
      if (ga === 0 || ga === 2) {
        return (a.conclusionAt ?? a.updatedAt) - (b.conclusionAt ?? b.updatedAt);
      }
      return a.createdAt - b.createdAt;
    });
    return views;
  }

  /** 会话销毁/删除 → 移除对应卡片（2.0 生命周期）。 */
  removeSession(sessionId: string): void {
    this.cards.delete(sessionId);
    this.openTurns.delete(sessionId);
    this.seededCards.delete(sessionId);
    this.dismissedSeeds.delete(sessionId);
    this.sessionTitles.delete(sessionId);
    this.assistantText.delete(sessionId);
    this.workspaceCache.delete(sessionId);
  }

  /**
   * × 关闭：仅移除本次卡片，下次状态变化重新出现。
   *
   * seed 出来的卡要额外记一笔关闭时间——它是 host 每 5 秒从会话清单里"重新发现"
   * 的，不记的话下一次 seed 就把它加回来了。
   */
  dismissCard(sessionId: string | undefined): boolean {
    if (sessionId === undefined) return false;
    if (this.seededCards.has(sessionId)) {
      this.dismissedSeeds.set(sessionId, this.now());
      this.seededCards.delete(sessionId);
    }
    return this.cards.delete(sessionId);
  }

  /**
   * 状态对账：宿主报告该会话已不再运行（agent idle / 已销毁），但卡片仍停在
   * 「执行中」——说明那一轮的 turn/end 事件缺失（中断/崩溃）。把卡片降级为
   * 结束态，防止永远转圈。
   *
   * 正常流程中 turn/end 先于 agent/status(idle) 到达，此时卡片已非 running，
   * 本方法为空操作；直连网关（codex/pi）会话 idle 先行时，随后的 turn/end
   * 会把卡片改写为正确的回答/提问/异常态，中间瞬态不可观察。
   */
  reconcileCard(sessionId: string): void {
    // agent 已 idle：这一轮不会再有执行事件，别让迟到的 tool/result 把卡片翻回执行中。
    this.openTurns.delete(sessionId);
    const card = this.cards.get(sessionId);
    if (card === undefined || card.status !== 'running') return;
    card.status = 'normal';
    card.updatedAt = this.now();
    card.conclusionAt = this.now();
    this.deps.logger?.(`[feedback] reconcile stale running card for "${sessionId}" -> normal (agent no longer running)`);
  }

  /** 用户看过结论态：有答案/有疑问/有异常 → 正常（已看过）。 */
  markSeen(sessionId: string | undefined): boolean {
    if (sessionId === undefined) return false;
    const card = this.cards.get(sessionId);
    if (!card || card.status === 'running' || card.status === 'normal') return false;
    card.status = 'normal';
    card.updatedAt = this.now();
    return true;
  }

  /**
   * 提问被回答 / 审批被处理后，把卡片从「待回答 / 已读」拉回「执行中」。
   *
   * 只有 turn 仍在执行时才算数（{@link openTurns}），否则会把上一轮的结论态
   * 翻成假执行中。`answered` / `error` 是 turn/end 写的结论态，等下一轮
   * turn/start 再变，不在这里复活。
   */
  private resumeRunning(sessionId: string): void {
    if (!this.openTurns.has(sessionId)) return;
    const card = this.cards.get(sessionId);
    if (card === undefined || card.status === 'running') return;
    if (card.status === 'answered' || card.status === 'error') return;
    this.setCardStatus(sessionId, 'running');
  }

  /** 设置/更新一张卡片的状态（不存在则创建；执行态清除结论时间）。 */
  private setCardStatus(sessionId: string, status: SessionCardStatus): void {
    const now = this.now();
    const existing = this.cards.get(sessionId);
    // 当前正在查看的对话完成/提问后，用户已经在看，直接视为「正常」（已看过）。
    const effectiveStatus = status !== 'running' && sessionId === this.activeSessionId ? 'normal' : status;
    if (existing) {
      existing.status = effectiveStatus;
      existing.updatedAt = now;
      existing.conclusionAt = status === 'running' ? undefined : now;
      if (status === 'running') existing.hasIntermediate = false;
      return;
    }
    this.cards.set(sessionId, {
      sessionId,
      status: effectiveStatus,
      createdAt: now,
      updatedAt: now,
      conclusionAt: status === 'running' ? undefined : now,
      hasIntermediate: false,
    });
  }

  /** 会话标题/工作区标题已知时补到卡片上（不创建卡片）。 */
  private updateCardMeta(sessionId: string, patch: { workspaceTitle?: string; sessionTitle?: string }): void {
    const card = this.cards.get(sessionId);
    if (!card) return;
    if (patch.workspaceTitle !== undefined) card.workspaceTitle = patch.workspaceTitle;
    if (patch.sessionTitle !== undefined) card.sessionTitle = patch.sessionTitle;
    card.updatedAt = this.now();
  }

  /** 异步解析工作区标题并补到卡片上（不阻塞事件处理）。 */
  private async updateCardWorkspace(sessionId: string, cwd?: string): Promise<void> {
    const title = await this.resolveWorkspaceTitle(sessionId, cwd);
    if (title) this.updateCardMeta(sessionId, { workspaceTitle: title });
  }

  // ── 事件入口（五事件源） ──

  /**
   * `session/event` 处理器（FR-6.1：turn/end + assistant/message → task-done；
   * approval/asked → need-confirm；session/title 记标题缓存）。
   *
   * 2.0 同时维护会话 1:1 卡片状态：turn/start → 执行中；
   * turn/end / approval / ask_user / questions → 对应结论态。
   * 提问被回答后由 tool/result、assistant/message、tool/call 拉回执行中
   * （「已回答」不是事件，不补这一步卡片会一直停在已读/疑问）。
   */
  handleSessionEvent(session: { id: string; header?: { cwd?: string; origin?: string }; meta?: { origin?: string; cwd?: string } }, event: SessionEventLike): void {
    if (!this.deps.config.enabled) return;
    // 子代理/Worker 会话不应出现在用户卡片清单里，也不应触发提醒。
    if (isTaskSwarmWorkerSession(session)) return;
    const sessionId = String(session.id);
    switch (event.type) {
      case 'session/title': {
        const title = (event as SessionEventLike & { data?: { title?: string } }).data?.title;
        if (title) {
          this.sessionTitles.set(sessionId, title);
          this.updateCardMeta(sessionId, { sessionTitle: title });
        }
        return;
      }
      case 'turn/start': {
        this.openTurns.add(sessionId);
        this.setCardStatus(sessionId, 'running');
        void this.updateCardWorkspace(sessionId, session.header?.cwd);
        return;
      }
      case 'assistant/message': {
        // agent 又开始产出（提问被回答后的第一个信号可能是中间输出）→ 恢复执行中。
        this.resumeRunning(sessionId);
        // 生产形状（dsh-session）：{ type, data: { turn, step, message, usage? } }
        // —— 消息本体在 event.data.message；兼容旧形状 event.message（测试/旧事件）。
        const record = event as SessionEventLike & {
          data?: { message?: { content?: unknown } };
          message?: { content?: unknown };
        };
        const message = record.data?.message ?? record.message;
        const text = extractMessageText(message?.content);
        if (text) {
          this.assistantText.set(sessionId, text);
          // 执行中已产生中间输出：标记 hasIntermediate，供 UI 区分“有内容但未完成”。
          const card = this.cards.get(sessionId);
          if (card && card.status === 'running') card.hasIntermediate = true;
        }
        return;
      }
      case 'turn/end': {
        this.openTurns.delete(sessionId);
        const reason = (event as SessionEventLike & { data?: { reason?: { kind?: string } } }).data?.reason;
        const kind = reason?.kind;
        if (kind === 'completed') {
          // 当前对话的 turn/end 同样提醒（own 项：只播当/当当提示音、不显示卡片）。
          // 过程中间回复（assistant/message）不提醒——只有 turn/end（最终回复）
          // 或提问（approval/ask_user/questions）才算"需要你注意"。
          const text = this.assistantText.get(sessionId) ?? '';
          // 含疑问/请求确认 → "需回答"（当当 2 声），否则 "有回复"（当 1 声）
          if (isQuestionText(text)) {
            this.setCardStatus(sessionId, 'question');
            void this.updateCardWorkspace(sessionId, session.header?.cwd);
            void this.announceNeedConfirm(sessionId, text || '有新内容需要你回答', 'session/turn-end');
          } else {
            this.setCardStatus(sessionId, 'answered');
            void this.updateCardWorkspace(sessionId, session.header?.cwd);
            void this.announceTaskDone(sessionId, session.header?.cwd, text, 'session/turn-end');
          }
        } else {
          // aborted / error / max-tokens / blocked / interrupted → 异常结束
          this.setCardStatus(sessionId, 'error');
          void this.updateCardWorkspace(sessionId, session.header?.cwd);
        }
        return;
      }
      case 'approval/asked': {
        const data = (event as SessionEventLike & { data?: { toolName?: string; reason?: string } }).data;
        // 需回答类：当前对话也提醒（用户要看对话里的审批请求；broadcast 只处理文本回复）
        const summary = data?.toolName ? `${data.toolName}${data.reason ? `：${data.reason}` : ''}` : (data?.reason ?? '工具调用');
        this.setCardStatus(sessionId, 'question');
        void this.updateCardWorkspace(sessionId, session.header?.cwd);
        void this.announceNeedConfirm(sessionId, summary, 'approval');
        return;
      }
      case 'approval/decided': {
        // 用户已处理审批，agent 继续执行 → 回到执行中（若尚未 turn/end）
        this.setCardStatus(sessionId, 'running');
        void this.updateCardWorkspace(sessionId, session.header?.cwd);
        return;
      }
      case 'tool/call': {
        // 工具调用 = agent 在继续执行（提问被回答后也可能先出现工具调用）。
        this.resumeRunning(sessionId);
        // dsh-tool-ask-user / ask_user 工具：向用户提问 → 需回答提醒（当前对话也提醒）
        const tool = String((event as SessionEventLike & { data?: { name?: string } }).data?.name ?? '').toLowerCase();
        if (/ask[_-]?user/.test(tool)) {
          this.setCardStatus(sessionId, 'question');
          void this.updateCardWorkspace(sessionId, session.header?.cwd);
          void this.announceNeedConfirm(sessionId, '有新问题需要你回答', 'tool-ask-user');
        }
        return;
      }
      case 'tool/result': {
        // 工具返回 = agent 已恢复执行（审批/提问被回答后最常见的第一种信号）。
        this.resumeRunning(sessionId);
        return;
      }
      default:
        return;
    }
  }

  /** jobs 域 settled 处理器（FR-6.1：completed → task-done；failed → task-error）。 */
  handleJobSettled(snapshot: JobSnapshotLike): void {
    if (!this.deps.config.enabled) return;
    const sessionId = typeof snapshot.ownerSession === 'string' ? snapshot.ownerSession : undefined;
    if (sessionId !== undefined && this.isOwnSession(sessionId)) return;
    const label = snapshot.label ?? snapshot.detail ?? '后台任务';
    if (snapshot.status === 'completed') {
      void this.announceTaskDone(sessionId, undefined, label, 'jobs');
    } else if (snapshot.status === 'failed') {
      if (sessionId !== undefined) {
        this.setCardStatus(sessionId, 'error');
        void this.updateCardWorkspace(sessionId);
      }
      void this.announceTaskError(sessionId, label, snapshot.detail ?? '任务执行失败', 'jobs');
    }
    // killed → 不播
  }

  /** questions 域 ask() 处理器（need-confirm，最高优先级；当前对话也提醒）。 */
  handleQuestionAsked(input: { sessionId?: string; questions: readonly { text?: string; title?: string }[] }): void {
    if (!this.deps.config.enabled) return;
    const sessionId = input.sessionId;
    const first = input.questions[0];
    const summary = first?.text?.trim() || first?.title?.trim() || '有新问题需要你回答';
    if (sessionId !== undefined) {
      this.setCardStatus(sessionId, 'question');
      void this.updateCardWorkspace(sessionId);
    }
    void this.announceNeedConfirm(sessionId, summary, 'questions');
  }

  /**
   * 通用入队入口（普通播报/其它事件源；与五事件源共用分类/去重/DND 逻辑）。
   * `normal` 为最低优先级（FR-6.3 普通播报 tier）。
   */
  announce(category: FeedbackCategory, options: {
    sessionId?: string;
    workspaceTitle?: string;
    sessionTitle?: string;
    summary: string;
    source?: string;
  }): void {
    if (!this.deps.config.enabled) return;
    this.enqueue({
      category,
      workspaceTitle: options.workspaceTitle,
      sessionTitle: options.sessionTitle,
      summary: options.summary,
      source: options.source ?? 'manual',
      sessionId: options.sessionId,
    });
  }

  /**
   * 重查队列并尝试播报（供 RPC status / 定时器 / 测试在 DND 解除、静音时段结束后
   * 主动驱动；生产由 {@link scheduleRecheck} 定时器兜底）。
   */
  recheck(): void {
    this.requeueDeferred();
    this.scheduleRecheck();
    void this.tick();
  }

  // ── 状态入口（RPC / 命令 / 客户端） ──

  /** 客户端上报「正在听的会话」（别会话判定用）。 */
  setActiveSession(sessionId: string | undefined): void {
    this.activeSessionId = sessionId === '' ? undefined : sessionId;
    // 2.0：用户已进入该对话 = 已看过；结论态自动变「正常」（执行中除外）
    if (this.activeSessionId !== undefined) this.markSeen(this.activeSessionId);
  }

  /** `/dingo dnd on|off`：切换免打扰（任务类静音、确认类仍播）。 */
  setDnd(value: boolean): boolean {
    this.deps.config.dnd = value;
    if (!value) {
      this.requeueDeferred(); // 关闭 DND → 补播被静音的项
      void this.tick();
    }
    return this.deps.config.dnd;
  }

  /** 丢弃一条队列项（UI 关闭卡片）。 */
  dismiss(id: string): boolean {
    const index = this.queue.findIndex((item) => item.id === id);
    if (index < 0) return false;
    this.queue.splice(index, 1);
    return true;
  }

  /** 重播一条已播项（UI）。 */
  replay(id: string): boolean {
    const base = this.queue.find((item) => item.id === id) ?? this.history.find((item) => item.id === id);
    if (!base) return false;
    this.insertAtTierHead(fromView(base));
    void this.tick();
    return true;
  }

  /**
   * 客户端上报：当前插播已播完（`/dingo.feedback {action:'spoken'}`）。
   * 引擎据此恢复正文（若插播前暂停过）并播下一条。
   */
  completeSpeech(itemId?: string): void {
    const waiter = this.speechWaiter;
    if (!waiter) return;
    if (itemId !== undefined && waiter.itemId !== itemId) return; // 迟到的过期上报
    this.speechWaiter = null;
    waiter.resolve(true);
  }

  /**
   * barge-in 停止钩子（T-6 interrupt 调用；也可由客户端 `/dingo.feedback
   * {action:'interrupt'}` 触发）：停止当前插播，该项由 tick 放回队列头
   * （保留可重播，冷却后重播）。
   */
  interruptCurrent(): void {
    if (this.active === null && this.speechWaiter === null) return;
    this.interruptSeq += 1;
    this.pausedMain = false; // barge-in 已整体停止播报，放弃恢复义务
    this.deps.audio.stop();
    const waiter = this.speechWaiter;
    this.speechWaiter = null;
    waiter?.resolve(false);
  }

  // ── 内部：分类 → 去重 → 入队 ──

  private async announceTaskDone(sessionId: string | undefined, cwd: string | undefined, replyText: string, source: string): Promise<void> {
    const workspaceTitle = await this.resolveWorkspaceTitle(sessionId, cwd);
    const sessionTitle = sessionId ? await this.resolveSessionTitleCache(sessionId) : undefined;
    this.enqueue({
      category: 'task-done',
      workspaceTitle,
      sessionTitle,
      // 内容指纹：用回复文本区分"不同任务完成"（播报文本不受影响——
      // task-done 只播"有回复"，不读 summary）
      summary: replyText,
      source,
      sessionId,
    });
  }

  private async announceTaskError(sessionId: string | undefined, name: string, detail: string, source: string): Promise<void> {
    const workspaceTitle = sessionId ? await this.resolveWorkspaceTitle(sessionId) : undefined;
    this.enqueue({
      category: 'task-error',
      workspaceTitle,
      sessionTitle: sessionId ? await this.resolveSessionTitleCache(sessionId) : undefined,
      name,
      summary: detail || NO_SUMMARY,
      source,
      sessionId,
    });
  }

  private async announceNeedConfirm(sessionId: string | undefined, summary: string, source: string): Promise<void> {
    // 当前对话的需回答：不带工作区名（用户正看着对话，说"需回答"即可）；
    // 非当前对话才带"XX工作区"（用户不知道是哪个工作区）
    const isCurrent = sessionId !== undefined && this.activeSessionId === sessionId;
    const workspaceTitle = sessionId !== undefined && !isCurrent
      ? await this.resolveWorkspaceTitle(sessionId)
      : undefined;
    this.enqueue({
      category: 'need-confirm',
      workspaceTitle,
      sessionTitle: sessionId ? await this.resolveSessionTitleCache(sessionId) : undefined,
      summary,
      source,
      sessionId,
    });
  }

  /** 入队请求（分类 + 模板 + 去重 + 优先级插入）。 */
  private enqueue(request: {
    category: FeedbackCategory;
    workspaceTitle?: string;
    sessionTitle?: string;
    summary: string;
    name?: string;
    source: string;
    sessionId?: string;
  }): void {
    const now = this.now();
    const key = dedupeKey(request.sessionId, request.category, request.summary);
    // 10s 去重：同会话同内容窗口内 → 吞掉（不重复提示；窗口顺延）。
    // 不同内容（不同摘要）不受影响，各自提示。
    if (this.isDuplicate(key, now)) {
      this.recent.set(key, now); // 滑动窗口：连续轰炸时窗口顺延
      return;
    }
    this.recent.set(key, now);
    this.pruneRecent(now);

    const item: Announcement = {
      id: `ann-${++this.seq}`,
      category: request.category,
      priority: FEEDBACK_PRIORITY[request.category],
      tone: FEEDBACK_TONE[request.category],
      text: '',
      dedupeKey: key,
      sessionId: request.sessionId,
      // 当前对话（客户端上报的正在查看会话）：只播提示音、不显示卡片
      own: request.sessionId !== undefined && request.sessionId === this.activeSessionId,
      workspaceTitle: request.workspaceTitle,
      sessionTitle: request.sessionTitle,
      name: request.name,
      source: request.source,
      createdAt: now,
      replayAt: 0,
      replayCount: 0,
      replayable: request.category !== 'normal',
      state: 'pending',
    };
    item.text = this.renderText(item, request.summary);
    this.insert(item);
    this.deps.onEnqueue?.(toView(item));
    this.scheduleRecheck();
    this.deps.logger?.(`[feedback] enqueue ${request.category} (${request.source}): ${item.text}`);
    void this.tick();
  }

  /** 最早 pending 项冷却到期时重查队列（生产兜底：无新事件也要能补播）。 */
  private scheduleRecheck(): void {
    const now = this.now();
    let earliest = Infinity;
    for (const item of this.queue) {
      if (item.state === 'pending' && item.replayAt > now) earliest = Math.min(earliest, item.replayAt);
    }
    // 静音时段结束：deferred 项没有别的事件能唤醒它（DND 有 setDnd 兜着，
    // quietHours 只会"自然到点"），必须自己定一个闹钟，否则不会"结束后补播"。
    if (this.queue.some((item) => item.state === 'deferred')) {
      const quietEnd = quietEndAt(this.deps.config.quietHours, now);
      if (quietEnd !== undefined) earliest = Math.min(earliest, quietEnd);
    }
    if (!Number.isFinite(earliest)) return;
    if (this.nextTimer !== undefined) clearTimeout(this.nextTimer);
    const delay = Math.max(earliest - now, 10);
    this.nextTimer = setTimeout(() => {
      this.nextTimer = undefined;
      this.requeueDeferred();
      this.scheduleRecheck();
      void this.tick();
    }, delay);
    this.nextTimer.unref?.();
  }

  private renderText(item: Announcement, summary: string): string {
    return formatAnnouncement(item.category, {
      workspaceTitle: item.workspaceTitle,
      sessionTitle: item.sessionTitle,
      name: item.name,
      summary,
    });
  }

  // ── 队列 ──

  /** 插入（优先级降序；同优先级 FIFO —— 插到同 tier 末尾）。 */
  private insert(item: Announcement): void {
    const index = this.queue.findIndex((existing) => existing.priority < item.priority);
    if (index === -1) this.queue.push(item);
    else this.queue.splice(index, 0, item);
  }

  /** 放回同 tier 头部（barge-in 重播优先）。 */
  private insertAtTierHead(item: Announcement): void {
    const index = this.queue.findIndex((existing) => existing.priority <= item.priority);
    if (index === -1) this.queue.push(item);
    else this.queue.splice(index, 0, item);
  }

  private isDuplicate(key: string, now: number): boolean {
    const last = this.recent.get(key);
    if (last === undefined) return false;
    return now - last < this.deps.config.dedupeWindowMs;
  }

  private pruneRecent(now: number): void {
    for (const [key, ts] of this.recent) {
      if (now - ts >= this.deps.config.dedupeWindowMs) this.recent.delete(key);
    }
  }

  /** DND/静音时段闸：该分类是否应静音（确认类默认永不静音）。 */
  private shouldSilence(category: FeedbackCategory): boolean {
    if (category === 'need-confirm') {
      // 确认类：默认永不静音；只有显式 dnd + confirmNeverSilent=false 才静音
      return this.deps.config.dnd && !this.deps.config.confirmNeverSilent;
    }
    return this.deps.config.dnd || isQuietNow(this.deps.config.quietHours, this.now());
  }

  /** DND/静音时段解除后：把 deferred 项恢复为 pending（立即可播，无需冷却）。 */
  private requeueDeferred(): void {
    const now = this.now();
    if (this.deps.config.dnd || isQuietNow(this.deps.config.quietHours, now)) return;
    for (const item of this.queue) {
      if (item.state === 'deferred') {
        item.state = 'pending';
        item.replayAt = now;
      }
    }
  }

  /** 下一条可播项：pending 且（非 DND 静音分类）且冷却已过。 */
  private peekSpeakable(): Announcement | undefined {
    const now = this.now();
    for (const item of this.queue) {
      if (item.state !== 'pending') continue;
      if (item.replayAt > now) continue;
      if (this.shouldSilence(item.category)) {
        // 任务类静音：标记 deferred（只入队不发声，恢复后补播）
        item.state = 'deferred';
        continue;
      }
      return item;
    }
    return undefined;
  }

  // ── 播报循环 ──

  /**
   * 串行播报循环：暂停正文（如需）→ 提示音 → 播插播 → 等播完（completeSpeech）
   * → 恢复正文 → 下一条。barge-in（interruptCurrent）→ 该项放回队列头，冷却后重播。
   */
  private async tick(): Promise<void> {
    if (this.busy) return;
    // 用户正在说话（T-6 置 listening）→ 不插播（等说完再补）
    if (this.deps.audio.state() === 'listening') return;
    const item = this.peekSpeakable();
    if (!item) {
      // 可能刚把项标成 deferred（DND/静音时段）：这里必须补一次唤醒检查，
      // 否则 quietHours 结束后没有事件能把它叫醒，也就不会"结束后补播"。
      this.scheduleRecheck();
      return;
    }
    this.busy = true;
    const myToken = this.interruptSeq;
    try {
      const state = this.deps.audio.state();
      const mainSpeaking = state === 'speaking' || state === 'broadcasting';
      if (mainSpeaking) {
        this.deps.audio.pause();
        this.pausedMain = true;
      }
      item.state = 'speaking';
      this.active = item;
      this.deps.audio.playTone(item.tone);
      if (this.interruptSeq !== myToken) throw new FeedbackInterruptedError();
      this.deps.audio.speak(item.text);
      if (this.deps.autoCompleteSpeech) queueMicrotask(() => this.completeSpeech(item.id));
      const ok = await this.waitSpeech(item);
      if (!ok) {
        // barge-in：队列保留可重播。项仍在队列中（peekSpeakable 不移除），
        // 只改状态 + 冷却；不要重新插入（否则重复）。
        this.pausedMain = false;
        if (this.active === item) {
          item.state = 'pending';
          item.replayCount += 1;
          item.replayAt = this.now() + REPLAY_BACKOFF_MS;
          if (item.replayCount > MAX_REPLAY_COUNT) {
            this.removeFromQueue(item.id); // 超限丢弃（防死循环）
            this.deps.logger?.(`[feedback] drop ${item.id} after ${item.replayCount} interruptions`);
          } else {
            this.scheduleRecheck();
          }
        }
      } else if (this.active === item) {
        // 播完：记为 spoken，从队列移除（历史已留），恢复正文（若之前暂停过）
        item.state = 'spoken';
        this.deps.logger?.(`[feedback] spoken ${item.id}`);
        this.pushHistory(item);
        this.removeFromQueue(item.id);
        this.recent.set(item.dedupeKey, this.now());
        if (this.pausedMain) {
          this.pausedMain = false;
          this.deps.audio.resume();
        }
      }
    } catch (error) {
      this.pausedMain = false;
      if (error instanceof FeedbackInterruptedError || (error instanceof Error && /interrupt/i.test(error.message))) {
        // 提示音/间隙被打断：项仍在队列中，改状态 + 冷却即可
        if (this.active === item) {
          item.state = 'pending';
          item.replayCount += 1;
          item.replayAt = this.now() + REPLAY_BACKOFF_MS;
          if (item.replayCount > MAX_REPLAY_COUNT) this.removeFromQueue(item.id);
          else this.scheduleRecheck();
        }
      } else {
        this.deps.logger?.(`[feedback] announce failed: ${String(error)}`);
      }
    } finally {
      if (this.active === item) this.active = null;
      this.busy = false;
    }
    // 本轮可能把项标成了 deferred（DND/静音时段）：补一个唤醒闹钟，
    // 静音结束后自动补播（没有新事件时也有兜底）。
    this.scheduleRecheck();
    // 继续下一条（微任务间隙，让 interrupt / 新事件有机会插入）
    void Promise.resolve().then(() => void this.tick());
  }

  /**
   * 等待当前插播播完：completeSpeech（客户端上报）→ true；interruptCurrent →
   * false；两者都未发生则按**文本长度估算的时长**超时（生产兜底：客户端未
   * 上报时不让队列卡死；T-8 接 client Playback 播完钩子后精确化）。
   */
  private waitSpeech(item: Announcement): Promise<boolean> {
    return new Promise((resolve) => {
      const timeoutMs = estimateSpeechMs(item.text);
      const timer = setTimeout(() => {
        if (this.speechWaiter?.itemId === item.id) {
          this.speechWaiter = null;
          resolve(true);
        }
      }, timeoutMs);
      timer.unref?.();
      this.speechWaiter = {
        itemId: item.id,
        resolve: (ok) => {
          clearTimeout(timer);
          resolve(ok);
        },
      };
    });
  }

  private removeFromQueue(id: string): void {
    const index = this.queue.findIndex((item) => item.id === id);
    if (index >= 0) this.queue.splice(index, 1);
  }

  // ── 内部辅助 ──

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private isOwnSession(sessionId: string): boolean {
    if (this.deps.config.announceOwnSessions) return false;
    return this.activeSessionId !== undefined && this.activeSessionId === sessionId;
  }

  private async resolveWorkspaceTitle(sessionId: string | undefined, cwd?: string): Promise<string | undefined> {
    if (sessionId === undefined) return undefined;
    const cached = this.workspaceCache.get(sessionId);
    if (cached !== undefined) return cached;
    if (!this.deps.resolveWorkspace) return undefined;
    try {
      const title = await this.deps.resolveWorkspace(sessionId, cwd);
      if (title) this.workspaceCache.set(sessionId, title);
      return title;
    } catch {
      return undefined;
    }
  }

  /** 会话标题：缓存（session/title 事件）→ resolveSessionTitle（sessions.list 投影）→ 懒缓存。 */
  private async resolveSessionTitleCache(sessionId: string): Promise<string | undefined> {
    const cached = this.sessionTitles.get(sessionId);
    if (cached !== undefined) return cached;
    if (!this.deps.resolveSessionTitle) return undefined;
    try {
      const title = await this.deps.resolveSessionTitle(sessionId);
      if (title) this.sessionTitles.set(sessionId, title);
      return title;
    } catch {
      return undefined;
    }
  }

  private pushHistory(item: Announcement): void {
    this.history.unshift(toView(item));
    if (this.history.length > HISTORY_CAP) this.history.length = HISTORY_CAP;
  }
}

/** 插播被打断（tick 内部信号；不是播报层的错误）。 */
export class FeedbackInterruptedError extends Error {
  constructor() {
    super('feedback announcement interrupted');
    this.name = 'FeedbackInterruptedError';
  }
}

// ─────────────────────────── 生产适配（T-5 状态机） ───────────────────────────

/**
 * 把 T-5 {@link VoiceStateMachine} 适配为 {@link FeedbackAudio}：
 *
 * - pause/resume/stop/speak → 机器同名方法（speak 走 'speak' 事件 → TTS 通道）；
 * - playTone → `tonePlayer.play(tone)`（缺省 no-op + log；T-8 接 client 提示音）；
 * - state() → `machine.current`。
 *
 * 播完信号不在本适配内（T-5 状态机 speak 为 fire-and-forget）：生产装配在
 * index.ts 把客户端 `/dingo.feedback {action:'spoken'}` 接到引擎
 * `completeSpeech()`；客户端播完即上报。测试注入 fake audio 或显式 completeSpeech。
 */
export interface TonePlayer {
  play(tone: ToneId): void;
}

// ─────────────────────────── 事件源接线 ───────────────────────────

/**
 * 五事件源订阅（host，index.ts 在 apply 中调用）。
 *
 * - `session/event`：别会话 `turn/end`(completed) + `assistant/message` →
 *   task-done；`approval/asked` → need-confirm；`session/title` → 标题缓存；
 * - `ctx.jobs.onJobDone`：jobs 域 settled → task-done / task-error（守卫缺失）；
 * - `ctx.userQuestions.ask` 包装：questions 域 ask() → need-confirm（守卫缺失）。
 *
 * 工作区标题解析：默认经 `ctx.apiProxy.workspace.list()` 懒缓存（loopback 权威，
 * 参照 T-3 session-ctrl 的网关姿势）；`deps.resolveWorkspace` 可覆盖（测试注入）。
 * 所有订阅随 ctx.effect 回收；返回引擎实例供 RPC / 命令共享。
 */
export interface FeedbackInstallOptions {
  readonly config: FeedbackConfig;
  readonly audio: FeedbackAudio;
  readonly logger?: (message: string) => void;
  readonly resolveWorkspace?: (sessionId: string, cwd?: string) => Promise<string | undefined>;
  readonly resolveSessionTitle?: (sessionId: string) => Promise<string | undefined>;
  /** 新提醒项入队后回调（host 发系统级通知）。 */
  readonly onEnqueue?: (item: AnnouncementView) => void;
  /** TaskSwarm 活跃批次读取器（可选）。 */
  readonly resolveTaskswarm?: () => ReadonlyArray<{ ownerSessionId?: string; phase: string; lanes?: ReadonlyArray<{ phase: string; wave?: number }> }>;
  /**
   * 会话 → 标题（同步，读宿主投影缓存）。缺省用 {@link sessionTitleFromCache}。
   *
   * 所有卡片的标题兜底都走它：事件卡没有 `session/title` 事件、`apiProxy`
   * 在 0.2 被移除、seed 又跳过当前会话，只有这里能兜住。
   */
  readonly resolveCachedSessionTitle?: (sessionId: string) => string | undefined;
  /** 已归档会话 id 读取器（缺省软取 `ctx.workspaceRegistry`）。 */
  readonly archivedSessionIds?: () => readonly string[];
}

export function installFeedback(
  ctx: Context,
  options: FeedbackInstallOptions,
): FeedbackEngine {
  const engine = new FeedbackEngine({
    audio: options.audio,
    config: options.config,
    logger: options.logger,
    resolveWorkspace: options.resolveWorkspace ?? defaultWorkspaceResolver(ctx),
    resolveSessionTitle: options.resolveSessionTitle ?? defaultSessionTitleResolver(ctx),
    onEnqueue: options.onEnqueue,
    resolveTaskswarm: options.resolveTaskswarm,
    archivedSessionIds: options.archivedSessionIds ?? (() => readArchivedSessionIds(ctx)),
    // 之前漏了这条接线：engine 拿到了 deps，但 installFeedback 没把选项透传，
    // 于是「快照时补标题」永远拿到 undefined —— 手机端就一直显示"未命名对话"。
    resolveCachedSessionTitle: options.resolveCachedSessionTitle ?? ((sessionId) => sessionTitleFromCache(sessionId)),
  });
  const logger = options.logger ?? (() => {});

  // 1) session/event（别会话完成 / approval / 标题缓存）
  ctx.effect(() =>
    ctx.on('session/event', (session: SessionLike, event: SessionEventLike) => {
      engine.handleSessionEvent(session, event);
    }),
  'dsh-dingo: feedback session/event');

  // 1.1) session/disposed（会话销毁/删除 → 对应卡片移除）
  ctx.effect(() =>
    ctx.on('session/disposed', (session: SessionLike) => {
      engine.removeSession(String(session.id));
    }),
  'dsh-dingo: feedback session/disposed');

  // 1.1a) agent/status 对账：宿主报告 idle 但卡片仍执行中（turn/end 丢失）→ 降级结束态
  ctx.effect(() => {
    const off = (ctx as unknown as {
      on(name: string, handler: (args: unknown) => void): () => void;
    }).on('agent/status', (args: unknown) => {
      const payload = args as { agent?: { session?: { id?: string } }; status?: string };
      if (payload?.status === 'idle' && payload.agent?.session?.id) {
        engine.reconcileCard(String(payload.agent.session.id));
      }
    });
    return off;
  }, 'dsh-dingo: feedback agent/status reconcile');

  // 1.1b) agent/disposed 对账：agent 销毁时若卡片仍执行中 → 降级结束态
  ctx.effect(() => {
    const off = (ctx as unknown as {
      on(name: string, handler: (args: unknown) => void): () => void;
    }).on('agent/disposed', (args: unknown) => {
      const payload = args as { agent?: { session?: { id?: string } } };
      if (payload?.agent?.session?.id) {
        engine.reconcileCard(String(payload.agent.session.id));
      }
    });
    return off;
  }, 'dsh-dingo: feedback agent/disposed reconcile');

  // 2) jobs 域 settled（守卫缺失：无 ctx.jobs 的宿主不接 jobs 源）
  const jobs = ctx.get('jobs') as { onJobDone?: (listener: (snapshot: JobSnapshotLike) => void) => () => void } | undefined;
  if (jobs?.onJobDone) {
    ctx.effect(() => jobs.onJobDone!((snapshot) => engine.handleJobSettled(snapshot)),
      'dsh-dingo: feedback jobs');
  } else {
    logger('[feedback] ctx.jobs 不可用 — jobs 事件源跳过');
  }

  // 3) questions 域 ask() 包装（守卫缺失；包装随 effect 还原）
  const questions = ctx.get('userQuestions') as unknown as
    | { ask: (request: { agent?: { id?: string }; questions: readonly { text?: string; title?: string }[] }) => Promise<unknown> }
    | undefined;
  if (questions) {
    const originalAsk = questions.ask.bind(questions);
    questions.ask = (request) => {
      engine.handleQuestionAsked({ sessionId: request.agent?.id, questions: request.questions });
      return originalAsk(request);
    };
    ctx.effect(() => () => {
      questions.ask = originalAsk;
    }, 'dsh-dingo: feedback questions wrap');
  } else {
    logger('[feedback] ctx.userQuestions 不可用 — questions 事件源跳过');
  }

  return engine;
}

/** 会话/事件的最小形状（与 @deepseek-ai/dsh-session 结构兼容，避免强耦合）。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface SessionLike {
  readonly id: string
  readonly header?: { readonly cwd?: string; readonly origin?: string }
  readonly meta?: { readonly origin?: string; readonly cwd?: string; readonly taskswarmWorker?: boolean }
}

/** 判断是否 TaskSwarm 子 Worker / 子代理会话（不应出现在用户卡片清单）。 */
function isTaskSwarmWorkerSession(session: { header?: { cwd?: string; origin?: string }; meta?: { origin?: string; cwd?: string; taskswarmWorker?: boolean } }): boolean {
  if (session.header?.origin === 'subagent' || session.meta?.origin === 'subagent') return true
  if (session.meta?.taskswarmWorker === true) return true
  const cwd = session.meta?.cwd ?? session.header?.cwd
  return typeof cwd === 'string' && /[\\/]\.taskswarm[\\/]worktrees[\\/]/.test(cwd)
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type SessionEventLike = { type: string; [key: string]: any };

/** 从 assistant 消息 content 提取纯文本（字符串/多段/数组兜底）。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractMessageText(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
        return '';
      })
      .filter(Boolean)
      .join(' ');
  }
  return '';
}

/** jobs 快照的最小形状（结构兼容 @deepseek-ai/dsh-jobs 的 JobSnapshot）。 */
export interface JobSnapshotLike {
  readonly status: string;
  readonly label?: string;
  readonly detail?: string;
  readonly ownerSession?: string;
  readonly id?: string;
}

function dedupeKey(sessionId: string | undefined, category: string, summary: string): string {
  // 作用域 = 会话（每对话各自计时）；内容指纹 = 摘要文本（同样提示不重复，
  // 不同提示各自响）。category 保留：不同提醒类型不算"同样"。
  return `${sessionId ?? '*'}:${category}:${summary.trim()}`;
}

function toView(item: Announcement): AnnouncementView {
  return {
    id: item.id,
    category: item.category,
    priority: item.priority,
    tone: item.tone,
    text: item.text,
    state: item.state,
    sessionId: item.sessionId,
    own: item.own,
    workspaceTitle: item.workspaceTitle,
    sessionTitle: item.sessionTitle,
    name: item.name,
    source: item.source,
    createdAt: item.createdAt,
    replayable: item.replayable,
  };
}

function fromView(view: AnnouncementView): Announcement {
  return {
    id: view.id,
    category: view.category,
    priority: view.priority,
    tone: view.tone,
    text: view.text,
    dedupeKey: `${view.id}:replay`,
    sessionId: view.sessionId,
    own: view.own,
    workspaceTitle: view.workspaceTitle,
    sessionTitle: view.sessionTitle,
    name: view.name,
    source: view.source,
    createdAt: view.createdAt,
    replayAt: 0,
    replayCount: 0,
    replayable: view.replayable,
    state: 'pending',
  };
}

// ─────────────────────────── 工作区标题解析 ───────────────────────────

/**
 * 安全取宿主服务。
 *
 * Cordis 对「未在 inject 里声明的服务」做属性访问会抛
 * `cannot get property "apiProxy" without inject`；`ctx.get(name)` 则安静返回
 * undefined。0.2 起 `apiProxy` 已被拆掉，所以这里一律软取。
 * @param ctx - 宿主上下文。
 * @param name - 服务名。
 * @returns 服务实例，缺席时 undefined。
 */
export function safeService<T>(ctx: Context, name: string): T | undefined {
  const view = ctx as unknown as { get?: (key: string) => unknown } & Record<string, unknown>;
  if (typeof view.get === 'function') {
    try {
      const value = view.get(name);
      if (value !== undefined) return value as T;
    } catch {
      // 未在 inject 声明的服务：get 也会抛，退回属性访问（可能仍抛 → 下面兜住）
    }
  }
  try {
    return view[name] as T | undefined;
  } catch {
    return undefined;
  }
}

/** 宿主 workspaceRegistry 的最小形状（结构兼容 @deepseek-ai/dsh-workspace）。 */
export interface WorkspaceRegistryLike {
  /** 已归档会话 id（durable domain state；归档不删日志、不销毁会话）。 */
  readonly archivedSessionIds?: readonly string[];
}

/**
 * 已归档会话 id（软取 `ctx.workspaceRegistry`）。
 *
 * 归档集是宿主持久化的领域状态：`workspace.archiveSession` 只往它里面写 id，
 * 既不发 `session/disposed`，也不清客户端 localStorage —— 所以归档会话对插件
 * 来说是"还活着但不该出现"。读不到服务（旧宿主/测试）时返回空集。
 * @param ctx - 宿主上下文。
 * @returns 归档会话 id 数组（只含非空字符串）。
 */
export function readArchivedSessionIds(ctx: Context): readonly string[] {
  const registry = safeService<WorkspaceRegistryLike>(ctx, 'workspaceRegistry');
  const ids = registry?.archivedSessionIds;
  if (!Array.isArray(ids)) return [];
  return ids.filter((id): id is string => typeof id === 'string' && id !== '');
}

/** 宿主 apiProxy.workspace.list 的最小形状（结构兼容 @deepseek-ai/dsh-host-apiproxy）。 */
export interface WorkspaceListApi {
  list(request: { rpcId: unknown; payload: Record<string, never> }): Promise<{
    result: {
      ok: boolean;
      value?: { items?: readonly { workspaceId: string; title: string; sessionIds?: readonly string[] }[] };
    };
  }>;
}

/** 默认工作区标题解析：workspace.list() → sessionId 所在工作区 title；cwd basename 兜底。 */
export function defaultWorkspaceResolver(
  ctx: Context,
  apiProxy: { workspace?: WorkspaceListApi } | undefined = safeService<{ workspace?: WorkspaceListApi }>(ctx, 'apiProxy'),
): (sessionId: string, cwd?: string) => Promise<string | undefined> {
  let cache: Map<string, string> | undefined;
  return async (sessionId, cwd) => {
    if (apiProxy?.workspace?.list) {
      try {
        cache ??= await loadWorkspaceTitles(apiProxy.workspace);
        const hit = cache.get(sessionId);
        if (hit) return hit;
      } catch {
        // 宿主清单不可用 → cwd basename 兜底
      }
    }
    return cwd ? basename(cwd) : undefined;
  };
}

async function loadWorkspaceTitles(api: WorkspaceListApi): Promise<Map<string, string>> {
  const response = await api.list({ rpcId: makeRpcId(), payload: {} });
  if (!response.result.ok) return new Map();
  const map = new Map<string, string>();
  for (const workspace of response.result.value?.items ?? []) {
    for (const sessionId of workspace.sessionIds ?? []) {
      map.set(sessionId, workspace.title);
    }
  }
  return map;
}

/** 宿主 apiProxy.sessions.list 的最小形状（结构兼容 @deepseek-ai/dsh-host-apiproxy）。 */
export interface SessionListApi {
  list(request: { rpcId: unknown; payload: Record<string, never> }): Promise<{
    result: {
      ok: boolean;
      value?: {
        items?: readonly {
          sessionId: string;
          projections?: { values?: Readonly<Record<string, unknown>> };
        }[];
      };
    };
  }>;
}

/** 默认会话标题解析：sessions.list() → `session/title` 投影；宿主不可用 → undefined。 */
export function defaultSessionTitleResolver(
  ctx: Context,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  apiProxy: { sessions?: SessionListApi } | undefined = safeService<{ sessions?: SessionListApi }>(ctx, 'apiProxy'),
): (sessionId: string) => Promise<string | undefined> {
  let cache: Map<string, string> | undefined;
  return async (sessionId) => {
    if (!apiProxy?.sessions?.list) return undefined;
    try {
      cache ??= await loadSessionTitles(apiProxy.sessions);
      return cache.get(sessionId);
    } catch {
      return undefined;
    }
  };
}

async function loadSessionTitles(api: SessionListApi): Promise<Map<string, string>> {
  const response = await api.list({ rpcId: makeRpcId(), payload: {} });
  if (!response.result.ok) return new Map();
  const map = new Map<string, string>();
  for (const item of response.result.value?.items ?? []) {
    const title = sessionTitleOf(item);
    if (title) map.set(item.sessionId, title);
  }
  return map;
}

/**
 * 从 session.list 条目提取会话标题（`title` 投影：纯字符串，见
 * @deepseek-ai/dsh-session-title —— 键是 'title' 不是 'session/title'，
 * 值是 string 不是对象；侧边栏显示用的同一投影）。无标题返回 undefined。
 */
function sessionTitleOf(item: { projections?: { values?: Readonly<Record<string, unknown>> } }): string | undefined {
  const title = item.projections?.values?.['title'];
  return typeof title === 'string' && title !== '' ? title : undefined;
}

/** 生成一次宿主 RPC 调用 id（与 T-3 rpc.ts 相同的降级姿势）。 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makeRpcId(): any {
  return typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function basename(path: string): string {
  const normalized = path.replace(/[\\/]+$/, '');
  const index = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
  return index >= 0 ? normalized.slice(index + 1) : normalized;
}

// ─────────────────────────── 工具函数 ───────────────────────────

/** "HH:mm" → 分钟数（非法输入返回 -1）。 */
export function toMinutes(hhmm: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  if (!match) return -1;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return -1;
  return hour * 60 + minute;
}

/** 是否处于静音时段（start>end 视为跨夜；空串 = 无时段）。 */
export function isQuietNow(quiet: FeedbackConfig['quietHours'], now: number | Date): boolean {
  if (!quiet?.start || !quiet?.end) return false;
  const start = toMinutes(quiet.start);
  const end = toMinutes(quiet.end);
  if (start < 0 || end < 0) return false;
  const date = now instanceof Date ? now : new Date(now);
  const current = date.getHours() * 60 + date.getMinutes();
  return start <= end ? current >= start && current < end : current >= start || current < end;
}

/**
 * 当前静音时段结束的时刻（epoch ms）；不在静音时段 / 时段非法 → undefined。
 *
 * 用来给"结束后补播"定闹钟：跨夜时段（start>end）要分清是今天结束还是明天结束。
 * @param quiet - 静音时段配置。
 * @param now - 当前时间（epoch ms 或 Date）。
 * @returns 结束时刻。
 */
export function quietEndAt(quiet: FeedbackConfig['quietHours'], now: number | Date): number | undefined {
  if (!quiet?.start || !quiet?.end) return undefined;
  if (!isQuietNow(quiet, now)) return undefined;
  const start = toMinutes(quiet.start);
  const end = toMinutes(quiet.end);
  const date = new Date(now);
  const current = date.getHours() * 60 + date.getMinutes();
  const endDate = new Date(date);
  endDate.setHours(Math.floor(end / 60), end % 60, 0, 0);
  // 跨夜时段只在上半夜（current >= start）结束于明天；下半夜已经过了午夜，今天就结束。
  if (start > end && current >= start) endDate.setDate(endDate.getDate() + 1);
  let at = endDate.getTime();
  // 兜底：夏令时跳变等极端情况下算出的"结束点"可能已经过去，往后推一天，
  // 避免定时器退化成 10ms 空转。
  for (let guard = 0; guard < 3 && at <= date.getTime(); guard += 1) at += 86_400_000;
  return at;
}

/**
 * 插播播报时长估算（ms）：提示音 + 文本合成播放；上下限夹紧。
 *
 * 下限 4s 不是播放时长，而是**客户端可见窗口**：提示音由客户端轮询
 * `state === 'speaking'` 的项来播放，轮询间隔 1s，而短提醒（"【叮】有回复"）
 * 的真实播放时长只有 1.2s —— 窗口太窄时能否听见取决于轮询相位，还会被后台
 * 标签页的定时器节流放大成"必然听不见"。4s 覆盖 4 个轮询周期。
 * 上限 30s 防挂起（客户端不上报 spoken 时的兜底）。
 */
export function estimateSpeechMs(text: string): number {
  const chars = text.length;
  // 中文播报 ~150ms/字 + 提示音 ~300ms
  return Math.min(Math.max(4000, chars * 150 + 300), 30_000);
}

/**
 * 一句话摘要兜底：取回复首段（FR-6 插播摘要的降级路径）。
 *
 * - 去掉 markdown 噪音行（#、```、列表符号、引用）；
 * - 取第一个有实质内容的段落；
 * - 长度上限 maxLen（默认 60）字，超出截断加省略号（口语播报够用即可）。
 */
export function firstParagraph(text: string, maxLen = 60): string {
  const clean = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^[#>*-]/.test(line) && !line.startsWith('```'))
    .join(' ');
  if (clean.length === 0) return '（无摘要）';
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen)}…`;
}

/**
 * `/dingo` RPC 通道：client ↔ host，JSON POST，loopback 权威。
 *
 * | endpoint | 用途 |
 * |----------|------|
 * | feedback | 插播队列快照 / 关闭 / 重播 / 播完上报 / 打断 / 上报当前会话 |
 * | set-current-session | 客户端上报"当前查看的对话"（当/当当 判定用） |
 * | set-visibility | 客户端上报"DSH Web UI 前台可见性"（决定是否发系统通知） |
 * | appearance | 插件外观偏好（auto/light/dark；客户端据此决定是否跟随宿主主题） |
 * | auto-name | 对话自动命名（header 按钮 / agent 指令共用） |
 * | pending | 待处理书签（2.8 起 host 持久化，所有客户端共享） |
 *
 * 跳转说明：卡片点击跳转改由 client 侧 `sessions.open` 直接完成（与侧边栏
 * 点击同一入口），host 端不再需要 /dingo.switch 解析工作区（已移除）。
 *
 * @module dsh-dingo/rpc
 */
import type { Context } from '@deepseek-ai/cordis';
import type { FeedbackEngine, FeedbackSnapshot } from './feedback.ts';
import { autoNameSession } from './auto-name.ts';
import type { PendingMark, PendingStore } from './pending-core.ts';
import type { PendingHostStore } from './pending-store.ts';
import { registerRpcChannel, type RpcEndpointHandler } from './rpc-route.ts';
import type { DingoSessionSummary } from './types.ts';

/** RPC 校验/业务错误。 */
export class RpcError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'RpcError';
  }
}

/** `/dingo` RPC 通道依赖。 */
export interface DingoRpcDeps {
  /** 插播反馈引擎（提醒队列/提示音/卡片数据源）。 */
  readonly feedback: FeedbackEngine;
  /** 设置"当前查看会话"（客户端上报；广播/引擎 own 判定用）。 */
  readonly setCurrentSessionId?: (id: string | undefined) => void;
  /** 上报"DSH Web UI 是否前台可见"（决定是否发系统通知）。 */
  readonly setWebVisible?: (visible: boolean) => void;
  /**
   * 插件外观偏好（来自配置）。
   *
   * client 只拿一次：`auto` 时按宿主明暗取 token，`light`/`dark` 时改用该档字面色
   * （宿主配色异常时的逃生口）。
   */
  readonly appearance?: () => 'auto' | 'light' | 'dark';
  /** 诊断：宿主会话清单长什么样（仅在 dev/排查时提供）。 */
  readonly debugInventory?: () => Promise<unknown>;
  /**
   * 会话清单（给客户端补卡/补标题用）。
   *
   * 窄屏浮层胶囊拿不到侧栏槽位的 `useSessions`，只能靠宿主把 `sessionController.list()`
   * 转成紧凑清单发过来——否则"只有草稿、没有活跃事件"的会话在手机上补不出来。
   */
  readonly listSessions?: () => Promise<readonly DingoSessionSummary[]>;
  /**
   * 待处理书签的 host 持久化表（2.8+）。
   *
   * 缺席（旧宿主/未初始化）时 `/dingo pending` 返回错误，客户端显示「同步失败」，
   * 不会退化回 localStorage（那正是要修的跨壳不共享问题）。
   */
  readonly pending?: PendingHostStore;
}

/**
 * 注册 `/dingo` RPC 通道（可逆 effect；unload 时自动卸载）。
 *
 * 走插件自注册的前缀路由（见 ./rpc-route.ts）—— 本版 DSH 的
 * `connection.rpc.handle` 在服务内部 fiber 上解析不到 `webServer`，直接调用必抛。
 * 鉴权/信任围栏由 `connection.requestRejection` 统一负责（路由层只是转调）。
 * @param ctx - 宿主上下文。
 * @param deps - 引擎与回调。
 */
export function installDingoRpc(ctx: Context, deps: DingoRpcDeps): void {
  const handler: RpcEndpointHandler = async (endpoint, payload) => {
    try {
      switch (endpoint) {
        case 'feedback': {
          return handleFeedbackEndpoint(deps.feedback, payload);
        }
        case 'set-current-session': {
          // 客户端上报"当前查看的对话"：当前对话回复 → 当/当当（crisp 档），
          // 其他对话 → 另一声音（soft 档"叮"）+ 卡片；own 判定也用它。
          const record = (typeof payload === 'object' && payload !== null ? payload : {}) as Record<string, unknown>;
          const sid = typeof record.sessionId === 'string' && record.sessionId !== '' ? record.sessionId : undefined;
          deps.setCurrentSessionId?.(sid);
          return { ok: true, value: { current: sid ?? null } };
        }
        case 'set-visibility': {
          // 客户端上报 DSH Web UI 前台可见性：可见时浏览器内提醒已够，
          // 不发系统通知；不可见/未开 → 发系统通知。
          const record = (typeof payload === 'object' && payload !== null ? payload : {}) as Record<string, unknown>;
          deps.setWebVisible?.(record.visible === true);
          return { ok: true, value: { visible: record.visible === true } };
        }
        case 'appearance': {
          // 插件外观偏好：客户端只在挂载时拉一次（配置改动需重载插件生效）。
          return { ok: true, value: { appearance: deps.appearance?.() ?? 'auto' } };
        }
        case 'sessions': {
          // 客户端（尤其窄屏浮层）补会话清单：宿主缓存 5s 一份，过旧就现拉。
          const items = deps.listSessions ? await deps.listSessions() : [];
          return { ok: true, value: { items } };
        }
        case 'debug': {
          // 诊断端点：看 sessionController.list() 到底返回了什么
          // （条数、第一条的字段、projections 里有没有 title）。
          if (!deps.debugInventory) return { ok: false, error: { code: 'internal', message: 'no debug provider', details: {} } };
          return { ok: true, value: await deps.debugInventory() };
        }
        case 'auto-name': {
          // 2.0 对话自动命名：header 按钮 / agent 自然语言指令共用同一 host 服务。
          const record = (typeof payload === 'object' && payload !== null ? payload : {}) as Record<string, unknown>;
          const sid = typeof record.sessionId === 'string' && record.sessionId !== '' ? record.sessionId : undefined;
          if (!sid) {
            return { ok: false, error: { code: 'internal', message: 'sessionId 必填', details: {} } };
          }
          const result = await autoNameSession(ctx, sid);
          if (!result.ok) {
            return { ok: false, error: { code: 'internal', message: result.error ?? 'auto-name failed', details: {} } };
          }
          return { ok: true, value: { title: result.title, pending: result.pending } };
        }
        case 'pending': {
          if (deps.pending === undefined) {
            return { ok: false, error: { code: 'internal', message: 'pending store 未启用', details: {} } };
          }
          // 必须 await：handler 内的校验会抛 RpcError，直接 return Promise 会绕过
          // 下面这个 catch，变成 500 而不是信封里的可读错误。
          return await handlePendingEndpoint(deps.pending, payload);
        }
        default:
          return {
            ok: false,
            error: { code: 'internal', message: `unknown /dingo endpoint: ${endpoint}`, details: {} },
          };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: { code: 'internal', message, details: {} } };
    }
  };
  registerRpcChannel(ctx, '/dingo', handler, 'dsh-dingo: /dingo channel');
}

/* ──────────────────────────────────────────────────────────────────────
 * /dingo.pending（2.8 待处理书签：host 持久化，所有客户端共享）
 * ────────────────────────────────────────────────────────────────────── */

/** `/dingo.pending` 支持的动作。 */
export type PendingRpcAction = 'list' | 'set' | 'clear' | 'update' | 'migrate';

/** `/dingo.pending` 请求。 */
export interface PendingRpcRequest {
  readonly action: PendingRpcAction;
  readonly sessionId?: string;
  readonly title?: string;
  readonly workspace?: string;
  /** 2.7 客户端 localStorage 全量（仅 `migrate` 使用）。 */
  readonly items?: Readonly<Record<string, unknown>>;
}

/** 快照 → 线上形状（含版本号，方便以后扩展）。 */
function pendingSnapshot(store: PendingStore): {
  readonly v: 1;
  readonly items: Record<string, PendingMark>;
  readonly migrated: boolean;
} {
  return { v: 1, items: { ...store.items }, migrated: store.migrated };
}

/** 处理 `/dingo.pending`（所有分支都在 host 存储上完成写后才返回新快照）。 */
async function handlePendingEndpoint(store: PendingHostStore, payload: unknown): Promise<
  | { ok: true; value: unknown }
  | { ok: false; error: { code: string; message: string; details: Record<string, unknown> } }
> {
  const request = validatePendingPayload(payload);
  await store.whenReady();
  switch (request.action) {
    case 'list':
      return { ok: true, value: pendingSnapshot(store.snapshot()) };
    case 'set': {
      const outcome = await store.set(request.sessionId!, { title: request.title, workspace: request.workspace });
      return { ok: true, value: { result: outcome.result, ...pendingSnapshot(outcome.store) } };
    }
    case 'clear': {
      const outcome = await store.clear(request.sessionId!);
      return { ok: true, value: { cleared: outcome.cleared, ...pendingSnapshot(outcome.store) } };
    }
    case 'update': {
      const outcome = await store.updateMeta(request.sessionId!, { title: request.title, workspace: request.workspace });
      return { ok: true, value: { changed: outcome.changed, ...pendingSnapshot(outcome.store) } };
    }
    case 'migrate': {
      const outcome = await store.migrate(request.items ?? {});
      return { ok: true, value: { accepted: outcome.accepted, ...pendingSnapshot(outcome.store) } };
    }
  }
}

/** 校验 `/dingo.pending` 请求形状（未知动作/坏字段 → RpcError）。 */
function validatePendingPayload(payload: unknown): PendingRpcRequest {
  if (typeof payload !== 'object' || payload === null) {
    throw new RpcError('bad-request', 'pending 请求必须是对象');
  }
  const record = payload as Record<string, unknown>;
  const action = record['action'];
  const known = new Set<PendingRpcAction>(['list', 'set', 'clear', 'update', 'migrate']);
  if (typeof action !== 'string' || !known.has(action as PendingRpcAction)) {
    throw new RpcError('bad-request', `action 非法：${String(action)}（支持 list/set/clear/update/migrate）`);
  }
  const needsSession = action === 'set' || action === 'clear' || action === 'update';
  const sessionId = record['sessionId'];
  if (needsSession && (typeof sessionId !== 'string' || sessionId === '')) {
    throw new RpcError('bad-request', `${action} 需要非空 sessionId`);
  }
  if (sessionId !== undefined && typeof sessionId !== 'string') {
    throw new RpcError('bad-request', 'sessionId 必须是字符串');
  }
  for (const field of ['title', 'workspace'] as const) {
    const value = record[field];
    if (value !== undefined && typeof value !== 'string') {
      throw new RpcError('bad-request', `${field} 必须是字符串`);
    }
  }
  const items = record['items'];
  if (items !== undefined && (items === null || typeof items !== 'object' || Array.isArray(items))) {
    throw new RpcError('bad-request', 'items 必须是对象');
  }
  return {
    action: action as PendingRpcAction,
    ...(typeof sessionId === 'string' ? { sessionId } : {}),
    ...(typeof record['title'] === 'string' ? { title: record['title'] } : {}),
    ...(typeof record['workspace'] === 'string' ? { workspace: record['workspace'] } : {}),
    ...(items !== undefined ? { items: items as Record<string, unknown> } : {}),
  };
}

/* ──────────────────────────────────────────────────────────────────────
 * /dingo.feedback（提醒队列客户端通道）
 * ────────────────────────────────────────────────────────────────────── */

/** `/dingo.feedback` 请求。 */
export interface FeedbackRpcRequest {
  readonly action:
    | 'announcements'
    | 'dismiss'
    | 'replay'
    | 'spoken'
    | 'interrupt'
    | 'set-active-session'
    | 'dismiss-card'
    | 'mark-seen';
  readonly id?: string;
  readonly sessionId?: string;
}

/** 处理 `/dingo.feedback`（引擎已存在）。 */
function handleFeedbackEndpoint(engine: FeedbackEngine, payload: unknown): { ok: true; value: unknown } {
  const request = validateFeedbackPayload(payload);
  switch (request.action) {
    case 'announcements': {
      const snapshot: FeedbackSnapshot = engine.snapshot();
      return { ok: true, value: snapshot };
    }
    case 'dismiss':
      return { ok: true, value: { ok: engine.dismiss(request.id ?? '') } };
    case 'replay':
      return { ok: true, value: { ok: engine.replay(request.id ?? '') } };
    case 'spoken':
      // 客户端播完上报 → 引擎播下一条
      engine.completeSpeech(request.id);
      return { ok: true, value: { ok: true } };
    case 'interrupt':
      // 用户打断 → 停止当前插播，队列保留
      engine.interruptCurrent();
      return { ok: true, value: { ok: true } };
    case 'set-active-session':
      engine.setActiveSession(request.sessionId);
      return { ok: true, value: { ok: true } };
    case 'dismiss-card':
      // 2.0 × 关闭：仅移除本次卡片
      return { ok: true, value: { ok: engine.dismissCard(request.sessionId) } };
    case 'mark-seen':
      // 2.0 点击结论态卡片：已看过 → 正常
      return { ok: true, value: { ok: engine.markSeen(request.sessionId) } };
  }
}

/** 校验 `/dingo.feedback` 请求形状。 */
function validateFeedbackPayload(payload: unknown): FeedbackRpcRequest {
  if (typeof payload !== 'object' || payload === null) {
    throw new RpcError('bad-request', 'feedback 请求必须是对象');
  }
  const record = payload as Record<string, unknown>;
  const action = record.action;
  const known = new Set<FeedbackRpcRequest['action']>(['announcements', 'dismiss', 'replay', 'spoken', 'interrupt', 'set-active-session', 'dismiss-card', 'mark-seen']);
  if (typeof action !== 'string' || !known.has(action as FeedbackRpcRequest['action'])) {
    throw new RpcError('bad-request', `action 非法：${String(action)}（支持 announcements/dismiss/replay/spoken/interrupt/set-active-session/dismiss-card/mark-seen）`);
  }
  if (record.id !== undefined && typeof record.id !== 'string') {
    throw new RpcError('bad-request', 'id 必须是字符串');
  }
  if (record.sessionId !== undefined && typeof record.sessionId !== 'string') {
    throw new RpcError('bad-request', 'sessionId 必须是字符串');
  }
  return {
    action: action as FeedbackRpcRequest['action'],
    ...(typeof record.id === 'string' ? { id: record.id } : {}),
    ...(typeof record.sessionId === 'string' ? { sessionId: record.sessionId } : {}),
  };
}

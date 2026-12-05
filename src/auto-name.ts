/**
 * dsh-dingo 2.0 — 对话自动命名（host 侧）。
 *
 * 双入口（header 按钮 / agent 自然语言指令）最终都调用这里的 `autoNameSession`：
 * 首选把一条标准命名 Prompt 作为用户消息发进当前会话（`sessionController.prompt`），
 * 由主 agent 用它现有的上下文、前缀缓存和 `rename_current_session` 工具直接命名——
 * 等价于用户在输入框里自己问了这一句；其次在宿主内复用会话历史追加同一问；
 * 再回退宿主自带的 `ctx.sessionTitle.refresh()`（官方 provider 只读首条人类消息）；
 * 旧宿主都不可用时，才回退“最近 5 条用户消息 + DeepSeek V4 Flash”的本地实现。
 *
 * 会话读写走 `./session-api.ts` 的适配层（0.2 的 sessionController 优先、
 * 旧 apiProxy 兜底），不再直接依赖任何单一宿主 API。
 *
 * @module dsh-dingo/auto-name
 */
import type { Context } from '@deepseek-ai/cordis'
import { promptSession, readRecentHistory, renameSessionTitle, type HistoryEntryLike } from './session-api.ts'

/** 自动命名结果。 */
export interface AutoNameResult {
  ok: boolean
  title?: string
  error?: string
  /** 已把命名请求发进会话，标题由主 agent 稍后写回。 */
  pending?: boolean
}

/** 宿主标题服务的最小接口（不硬依赖 `@deepseek-ai/dsh-session-title` 包）。 */
interface HostTitleService {
  refresh?(session: unknown, signal?: AbortSignal): Promise<{ title?: string } | undefined>
}

/** 宿主会话仓库的最小接口（`sessions.get(id)` 返回存活 Session）。 */
interface HostSessionStore {
  get?(id: string): unknown
}

/** 模型可见消息的最小形状（`@deepseek-ai/dsh-llm` 的 RequestMessage）。 */
interface MessageLike {
  role?: unknown
  content?: unknown
}

/** 流式返回块的最小形状（只关心文本与工具调用参数）。 */
interface StreamChunkLike {
  type: string
  index?: number
  text?: string
  name?: string
  argumentsDelta?: string
}

/** 存活会话上本插件用到的只读入口。 */
interface LiveSessionLike {
  requestHeader?(): { config?: Record<string, unknown>; tools?: readonly unknown[] } | undefined
  deriveMessages?(): readonly MessageLike[]
  toolHistory?(): unknown
}

/** 追加到会话末尾的那一句，保持和用户在对话里手工提问的说法一致。 */
const TITLE_QUESTION = [
  '当前会话应该命名成什么名字？',
  '只输出这一个标题本身：中文 6~20 字或英文 3~12 词，不要解释、不要加引号、不要前缀，也不要调用任何工具。',
].join('\n')

/**
 * 发进当前会话的标准命名 Prompt。
 *
 * 和 TITLE_QUESTION 的区别：这里让主 agent 自己写回标题（它已有
 * `rename_current_session` 工具），所以要求它调用工具，而不是输出一段文字。
 */
export const RENAME_PROMPT = [
  '请把当前会话命名为一个准确、具体、能和其他会话区分的标题，并直接调用 `rename_current_session` 工具写回。',
  '不要解释、不要复述对话、不要调用其他工具。',
  '要求：中文 6~20 字或英文 3~12 词，贴合这段对话的真正主题。',
].join('\n')

/** 把模型输出收成一个标题：首个非空行、去引号/前缀/反引号，拒绝寒暄与反问。 */
function cleanTitle(raw: string): string | undefined {
  const firstLine = raw
    .replace(/```[a-zA-Z]*/g, '')
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line !== '')
  if (firstLine === undefined) return undefined
  const candidate = firstLine
    .replace(/^#+\s*/, '')
    .replace(/^(?:会话)?(?:标题|名字|名称)\s*[:：]\s*/, '')
    .replace(/^[「『“"'*_]+|[」』”"'*_]+$/g, '')
    .replace(/[。．.！!；;]+$/, '')
    .trim()
  if (candidate === '' || candidate.length > 60) return undefined
  if (/请提供|请给我|请发送|需要你提供|无法生成|请先提供|请补充|不确定/.test(candidate)) return undefined
  return candidate
}

/** 模型若改走工具调用，从参数 JSON 里取 title（半截 JSON 直接放弃）。 */
function parseToolTitle(args: string): string | undefined {
  try {
    const parsed = JSON.parse(args) as { title?: unknown }
    if (typeof parsed?.title === 'string') return cleanTitle(parsed.title)
  } catch {
    // 参数没拼完整，交给后续回退
  }
  return undefined
}

/**
 * 在会话自己的模型可见历史末尾追加一问，让主模型直接回答标题。
 *
 * 请求复用 `session.deriveMessages()`（与主对话请求前缀逐字节一致，可命中前缀缓存）、
 * `requestHeader()` 的 config 与 tools、`toolHistory()`，只在最后追加
 * {@link TITLE_QUESTION}——增量输入只有这一句话，而不是另起一次全量对话。
 * 会话不存活、无 header、无消息或生成失败时返回 undefined，交给后续回退。
 * @param ctx - 宿主上下文。
 * @param sessionId - 目标会话 id。
 * @returns 标题；不可用/失败 → undefined。
 */
async function generateTitleFromConversation(ctx: Context, sessionId: string): Promise<string | undefined> {
  const store = ctx.get('sessions') as HostSessionStore | undefined
  if (typeof store?.get !== 'function') return undefined
  const session = store.get(sessionId) as LiveSessionLike | undefined
  if (session === undefined || session === null || typeof session !== 'object') return undefined
  if (typeof session.requestHeader !== 'function' || typeof session.deriveMessages !== 'function') {
    return undefined
  }

  const header = session.requestHeader()
  const config = header?.config
  const provider = config?.provider
  const model = config?.model
  if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') {
    return undefined
  }

  const messages = session.deriveMessages()
  if (messages.length === 0) return undefined

  const llm = ctx.get('llm') as { stream(options: unknown): AsyncIterable<StreamChunkLike> } | undefined
  if (typeof llm?.stream !== 'function') return undefined

  const toolHistory = typeof session.toolHistory === 'function' ? session.toolHistory() : undefined
  try {
    let answer = ''
    const toolCalls = new Map<number, { name: string; args: string }>()
    const stream = llm.stream({
      ...config,
      messages: [...messages, { role: 'user', content: [{ type: 'text', text: TITLE_QUESTION }] }],
      sessionId,
      ...(header?.tools === undefined ? {} : { tools: header.tools }),
      ...(toolHistory === undefined ? {} : { toolHistory }),
    })
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') answer += chunk.text
      else if (chunk.type === 'tool-call-delta') {
        const index = chunk.index ?? 0
        const entry = toolCalls.get(index) ?? { name: '', args: '' }
        if (typeof chunk.name === 'string' && chunk.name !== '') entry.name = chunk.name
        if (typeof chunk.argumentsDelta === 'string') entry.args += chunk.argumentsDelta
        toolCalls.set(index, entry)
      }
    }
    const fromText = cleanTitle(answer)
    if (fromText !== undefined) return fromText
    for (const call of toolCalls.values()) {
      const fromTool = parseToolTitle(call.args)
      if (fromTool !== undefined) return fromTool
    }
    return undefined
  } catch {
    return undefined
  }
}

/**
 * 用宿主自带标题管线重新生成标题（与 DSH 建会话时的命名同一条路）。
 *
 * 宿主服务缺失、会话不存活或 provider 生成失败时返回 undefined，
 * 调用方回退到本地实现，保证旧宿主上按钮仍然可用。
 * @param ctx - 宿主上下文。
 * @param sessionId - 目标会话 id。
 * @returns 新标题；不可用/失败 → undefined。
 */
async function refreshViaHostTitle(ctx: Context, sessionId: string): Promise<string | undefined> {
  const store = ctx.get('sessions') as HostSessionStore | undefined
  const titles = ctx.get('sessionTitle') as HostTitleService | undefined
  if (typeof store?.get !== 'function' || typeof titles?.refresh !== 'function') return undefined
  try {
    const session = store.get(sessionId)
    if (session === undefined) return undefined
    const snapshot = await titles.refresh(session)
    const title = typeof snapshot?.title === 'string' ? snapshot.title.trim() : ''
    return title === '' ? undefined : title
  } catch {
    return undefined
  }
}

/**
 * 执行自动命名：优先宿主标题服务 → 回退读取最近消息生成 → 写回。
 * 返回新标题；失败时保持原名并返回错误信息。
 * @param ctx - 宿主上下文。
 * @param sessionId - 目标会话 id。
 * @returns 结果（失败带 error 文案）。
 */
export async function autoNameSession(ctx: Context, sessionId: string): Promise<AutoNameResult> {
  // 首选：把标准命名 Prompt 发进当前会话，让主 agent 用自己的上下文、缓存和
  // `rename_current_session` 工具直接命名——等价于用户自己在输入框里问了这一句。
  const prompted = await promptSession(ctx, sessionId, RENAME_PROMPT)
  if (prompted.ok) {
    return { ok: true, pending: true }
  }

  // 次选：宿主内复用会话历史，在末尾追加同一问（前缀逐字节一致，可命中缓存）。
  const conversationTitle = await generateTitleFromConversation(ctx, sessionId)
  if (conversationTitle !== undefined) {
    const renamed = await renameSessionTitle(ctx, sessionId, conversationTitle)
    return renamed.ok
      ? { ok: true, title: renamed.title ?? conversationTitle }
      : { ok: false, error: renamed.error ?? '写入标题失败' }
  }

  // 次选宿主标题服务：官方 provider 读的是「首条人类消息 + 当前标题」。
  const hostTitle = await refreshViaHostTitle(ctx, sessionId)
  if (hostTitle !== undefined) {
    return { ok: true, title: hostTitle }
  }

  const history = await readRecentHistory(ctx, sessionId, 50)
  if (!history.ok) {
    return { ok: false, error: history.error ?? '读取会话历史失败' }
  }

  const texts = extractRecentUserTexts(history.entries)
  const title = (await generateTitleWithLlm(ctx, texts)) ?? generateTitle(texts)
  if (!title) {
    return { ok: false, error: '未能从对话内容生成有效标题' }
  }

  const renamed = await renameSessionTitle(ctx, sessionId, title)
  if (!renamed.ok) {
    return { ok: false, error: renamed.error ?? '写入标题失败' }
  }

  return { ok: true, title: renamed.title ?? title }
}

/** 从 history 事件中提取最近 user 纯文本（只取用户输入，省 token 且更代表意图）。 */
function extractRecentUserTexts(events: readonly HistoryEntryLike[]): string[] {
  const texts: string[] = []
  for (const entry of events) {
    const event = entry.event
    if (!event) continue
    if (event.type !== 'user/message') continue
    const data = event.data as { content?: unknown; message?: { content?: unknown } } | undefined
    // 兼容多种历史形状：
    // - dsh-session 新版：data.content 就是 UserMessage.content
    // - 旧形状：data.message.content / event.message.content
    // - 极端情况：data 本身就是字符串
    const content = (data && 'content' in data)
      ? data.content
      : data?.message?.content ?? (event as { message?: { content?: unknown } }).message?.content ?? (typeof data === 'string' ? data : undefined)
    const text = extractText(content)
    if (text) texts.push(text)
  }
  // 最近消息在尾部；只取最近 5 条用户消息，控制 token 成本。
  return texts.slice(-5)
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractText(content: any): string {
  if (typeof content === 'string') return content.trim()
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (part && typeof part === 'object') {
          if (typeof part.text === 'string') return part.text
          if (typeof part.content === 'string') return part.content
        }
        return ''
      })
      .filter(Boolean)
      .join(' ')
      .trim()
  }
  return ''
}

/**
 * 用 DeepSeek V4 Flash 生成标题。
 * 依赖宿主已装配 `ctx.llm`；不可用或生成失败时返回 undefined，由规则回退接管。
 */
async function generateTitleWithLlm(ctx: Context, texts: string[]): Promise<string | undefined> {
  const llm = ctx.get('llm') as { stream(options: unknown): AsyncIterable<{ type: string; text?: string }> } | undefined
  if (!llm?.stream || texts.length === 0) return undefined

  const prompt = [
    '请根据以下最近 5 条用户消息，生成一个简洁、准确且有区分度的会话标题。',
    '要求：',
    '- 中文 6~20 字，或英文 3~12 词；',
    '- 标题要具体，尤其开头几个字要能和其他会话明显区分，避免都是“帮我/优化/请问”这类雷同前缀；',
    '- 只输出标题本身，不要解释、不要思考过程、不要引号。',
    '',
    '最近用户消息：',
    ...texts.slice(-5).map((text, index) => `${index + 1}. ${text}`),
  ].join('\n')

  try {
    let title = ''
    const stream = llm.stream({
      provider: 'deepseek-official',
      model: 'deepseek-v4-flash',
      purpose: 'session-title',
      temperature: 0.3,
      maxTokens: 60,
      messages: [
        { role: 'user', content: [{ type: 'text', text: prompt }] },
      ],
    })
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        title += chunk.text
      }
    }
    const clean = title.replace(/^["'“”]+|["'“”]+$/g, '').trim()
    // 拒绝模型“反问/索要消息/无法生成”等非标题输出，交给规则回退。
    if (!clean || clean.length > 60 || /请提供|请给我|请发送|需要你提供|无法生成|请先提供|请补充/.test(clean)) {
      return undefined
    }
    return clean
  } catch {
    return undefined
  }
}

/** 规则回退标题：取第一条用户消息，截断到 20 字。 */
function generateTitle(texts: string[]): string | undefined {
  const clean = (value: string): string =>
    value
      .replace(/[#*_>`~]/g, '')
      .replace(/\s+/g, ' ')
      .trim()

  const userText = texts.find((text) => text.length > 0)
  if (!userText) return undefined
  const candidate = clean(userText)
  if (!candidate) return undefined
  return candidate.length <= 20 ? candidate : `${candidate.slice(0, 20)}…`
}

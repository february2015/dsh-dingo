import { describe, expect, it } from 'vitest'
import { RENAME_PROMPT, autoNameSession } from '../src/auto-name.ts'

function fakeCtx(overrides: {
  history?: () => unknown
  rename?: () => unknown
  noSessions?: boolean
} = {}) {
  return {
    get: () => undefined,
    apiProxy: overrides.noSessions ? undefined : {
      sessions: {
        history: overrides.history ?? (async () => ({
          result: {
            ok: true,
            value: {
              events: [
                { event: { type: 'user/message', data: { content: '帮我优化一下这个项目的构建流程' } } },
                { event: { type: 'assistant/message', data: { message: { content: '好的，我来分析构建脚本。' } } } },
              ],
            },
          },
        })),
        rename: overrides.rename ?? (async (request: { payload: { title: string } }) => ({
          result: { ok: true, value: { title: request.payload.title, seq: 1 } },
        })),
      },
    },
  }
}

describe('autoNameSession', () => {
  it('从最近 user 消息生成标题并调用 rename', async () => {
    let renamed = ''
    const ctx = fakeCtx({
      rename: async (request: { payload: { title: string } }) => {
        renamed = request.payload.title
        return { result: { ok: true, value: { title: request.payload.title, seq: 1 } } }
      },
    }) as never
    const result = await autoNameSession(ctx as never, 'sess-1')
    expect(result.ok).toBe(true)
    expect(result.title).toBe('帮我优化一下这个项目的构建流程')
    expect(renamed).toBe('帮我优化一下这个项目的构建流程')
  })

  it('缺少 apiProxy.sessions 时返回失败', async () => {
    const ctx = fakeCtx({ noSessions: true }) as never
    const result = await autoNameSession(ctx as never, 'sess-1')
    expect(result.ok).toBe(false)
  })

  it('rename 失败时返回失败且保持原名', async () => {
    const ctx = fakeCtx({
      rename: async () => ({ result: { ok: false, error: { message: 'title-invalid' } } }),
    }) as never
    const result = await autoNameSession(ctx as never, 'sess-1')
    expect(result.ok).toBe(false)
    expect(result.error).toBe('title-invalid')
  })

  it('优先把标准命名 Prompt 发进当前会话，由主 agent 写回标题', async () => {
    const sent: Array<Record<string, unknown>> = []
    const ctx = {
      get: (name: string) => {
        if (name === 'sessionController') {
          return {
            prompt: async (request: Record<string, unknown>) => {
              sent.push(request)
              return { accepted: true }
            },
          }
        }
        if (name === 'llm') throw new Error('不应另起一次模型调用')
        return undefined
      },
    } as never

    const result = await autoNameSession(ctx as never, 'sess-1')
    expect(result).toEqual({ ok: true, pending: true })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ sessionId: 'sess-1', mode: 'queue' })
    const content = sent[0]?.content as Array<{ type: string; text: string }>
    expect(content[0]?.type).toBe('text')
    expect(content[0]?.text).toBe(RENAME_PROMPT)
    expect(RENAME_PROMPT).toContain('rename_current_session')
  })

  it('优先走宿主 sessionTitle.refresh，不再调本地 LLM', async () => {
    const refreshed: unknown[] = []
    let renamed = ''
    const session = { id: 'sess-1' }
    const ctx = {
      get: (name: string) => {
        if (name === 'sessions') return { get: (id: string) => (id === 'sess-1' ? session : undefined) }
        if (name === 'sessionTitle') {
          return {
            refresh: async (target: unknown) => {
              refreshed.push(target)
              return { title: '  宿主生成的标题  ' }
            },
          }
        }
        return undefined
      },
      apiProxy: {
        sessions: {
          history: async () => {
            throw new Error('不应走本地 LLM 路径')
          },
          rename: async (request: { payload: { title: string } }) => {
            renamed = request.payload.title
            return { result: { ok: true, value: { title: request.payload.title, seq: 1 } } }
          },
        },
      },
    } as never
    const result = await autoNameSession(ctx as never, 'sess-1')
    expect(result).toEqual({ ok: true, title: '宿主生成的标题' })
    expect(refreshed).toEqual([session])
    expect(renamed).toBe('')
  })

  it('宿主 refresh 返回空标题时回退本地实现', async () => {
    const ctx = {
      get: (name: string) => {
        if (name === 'sessions') return { get: () => ({ id: 'sess-1' }) }
        if (name === 'sessionTitle') return { refresh: async () => undefined }
        return undefined
      },
      apiProxy: fakeCtx().apiProxy,
    } as never
    const result = await autoNameSession(ctx as never, 'sess-1')
    expect(result.ok).toBe(true)
    expect(result.title).toBe('帮我优化一下这个项目的构建流程')
  })

  it('宿主 refresh 抛错时回退本地实现', async () => {
    const ctx = {
      get: (name: string) => {
        if (name === 'sessions') return { get: () => ({ id: 'sess-1' }) }
        if (name === 'sessionTitle') return { refresh: async () => { throw new Error('provider down') } }
        return undefined
      },
      apiProxy: fakeCtx().apiProxy,
    } as never
    const result = await autoNameSession(ctx as never, 'sess-1')
    expect(result.ok).toBe(true)
    expect(result.title).toBe('帮我优化一下这个项目的构建流程')
  })

  it('宿主不支持 prompt 时复用会话前缀，在末尾追加一问', async () => {
    const requests: Array<Record<string, unknown>> = []
    let renamed = ''
    const session = {
      id: 'sess-1',
      requestHeader: () => ({ config: { provider: 'magpie', model: 'opencode-go/deepseek-v4.1-flash' } }),
      deriveMessages: () => [
        { role: 'system', content: [{ type: 'text', text: '系统提示' }] },
        { role: 'user', content: [{ type: 'text', text: '自动命名按钮不好用' }] },
        { role: 'assistant', content: [{ type: 'text', text: '我看看按钮实现' }] },
        { role: 'tool', content: [{ type: 'text', text: '工具输出' }] },
      ],
    }
    const ctx = {
      get: (name: string) => {
        if (name === 'sessions') return { get: () => session }
        if (name === 'llm') {
          return {
            stream: async function* (options: Record<string, unknown>) {
              requests.push(options)
              yield { type: 'text-delta', text: '「' }
              yield { type: 'text-delta', text: '自动命名按钮标题跑偏」' }
            },
          }
        }
        return undefined
      },
      apiProxy: {
        sessions: {
          history: async () => {
            throw new Error('不应走历史路径')
          },
          rename: async (request: { payload: { title: string } }) => {
            renamed = request.payload.title
            return { result: { ok: true, value: { title: request.payload.title, seq: 1 } } }
          },
        },
      },
    } as never

    const result = await autoNameSession(ctx as never, 'sess-1')
    expect(result).toEqual({ ok: true, title: '自动命名按钮标题跑偏' })
    expect(renamed).toBe('自动命名按钮标题跑偏')
    expect(requests).toHaveLength(1)
    const request = requests[0] as {
      provider?: string
      model?: string
      messages: Array<{ role: string; content: Array<{ text: string }> }>
    }
    expect(request.provider).toBe('magpie')
    expect(request.model).toBe('opencode-go/deepseek-v4.1-flash')
    // 原样复用 deriveMessages（system/tool 也在内），保证前缀与主对话逐字节一致。
    expect(request.messages.map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user'])
    expect(request.messages.at(-1)?.content[0]?.text).toContain('当前会话应该命名成什么名字')
    expect(JSON.stringify(request.messages)).toContain('系统提示')
  })

  it('主模型调用失败时回退宿主标题服务', async () => {
    const session = {
      id: 'sess-1',
      requestHeader: () => ({ config: { provider: 'magpie', model: 'main' } }),
      deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
    }
    const ctx = {
      get: (name: string) => {
        if (name === 'sessions') return { get: () => session }
        if (name === 'llm') return { stream: async function* () { throw new Error('boom') } }
        if (name === 'sessionTitle') return { refresh: async () => ({ title: '宿主标题' }) }
        return undefined
      },
      apiProxy: fakeCtx().apiProxy,
    } as never
    const result = await autoNameSession(ctx as never, 'sess-1')
    expect(result).toEqual({ ok: true, title: '宿主标题' })
  })
})

/**
 * 主题变量的渲染冒烟：组件根节点必须真的带上 `--lv-fb-*`（SSR 即可验证），
 * 且 auto / 强制档位分别产出"宿主 token"与"字面色"两套值。
 */
import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { AutoNameButton } from '../src/client/AutoNameButton.tsx'
import { WorkspaceLabel } from '../src/client/WorkspaceLabel.tsx'
import { setAppearance } from '../src/client/theme.ts'
import type { RpcCall } from '../src/client/rpc.ts'

const rpc = { call: async () => ({ ok: true, value: {} }) } as unknown as RpcCall

describe('AutoNameButton', () => {
  it('根节点带主题变量，auto 档引用宿主 token', () => {
    setAppearance('auto')
    const html = renderToStaticMarkup(<AutoNameButton rpc={rpc} sessionId="s1" />)
    expect(html).toContain('--lv-fb-surface')
    expect(html).toContain('var(--dsw-alias-label-primary')
    expect(html).toContain('border:1px solid var(--lv-fb-border)')
  })

  it('强制深色时不引用宿主 token', () => {
    setAppearance('dark')
    const html = renderToStaticMarkup(<AutoNameButton rpc={rpc} sessionId="s1" />)
    expect(html).not.toContain('--dsw-alias')
    setAppearance('auto')
  })
})

describe('WorkspaceLabel', () => {
  it('渲染工作区名并带主题变量', () => {
    setAppearance('auto')
    const sessions = {
      current: 's1',
      byId: { s1: { cwd: '/Users/robin/myProject/dsh-dingo' } },
    }
    const workspaces = { items: [{ title: 'dingo-demo', sessionIds: ['s1'], path: '/tmp/dingo-demo' }] }
    const useSessions = (<T,>(selector: (s: unknown) => T): T => selector(sessions)) as never
    const useWorkspaces = (<T,>(selector: (s: unknown) => T): T => selector(workspaces)) as never
    const html = renderToStaticMarkup(<WorkspaceLabel useSessions={useSessions} useWorkspaces={useWorkspaces} />)
    expect(html).toContain('dingo-demo')
    expect(html).toContain('--lv-fb-text-dim')
    expect(html).toContain('var(--dsw-alias-label-secondary')
  })
})

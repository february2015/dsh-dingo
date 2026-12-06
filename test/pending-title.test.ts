/**
 * 待处理补卡的标题优先级：会话在宿主侧被重命名后，dingo 清单必须显示新名字，
 * 只有会话从清单消失（灰卡）时才回退到标记时存下的旧快照。
 */
import { describe, expect, it } from 'vitest'
import { pendingCardTitle } from '../src/client/SessionCardRailCompact.tsx'

describe('待处理补卡标题', () => {
  it('有实时标题时压过标记快照（改名后清单跟着变）', () => {
    expect(pendingCardTitle('微信域名拦截整改与伪静态改造', 'Laravel Go 与 Rust 框架评估')).toBe(
      '微信域名拦截整改与伪静态改造',
    )
  })

  it('会话不在清单里时回退到标记快照', () => {
    expect(pendingCardTitle(undefined, 'Laravel Go 与 Rust 框架评估')).toBe('Laravel Go 与 Rust 框架评估')
  })
})

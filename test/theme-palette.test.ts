/**
 * 主题色板：偏好解析、token/字面色分流、两种档位的文字对比度。
 *
 * 这里不测 DOM/React（宿主 token 由 DSH 保证），只保证插件自带的字面色在
 * 浅色/深色下都可读——这是"跟随主题"之外唯一需要自己负责的部分。
 */
import { describe, expect, it } from 'vitest'
import { isAppearance, resolveScheme, themeVars, type ColorScheme } from '../src/client/theme-palette.ts'

interface Rgba {
  r: number
  g: number
  b: number
  a: number
}

/** 解析 `#rgb` / `#rrggbb` / `rgb()` / `rgba()`（测试只用这几种）。 */
function parseColor(value: string): Rgba {
  const hex = value.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i)
  if (hex) {
    const digits = hex[1].length === 3 ? hex[1].split('').map((c) => c + c).join('') : hex[1]
    return {
      r: Number.parseInt(digits.slice(0, 2), 16),
      g: Number.parseInt(digits.slice(2, 4), 16),
      b: Number.parseInt(digits.slice(4, 6), 16),
      a: 1,
    }
  }
  const rgba = value.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)$/i)
  if (!rgba) throw new Error(`unexpected color: ${value}`)
  return {
    r: Number(rgba[1]),
    g: Number(rgba[2]),
    b: Number(rgba[3]),
    a: rgba[4] === undefined ? 1 : Number(rgba[4]),
  }
}

/** 把半透明色叠到不透明底色上。 */
function over(top: Rgba, bottom: Rgba): Rgba {
  return {
    r: top.r * top.a + bottom.r * (1 - top.a),
    g: top.g * top.a + bottom.g * (1 - top.a),
    b: top.b * top.a + bottom.b * (1 - top.a),
    a: 1,
  }
}

/** WCAG 相对亮度。 */
function luminance({ r, g, b }: Rgba): number {
  const channel = (v: number): number => {
    const s = v / 255
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

/** 前景/背景对比度。 */
function contrast(foreground: string, background: Rgba): number {
  const fg = luminance(over(parseColor(foreground), background))
  const bg = luminance(background)
  const [light, dark] = fg >= bg ? [fg, bg] : [bg, fg]
  return (light + 0.05) / (dark + 0.05)
}

/** 某档位的面板色（叠在页面底色上）。 */
function panelOf(scheme: ColorScheme): Rgba {
  const vars = themeVars(scheme, true)
  const base = scheme === 'dark' ? parseColor('#0b0d12') : parseColor('#ffffff')
  return over(parseColor(vars['--lv-fb-panel']), base)
}

describe('appearance', () => {
  it('只接受 auto/light/dark', () => {
    expect(isAppearance('auto')).toBe(true)
    expect(isAppearance('light')).toBe(true)
    expect(isAppearance('dark')).toBe(true)
    expect(isAppearance('system')).toBe(false)
    expect(isAppearance(undefined)).toBe(false)
  })

  it('auto 跟随宿主，强制档位覆盖宿主', () => {
    expect(resolveScheme('auto', 'dark')).toBe('dark')
    expect(resolveScheme('auto', 'light')).toBe('light')
    expect(resolveScheme('light', 'dark')).toBe('light')
    expect(resolveScheme('dark', 'light')).toBe('dark')
  })
})

describe('themeVars', () => {
  it('auto 模式引用宿主契约 token', () => {
    const vars = themeVars('light', false)
    expect(vars['--lv-fb-text']).toBe('var(--dsw-alias-label-primary, #1f2937)')
    expect(vars['--lv-fb-panel']).toBe('var(--dsw-alias-bg-overlay, rgba(252, 252, 253, 0.97))')
    expect(vars['--lv-fb-surface']).toContain('--dsw-alias-bg-layer-1')
    expect(vars['--lv-fb-error']).toBe('var(--dsw-alias-state-error-primary, #dc2626)')
  })

  it('强制档位完全脱离宿主 token', () => {
    for (const scheme of ['light', 'dark'] as const) {
      const vars = themeVars(scheme, true)
      for (const [name, value] of Object.entries(vars)) {
        expect(value, name).not.toContain('--dsw-')
        expect(value, name).not.toContain('var(')
      }
    }
  })

  it('私有语义色随档位取不同字面值', () => {
    const light = themeVars('light', true)
    const dark = themeVars('dark', true)
    expect(light['--lv-fb-draft']).not.toBe(dark['--lv-fb-draft'])
    expect(light['--lv-fb-waiting']).not.toBe(dark['--lv-fb-waiting'])
    expect(light['--lv-fb-intermediate']).not.toBe(dark['--lv-fb-intermediate'])
    expect(light['--lv-fb-hover-brightness']).not.toBe(dark['--lv-fb-hover-brightness'])
  })
})

describe('字面色对比度（WCAG）', () => {
  for (const scheme of ['light', 'dark'] as const) {
    const vars = themeVars(scheme, true)
    const panel = panelOf(scheme)

    it(`${scheme}：主文字 ≥ 7:1，次要文字 ≥ 4.5:1`, () => {
      expect(contrast(vars['--lv-fb-text'], panel)).toBeGreaterThanOrEqual(7)
      expect(contrast(vars['--lv-fb-text-dim'], panel)).toBeGreaterThanOrEqual(4.5)
    })

    it(`${scheme}：九个语义色（图标/圆点，非正文）≥ 3:1`, () => {
      const semantic = [
        '--lv-fb-brand',
        '--lv-fb-intermediate',
        '--lv-fb-waiting',
        '--lv-fb-success',
        '--lv-fb-bookmark',
        '--lv-fb-warn',
        '--lv-fb-error',
        '--lv-fb-draft',
        '--lv-fb-idle',
      ] as const
      for (const name of semantic) {
        expect(contrast(vars[name], panel), `${scheme}${name}`).toBeGreaterThanOrEqual(3)
      }
    })

    it(`${scheme}：草稿正文色 ≥ 3:1`, () => {
      expect(contrast(vars['--lv-fb-draft-text'], panel)).toBeGreaterThanOrEqual(3)
    })
  }
})

/**
 * dsh-dingo client — 主题色板（纯函数，无 React / DOM 依赖）。
 *
 * 宿主主题契约（DSH 0.2+，见 dsh-doc `theme` 服务）：
 * - 语义色全部走 `--dsw-alias-*`（`label-primary` / `bg-layer-1` / `state-error-primary` …），
 *   它们是宿主写在 `<body>` 上的行内 CSS 变量，后代 `var()` 自动继承；
 * - 明暗由 ThemePresenter 解析后写在 `html.style.colorScheme` 与
 *   `body[data-ds-dark-theme]` 上，第三方主题（如 Bloom）只覆盖 token，不改契约；
 * - 所以插件只消费 token，不猜颜色、不读别人的私有变量。
 *
 * 但有三类颜色宿主契约没有（草稿紫 / 等待青 / 中间输出水蓝），另有"强制明暗"
 * 逃生口需要完全脱离宿主 token，所以这里额外产出 `--lv-fb-*` 私有变量：
 * - `auto`：变量值仍是宿主 token（带本档位字面色兜底），换主题自动跟着变；
 * - 强制 light/dark：变量值改为该档位字面色，宿主 token 一律不用。
 *
 * @module dsh-dingo/client/theme-palette
 */

/** 解析后的明暗档位。 */
export type ColorScheme = 'light' | 'dark'

/** 插件外观偏好：跟随宿主 / 强制浅色 / 强制深色。 */
export type Appearance = 'auto' | 'light' | 'dark'

/** 一个档位下的字面色（token 缺席/强制档位时的兜底）。 */
interface LiteralPalette {
  readonly surface: string
  readonly panel: string
  readonly border: string
  readonly borderStrong: string
  readonly text: string
  readonly dim: string
  readonly brand: string
  readonly error: string
  readonly warn: string
  readonly success: string
  readonly idle: string
  readonly draft: string
  readonly draftText: string
  readonly waiting: string
  readonly intermediate: string
  /** 「已加书签」暖金色：只用于待处理卡底色与实心书签（见 pending-status-design §3.2）。 */
  readonly bookmark: string
  readonly hoverBrightness: string
  readonly pillShadow: string
  readonly panelShadow: string
}

/** 深色字面色：尽量保持 2.5.x 原有的暗色观感（旧宿主没有 token 时不做视觉回退）。 */
const DARK: LiteralPalette = {
  surface: 'rgba(24, 26, 32, 0.7)',
  panel: 'rgba(20, 22, 28, 0.97)',
  border: 'rgba(120, 140, 180, 0.35)',
  borderStrong: 'rgba(148, 163, 184, 0.85)',
  text: '#e8e8e8',
  dim: '#9aa3b2',
  brand: '#60a5fa',
  error: '#ef4444',
  warn: '#f59e0b',
  success: '#22c55e',
  idle: '#9ca3af',
  draft: '#a855f7',
  draftText: '#c084fc',
  waiting: '#14b8a6',
  intermediate: '#22d3ee',
  bookmark: '#c9a86a',
  hoverBrightness: '1.15',
  pillShadow: '0 6px 20px rgba(0, 0, 0, 0.45)',
  panelShadow: '0 -8px 30px rgba(0, 0, 0, 0.45)',
}

/**
 * 浅色字面色：给 Bloom / 内置浅色这类近白侧栏用。
 *
 * 关键不是"好看"而是对比度：文字用 `#1f2937`（≈13:1 对白底）、次要文字 `#5b6472`
 * （≈6:1）；彩色语义色取各自 600 档（红 #dc2626 / 琥珀 #d97706 / 绿 #16a34a /
 * 蓝 #2563eb），作图标/圆点/边框时都过 3:1，作正文时再深一档（draft-text #6d28d9）。
 */
const LIGHT: LiteralPalette = {
  surface: 'rgba(255, 255, 255, 0.82)',
  panel: 'rgba(252, 252, 253, 0.97)',
  border: 'rgba(15, 23, 42, 0.14)',
  borderStrong: 'rgba(15, 23, 42, 0.3)',
  text: '#1f2937',
  dim: '#5b6472',
  brand: '#2563eb',
  error: '#dc2626',
  warn: '#d97706',
  success: '#16a34a',
  idle: '#6b7280',
  draft: '#7c3aed',
  draftText: '#6d28d9',
  waiting: '#0d9488',
  intermediate: '#0891b2',
  bookmark: '#8a6a3b',
  hoverBrightness: '0.97',
  pillShadow: '0 6px 20px rgba(15, 23, 42, 0.18)',
  panelShadow: '0 -8px 30px rgba(15, 23, 42, 0.18)',
}

/** 是否是合法的外观偏好（RPC/配置来的未知值一律拒绝）。 */
export function isAppearance(value: unknown): value is Appearance {
  return value === 'auto' || value === 'light' || value === 'dark'
}

/**
 * 外观偏好 + 宿主档位 → 最终档位。
 *
 * `auto` 跟随宿主；`light` / `dark` 是逃生口（宿主主题坏了/想固定某档时用），
 * 此时调用方必须用 `forced=true` 取字面色，不能再混入宿主 token，否则会拼出
 * "浅色字 + 深色底"的阴阳界面。
 * @param appearance - 插件外观偏好。
 * @param host - 宿主解析后的档位。
 * @returns 实际渲染档位。
 */
export function resolveScheme(appearance: Appearance, host: ColorScheme): ColorScheme {
  return appearance === 'auto' ? host : appearance
}

/** token 引用（带本档位字面色兜底）。 */
function token(name: string, fallback: string): string {
  return `var(${name}, ${fallback})`
}

/**
 * 生成挂在插件根节点上的 `--lv-fb-*` 变量表。
 *
 * `auto` 时值里仍是 `var(--dsw-alias-*)`，由宿主主题实时决定；`forced` 时全部
 * 换成字面色（逃生口完全脱离宿主）。私有语义色（草稿/等待/中间输出）在两档
 * 下都取字面值——宿主没有对应 token，这正是"固定几类、按解析后的明暗取相近值"
 * 的落地方式，而不是去猜第三方主题的调色板。
 * @param scheme - 实际渲染档位。
 * @param forced - 是否由配置强制（不使用宿主 token）。
 * @returns CSS 自定义属性表。
 */
export function themeVars(scheme: ColorScheme, forced: boolean): Record<string, string> {
  const v = scheme === 'dark' ? DARK : LIGHT
  const literal = {
    '--lv-fb-surface': v.surface,
    '--lv-fb-panel': v.panel,
    '--lv-fb-border': v.border,
    '--lv-fb-border-strong': v.borderStrong,
    '--lv-fb-text': v.text,
    '--lv-fb-text-dim': v.dim,
    '--lv-fb-brand': v.brand,
    '--lv-fb-error': v.error,
    '--lv-fb-warn': v.warn,
    '--lv-fb-success': v.success,
    '--lv-fb-idle': v.idle,
    '--lv-fb-draft': v.draft,
    '--lv-fb-draft-text': v.draftText,
    '--lv-fb-waiting': v.waiting,
    '--lv-fb-intermediate': v.intermediate,
    '--lv-fb-bookmark': v.bookmark,
    '--lv-fb-hover-brightness': v.hoverBrightness,
    '--lv-fb-pill-shadow': v.pillShadow,
    '--lv-fb-panel-shadow': v.panelShadow,
  }
  if (forced) return literal
  return {
    ...literal,
    // 胶囊底：宿主层色 + 透明，保留玻璃感（侧栏本身可能是 Bloom 的渐变玻璃）。
    '--lv-fb-surface': `color-mix(in oklab, ${token('--dsw-alias-bg-layer-1', v.surface)} 80%, transparent)`,
    '--lv-fb-panel': token('--dsw-alias-bg-overlay', v.panel),
    '--lv-fb-border': token('--dsw-alias-border-l2', v.border),
    '--lv-fb-border-strong': token('--dsw-alias-border-l1', v.borderStrong),
    '--lv-fb-text': token('--dsw-alias-label-primary', v.text),
    '--lv-fb-text-dim': token('--dsw-alias-label-secondary', v.dim),
    '--lv-fb-brand': token('--dsw-alias-brand-primary', v.brand),
    '--lv-fb-error': token('--dsw-alias-state-error-primary', v.error),
    '--lv-fb-warn': token('--dsw-alias-state-warn-primary', v.warn),
    '--lv-fb-success': token('--dsw-alias-state-success-primary', v.success),
    '--lv-fb-idle': token('--dsw-alias-state-idle-primary', v.idle),
  }
}

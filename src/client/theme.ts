/**
 * dsh-dingo client — 明暗探测与外观偏好（React 侧）。
 *
 * 探测顺序（任一失败就降级，绝不写宿主的主题状态）：
 * 1. `ctx.get('theme').getTheme().active.colorScheme` —— 0.2+ 的权威解析结果；
 * 2. `body[data-ds-dark-theme]` / `html.style.colorScheme` —— ThemePresenter 的落盘标记，
 *    旧宿主（没有 theme 服务）也能靠它跟住明暗；
 * 3. `prefers-color-scheme` —— 最后兜底。
 *
 * 订阅同理：`theme/change` 事件（0.2+）+ MutationObserver 盯 body 属性（旧宿主）。
 * 只读 DOM，不写 `data-ds-dark-theme`（归 ThemePresenter 所有）。
 *
 * @module dsh-dingo/client/theme
 */
import { useEffect, useState } from 'react'
import type { RpcCall } from './rpc.ts'
import { isAppearance, type Appearance, type ColorScheme } from './theme-palette.ts'

/** 宿主主题的只读适配面（由 client 入口在 apply 时注入）。 */
export interface ThemeBinding {
  /** 读宿主解析后的档位；服务缺席/抛错 → undefined。 */
  read(): ColorScheme | undefined
  /** 订阅宿主主题变化；返回退订函数。 */
  subscribe(listener: () => void): () => void
}

let binding: ThemeBinding | undefined
let hostOff: (() => void) | undefined
let watching = false
let mutationObserver: MutationObserver | undefined
let mediaQuery: MediaQueryList | undefined
const schemeListeners = new Set<() => void>()

/** 读宿主档位（服务缺席时 undefined）。 */
function hostScheme(): ColorScheme | undefined {
  try {
    return binding?.read()
  } catch {
    return undefined
  }
}

/**
 * 当前应使用的档位（同步读，组件初始化与事件回调共用）。
 * @returns 解析后的明暗。
 */
export function readScheme(): ColorScheme {
  const host = hostScheme()
  if (host === 'light' || host === 'dark') return host
  if (typeof document !== 'undefined') {
    if (document.body?.hasAttribute('data-ds-dark-theme') === true) return 'dark'
    const declared = document.documentElement?.style?.colorScheme
    if (declared === 'dark' || declared === 'light') return declared
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  }
  return 'light'
}

/** 通知所有订阅者（值没变也发，React 会自己 bail out）。 */
function notify(): void {
  for (const listener of [...schemeListeners]) listener()
}

/** 开始盯 body 属性与系统偏好（只在有订阅者时开）。 */
function startWatching(): void {
  if (watching || typeof document === 'undefined') return
  watching = true
  if (typeof MutationObserver !== 'undefined') {
    mutationObserver = new MutationObserver(notify)
    // body 不在时退回 documentElement + subtree，body 一出现也能抓到属性变化。
    mutationObserver.observe(document.body ?? document.documentElement, {
      attributes: true,
      attributeFilter: ['data-ds-dark-theme'],
      subtree: true,
    })
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    mediaQuery = window.matchMedia('(prefers-color-scheme: dark)')
    mediaQuery.addEventListener?.('change', notify)
  }
}

/** 停掉宿主事件与 DOM 监听（最后一个订阅者离开时）。 */
function stopWatching(): void {
  if (!watching) return
  watching = false
  hostOff?.()
  hostOff = undefined
  mutationObserver?.disconnect()
  mutationObserver = undefined
  mediaQuery?.removeEventListener?.('change', notify)
  mediaQuery = undefined
}

/** 重新挂宿主 `theme/change` 订阅（configure 多次调用时避免重复）。 */
function startHostSubscription(): void {
  if (!watching || binding === undefined) return
  hostOff?.()
  try {
    hostOff = binding.subscribe(notify)
  } catch {
    hostOff = () => {}
  }
}

/**
 * 注入宿主主题适配面（client 入口 apply 时调用；可重复调用，后一次覆盖前一次）。
 * @param next - 读取/订阅实现。
 */
export function configureTheme(next: ThemeBinding): void {
  binding = next
  startHostSubscription()
  notify()
}

/**
 * 订阅档位变化（组件用）。
 * @param listener - 变化回调。
 * @returns 退订函数。
 */
export function subscribeScheme(listener: () => void): () => void {
  schemeListeners.add(listener)
  if (schemeListeners.size === 1) {
    startWatching()
    startHostSubscription()
  }
  return () => {
    schemeListeners.delete(listener)
    if (schemeListeners.size === 0) stopWatching()
  }
}

/** React hook：当前宿主档位（自动跟随主题切换）。 */
export function useColorScheme(): ColorScheme {
  const [scheme, setScheme] = useState<ColorScheme>(() => readScheme())
  useEffect(() => {
    const sync = (): void => setScheme(readScheme())
    sync()
    return subscribeScheme(sync)
  }, [])
  return scheme
}

// ── 外观偏好（host Config → `/dingo.appearance`，一次拉取后模块级共享） ──

let appearance: Appearance = 'auto'
const appearanceListeners = new Set<() => void>()
let appearanceLoaded = false

/** 当前外观偏好（同步读）。 */
export function getAppearance(): Appearance {
  return appearance
}

/** 更新外观偏好（非法值忽略；模块级共享给所有组件实例）。 */
export function setAppearance(next: unknown): void {
  if (!isAppearance(next) || next === appearance) return
  appearance = next
  for (const listener of [...appearanceListeners]) listener()
}

/** React hook：当前外观偏好（配置变化时组件自动重渲染）。 */
export function useAppearance(): Appearance {
  const [value, setValue] = useState<Appearance>(getAppearance)
  useEffect(() => {
    const sync = (): void => setValue(getAppearance())
    appearanceListeners.add(sync)
    sync()
    return () => {
      appearanceListeners.delete(sync)
    }
  }, [])
  return value
}

/**
 * 从宿主拉一次 `appearance` 配置（失败保持 auto，下次 apply 再试）。
 * @param rpc - `/dingo` 调用面。
 */
export function loadAppearance(rpc: RpcCall): void {
  if (appearanceLoaded) return
  appearanceLoaded = true
  void rpc
    .call('/dingo', 'appearance', {})
    .then((response) => {
      if (!response.ok) {
        appearanceLoaded = false
        return
      }
      const value = (response.value as { appearance?: unknown } | undefined)?.appearance
      setAppearance(value ?? 'auto')
    })
    .catch(() => {
      appearanceLoaded = false
    })
}

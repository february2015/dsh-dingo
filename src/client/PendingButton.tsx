/**
 * dsh-dingo 2.7 — 对话头部「待处理」书签按钮（client header actions 槽位）。
 *
 * 点一下标记/取消当前会话；2.8 起写 host（`/dingo pending`），Chrome、Lite、
 * 手机浮层共享同一份状态；面板和折叠条通过 `subscribePendingStore` 同步。
 *
 * @module dsh-dingo/client/PendingButton
 */
import { useEffect, useRef, useState } from 'react'
import { clearPendingMark, hasPendingMark, setPendingMark, subscribePendingStore } from './pending.ts'
import { useAppearance, useColorScheme } from './theme.ts'
import { resolveScheme, themeVars } from './theme-palette.ts'

/** PendingButton 注入面。 */
export interface PendingButtonProps {
  /** 当前会话 id（header actions 框架注入；缺失时按钮不渲染）。 */
  sessionId?: string
}

/** 对话头部「待处理」书签按钮。 */
export function PendingButton({ sessionId }: PendingButtonProps): JSX.Element | null {
  const appearance = useAppearance()
  const hostScheme = useColorScheme()
  /** 与卡片 Rail 同一套 `--lv-fb-*` 变量（header 是独立根节点，必须自己挂）。 */
  const vars = themeVars(resolveScheme(appearance, hostScheme), appearance !== 'auto') as unknown as React.CSSProperties
  const [marked, setMarked] = useState<boolean>(false)
  const [toast, setToast] = useState<string | null>(null)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  // 与面板同源：标记在别处变化（卡片书签/右键菜单/其它标签页）时这里跟着变。
  useEffect(() => {
    if (!sessionId) return () => {}
    const sync = (): void => setMarked(hasPendingMark(sessionId))
    sync()
    return subscribePendingStore(sync)
  }, [sessionId])

  useEffect(() => {
    return () => {
      if (toastTimer.current !== undefined) clearTimeout(toastTimer.current)
    }
  }, [])

  if (!sessionId) return null

  /** 显示一条 3 秒后自动消失的小提示。 */
  const showToast = (message: string): void => {
    setToast(message)
    if (toastTimer.current !== undefined) clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => {
      toastTimer.current = undefined
      setToast(null)
    }, 3000)
  }

  const toggle = async (): Promise<void> => {
    if (hasPendingMark(sessionId)) {
      const cleared = await clearPendingMark(sessionId)
      if (!cleared) {
        showToast('同步失败，稍后再试')
        return
      }
      setMarked(false)
      return
    }
    const result = await setPendingMark(sessionId)
    if (result === 'limit') showToast('待处理最多 50 个，先完成一个吧')
    else if (result === 'error') showToast('同步失败，稍后再试')
    else setMarked(true)
  }

  return (
    <div style={{ ...styles.wrapper, ...vars }}>
      <button
        type="button"
        className="lv-fb-header-bookmark"
        title={marked ? '移出待处理' : '标记为待处理'}
        aria-label={marked ? '移出待处理' : '标记为待处理'}
        aria-pressed={marked}
        style={{ ...styles.button, ...(marked ? styles.buttonMarked : {}) }}
        onClick={() => void toggle()}
      >
        <BookmarkIcon filled={marked} />
      </button>
      {toast !== null && (
        <div style={styles.toast} role="status">
          {toast}
        </div>
      )}
    </div>
  )
}

/** 书签图标（与卡片里的同一形状）：实心 = 已标记。 */
function BookmarkIcon({ filled }: { filled: boolean }): JSX.Element {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" aria-hidden="true" focusable="false" style={{ display: 'block' }}>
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

const styles: Record<string, React.CSSProperties> = {
  wrapper: {
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
  },
  button: {
    flex: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 28,
    height: 28,
    padding: 0,
    borderRadius: 999,
    border: '1px solid var(--lv-fb-border)',
    background: 'var(--lv-fb-surface)',
    color: 'var(--lv-fb-text-dim)',
    lineHeight: 0,
    cursor: 'pointer',
  },
  buttonMarked: {
    // 与面板里的实心书签同一个「书签金」，一眼看出它现在是已标记态。
    color: 'var(--lv-fb-bookmark)',
  },
  toast: {
    position: 'absolute',
    top: 'calc(100% + 6px)',
    right: 0,
    zIndex: 1200,
    maxWidth: 260,
    padding: '6px 10px',
    borderRadius: 8,
    border: '1px solid var(--lv-fb-border)',
    background: 'var(--lv-fb-panel)',
    color: 'var(--lv-fb-text)',
    fontSize: 12,
    lineHeight: 1.4,
    boxShadow: 'var(--lv-fb-pill-shadow)',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    pointerEvents: 'none',
  },
}

import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'

/**
 * 右键弹出菜单（popover：顶层渲染 + light dismiss + Esc）
 * 以 (x, y) 为首选位置，显示后测量自身尺寸并钳制在视口内，
 * 避免贴屏幕右/下边缘右键时菜单超出屏幕（内容过高时限制高度滚动）
 */
export function MenuPopup(props: {
  x: number
  y: number
  label: string
  /** 浏览器 light dismiss / Esc 关闭后通知父组件卸载 */
  onClose: () => void
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number; maxHeight?: number }>({
    left: props.x,
    top: props.y,
  })
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    if (!el.matches(':popover-open')) el.showPopover()
    const margin = 4
    // 先显示再量尺寸（popover 关闭时 display:none，量不到布局盒）
    const { width, height } = el.getBoundingClientRect()
    const next: { left: number; top: number; maxHeight?: number } = {
      left: Math.max(margin, Math.min(props.x, window.innerWidth - width - margin)),
      top: Math.max(margin, Math.min(props.y, window.innerHeight - height - margin)),
    }
    if (height > window.innerHeight - margin * 2) next.maxHeight = window.innerHeight - margin * 2
    setPos(next)
  }, [props.x, props.y])
  return (
    <div
      ref={ref}
      className="grid-context-menu"
      role="menu"
      aria-label={props.label}
      popover="auto"
      style={pos}
      onToggle={(event) => {
        if (event.newState === 'closed') props.onClose()
      }}
    >
      {props.children}
    </div>
  )
}

/** 二级子菜单（wxMenu::AppendSubMenu）；hover / 键盘聚焦展开。
 * 用 manual popover 放在顶层：父菜单可纵向滚动时不会把子菜单裁掉（auto 会互相关闭，不能用）。 */
export function MenuSub(props: { label: string; children: ReactNode; disabled?: boolean }) {
  const popupRef = useRef<HTMLDivElement>(null)
  const show = () => {
    const popup = popupRef.current
    if (props.disabled || !popup || popup.matches(':popover-open')) return
    popup.showPopover()
  }
  const hide = () => {
    const popup = popupRef.current
    if (popup?.matches(':popover-open')) popup.hidePopover()
  }
  return (
    <div
      className={`menu-sub${props.disabled ? ' disabled' : ''}`}
      onPointerEnter={show}
      onPointerLeave={hide}
      onFocus={show}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) hide()
      }}
      onKeyDown={(event) => {
        // 第一层 Esc 只收起子菜单，再按一次才关闭根菜单（manual popover 无原生 Esc）
        if (event.key !== 'Escape' || !popupRef.current?.matches(':popover-open')) return
        event.preventDefault()
        event.stopPropagation()
        hide()
      }}
    >
      <button
        type="button"
        className="menu-item menu-sub-label"
        role="menuitem"
        aria-haspopup="menu"
        disabled={props.disabled}
      >
        <span className="menu-label">{props.label}</span>
        <span className="menu-arrow" aria-hidden="true">
          ▸
        </span>
      </button>
      <div ref={popupRef} className="menu-sub-popup" role="menu" popover="manual">
        {props.children}
      </div>
    </div>
  )
}

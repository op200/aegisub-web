/**
 * UI 自动化驱动：DOM 快照（引用号）、查询与合成事件动作。
 * 仅用于没有专门底层 API 的界面交互；字幕/媒体/截图/VFS/Lua 优先走 bridge 对应命名空间。
 */

const INTERACTIVE_SELECTOR = [
  'button',
  'a[href]',
  'input',
  'select',
  'textarea',
  'dialog',
  'summary',
  '[role]',
  '[tabindex]',
  '[contenteditable="true"]',
].join(',')

let refCounter = 0
const refMap = new Map<string, Element>()

function registerRef(element: Element): string {
  const ref = `e${++refCounter}`
  refMap.set(ref, element)
  return ref
}

/** 按快照引用号解析元素（截图等只读场景使用；断开则视为失效） */
export function getRefElement(ref: string): Element | null {
  const element = refMap.get(ref)
  if (!element || !element.isConnected) {
    refMap.delete(ref)
    return null
  }
  return element
}

function isExcluded(element: Element): boolean {
  return Boolean(element.closest('.agent-sidebar, .mcp-sidebar, .agent-backdrop'))
}

function isVisible(element: Element): boolean {
  if (!(element instanceof HTMLElement) && !(element instanceof SVGElement)) return false
  if (element.closest('[hidden], [aria-hidden="true"]')) {
    const hiddenAncestor = element.closest('[hidden], [aria-hidden="true"]')
    if (hiddenAncestor && !element.closest('dialog[open]')) return false
  }
  const style = window.getComputedStyle(element)
  if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')
    return false
  const rect = element.getBoundingClientRect()
  return rect.width > 1 && rect.height > 1
}

function inferRole(element: Element): string {
  const explicit = element.getAttribute('role')
  if (explicit) return explicit
  const tag = element.tagName.toLowerCase()
  if (tag === 'button' || tag === 'summary') return 'button'
  if (tag === 'a') return 'link'
  if (tag === 'select') return 'combobox'
  if (tag === 'textarea') return 'textbox'
  if (tag === 'dialog') return 'dialog'
  if (tag === 'input') {
    const type = (element as HTMLInputElement).type
    if (type === 'checkbox') return 'checkbox'
    if (type === 'radio') return 'radio'
    if (type === 'range') return 'slider'
    if (type === 'button' || type === 'submit' || type === 'reset') return 'button'
    return 'textbox'
  }
  if ((element as HTMLElement).isContentEditable) return 'textbox'
  return tag
}

function accessibleName(element: Element): string {
  const ariaLabel = element.getAttribute('aria-label')
  if (ariaLabel?.trim()) return ariaLabel.trim()
  const labelledBy = element.getAttribute('aria-labelledby')
  if (labelledBy) {
    const text = labelledBy
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent?.trim() ?? '')
      .filter(Boolean)
      .join(' ')
    if (text) return text
  }
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
    const label = element.labels?.[0]?.textContent?.trim()
    if (label) return label
    if (element.placeholder) return element.placeholder
  }
  if (element instanceof HTMLSelectElement) {
    const label = element.labels?.[0]?.textContent?.trim()
    if (label) return label
  }
  const title = element.getAttribute('title')
  if (title?.trim()) return title.trim()
  const text = element.textContent?.replace(/\s+/g, ' ').trim() ?? ''
  if (text) return text.slice(0, 100)
  if (element instanceof HTMLInputElement && element.value) return element.value.slice(0, 100)
  return ''
}

interface ElementDescription {
  ref: string
  tag: string
  role: string
  name: string
  value?: string | boolean
  disabled?: boolean
  checked?: boolean
  expanded?: boolean
  selected?: boolean
  open?: boolean
  placeholder?: string
  dialog?: string
  rect: { x: number; y: number; width: number; height: number }
}

function describeElement(element: Element): ElementDescription {
  const rect = element.getBoundingClientRect()
  const tag = element.tagName.toLowerCase()
  const description: ElementDescription = {
    ref: registerRef(element),
    tag,
    role: inferRole(element),
    name: accessibleName(element),
    rect: {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    },
  }
  if (element instanceof HTMLInputElement) {
    if (element.type === 'checkbox' || element.type === 'radio') {
      description.checked = element.checked
    } else {
      description.value = element.type === 'password' ? '••••••' : element.value
    }
    description.disabled = element.disabled
    if (element.placeholder) description.placeholder = element.placeholder
  } else if (element instanceof HTMLTextAreaElement) {
    description.value =
      element.value.length > 500 ? `${element.value.slice(0, 500)}…` : element.value
    description.disabled = element.disabled
    if (element.placeholder) description.placeholder = element.placeholder
  } else if (element instanceof HTMLSelectElement) {
    description.value = element.value
    description.disabled = element.disabled
  } else if (element instanceof HTMLButtonElement) {
    description.disabled = element.disabled
  }
  const ariaExpanded = element.getAttribute('aria-expanded')
  if (ariaExpanded !== null) description.expanded = ariaExpanded === 'true'
  if (element.getAttribute('aria-selected') === 'true' || element.getAttribute('aria-current'))
    description.selected = true
  if (element instanceof HTMLDialogElement) description.open = element.open
  const dialog = element.closest('dialog')
  if (dialog) {
    const title = dialog.querySelector('header strong, header')?.textContent?.trim()
    if (title) description.dialog = title
  }
  return description
}

function resolveScope(scope: string | undefined): Element {
  if (!scope || scope === 'window') return document.body
  if (scope === 'workspace') return document.querySelector('.workspace') ?? document.body
  const found = document.querySelector(scope)
  if (!found) throw new Error(`找不到 UI 范围选择器: ${scope}`)
  return found
}

export function uiSnapshot(params: Record<string, unknown> = {}): Record<string, unknown> {
  const scopeParam = typeof params.scope === 'string' ? params.scope : undefined
  const maxNodes =
    typeof params.maxNodes === 'number' && params.maxNodes > 0
      ? Math.min(500, Math.floor(params.maxNodes))
      : 200
  const root = resolveScope(scopeParam)
  refMap.clear()
  refCounter = 0
  const elements: ElementDescription[] = []
  let truncated = false
  const candidates = root.querySelectorAll(INTERACTIVE_SELECTOR)
  for (const element of candidates) {
    if (isExcluded(element) || !isVisible(element)) continue
    if (elements.length >= maxNodes) {
      truncated = true
      break
    }
    elements.push(describeElement(element))
  }
  const openDialogs = [...document.querySelectorAll('dialog[open]')]
    .filter((dialog) => !isExcluded(dialog))
    .map((dialog) => ({
      title:
        dialog.querySelector('header strong, header')?.textContent?.trim() ??
        dialog.getAttribute('aria-label') ??
        '',
      open: true,
    }))
  return {
    scope: scopeParam ?? 'window',
    count: elements.length,
    truncated,
    openDialogs,
    elements,
    hint: '使用 ref（如 "e3"）配合 ui_action 操作；界面变化后请重新 ui_snapshot。',
  }
}

export function uiQuery(params: Record<string, unknown> = {}): Record<string, unknown> {
  const selector = typeof params.selector === 'string' ? params.selector : undefined
  const role = typeof params.role === 'string' ? params.role.toLowerCase() : undefined
  const text = typeof params.text === 'string' ? params.text.toLowerCase() : undefined
  const candidates: Element[] = selector
    ? [...document.querySelectorAll(selector)]
    : [...document.querySelectorAll(INTERACTIVE_SELECTOR)]
  const matches: ElementDescription[] = []
  for (const element of candidates) {
    if (isExcluded(element) || !isVisible(element)) continue
    if (role && inferRole(element).toLowerCase() !== role) continue
    if (text) {
      const haystack =
        `${accessibleName(element)} ${element.textContent ?? ''} ${element.getAttribute('placeholder') ?? ''}`.toLowerCase()
      if (!haystack.includes(text)) continue
    }
    matches.push(describeElement(element))
    if (matches.length >= 50) break
  }
  return { count: matches.length, elements: matches }
}

interface ResolvedTarget {
  element: Element
  x: number
  y: number
}

function resolveTarget(params: Record<string, unknown>): ResolvedTarget {
  const x = typeof params.x === 'number' ? params.x : undefined
  const y = typeof params.y === 'number' ? params.y : undefined
  let element: Element | null = null
  const ref = typeof params.ref === 'string' ? params.ref : undefined
  if (ref) {
    const found = refMap.get(ref)
    if (!found || !found.isConnected) {
      refMap.delete(ref)
      throw new Error(`引用 ${ref} 已失效（stale），请重新调用 ui_snapshot`)
    }
    element = found
  } else if (typeof params.selector === 'string' && params.selector) {
    element = document.querySelector(params.selector)
    if (!element) throw new Error(`找不到选择器对应元素: ${params.selector}`)
  }
  if (!element && x !== undefined && y !== undefined) {
    element = document.elementFromPoint(x, y)
    if (!element) throw new Error(`坐标 (${x}, ${y}) 处没有元素`)
  }
  if (!element) throw new Error('需要提供 ref、selector 或 x/y 坐标')
  let px = x
  let py = y
  if (px === undefined || py === undefined) {
    const rect = element.getBoundingClientRect()
    px = rect.x + rect.width / 2
    py = rect.y + rect.height / 2
  }
  return { element, x: px, y: py }
}

function modifierState(modifiers: unknown): {
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
  metaKey: boolean
} {
  const state = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false }
  if (Array.isArray(modifiers)) {
    for (const item of modifiers) {
      const key = String(item).toLowerCase()
      if (key === 'ctrl' || key === 'control') state.ctrlKey = true
      else if (key === 'shift') state.shiftKey = true
      else if (key === 'alt') state.altKey = true
      else if (key === 'meta' || key === 'cmd' || key === 'command') state.metaKey = true
    }
  } else if (modifiers && typeof modifiers === 'object') {
    const record = modifiers as Record<string, unknown>
    state.ctrlKey = record.ctrl === true || record.control === true
    state.shiftKey = record.shift === true
    state.altKey = record.alt === true
    state.metaKey = record.meta === true
  }
  return state
}

function dispatchPointer(
  target: EventTarget,
  type: string,
  x: number,
  y: number,
  options: { button?: number; buttons?: number; mods?: ReturnType<typeof modifierState> } = {},
) {
  const mods = options.mods ?? modifierState(undefined)
  const init: MouseEventInit & { pointerId?: number; pointerType?: string; isPrimary?: boolean } = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    clientX: x,
    clientY: y,
    screenX: x,
    screenY: y,
    button: options.button ?? 0,
    buttons: options.buttons ?? 1,
    ...mods,
    pointerId: 1,
    pointerType: 'mouse',
    isPrimary: true,
  }
  const event =
    typeof PointerEvent === 'function' ? new PointerEvent(type, init) : new MouseEvent(type, init)
  target.dispatchEvent(event)
}

function dispatchMouse(
  target: EventTarget,
  type: string,
  x: number,
  y: number,
  options: {
    button?: number
    buttons?: number
    detail?: number
    mods?: ReturnType<typeof modifierState>
  } = {},
) {
  const mods = options.mods ?? modifierState(undefined)
  target.dispatchEvent(
    new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: x,
      clientY: y,
      screenX: x,
      screenY: y,
      button: options.button ?? 0,
      buttons: options.buttons ?? 1,
      detail: options.detail ?? 1,
      ...mods,
    }),
  )
}

function focusElement(element: Element) {
  const focusable = element as HTMLElement
  if (typeof focusable.focus === 'function') focusable.focus({ preventScroll: true })
}

function clickAt(
  target: Element,
  x: number,
  y: number,
  detail: number,
  mods: ReturnType<typeof modifierState>,
) {
  focusElement(target)
  dispatchPointer(target, 'pointerdown', x, y, { buttons: 1, mods })
  dispatchMouse(target, 'mousedown', x, y, { buttons: 1, detail, mods })
  dispatchPointer(target, 'pointerup', x, y, { buttons: 0, mods })
  dispatchMouse(target, 'mouseup', x, y, { buttons: 0, detail, mods })
  dispatchMouse(target, 'click', x, y, { buttons: 0, detail, mods })
}

function rightClickAt(
  target: Element,
  x: number,
  y: number,
  mods: ReturnType<typeof modifierState>,
) {
  focusElement(target)
  dispatchPointer(target, 'pointerdown', x, y, { button: 2, buttons: 2, mods })
  dispatchMouse(target, 'mousedown', x, y, { button: 2, buttons: 2, mods })
  dispatchPointer(target, 'pointerup', x, y, { button: 2, buttons: 0, mods })
  dispatchMouse(target, 'mouseup', x, y, { button: 2, buttons: 0, mods })
  dispatchMouse(target, 'contextmenu', x, y, { button: 2, buttons: 0, mods })
}

function setNativeValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype =
    element instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set
  if (setter) setter.call(element, value)
  else element.value = value
}

function typeText(element: Element, text: string) {
  focusElement(element)
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
    setNativeValue(element, element.value + text)
    element.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        cancelable: true,
        inputType: 'insertText',
        data: text,
      }),
    )
    element.dispatchEvent(new Event('change', { bubbles: true }))
    return
  }
  if (element instanceof HTMLElement && element.isContentEditable) {
    let inserted = false
    try {
      inserted = document.execCommand('insertText', false, text)
    } catch {
      inserted = false
    }
    if (!inserted) {
      element.textContent = `${element.textContent ?? ''}${text}`
      element.dispatchEvent(
        new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }),
      )
    }
    return
  }
  throw new Error('目标元素不可输入文本（需要 input/textarea/contenteditable）')
}

const KEY_CODES: Record<string, number> = {
  Enter: 13,
  Escape: 27,
  Tab: 9,
  Backspace: 8,
  Delete: 46,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Home: 36,
  End: 35,
  PageUp: 33,
  PageDown: 34,
  ' ': 32,
  Space: 32,
}

function pressKey(element: Element, keySpec: string, modifiers: unknown) {
  const mods = modifierState(modifiers)
  let key = keySpec
  if (keySpec.includes('+') && keySpec.length > 1) {
    const parts = keySpec.split('+')
    key = parts.pop() ?? ''
    for (const part of parts) {
      const lower = part.toLowerCase()
      if (lower === 'ctrl' || lower === 'control') mods.ctrlKey = true
      else if (lower === 'shift') mods.shiftKey = true
      else if (lower === 'alt') mods.altKey = true
      else if (lower === 'meta' || lower === 'cmd') mods.metaKey = true
    }
  }
  const target = element ?? document.activeElement ?? document.body
  const code =
    key.length === 1
      ? /[a-zA-Z]/.test(key)
        ? `Key${key.toUpperCase()}`
        : /[0-9]/.test(key)
          ? `Digit${key}`
          : key === ' '
            ? 'Space'
            : ''
      : key
  const keyCode = KEY_CODES[key] ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0)
  const init: KeyboardEventInit = {
    bubbles: true,
    cancelable: true,
    composed: true,
    view: window,
    key,
    code,
    keyCode,
    which: keyCode,
    ...mods,
  } as KeyboardEventInit
  target.dispatchEvent(new KeyboardEvent('keydown', init))
  if (key.length === 1 || key === 'Enter') {
    target.dispatchEvent(new KeyboardEvent('keypress', init))
  }
  target.dispatchEvent(new KeyboardEvent('keyup', init))
}

function scrollAt(element: Element, x: number, y: number, deltaX: number, deltaY: number) {
  const target = element
  target.dispatchEvent(
    new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: x,
      clientY: y,
      deltaX,
      deltaY,
      deltaMode: 0,
    }),
  )
  let scrollable: Element | null = target
  while (scrollable && scrollable !== document.body) {
    const style = window.getComputedStyle(scrollable)
    const canScrollY =
      (style.overflowY === 'auto' || style.overflowY === 'scroll') &&
      scrollable.scrollHeight > scrollable.clientHeight
    const canScrollX =
      (style.overflowX === 'auto' || style.overflowX === 'scroll') &&
      scrollable.scrollWidth > scrollable.clientWidth
    if (canScrollY || canScrollX) {
      if (canScrollY) scrollable.scrollTop += deltaY
      if (canScrollX) scrollable.scrollLeft += deltaX
      scrollable.dispatchEvent(new Event('scroll', { bubbles: true }))
      break
    }
    scrollable = scrollable.parentElement
  }
}

function dragBetween(params: Record<string, unknown>, startTarget: Element) {
  const from = (params.from ?? {}) as { x?: number; y?: number }
  const to = (params.to ?? {}) as { x?: number; y?: number }
  const fromX = typeof from.x === 'number' ? from.x : undefined
  const fromY = typeof from.y === 'number' ? from.y : undefined
  const toX = typeof to.x === 'number' ? to.x : undefined
  const toY = typeof to.y === 'number' ? to.y : undefined
  if (fromX === undefined || fromY === undefined || toX === undefined || toY === undefined) {
    throw new Error('drag 需要 from:{x,y} 与 to:{x,y}')
  }
  const elementProto = Element.prototype as unknown as {
    setPointerCapture: (pointerId: number) => void
    releasePointerCapture: (pointerId: number) => void
  }
  const originalSet = elementProto.setPointerCapture
  const originalRelease = elementProto.releasePointerCapture
  elementProto.setPointerCapture = () => undefined
  elementProto.releasePointerCapture = () => undefined
  try {
    const startEl = document.elementFromPoint(fromX, fromY) ?? startTarget
    const target = startTarget || startEl
    const mods = modifierState(params.modifiers)
    focusElement(target)
    dispatchPointer(target, 'pointerdown', fromX, fromY, { buttons: 1, mods })
    dispatchMouse(target, 'mousedown', fromX, fromY, { buttons: 1, mods })
    const steps = 6
    for (let step = 1; step <= steps; step += 1) {
      const x = fromX + ((toX - fromX) * step) / steps
      const y = fromY + ((toY - fromY) * step) / steps
      dispatchPointer(target, 'pointermove', x, y, { buttons: 1, mods })
      dispatchMouse(target, 'mousemove', x, y, { buttons: 1, mods })
    }
    dispatchPointer(target, 'pointerup', toX, toY, { buttons: 0, mods })
    dispatchMouse(target, 'mouseup', toX, toY, { buttons: 0, mods })
  } finally {
    elementProto.setPointerCapture = originalSet
    elementProto.releasePointerCapture = originalRelease
  }
}

export async function uiWaitFor(
  params: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const selector = typeof params.selector === 'string' ? params.selector : undefined
  const text = typeof params.text === 'string' ? params.text : undefined
  const gone = params.gone === true
  const timeoutMs =
    typeof params.timeoutMs === 'number' && params.timeoutMs > 0
      ? Math.min(120_000, params.timeoutMs)
      : 5000
  const startedAt = performance.now()
  for (;;) {
    let matched = false
    if (selector) {
      const element = document.querySelector(selector)
      matched = Boolean(element) && (!text || (element?.textContent ?? '').includes(text))
    } else if (text) {
      matched = (document.body.textContent ?? '').includes(text)
    } else {
      matched = true
    }
    const ok = gone ? !matched : matched
    const elapsedMs = Math.round(performance.now() - startedAt)
    if (ok) return { ok: true, elapsedMs }
    if (elapsedMs >= timeoutMs)
      return { ok: false, elapsedMs, error: `waitFor 超时（${timeoutMs}ms）` }
    // oxlint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

export async function uiAct(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const action = typeof params.action === 'string' ? params.action : ''
  if (action === 'waitFor') return await uiWaitFor(params)
  const mods = modifierState(params.modifiers)
  let resolved: ResolvedTarget
  if (action === 'drag' && !params.ref && !params.selector) {
    const from = (params.from ?? {}) as { x?: number; y?: number }
    if (typeof from.x !== 'number' || typeof from.y !== 'number') {
      throw new Error('drag 需要 ref/selector 或 from:{x,y} 与 to:{x,y}')
    }
    const start = document.elementFromPoint(from.x, from.y)
    if (!start) throw new Error(`拖拽起点 (${from.x}, ${from.y}) 处没有元素`)
    resolved = { element: start, x: from.x, y: from.y }
  } else {
    resolved = resolveTarget(params)
  }
  const { element, x, y } = resolved

  switch (action) {
    case 'click':
      clickAt(element, x, y, 1, mods)
      break
    case 'dblclick':
      clickAt(element, x, y, 1, mods)
      clickAt(element, x, y, 2, mods)
      dispatchMouse(element, 'dblclick', x, y, { detail: 2, mods })
      break
    case 'rightclick':
      rightClickAt(element, x, y, mods)
      break
    case 'hover':
      dispatchPointer(element, 'pointermove', x, y, { buttons: 0, mods })
      dispatchMouse(element, 'mouseover', x, y, { buttons: 0, mods })
      dispatchMouse(element, 'mouseenter', x, y, { buttons: 0, mods })
      dispatchMouse(element, 'mousemove', x, y, { buttons: 0, mods })
      break
    case 'focus':
      focusElement(element)
      break
    case 'blur': {
      const focusable = element as HTMLElement
      if (typeof focusable.blur === 'function') focusable.blur()
      break
    }
    case 'type':
      typeText(element, typeof params.text === 'string' ? params.text : '')
      break
    case 'press':
      pressKey(element, typeof params.key === 'string' ? params.key : 'Enter', params.modifiers)
      break
    case 'scroll':
      scrollAt(
        element,
        x,
        y,
        typeof params.deltaX === 'number' ? params.deltaX : 0,
        typeof params.deltaY === 'number' ? params.deltaY : 0,
      )
      break
    case 'drag':
      dragBetween(params, element)
      break
    case 'select': {
      if (!(element instanceof HTMLInputElement) && !(element instanceof HTMLTextAreaElement)) {
        throw new Error('select 需要 input 或 textarea 元素')
      }
      const start = typeof params.start === 'number' ? params.start : 0
      const end = typeof params.end === 'number' ? params.end : element.value.length
      element.focus()
      element.setSelectionRange(start, end)
      element.dispatchEvent(new Event('select', { bubbles: true }))
      document.dispatchEvent(new Event('selectionchange'))
      break
    }
    case 'setValue': {
      const value = params.value
      if (element instanceof HTMLSelectElement) {
        const next = typeof value === 'string' ? value : String(value ?? '')
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
        if (setter) setter.call(element, next)
        else element.value = next
        element.dispatchEvent(new Event('input', { bubbles: true }))
        element.dispatchEvent(new Event('change', { bubbles: true }))
      } else if (
        element instanceof HTMLInputElement &&
        (element.type === 'checkbox' || element.type === 'radio')
      ) {
        const desired = value === true || value === 'true' || value === 'checked' || value === 1
        if (element.checked !== desired) element.click()
      } else if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
        setNativeValue(element, typeof value === 'string' ? value : String(value ?? ''))
        element.dispatchEvent(new Event('input', { bubbles: true }))
        element.dispatchEvent(new Event('change', { bubbles: true }))
      } else if (element instanceof HTMLElement && element.isContentEditable) {
        element.textContent = typeof value === 'string' ? value : String(value ?? '')
        element.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }))
      } else {
        throw new Error('setValue 不支持该元素类型')
      }
      break
    }
    default:
      throw new Error(`未知 UI 动作: ${action}`)
  }
  return { ok: true, action, ref: typeof params.ref === 'string' ? params.ref : undefined, x, y }
}

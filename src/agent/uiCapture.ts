/**
 * UI 窗口/元素截图（DOM 栅格化，不引入新依赖）：
 * 克隆目标 DOM → 内联计算样式 → canvas/video 替换为真实像素 → SVG foreignObject 绘制到 canvas。
 * 打开的 <dialog> / popover 属于 top layer，单独栅格化后按实际坐标合成；默认排除 Agent 侧栏。
 */
import type { ImagePart } from './types'
import { getRefElement } from './uiDriver'

export interface UiCaptureOptions {
  scope?: 'window' | 'workspace' | 'element' | 'viewport'
  ref?: string
  selector?: string
  maxWidth?: number
  inline?: boolean
}

export interface UiCaptureOutput {
  image: ImagePart
  width: number
  height: number
  summary: string
}

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'TEMPLATE', 'NOSCRIPT'])

function resolveCaptureTarget(options: UiCaptureOptions): Element {
  if (options.selector) {
    const found = document.querySelector(options.selector)
    if (!found) throw new Error(`找不到 UI 截图选择器: ${options.selector}`)
    return found
  }
  if (options.ref) {
    const found = getRefElement(options.ref)
    if (!found) throw new Error(`引用 ${options.ref} 已失效，请重新 ui_snapshot`)
    return found
  }
  const scope = options.scope ?? 'window'
  if (scope === 'element') throw new Error('scope=element 需要提供 ref 或 selector')
  if (scope === 'workspace') return document.querySelector('.workspace') ?? document.body
  if (scope === 'viewport') return document.querySelector('.app-shell') ?? document.body
  return document.querySelector('.app-shell') ?? document.body
}

function replaceCanvas(canvas: HTMLCanvasElement): HTMLElement {
  const img = document.createElement('img')
  const rect = canvas.getBoundingClientRect()
  const computed = window.getComputedStyle(canvas)
  try {
    img.src = canvas.toDataURL('image/png')
  } catch {
    img.src =
      'data:image/svg+xml;charset=utf-8,' +
      encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.max(1, Math.round(rect.width))}" height="${Math.max(1, Math.round(rect.height))}"><rect width="100%" height="100%" fill="#222"/></svg>`,
      )
  }
  img.style.width = computed.width
  img.style.height = computed.height
  img.style.display = computed.display === 'inline' ? 'inline-block' : computed.display
  img.style.objectFit = 'fill'
  return img
}

function replaceVideo(video: HTMLVideoElement): HTMLElement {
  const wrapper = document.createElement('div')
  const rect = video.getBoundingClientRect()
  const computed = window.getComputedStyle(video)
  wrapper.style.width = computed.width
  wrapper.style.height = computed.height
  wrapper.style.background = '#111'
  wrapper.style.display = 'block'
  if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
    try {
      const canvas = document.createElement('canvas')
      canvas.width = video.videoWidth
      canvas.height = video.videoHeight
      const context = canvas.getContext('2d')
      if (context) {
        context.drawImage(video, 0, 0, canvas.width, canvas.height)
        const img = document.createElement('img')
        img.src = canvas.toDataURL('image/png')
        img.style.width = '100%'
        img.style.height = '100%'
        img.style.objectFit = computed.objectFit || 'contain'
        img.style.display = 'block'
        wrapper.appendChild(img)
        return wrapper
      }
    } catch {
      // 跨域/未解码帧：保留深色占位
    }
  }
  if (Math.max(rect.width, rect.height) === 0) {
    wrapper.style.width = '1px'
    wrapper.style.height = '1px'
  }
  return wrapper
}

function inlineElementStyles(original: Element, clone: Element): void {
  if (!(clone instanceof HTMLElement) && !(clone instanceof SVGElement)) return
  const computed = window.getComputedStyle(original)
  const style = (clone as HTMLElement).style
  if (!style) return
  let cssText = ''
  for (let index = 0; index < computed.length; index += 1) {
    const property = computed[index]
    if (!property) continue
    const value = computed.getPropertyValue(property)
    if (value) cssText += `${property}:${value};`
  }
  style.cssText = cssText
}

/** 同步原/克隆树：内联样式、替换 canvas/video、回填表单值、移除侧栏与顶层元素 */
function syncCloneTree(original: Element, clone: Element, removeTopLayer: boolean): void {
  if (
    original instanceof HTMLElement &&
    original.matches('.agent-sidebar, .mcp-sidebar, .agent-backdrop')
  ) {
    clone.remove()
    return
  }
  if (SKIP_TAGS.has(original.tagName)) {
    clone.remove()
    return
  }
  if (removeTopLayer && original.matches('dialog[open], [popover]:popover-open')) {
    clone.remove()
    return
  }
  inlineElementStyles(original, clone)

  if (original instanceof HTMLCanvasElement && clone instanceof HTMLElement) {
    const replacement = replaceCanvas(original)
    replacement.style.cssText = clone.style.cssText
    clone.replaceWith(replacement)
    return
  }
  if (original instanceof HTMLVideoElement && clone instanceof HTMLElement) {
    const replacement = replaceVideo(original)
    replacement.style.cssText = `${clone.style.cssText};${replacement.style.cssText}`
    clone.replaceWith(replacement)
    return
  }
  if (original instanceof HTMLInputElement && clone instanceof HTMLInputElement) {
    if (original.type === 'checkbox' || original.type === 'radio') {
      if (original.checked) clone.setAttribute('checked', '')
      else clone.removeAttribute('checked')
    } else {
      clone.setAttribute('value', original.value)
    }
  } else if (original instanceof HTMLTextAreaElement && clone instanceof HTMLTextAreaElement) {
    clone.textContent = original.value
  } else if (original instanceof HTMLSelectElement && clone instanceof HTMLSelectElement) {
    const options = [...original.options]
    const cloneOptions = [...clone.options]
    options.forEach((option, index) => {
      if (option.selected) cloneOptions[index]?.setAttribute('selected', '')
      else cloneOptions[index]?.removeAttribute('selected')
    })
  }
  const originalChildren = [...original.children]
  const cloneChildren = [...clone.children]
  const count = Math.min(originalChildren.length, cloneChildren.length)
  for (let index = 0; index < count; index += 1) {
    syncCloneTree(originalChildren[index], cloneChildren[index], removeTopLayer)
  }
}

function normalizeCloneRoot(clone: HTMLElement, width: number, height: number, background: string) {
  clone.style.margin = '0'
  clone.style.position = 'relative'
  clone.style.left = '0'
  clone.style.top = '0'
  clone.style.right = 'auto'
  clone.style.bottom = 'auto'
  clone.style.inset = 'auto'
  clone.style.transform = 'none'
  clone.style.width = `${width}px`
  clone.style.height = `${height}px`
  clone.style.maxWidth = 'none'
  clone.style.maxHeight = 'none'
  clone.style.overflow = 'hidden'
  clone.style.background = background
  clone.removeAttribute('open')
}

function loadSvgImage(svg: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    const timer = window.setTimeout(() => reject(new Error('UI 截图渲染超时')), 15000)
    image.onload = () => {
      window.clearTimeout(timer)
      resolve(image)
    }
    image.onerror = () => {
      window.clearTimeout(timer)
      reject(new Error('UI 截图 SVG 栅格化失败'))
    }
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
  })
}

async function rasterizeElement(
  element: Element,
  width: number,
  height: number,
  background: string,
  removeTopLayer: boolean,
): Promise<HTMLImageElement> {
  const clone = element.cloneNode(true) as HTMLElement
  syncCloneTree(element, clone, removeTopLayer)
  normalizeCloneRoot(clone, width, height, background)
  const wrapper = document.createElement('div')
  wrapper.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml')
  wrapper.style.cssText = `width:${width}px;height:${height}px;overflow:hidden;position:relative;background:${background};`
  wrapper.appendChild(clone)
  const markup = new XMLSerializer().serializeToString(wrapper)
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><foreignObject x="0" y="0" width="${width}" height="${height}">${markup}</foreignObject></svg>`
  return await loadSvgImage(svg)
}

function isTopLayerVisible(element: Element): boolean {
  if (element instanceof HTMLElement) {
    const style = window.getComputedStyle(element)
    if (style.display === 'none' || style.visibility === 'hidden') return false
  }
  const rect = element.getBoundingClientRect()
  return rect.width > 1 && rect.height > 1
}

export async function captureUi(options: UiCaptureOptions = {}): Promise<UiCaptureOutput> {
  const target = resolveCaptureTarget(options)
  const targetRect = target.getBoundingClientRect()
  const width = Math.max(1, Math.round(targetRect.width || window.innerWidth))
  const height = Math.max(1, Math.round(targetRect.height || window.innerHeight))
  const bodyStyle = window.getComputedStyle(document.body)
  const background =
    bodyStyle.backgroundColor && bodyStyle.backgroundColor !== 'rgba(0, 0, 0, 0)'
      ? bodyStyle.backgroundColor
      : '#ffffff'
  const maxWidth =
    options.maxWidth && options.maxWidth > 0 ? options.maxWidth : Math.min(width, 1600)
  const scale = Math.min(1, maxWidth / width)
  const outputWidth = Math.max(1, Math.round(width * scale))
  const outputHeight = Math.max(1, Math.round(height * scale))

  const baseImage = await rasterizeElement(target, width, height, background, true)
  const canvas = document.createElement('canvas')
  canvas.width = outputWidth
  canvas.height = outputHeight
  const context = canvas.getContext('2d')
  if (!context) throw new Error('无法创建 2D 画布')
  context.drawImage(baseImage, 0, 0, outputWidth, outputHeight)

  // 顶层元素（模态/非模态 dialog、popover）不在克隆树内，按实际位置合成
  const topLayers = [
    ...document.querySelectorAll('dialog[open]'),
    ...document.querySelectorAll('[popover]:popover-open'),
  ].filter(
    (element) =>
      !element.closest('.agent-sidebar, .mcp-sidebar') &&
      !element.contains(target) &&
      isTopLayerVisible(element),
  )
  for (const layer of topLayers) {
    const rect = layer.getBoundingClientRect()
    const layerWidth = Math.max(1, Math.round(rect.width))
    const layerHeight = Math.max(1, Math.round(rect.height))
    const layerStyle = window.getComputedStyle(layer)
    const layerBackground =
      layerStyle.backgroundColor && layerStyle.backgroundColor !== 'rgba(0, 0, 0, 0)'
        ? layerStyle.backgroundColor
        : background
    try {
      // oxlint-disable-next-line no-await-in-loop -- 顶层元素按 z 顺序串行合成
      const layerImage = await rasterizeElement(
        layer,
        layerWidth,
        layerHeight,
        layerBackground,
        false,
      )
      const dx = (rect.x - targetRect.x) * scale
      const dy = (rect.y - targetRect.y) * scale
      context.drawImage(layerImage, dx, dy, layerWidth * scale, layerHeight * scale)
    } catch {
      // 单个顶层元素栅格化失败不阻断整张截图
    }
  }

  const dataUrl = canvas.toDataURL('image/png')
  const data = dataUrl.slice(dataUrl.indexOf(',') + 1)
  const scope = options.scope ?? (options.ref || options.selector ? 'element' : 'window')
  return {
    image: { mimeType: 'image/png', data },
    width: outputWidth,
    height: outputHeight,
    summary: `UI 截图（${scope}）：${outputWidth}×${outputHeight}，内存直传未落盘`,
  }
}

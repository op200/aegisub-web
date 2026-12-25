/**
 * 后台无感帧渲染：独立隐藏 <video> 解码 + headless JASSUB + 色彩校正层。
 * 不触碰主预览的 <video>/canvas，不改变当前播放时间；请求串行队列 + 最近 8 帧缓存。
 * 支持 dummy 视频、任意虚拟分辨率（默认限制最大边 1280 以控制 token）与 full/raw/subs 三模式。
 */
import { exportAss } from '../core/format'
import { getScriptInfo } from '../core/resample'
import type { YcbcrColorspace } from '../core/resample'
import type { SubtitleDocument } from '../core/types'
import { resolveVideoColorTransform, VideoColorStage } from '../media/videoColor'
import type { MediaSource } from '../platform/types'
import { fontCacheVersion } from '../storage/fontStore'
import { createAssRenderer, type AssRenderer } from '../ui/assRenderer'

export interface FrameRenderRequest {
  media: MediaSource | null
  document: SubtitleDocument
  timeMs: number
  kind: 'full' | 'raw' | 'subs'
  width?: number
  height?: number
  fit?: 'contain' | 'stretch'
  background?: string
  format?: 'png' | 'jpeg' | 'webp'
  quality?: number
  colorspace: YcbcrColorspace
  videoSize: { width: number; height: number }
  /** 未显式指定 width/height 时的最大边（默认 1280） */
  maxEdge?: number
}

export interface FrameRenderResult {
  mimeType: string
  data: string
  bytes: Uint8Array
  width: number
  height: number
}

const DEFAULT_MAX_EDGE = 1280
const MAX_DIMENSION = 4096
const MAX_PIXELS = 16_777_216
const CACHE_LIMIT = 8
const SEEK_TIMEOUT_MS = 6000

let queue: Promise<unknown> = Promise.resolve()
const cache = new Map<string, FrameRenderResult>()
// 文档对象在每次提交后会被替换；用对象身份而非 revision 区分同名/同修订号的新文档
const documentIds = new WeakMap<SubtitleDocument, number>()
let nextDocumentId = 1

function documentIdentity(document: SubtitleDocument): number {
  let id = documentIds.get(document)
  if (id === undefined) {
    id = nextDocumentId
    nextDocumentId += 1
    documentIds.set(document, id)
  }
  return id
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk))
  }
  return btoa(binary)
}

function clampInt(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)))
}

function colorComponents(color: string): [number, number, number] {
  const hex = color.trim()
  if (/^#[0-9a-f]{6}$/i.test(hex)) {
    return [
      Number.parseInt(hex.slice(1, 3), 16),
      Number.parseInt(hex.slice(3, 5), 16),
      Number.parseInt(hex.slice(5, 7), 16),
    ]
  }
  const match = /^rgba?\(([^)]+)\)$/i.exec(hex)
  if (match) {
    const parts = match[1].split(',').map((item) => Number.parseFloat(item.trim()))
    return [parts[0] || 0, parts[1] || 0, parts[2] || 0]
  }
  return [0, 0, 0]
}

function dummyCheckerLightColor(r: number, g: number, b: number): string {
  return `rgb(${Math.min(255, r + 24)}, ${Math.min(255, g + 24)}, ${Math.min(255, b + 24)})`
}

function drawDummyBackground(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  color: string,
  pattern: boolean,
  scale: number,
): void {
  context.fillStyle = color
  context.fillRect(x, y, w, h)
  if (!pattern) return
  const [r, g, b] = colorComponents(color)
  const cell = Math.max(1, 8 * scale)
  context.fillStyle = dummyCheckerLightColor(r, g, b)
  const cols = Math.ceil(w / cell)
  const rows = Math.ceil(h / cell)
  for (let row = 0; row < rows; row += 1) {
    for (let col = 0; col < cols; col += 1) {
      if ((row & 1) !== (col & 1)) context.fillRect(x + col * cell, y + row * cell, cell, cell)
    }
  }
}

// ---- 隐藏 video 元素（独立解码，不加入主预览） ----
let hiddenVideo: HTMLVideoElement | null = null
let hiddenVideoUrl = ''

function ensureHiddenVideo(url: string): HTMLVideoElement {
  if (!hiddenVideo) {
    const video = document.createElement('video')
    video.muted = true
    video.playsInline = true
    video.preload = 'auto'
    video.style.cssText =
      'position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;'
    document.body.appendChild(video)
    hiddenVideo = video
  }
  if (hiddenVideoUrl !== url) {
    hiddenVideoUrl = url
    hiddenVideo.src = url
    hiddenVideo.load()
  }
  return hiddenVideo
}

function waitForVideoEvent(
  video: HTMLVideoElement,
  event: string,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      window.clearTimeout(timer)
      video.removeEventListener(event, onEvent)
      video.removeEventListener('error', onError)
    }
    const onEvent = () => {
      cleanup()
      resolve()
    }
    const onError = () => {
      cleanup()
      reject(new Error('视频解码失败'))
    }
    const timer = window.setTimeout(() => {
      cleanup()
      reject(new Error(`等待视频 ${event} 超时`))
    }, timeoutMs)
    video.addEventListener(event, onEvent, { once: true })
    video.addEventListener('error', onError, { once: true })
  })
}

async function seekHiddenVideo(video: HTMLVideoElement, timeMs: number): Promise<void> {
  if (video.readyState < 1) {
    await waitForVideoEvent(video, 'loadedmetadata', SEEK_TIMEOUT_MS)
  }
  const duration = Number.isFinite(video.duration) ? video.duration : Number.POSITIVE_INFINITY
  const target = Math.max(0, Math.min(timeMs / 1000, Math.max(0, duration - 0.001)))
  if (Math.abs(video.currentTime - target) > 0.0005) {
    const seeked = waitForVideoEvent(video, 'seeked', SEEK_TIMEOUT_MS)
    video.currentTime = target
    await seeked
  } else if (video.readyState < 2) {
    await waitForVideoEvent(video, 'loadeddata', SEEK_TIMEOUT_MS)
  }
  if (video.readyState < 2) {
    await waitForVideoEvent(video, 'loadeddata', SEEK_TIMEOUT_MS)
  }
}

// ---- 色彩层复用 ----
let colorCanvas: HTMLCanvasElement | null = null
let colorStage: VideoColorStage | null = null
let colorStageFailed = false

function ensureColorStage(): { canvas: HTMLCanvasElement; stage: VideoColorStage } | null {
  if (colorStageFailed) return null
  if (!colorCanvas) {
    colorCanvas = document.createElement('canvas')
    colorStage = VideoColorStage.create(colorCanvas)
    if (!colorStage) {
      colorStageFailed = true
      colorCanvas = null
      return null
    }
  }
  return colorCanvas && colorStage ? { canvas: colorCanvas, stage: colorStage } : null
}

// ---- headless JASSUB 字幕渲染器复用 ----
let subRenderer: AssRenderer | null = null
let subTrack = ''
let subRendererFailed: string | null = null
let renderedFontVersion = fontCacheVersion()

function resetSubtitleRenderer(): void {
  cache.clear()
  subRenderer?.destroy()
  subRenderer = null
  subTrack = ''
  subRendererFailed = null
  renderedFontVersion = fontCacheVersion()
}

async function ensureSubRenderer(document: SubtitleDocument): Promise<AssRenderer> {
  if (subRendererFailed) throw new Error(subRendererFailed)
  const content = exportAss(document)
  if (!subRenderer) {
    try {
      subRenderer = await createAssRenderer(null, content, { headless: true })
      subTrack = content
    } catch (error) {
      subRendererFailed = error instanceof Error ? error.message : String(error)
      throw error
    }
  } else if (content !== subTrack) {
    await subRenderer.applyTrackNow(content)
    subTrack = content
  }
  return subRenderer
}

function computeOutputSize(
  request: { width?: number; height?: number; maxEdge?: number },
  baseWidth: number,
  baseHeight: number,
): { width: number; height: number } {
  let width = request.width
  let height = request.height
  if (width === undefined && height === undefined) {
    const maxEdge = request.maxEdge ?? DEFAULT_MAX_EDGE
    const longest = Math.max(baseWidth, baseHeight)
    const scale = longest > maxEdge ? maxEdge / longest : 1
    width = baseWidth * scale
    height = baseHeight * scale
  } else if (width === undefined && height !== undefined) {
    width = (height * baseWidth) / Math.max(1, baseHeight)
  } else if (height === undefined && width !== undefined) {
    height = (width * baseHeight) / Math.max(1, baseWidth)
  }
  let outW = clampInt(width ?? baseWidth, 16, MAX_DIMENSION)
  let outH = clampInt(height ?? baseHeight, 16, MAX_DIMENSION)
  if (outW * outH > MAX_PIXELS) {
    const scale = Math.sqrt(MAX_PIXELS / (outW * outH))
    outW = Math.max(16, Math.floor(outW * scale))
    outH = Math.max(16, Math.floor(outH * scale))
  }
  return { width: outW, height: outH }
}

function cacheKey(request: FrameRenderRequest, outW: number, outH: number): string {
  return [
    documentIdentity(request.document),
    request.document.revision,
    request.media?.url ?? request.media?.dummy?.color ?? 'none',
    request.media?.dummy
      ? `${request.media.dummy.width}x${request.media.dummy.height}:${request.media.dummy.pattern}`
      : `${request.videoSize.width}x${request.videoSize.height}`,
    request.colorspace,
    Math.round(request.timeMs),
    request.kind,
    outW,
    outH,
    request.fit ?? 'contain',
    request.background ?? '',
    request.format ?? 'png',
    request.quality ?? '',
  ].join('|')
}

async function renderNow(request: FrameRenderRequest): Promise<FrameRenderResult> {
  // 导入字体不改变字幕修订号，旧的帧和 libass 实例需要一起失效。
  if (renderedFontVersion !== fontCacheVersion()) resetSubtitleRenderer()
  const media = request.media
  const kind = request.kind
  const dummy = media?.dummy
  let baseWidth = dummy?.width ?? (request.videoSize.width || 1280)
  let baseHeight = dummy?.height ?? (request.videoSize.height || 720)
  if (kind === 'subs' && !dummy) {
    // 仅字幕且无视频：优先按脚本 PlayRes 作为基准尺寸
    const playResX = Number.parseInt(getScriptInfo(request.document.scriptInfo, 'PlayResX'), 10)
    const playResY = Number.parseInt(getScriptInfo(request.document.scriptInfo, 'PlayResY'), 10)
    if (Number.isFinite(playResX) && playResX > 0 && Number.isFinite(playResY) && playResY > 0) {
      baseWidth = playResX
      baseHeight = playResY
    }
  }
  if (kind !== 'subs' && !media)
    throw new Error('当前没有载入视频，无法截取视频画面（仅字幕请用 kind:"subs"）')

  const { width: outW, height: outH } = computeOutputSize(request, baseWidth, baseHeight)
  const key = cacheKey(request, outW, outH)
  const cached = cache.get(key)
  if (cached) {
    cache.delete(key)
    cache.set(key, cached)
    return cached
  }

  const output = document.createElement('canvas')
  output.width = outW
  output.height = outH
  const context = output.getContext('2d')
  if (!context) throw new Error('无法创建 2D 画布')

  const fit = request.fit ?? 'contain'
  let destX = 0
  let destY = 0
  let destW = outW
  let destH = outH
  if (fit === 'contain') {
    const scale = Math.min(outW / baseWidth, outH / baseHeight)
    destW = Math.max(1, Math.round(baseWidth * scale))
    destH = Math.max(1, Math.round(baseHeight * scale))
    destX = Math.round((outW - destW) / 2)
    destY = Math.round((outH - destH) / 2)
  }

  if (kind === 'subs') {
    if (request.background) {
      context.fillStyle = request.background
      context.fillRect(0, 0, outW, outH)
    }
  } else {
    context.fillStyle = request.background ?? '#000000'
    context.fillRect(0, 0, outW, outH)
    if (dummy) {
      drawDummyBackground(
        context,
        destX,
        destY,
        destW,
        destH,
        dummy.color,
        dummy.pattern,
        destW / Math.max(1, dummy.width),
      )
    } else if (media) {
      const video = ensureHiddenVideo(media.url)
      await seekHiddenVideo(video, request.timeMs)
      const stageInfo = ensureColorStage()
      const headerValue = getScriptInfo(request.document.scriptInfo, 'YCbCr Matrix')
      const transform = resolveVideoColorTransform(
        request.colorspace,
        headerValue,
        baseWidth,
        baseHeight,
      )
      let drawn = false
      if (stageInfo) {
        stageInfo.stage.setSource(video)
        stageInfo.stage.setTransform(transform)
        stageInfo.stage.measure(destW, destH)
        if (stageInfo.stage.draw()) {
          context.drawImage(stageInfo.canvas, destX, destY, destW, destH)
          drawn = true
        }
      }
      if (!drawn) {
        try {
          context.drawImage(video, destX, destY, destW, destH)
        } catch {
          throw new Error('视频帧绘制失败（可能尚未解码完成）')
        }
      }
    }
  }

  if (kind !== 'raw') {
    const renderer = await ensureSubRenderer(request.document)
    const subCanvas = document.createElement('canvas')
    subCanvas.width = destW
    subCanvas.height = destH
    const subContext = subCanvas.getContext('2d')
    if (!subContext) throw new Error('无法创建字幕合成画布')
    await renderer.captureInto(subContext, request.timeMs)
    context.drawImage(subCanvas, destX, destY, destW, destH)
  }

  const format = request.format ?? 'png'
  const mimeType = format === 'jpeg' ? 'image/jpeg' : format === 'webp' ? 'image/webp' : 'image/png'
  const quality = format === 'png' ? undefined : Math.max(0.1, Math.min(1, request.quality ?? 0.9))
  const blob = await new Promise<Blob | null>((resolve) =>
    output.toBlob(resolve, mimeType, quality),
  )
  if (!blob) throw new Error('图片编码失败')
  const bytes = new Uint8Array(await blob.arrayBuffer())
  const result: FrameRenderResult = {
    mimeType,
    data: bytesToBase64(bytes),
    bytes,
    width: outW,
    height: outH,
  }
  cache.set(key, result)
  if (cache.size > CACHE_LIMIT) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  return result
}

export interface CanvasFrameEncodeRequest {
  source: HTMLCanvasElement
  kind: 'full' | 'raw' | 'subs'
  width?: number
  height?: number
  fit?: 'contain' | 'stretch'
  background?: string
  format?: 'png' | 'jpeg' | 'webp'
  quality?: number
  maxEdge?: number
}

/** 将视频栏截图管线产出的原始画布缩放/填充背景并编码为 PNG/JPEG/WebP */
export async function encodeCanvasFrame(
  request: CanvasFrameEncodeRequest,
): Promise<FrameRenderResult> {
  const source = request.source
  const baseWidth = source.width || 1280
  const baseHeight = source.height || 720
  const { width: outW, height: outH } = computeOutputSize(request, baseWidth, baseHeight)
  const output = document.createElement('canvas')
  output.width = outW
  output.height = outH
  const context = output.getContext('2d')
  if (!context) throw new Error('无法创建 2D 画布')
  const fit = request.fit ?? 'contain'
  let destX = 0
  let destY = 0
  let destW = outW
  let destH = outH
  if (fit === 'contain') {
    const scale = Math.min(outW / baseWidth, outH / baseHeight)
    destW = Math.max(1, Math.round(baseWidth * scale))
    destH = Math.max(1, Math.round(baseHeight * scale))
    destX = Math.round((outW - destW) / 2)
    destY = Math.round((outH - destH) / 2)
  }
  if (request.kind === 'subs') {
    if (request.background) {
      context.fillStyle = request.background
      context.fillRect(0, 0, outW, outH)
    }
  } else {
    context.fillStyle = request.background ?? '#000000'
    context.fillRect(0, 0, outW, outH)
  }
  context.drawImage(source, destX, destY, destW, destH)
  const format = request.format ?? 'png'
  const mimeType = format === 'jpeg' ? 'image/jpeg' : format === 'webp' ? 'image/webp' : 'image/png'
  const quality = format === 'png' ? undefined : Math.max(0.1, Math.min(1, request.quality ?? 0.9))
  const blob = await new Promise<Blob | null>((resolve) =>
    output.toBlob(resolve, mimeType, quality),
  )
  if (!blob) throw new Error('图片编码失败')
  const bytes = new Uint8Array(await blob.arrayBuffer())
  return {
    mimeType,
    data: bytesToBase64(bytes),
    bytes,
    width: outW,
    height: outH,
  }
}

/** 串行排队渲染（并发请求按调用顺序执行，避免解码/渲染争用） */
export function renderFrame(request: FrameRenderRequest): Promise<FrameRenderResult> {
  const task = queue.catch(() => undefined).then(() => renderNow(request))
  queue = task.catch(() => undefined)
  return task
}

export function clearFrameRenderCache(): void {
  cache.clear()
}

export function disposeFrameRenderer(): void {
  resetSubtitleRenderer()
  if (hiddenVideo) {
    hiddenVideo.remove()
    hiddenVideo = null
    hiddenVideoUrl = ''
  }
  if (colorStage) {
    colorStage.destroy()
    colorStage = null
  }
  colorCanvas = null
  colorStageFailed = false
}

import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'

import {
  getOptionBool,
  getOptionInt,
  getOptionListBool,
  getOptionString,
  setOption,
  useOptionsVersion,
} from '../../config/options'
import { IGNORE_BLOCKS, characterCount } from '../../core/characterCount'
import { formatEditorTime } from '../../core/time'
import type { SubtitleCue } from '../../core/types'
import type { Framerate } from '../../core/vfr'
import { getGridContext } from '../aegisubMenus'
import type { GridTagsMode } from '../commandRegistry'
import { COMMANDS } from '../commands'
import { tPlain, useLocaleVersion } from '../i18n'
import { MenuPopup } from './MenuPopup'

interface SubtitleGridProps {
  cues: SubtitleCue[]
  activeId: string | null
  selectedIds: Set<string>
  currentTimeMs: number
  textMode: GridTagsMode
  frameRate: Framerate
  frameMode: boolean
  /** 视频已加载（IsDisplayed 前置条件：无视频不高亮 in-frame 行） */
  hasVideo: boolean
  onSelect: (id: string, modifiers: { toggle: boolean; range: boolean }) => void
  /** 块选（拖动）：anchor..row，union = ctrl 并集；App 端负责把锚点恢复为 fromId */
  onSelectRange: (fromId: string, toId: string, union: boolean) => void
  /** 当前锚点行（base_grid.cpp extendRow：shift 扩选/拖动块的起点） */
  getAnchorId: () => string | null
  onActivate: (cue: SubtitleCue) => void
  onSetActive: (id: string) => void
  onCommand: (id: string) => void
  isCommandEnabled: (id: string) => boolean
  /** 打开文档时恢复 Project Garbage 的滚动位置（token 变化触发） */
  scrollRestore?: { row: number; token: number }
  /** 当前首行行号（Project Garbage 保存用） */
  onScrollRowChange?: (row: number) => void
}

interface GridColumnDef {
  key: string
  label: string
  /** grid_column.cpp 的列描述（列显隐菜单标题） */
  description: string
  centered?: boolean
  /** 内容驱动宽度的最小值（填充列 = 最小宽） */
  width: number
  /** Aegisub GridColumnText::Width()=5000：吸收全部剩余横向空间 */
  fill?: boolean
  /** GridColumn::CanHide：Text 列不可隐藏 */
  canHide?: boolean
}

/** Aegisub 网格列（顺序与 GetGridColumns 一致） */
const GRID_COLUMNS: GridColumnDef[] = [
  {
    key: 'number',
    label: '#',
    description: 'Line Number',
    centered: true,
    width: 0,
    canHide: true,
  },
  { key: 'layer', label: 'L', description: 'Layer', centered: true, width: 0, canHide: true },
  {
    key: 'start',
    label: 'Start',
    description: 'Start Time',
    centered: true,
    width: 0,
    canHide: true,
  },
  { key: 'end', label: 'End', description: 'End Time', centered: true, width: 0, canHide: true },
  {
    key: 'cps',
    label: 'CPS',
    description: 'Characters Per Second',
    centered: true,
    width: 0,
    canHide: true,
  },
  { key: 'style', label: 'Style', description: 'Style', width: 0, canHide: true },
  { key: 'actor', label: 'Actor', description: 'Actor', width: 0, canHide: true },
  { key: 'effect', label: 'Effect', description: 'Effect', width: 0, canHide: true },
  {
    key: 'marginL',
    label: 'Left',
    description: 'Left Margin',
    centered: true,
    width: 0,
    canHide: true,
  },
  {
    key: 'marginR',
    label: 'Right',
    description: 'Right Margin',
    centered: true,
    width: 0,
    canHide: true,
  },
  {
    key: 'marginV',
    label: 'Vert',
    description: 'Vertical Margin',
    centered: true,
    width: 0,
    canHide: true,
  },
  { key: 'text', label: 'Text', description: 'Text', width: 160, fill: true, canHide: false },
]

const OVERSCAN = 8
/** 网格竖向滚动条宽度（源码用系统滚动条宽度，Win32 约 17px；web 取 15px） */
const SCROLLBAR_WIDTH = 15
/** 滚动条两端箭头按钮高度（Win32 滚动条箭头为正方形，与滚动条同宽） */
const SCROLLBAR_ARROW = SCROLLBAR_WIDTH
/** 滚轮一档滚动的行数（源码 base_grid.cpp OnMouseEvent：step 默认 3） */
const WHEEL_STEP_ROWS = 3

/** 网格字号（px）：Subtitle/Grid/Font Size 由 pt 转 px（9pt → 12px） */
function gridFontSize(): number {
  return Math.round((getOptionInt('Subtitle/Grid/Font Size') * 4) / 3)
}

/** 网格字体族（源码 base_grid.cpp UpdateStyle 的 `font = *wxNORMAL_FONT`：Face 为空时
 * 用系统 UI 字体（system-ui，中文 Windows 下即微软雅黑 UI），不用硬编码的 Segoe UI） */
function gridFontFamily(): string {
  const face = getOptionString('Subtitle/Grid/Font Face')
  return face
    ? `"${face}", system-ui, 'Microsoft YaHei UI', sans-serif`
    : `system-ui, 'Microsoft YaHei UI', sans-serif`
}

/** 网格字体（Subtitle/Grid/Font Face + Font Size；9pt → 12px） */
function gridFont(): string {
  return `${gridFontSize()}px ${gridFontFamily()}`
}

/** 表头字体（.subtitle-grid-header：12px/600，跟随系统 UI 字体，不随 Font Size 选项） */
function headerFont(): string {
  return `600 12px ${gridFontFamily()}`
}

let measureCtx: CanvasRenderingContext2D | null = null
// measureText 缓存：按字体分层，避免每次查询都拼接 key 字符串（拖动期间每帧对全部行
// 实测 3 列，拼串分配带来可见 GC）；文本×字体组合有限，超上限整表清空防膨胀。
// 注意 font 必须由调用方传入（默认参数里的 gridFont() 会在每次调用时重新求值，
// 拖动期间全表扫描会放大成数万次选项查询）
const textWidthCache = new Map<string, Map<string, number>>()
let textWidthCacheSize = 0
function textWidth(text: string, font: string): number {
  if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d')
  if (!measureCtx) return 0
  let byFont = textWidthCache.get(font)
  if (!byFont) {
    byFont = new Map()
    textWidthCache.set(font, byFont)
  }
  const cached = byFont.get(text)
  if (cached !== undefined) return cached
  measureCtx.font = font
  const width = measureCtx.measureText(text).width
  if (textWidthCacheSize >= 65536) {
    textWidthCache.clear()
    textWidthCacheSize = 0
    byFont = new Map()
    textWidthCache.set(font, byFont)
  }
  byFont.set(text, width)
  textWidthCacheSize += 1
  return width
}

/**
 * 网格字符高度（源码 base_grid.cpp UpdateStyle：dc.GetCharHeight()）。
 * Chromium 的 line-height:normal 行盒高 == fontBoundingBoxAscent + fontBoundingBoxDescent
 * （12px 系统 UI 字体实测 12 + 3 = 15）；度量不可用时退回字号。
 */
function gridCharHeight(): number {
  if (!measureCtx) measureCtx = document.createElement('canvas').getContext('2d')
  if (!measureCtx) return gridFontSize()
  measureCtx.font = gridFont()
  const metrics = measureCtx.measureText('Hg')
  const height = metrics.fontBoundingBoxAscent + metrics.fontBoundingBoxDescent
  return Number.isFinite(height) && height > 0 ? height : gridFontSize()
}

/** 网格行高 / 表头行高（base_grid.cpp UpdateStyle：lineHeight = dc.GetCharHeight() + 4） */
export function gridRowHeight(): number {
  return gridCharHeight() + 4
}

/**
 * 设备像素比：网格线宽取 1/dpr，正好覆盖 1 个设备像素。
 * 随浏览器缩放、跨屏拖动变化（resolution 媒体查询在 dpr 改变时触发）。
 */
function useDevicePixelRatio(): number {
  const [dpr, setDpr] = useState(() => window.devicePixelRatio || 1)
  useEffect(() => {
    let query: MediaQueryList | null = null
    const update = () => {
      const next = window.devicePixelRatio || 1
      setDpr(next)
      query?.removeEventListener('change', update)
      query = window.matchMedia(`(resolution: ${next}dppx)`)
      query.addEventListener('change', update)
    }
    update()
    return () => query?.removeEventListener('change', update)
  }, [])
  return dpr
}
/**
 * Aegisub GridColumn::UpdateWidth：width = 10 + max(内容宽, 表头宽)。
 * web 移植按真实渲染占用取值：单元格 4 左 + 5 右内边距 + 1px 右边框（共 10，对齐
 * grid_column.cpp Paint 的 x + 4 与 UpdateWidth 的 10）；
 * 表头按 12px/600 实测（翻译后 CJK 列名更宽，须保证不换行）；
 * 内容为空（Layer/边距全 0）时列宽为 0 → 列折叠隐藏。
 * 帧模式下 Start/End 列宽按最大帧号计算（grid_column.cpp）。
 * 拖动期间每帧都会走到这里，故单趟遍历各列取值（不建中间数组、不额外分配字符串）。
 */
function computeGridWidths(
  cues: SubtitleCue[],
  frameRate?: Framerate,
  frameMode?: boolean,
): { widths: number[]; fixedWidth: number } {
  const withFrames = !!frameMode && !!frameRate?.isLoaded()
  // 拖动期间本函数每帧对全表扫描，字体取一次、宽度查询记账化（单值比较而非重复查缓存）
  const font = gridFont()
  let maxLayer = 0
  let maxL = 0
  let maxR = 0
  let maxV = 0
  let maxFrame = 0
  let maxStyleW = 0
  let maxActorW = 0
  let maxEffectW = 0
  for (const cue of cues) {
    if (cue.layer > maxLayer) maxLayer = cue.layer
    if (cue.marginL > maxL) maxL = cue.marginL
    if (cue.marginR > maxR) maxR = cue.marginR
    if (cue.marginV > maxV) maxV = cue.marginV
    if (withFrames && frameRate) {
      const frame = frameRate.frameAtTime(cue.endMs, 'end')
      if (frame > maxFrame) maxFrame = frame
    }
    if (cue.style) {
      const width = textWidth(cue.style, font)
      if (width > maxStyleW) maxStyleW = width
    }
    if (cue.actor) {
      const width = textWidth(cue.actor, font)
      if (width > maxActorW) maxActorW = width
    }
    if (cue.effect) {
      const width = textWidth(cue.effect, font)
      if (width > maxEffectW) maxEffectW = width
    }
  }
  const maxFrameText = withFrames ? String(maxFrame) : ''
  const maxByKey: Record<string, number> = {
    number: textWidth(cues.length ? String(cues.length) : '1', font),
    layer: maxLayer ? textWidth(String(maxLayer), font) : 0,
    start: maxFrameText ? textWidth(maxFrameText, font) : textWidth('0:00:00.00', font),
    end: maxFrameText ? textWidth(maxFrameText, font) : textWidth('0:00:00.00', font),
    cps: textWidth('999', font),
    style: maxStyleW,
    actor: maxActorW,
    effect: maxEffectW,
    marginL: maxL ? textWidth(String(maxL), font) : 0,
    marginR: maxR ? textWidth(String(maxR), font) : 0,
    marginV: maxV ? textWidth(String(maxV), font) : 0,
  }
  const widths = GRID_COLUMNS.map((column) => {
    if (column.fill) return column.width
    const content = maxByKey[column.key] ?? 0
    if (!content) return 0
    // grid_column.cpp UpdateWidth：width = 10 + max(内容宽, 表头宽)（10 为固定内边距）
    const headerNeed = textWidth(tPlain(column.label), headerFont()) + 10
    const contentNeed = content + 10
    return Math.ceil(Math.max(headerNeed, contentNeed))
  })
  const fixedWidth = widths.filter((_, i) => !GRID_COLUMNS[i].fill).reduce((sum, w) => sum + w, 0)
  return { widths, fixedWidth }
}

/** grid_column.cpp GridColumnCPS::CPS：grapheme cluster 计数（可忽略空白/标点/override 块） */
function cpsOf(cue: SubtitleCue): number | null {
  const duration = cue.endMs - cue.startMs
  if (duration <= 100 || cue.text.length > duration) return null
  let ignore = IGNORE_BLOCKS
  if (getOptionBool('Subtitle/Character Counter/Ignore Whitespace')) ignore |= 1
  if (getOptionBool('Subtitle/Character Counter/Ignore Punctuation')) ignore |= 2
  const cps = Math.floor((characterCount(cue.text, ignore) * 1000) / duration)
  // grid_column.cpp Paint：cps < 0 或 cps > 100 时不绘制（过高的字/秒省略显示）
  return cps > 100 ? null : cps
}

/** AssDialogue::CollidesWith：时间区间重叠（端点相接不算） */
function collidesWith(a: SubtitleCue, b: SubtitleCue): boolean {
  return a.startMs < b.startMs ? b.startMs < a.endMs : a.startMs < b.endMs
}

function cellValue(
  cue: SubtitleCue,
  key: string,
  frameRate: Framerate,
  frameMode: boolean,
): string {
  switch (key) {
    case 'layer':
      // Aegisub GridColumnLayer：值为 0 时显示为空
      return cue.layer ? String(cue.layer) : ''
    case 'start':
      // 帧模式：FrameAtTime(Start, START)（grid_column.cpp L156-159）
      return frameMode && frameRate.isLoaded()
        ? String(frameRate.frameAtTime(cue.startMs, 'start'))
        : formatEditorTime(cue.startMs)
    case 'end':
      // 帧模式：FrameAtTime(End, END)
      return frameMode && frameRate.isLoaded()
        ? String(frameRate.frameAtTime(cue.endMs, 'end'))
        : formatEditorTime(cue.endMs)
    case 'style':
      return cue.style
    case 'actor':
      return cue.actor || '\u00a0'
    case 'effect':
      return cue.effect || '\u00a0'
    case 'marginL':
      // Aegisub GridColumnMargin：值为 0 时显示为空
      return cue.marginL ? String(cue.marginL) : ''
    case 'marginR':
      return cue.marginR ? String(cue.marginR) : ''
    case 'marginV':
      return cue.marginV ? String(cue.marginV) : ''
    default:
      return ''
  }
}

/** 行 memo 比较用：cue 字段逐个比较（文档每帧经 worker structuredClone 回传，身份必变） */
function cueEquals(a: SubtitleCue, b: SubtitleCue): boolean {
  if (a === b) return true
  if (a.id !== b.id || a.text !== b.text || a.comment !== b.comment) return false
  if (a.startMs !== b.startMs || a.endMs !== b.endMs || a.layer !== b.layer) return false
  if (a.style !== b.style || a.actor !== b.actor || a.effect !== b.effect) return false
  if (a.marginL !== b.marginL || a.marginR !== b.marginR || a.marginV !== b.marginV) return false
  const aExtra = Object.keys(a.extra)
  const bExtra = Object.keys(b.extra)
  if (aExtra.length !== bExtra.length) return false
  return aExtra.every((key) => a.extra[key] === b.extra[key])
}

function sameWidths(a: number[], b: number[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  return a.every((value, index) => value === b[index])
}

interface GridRowProps {
  cue: SubtitleCue
  index: number
  /** 行高（base_grid.cpp UpdateStyle 的 lineHeight，随网格字号变化） */
  rowHeight: number
  active: boolean
  selected: boolean
  activeAtTime: boolean
  /** base_grid.cpp：与活动行时间重叠（CollidesWith） */
  collision: boolean
  textMode: GridTagsMode
  frameMode: boolean
  frameRate: Framerate
  widths: number[]
  hiddenColumns: Set<string>
  /** Preferences 版本号：CPS 阈值等选项变化时强制行重渲染 */
  optionsVersion: number
  onSelect: (id: string, modifiers: { toggle: boolean; range: boolean }) => void
  onOpenContextMenu: (x: number, y: number) => void
}

/**
 * 单行（base_grid.cpp 的行渲染）：文档每帧都换新对象，若整表重渲染则是拖动主线程
 * 头号开销；行级 memo 后每帧只有内容真正变化的行重建（源码 COMMIT_DIAG_TEXT 也
 * 只 RefreshRect 受影响行的文本矩形）
 */
const GridRow = memo(
  function GridRow({
    cue,
    index,
    rowHeight,
    active,
    selected,
    activeAtTime,
    collision,
    textMode,
    frameMode,
    frameRate,
    widths,
    hiddenColumns,
    onSelect,
    onOpenContextMenu,
  }: GridRowProps) {
    const isHidden = (column: GridColumnDef, colIndex: number) =>
      hiddenColumns.has(column.key) || (!column.fill && widths[colIndex] === 0)
    const cellStyle = (column: GridColumnDef, colIndex: number) =>
      column.fill
        ? { flex: '1 1 0%', minWidth: column.width }
        : { width: isHidden(column, colIndex) ? 0 : widths[colIndex] }
    const cps = cpsOf(cue)
    return (
      <div
        className={`subtitle-row grid-columns${selected ? ' selected' : ''}${active ? ' active' : ''}${activeAtTime ? ' at-time' : ''}${cue.comment ? ' comment' : ''}${collision ? ' collision' : ''}`}
        style={{ transform: `translateY(${index * rowHeight}px)` }}
        role="row"
        aria-rowindex={index + 1}
        onContextMenu={(event) => {
          event.preventDefault()
          // 未选中行先选中再弹菜单（base_grid.cpp OnContextMenu）
          if (!selected) onSelect(cue.id, { toggle: false, range: false })
          onOpenContextMenu(event.clientX, event.clientY)
        }}
      >
        {/* 行号列即 columns[0]（GridColumnLineNumber::Centered()=true），与数据行同公式居中 */}
        <span className="row-number grid-cell-centered" style={{ width: widths[0] }}>
          {index + 1}
        </span>
        {GRID_COLUMNS.slice(1).map((column, colOffset) => {
          const colIndex = colOffset + 1
          const cls = `${column.fill ? 'grid-fill' : ''}${isHidden(column, colIndex) ? ' grid-hidden' : ''}`
          if (column.key === 'cps') {
            // grid_column.cpp GridColumnCPS::Paint：cps > Warning 时在行背景上叠加
            // CPS Error 色渐变，并把文字从黑色渐变回当前行前景色
            const cpsWarning = getOptionInt('Subtitle/Character Counter/CPS Warning Threshold')
            const cpsError = Math.max(
              cpsWarning,
              getOptionInt('Subtitle/Character Counter/CPS Error Threshold'),
            )
            let cpsStyle: CSSProperties = cellStyle(column, colIndex)
            if (cps !== null && cps > cpsWarning) {
              const alpha = Math.min((cps - cpsWarning + 1) / (cpsError - cpsWarning + 1), 1)
              cpsStyle = {
                ...cpsStyle,
                background: `color-mix(in srgb, var(--grid-cps-error, #f00) ${alpha * 100}%, transparent)`,
                color: `color-mix(in srgb, #000 ${(1 - alpha) * 100}%, currentColor)`,
              }
            }
            return (
              <span
                className={`grid-cell-centered grid-cps ${cls}`}
                style={cpsStyle}
                key={column.key}
              >
                {cps ?? ''}
              </span>
            )
          }
          if (column.key === 'text') {
            const shown = displayText(cue.text, textMode)
            return (
              <span
                className={`cue-text ${cls}`}
                style={cellStyle(column, colIndex)}
                key={column.key}
              >
                {shown || '\u00a0'}
              </span>
            )
          }
          return (
            <span
              className={`${column.centered ? 'grid-cell-centered' : ''} ${cls}`}
              style={cellStyle(column, colIndex)}
              key={column.key}
            >
              {cellValue(cue, column.key, frameRate, frameMode)}
            </span>
          )
        })}
      </div>
    )
  },
  (prev, next) =>
    prev.index === next.index &&
    prev.rowHeight === next.rowHeight &&
    prev.active === next.active &&
    prev.selected === next.selected &&
    prev.activeAtTime === next.activeAtTime &&
    prev.collision === next.collision &&
    prev.textMode === next.textMode &&
    prev.frameMode === next.frameMode &&
    prev.frameRate === next.frameRate &&
    prev.hiddenColumns === next.hiddenColumns &&
    prev.optionsVersion === next.optionsVersion &&
    prev.onSelect === next.onSelect &&
    prev.onOpenContextMenu === next.onOpenContextMenu &&
    sameWidths(prev.widths, next.widths) &&
    cueEquals(prev.cue, next.cue),
)

/** 按标签显示模式渲染文本（Aegisub Subtitle/Grid/Hide Overrides：0 显示 / 1 简化 / 2 隐藏） */
function displayText(text: string, mode: GridTagsMode): string {
  if (mode === 'show') return text.replaceAll('\\N', ' / ')
  if (mode === 'hide') {
    // 隐藏：删除所有 override 块
    const stripped = text.replace(/\{[^}]*}/g, '')
    return stripped.replaceAll('\\N', ' / ')
  }
  // 简化：每个 override 块替换为占位符（Subtitle/Grid/Hide Overrides Char）
  const simplified = text.replace(/\{[^}]*}/g, getOptionString('Subtitle/Grid/Hide Overrides Char'))
  return simplified.replaceAll('\\N', ' / ')
}

export function SubtitleGrid({
  cues,
  activeId,
  selectedIds,
  currentTimeMs,
  textMode,
  frameRate,
  frameMode,
  hasVideo,
  onSelect,
  onSelectRange,
  getAnchorId,
  onActivate,
  onSetActive,
  onCommand,
  isCommandEnabled,
  scrollRestore,
  onScrollRowChange,
}: SubtitleGridProps) {
  const viewportRef = useRef<HTMLDivElement>(null)
  // 外层容器（承接滚轮事件；纯 JS 模式下需非 passive 监听以 preventDefault 阻止外层滚动）
  const scrollHostRef = useRef<HTMLDivElement>(null)
  // 滚动位置真源：native 模式下由 scroll 事件同步，JS 模式下由滚动操作直接写入
  const scrollTopRef = useRef(0)
  const [scrollTop, setScrollTop] = useState(0)
  const [height, setHeight] = useState(300)
  const [context, setContext] = useState<{ x: number; y: number } | null>(null)
  // 表头右键菜单（base_grid.cpp OnContextMenu：表头 → 列显隐菜单）
  const [headerMenu, setHeaderMenu] = useState<{ x: number; y: number } | null>(null)
  // 拖动块选（base_grid.cpp holding 状态：锚点行 + 上次停留行）
  const dragRef = useRef<{ anchorIndex: number; anchorId: string } | null>(null)
  const dragLastRowRef = useRef(-1)
  // 最近一次触发 MakeRowVisible 的活动行（OnActiveLineChanged 只在活动行变化时滚动；
  // 同时记录 restoreToken，文档载入时即使活动行 id 与上一文档相同也重新确保可见）
  const lastScrolledActiveRef = useRef<{ activeId: string; restoreToken?: number } | null>(null)
  // 触摸拖动滚动：触摸屏没有滚轮，单指拖动 = 滚动列表（水平+垂直），轻点 = 选择行
  const touchDragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    scrollTop: number
    scrollLeft: number
    moved: boolean
    cueId: string
  } | null>(null)
  // 滚动条滑块拖动（源码由 wxScrollBar 自身处理 thumb track 拖动）
  const thumbDragRef = useRef<{ startY: number; startTop: number } | null>(null)

  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setHeight(entry.contentRect.height))
    if (viewportRef.current) observer.observe(viewportRef.current)
    return () => observer.disconnect()
  }, [])

  // 右键菜单的关闭（点击外部 / Esc）由 popover 的 light dismiss 处理，见 MenuPopup

  // 行高随 Subtitle/Grid/Font Size 变化（源码 UpdateStyle 时重算 lineHeight）
  const rowHeight = gridRowHeight()
  // 网格线宽 = 1 个设备像素（base_grid.cpp 的 1px 画笔）：非整数 dpr 下 1 CSS px 会被
  // Chrome 画成「1 实 + 1 半透明」两个设备像素行，故按 dpr 折算并交给 SVG 吸附像素
  const dpr = useDevicePixelRatio()
  const hairline = 1 / dpr

  // 网格绘制宽度 w（base_grid.cpp OnPaint：w = clientWidth - scrollBarWidth）：
  // 滚动条容器的 content box 正好排除右侧 15px 常驻滚动条
  const [visibleWidth, setVisibleWidth] = useState(0)
  useEffect(() => {
    const host = scrollHostRef.current
    if (!host) return
    const observer = new ResizeObserver(([entry]) => setVisibleWidth(entry.contentRect.width))
    observer.observe(host)
    return () => observer.disconnect()
  }, [])

  // 滚动实现（Subtitle/Grid/Native Scroll）：默认纯 JS 虚拟列表（无原生滚动/动画），
  // 可选切回浏览器原生滚动。ref 供事件处理器读取最新值，避免闭包过期。
  const nativeScroll = getOptionBool('Subtitle/Grid/Native Scroll')
  const nativeScrollRef = useRef(nativeScroll)
  const rowHeightRef = useRef(rowHeight)
  const heightRef = useRef(height)
  const cuesLengthRef = useRef(cues.length)
  const onScrollRowChangeRef = useRef(onScrollRowChange)

  // ref 供事件处理器/后续 effect 读取最新值，避免闭包过期（提交后同步）
  useEffect(() => {
    nativeScrollRef.current = nativeScroll
    rowHeightRef.current = rowHeight
    heightRef.current = height
    cuesLengthRef.current = cues.length
    onScrollRowChangeRef.current = onScrollRowChange
  })

  const notifyScrollRow = useCallback((value: number) => {
    const rowHeightValue = rowHeightRef.current || 1
    onScrollRowChangeRef.current?.(Math.max(0, Math.round(value / rowHeightValue)))
  }, [])

  /** 当前滚动偏移（像素）：JS 模式读真源，native 模式读视口（滚动事件可能晚一拍） */
  const getScrollTop = useCallback(
    () =>
      nativeScrollRef.current
        ? (viewportRef.current?.scrollTop ?? scrollTopRef.current)
        : scrollTopRef.current,
    [],
  )

  /** 统一滚动入口：钳制到 [0, (rows-1)*rowHeight]（源码 yPos 上限 rows-1），
      JS 模式写入真源并重渲染，native 模式写入视口（scroll 事件回填状态） */
  const setScroll = useCallback(
    (value: number) => {
      const max = Math.max(0, (cuesLengthRef.current - 1) * rowHeightRef.current)
      const clamped = Math.max(0, Math.min(max, value))
      if (nativeScrollRef.current) {
        const viewport = viewportRef.current
        if (viewport && viewport.scrollTop !== clamped) viewport.scrollTop = clamped
        notifyScrollRow(clamped)
        return
      }
      if (clamped === scrollTopRef.current) return
      scrollTopRef.current = clamped
      setScrollTop(clamped)
      notifyScrollRow(clamped)
    },
    [notifyScrollRow],
  )

  // 打开文档后恢复 Project Garbage 的滚动位置（LoadSubtitles 的 scroll_position）
  const restoreToken = scrollRestore?.token
  const restoreRow = scrollRestore?.row
  useEffect(() => {
    if (restoreToken === undefined || restoreRow === undefined) return
    setScroll(restoreRow * rowHeightRef.current)
  }, [restoreToken, restoreRow, setScroll])

  // 切换滚动实现时迁移当前偏移：JS 模式把偏移从原生视口搬到真源（并清零原生滚动），
  // native 模式从真源恢复到原生视口
  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return
    if (nativeScroll) {
      viewport.scrollTop = scrollTopRef.current
    } else {
      if (viewport.scrollTop !== scrollTopRef.current) {
        scrollTopRef.current = viewport.scrollTop
        setScrollTop(viewport.scrollTop)
      }
      viewport.scrollTop = 0
    }
  }, [nativeScroll])

  // 行数/行高变化后钳制偏移（末行删除等）
  useEffect(() => {
    setScroll(Math.min(scrollTopRef.current, Math.max(0, (cues.length - 1) * rowHeight)))
  }, [cues.length, rowHeight, setScroll])

  // 滚轮：两种滚动实现都由本函数统一按源码规则滚动（base_grid.cpp OnMouseEvent 的
  // step 映射），不把 native 模式交给浏览器——浏览器一档按系统行高/像素滚（Chromium
  // Windows 约 120px ≈ 6 行，源码是 3 行）且 Shift+滚轮不做整屏滚动。preventDefault 后
  // 用 setScroll 写偏移：JS 模式写真源，native 模式直接写视口 scrollTop（再由 scroll
  // 事件回填状态），两种模式行为一致。
  // 源码 base_grid.cpp OnMouseEvent：yPos 为整数行号，滚轮每档滚动 step 行
  // （默认 3 行，Shift 为整屏 - 2 行 = 可见行数 - 1，即把当前末行滚到首行；
  //  整屏按 h/lineHeight 计，h 含表头行）。对齐源码「一次滚轮事件 = 一档刻度」的语义
  // （wx GetWheelRotation 按 OS 物理刻度计，不解析浏览器像素 delta）。
  useEffect(() => {
    const host = scrollHostRef.current
    if (!host) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      const rh = rowHeightRef.current
      // Chromium 在 Shift+滚轮时会把纵向滚轮换成横向轴（deltaX），Firefox 仍给 deltaY；
      // 取绝对量更大的轴，两浏览器的 Shift 行为一致
      const rawTick =
        event.shiftKey && Math.abs(event.deltaX) > Math.abs(event.deltaY)
          ? event.deltaX
          : event.deltaY
      // 一次事件记一档（正 = 向下滚）；偏移为整档，无需跨事件累积
      const notches = Math.sign(rawTick)
      const step = event.shiftKey
        ? Math.max(1, Math.floor((heightRef.current + rh) / rh) - 2)
        : WHEEL_STEP_ROWS
      setScroll(getScrollTop() + notches * step * rh)
    }
    host.addEventListener('wheel', onWheel, { passive: false })
    return () => host.removeEventListener('wheel', onWheel)
  }, [getScrollTop, setScroll])

  const range = useMemo(() => {
    const start = Math.max(0, Math.floor(scrollTop / rowHeight) - OVERSCAN)
    const end = Math.min(cues.length, Math.ceil((scrollTop + height) / rowHeight) + OVERSCAN)
    return { start, end }
  }, [cues.length, height, scrollTop, rowHeight])

  /**
   * 自绘竖向滚动条几何（base_grid.cpp AdjustScrollbar）：
   * drawPerScreen = clientHeight / lineHeight（clientHeight 含表头行，故用 height + rowHeight）；
   * SetScrollbar(yPos, drawPerScreen, rows + drawPerScreen - 1, drawPerScreen - 2) →
   * 滑块最大位置 = range - thumbSize = rows - 1（因此网格可滚过末行，末行停在表头下方）。
   */
  const scrollGeom = useMemo(() => {
    const rows = cues.length
    const gridHeight = height + rowHeight
    const drawPerScreen = Math.max(1, Math.floor(gridHeight / rowHeight))
    const scrollRange = Math.max(1, rows + drawPerScreen - 1)
    const maxPos = Math.max(0, rows - 1)
    const trackHeight = Math.max(0, gridHeight - SCROLLBAR_ARROW * 2)
    const thumbHeight = Math.min(
      trackHeight,
      Math.max(rowHeight, Math.round((trackHeight * drawPerScreen) / scrollRange)),
    )
    const pos = Math.max(0, Math.min(Math.round(scrollTop / rowHeight), maxPos))
    const thumbTop = maxPos > 0 ? Math.round(((trackHeight - thumbHeight) * pos) / maxPos) : 0
    return {
      maxPos,
      trackHeight,
      thumbHeight,
      thumbTop,
      // 源码 GetRows() <= 1 时 Enable(false)（滚动条仍常驻但置灰）
      enabled: rows > 1,
      pageStep: Math.max(1, drawPerScreen - 2),
    }
  }, [cues.length, height, scrollTop, rowHeight])

  /** 滚动到指定行位置（源码 ScrollTo：mid(0, y, GetRows()-1)） */
  const scrollToPos = (pos: number) => {
    const clamped = Math.max(0, Math.min(scrollGeom.maxPos, pos))
    setScroll(clamped * rowHeight)
  }

  const onThumbPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!scrollGeom.enabled) return
    event.stopPropagation()
    event.currentTarget.setPointerCapture(event.pointerId)
    thumbDragRef.current = { startY: event.clientY, startTop: scrollGeom.thumbTop }
  }

  const onThumbPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = thumbDragRef.current
    if (!drag) return
    const travel = scrollGeom.trackHeight - scrollGeom.thumbHeight
    if (travel <= 0 || scrollGeom.maxPos <= 0) return
    const pos = Math.round(
      ((drag.startTop + event.clientY - drag.startY) / travel) * scrollGeom.maxPos,
    )
    scrollToPos(pos)
  }

  const onThumbPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!thumbDragRef.current) return
    thumbDragRef.current = null
    event.currentTarget.releasePointerCapture(event.pointerId)
  }

  // 轨道点击翻页（pageSize = drawPerScreen - 2，同 SetScrollbar 的 pageSize）
  const onTrackPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!scrollGeom.enabled) return
    if ((event.target as HTMLElement).closest('.grid-scrollbar-thumb')) return
    const rect = event.currentTarget.getBoundingClientRect()
    const up = event.clientY - rect.top < scrollGeom.thumbTop
    scrollToPos(Math.round(getScrollTop() / rowHeight) + (up ? -1 : 1) * scrollGeom.pageStep)
  }

  const toggleColumn = (key: string) => {
    const index = GRID_COLUMNS.findIndex((column) => column.key === key)
    if (index < 0) return
    // Subtitle/Grid/Column：list-bool 持久化列显隐（base_grid.cpp ToggleColumn）
    const visible = GRID_COLUMNS.map((column) => !hiddenColumns.has(column.key))
    visible[index] = !visible[index]
    setOption('Subtitle/Grid/Column', visible)
  }

  // 语言切换时重算列宽：翻译后列名宽度不同（App 根部已订阅，此处取版本号进 memo 依赖）
  const localeVersion = useLocaleVersion()
  // Preferences 提交后重渲染（CPS 阈值等行内选项）；行 memo 后经 props 下传触发
  const optionsVersion = useOptionsVersion()
  // 列显隐来自 Subtitle/Grid/Column（list-bool，未列出的列默认可见）
  const hiddenColumns = useMemo(() => {
    const visible = getOptionListBool('Subtitle/Grid/Column')
    const hidden = new Set<string>()
    GRID_COLUMNS.forEach((column, index) => {
      if (visible[index] === false) hidden.add(column.key)
    })
    return hidden
    // oxlint-disable-next-line react/memo-dependencies, react-hooks/exhaustive-deps -- optionsVersion 仅作为重读配置的失效信号
  }, [optionsVersion])
  // 活动行时间范围（用于 CollidesWith 碰撞高亮）
  const activeCue = useMemo(
    () => (activeId ? (cues.find((cue) => cue.id === activeId) ?? null) : null),
    [cues, activeId],
  )
  // 行 memo 用的稳定回调：实现放 ref，调用时取最新 props（App 传的回调多为内联箭头）
  const rowHandlersRef = useRef({ onSelect })
  useEffect(() => {
    rowHandlersRef.current.onSelect = onSelect
  }, [onSelect])
  const rowSelect = useCallback(
    (id: string, modifiers: { toggle: boolean; range: boolean }) =>
      rowHandlersRef.current.onSelect(id, modifiers),
    [],
  )
  const openRowContextMenu = useCallback((x: number, y: number) => setContext({ x, y }), [])

  // Aegisub GridColumn::UpdateWidth：内容驱动列宽（Text 列填充剩余）
  const { widths, fixedWidth } = useMemo(
    () => computeGridWidths(cues, frameRate, frameMode),
    // oxlint-disable-next-line react/memo-dependencies, react-hooks/exhaustive-deps -- localeVersion 仅作为列宽重算的失效信号
    [cues, frameRate, frameMode, localeVersion],
  )
  // 填充列（Text）自身的最小宽：窗口窄于全部列宽时让内容整体宽出视口，
  // 由移动端 .subtitle-grid-scroll 的横向滚动查看，而不是把右侧文本列裁掉
  const fillMinWidth = GRID_COLUMNS.reduce(
    (sum, column) => (column.fill ? sum + column.width : sum),
    0,
  )
  const isHidden = (column: GridColumnDef, index: number) =>
    hiddenColumns.has(column.key) || (!column.fill && widths[index] === 0)
  const cellStyle = (column: GridColumnDef, index: number) =>
    column.fill
      ? { flex: '1 1 0%', minWidth: column.width }
      : { width: isHidden(column, index) ? 0 : widths[index] }

  // ---- 网格线几何（base_grid.cpp OnPaint）----
  // 表头下边线、行横线、列竖线、活动边框全部由 .grid-lines 覆盖层（内联 SVG）绘制：
  // 矩形高度 = 1/dpr CSS px，shape-rendering="crispEdges" 让浏览器把线吸附到设备像素
  // 网格，恒为 1 个纯色设备像素（与元素是否落在整数设备像素位置无关，Chrome/Firefox 一致）。
  // 坐标原点 = .subtitle-grid-minwidth 顶部（表头第一行），x 方向与列宽一致。
  // 活动行索引：滚动每帧都会重渲染本组件，避免对全表反复 findIndex
  const activeRowIndex = useMemo(
    () => (activeId ? cues.findIndex((cue) => cue.id === activeId) : -1),
    [cues, activeId],
  )
  // 数据区竖线的下端：最后一条已绘制行的下边线（源码 maxH = (nDraw+1)*lineHeight）
  const dataBottom = Math.max(
    rowHeight,
    Math.min(rowHeight + height, rowHeight + cues.length * rowHeight - scrollTop),
  )
  // 横向线的绘制宽度 = w（滚动条左侧）；宽度未知时先铺满，避免首帧缺线
  const lineWidth = visibleWidth > 0 ? visibleWidth : '100%'

  // 行横线：row i 的下边线 = (i+1)*lineHeight（窗口坐标），视口之外（含与表头下边线
  // 重合的那条）不画
  const hLines: { y: number; active: boolean }[] = []
  for (let index = range.start; index < range.end; index += 1) {
    const y = rowHeight + (index + 1) * rowHeight - scrollTop
    if (y < rowHeight + 0.5 || y > rowHeight + height + 0.5) continue
    // 活动边框的上下边与该行相邻的灰线是同一个像素 → 改线本身颜色
    hLines.push({
      y,
      active: index === activeRowIndex || index + 1 === activeRowIndex,
    })
  }

  // 列竖线：x = 可见列宽累计（源码对每列 x += Width()，x < w 才画，另有 x=0 与 x=w）
  const vLineXs: number[] = []
  if (visibleWidth > 0) {
    vLineXs.push(0)
    let x = 0
    for (let i = 0; i < GRID_COLUMNS.length - 1; i += 1) {
      if (isHidden(GRID_COLUMNS[i], i)) continue
      x += widths[i]
      if (x > 0 && x < visibleWidth) vLineXs.push(x)
    }
    vLineXs.push(visibleWidth)
  }

  // 活动边框（源码最后 DrawRectangle(0, (Row-yPos+1)*lineHeight, w, lineHeight+1)）
  const activeTop = activeRowIndex >= 0 ? rowHeight + activeRowIndex * rowHeight - scrollTop : 0
  const activeBottom = activeTop + rowHeight
  const activeVisible =
    activeRowIndex >= 0 && activeBottom > rowHeight && activeTop < rowHeight + height
  const activeVertTop = Math.max(activeTop, rowHeight)
  const activeVertBottom = Math.min(activeBottom, rowHeight + height)

  // ---- 鼠标选择（对齐 base_grid.cpp OnMouseEvent）----
  const rowFromClientY = (clientY: number): number => {
    const viewport = viewportRef.current
    if (!viewport) return -1
    const rect = viewport.getBoundingClientRect()
    return Math.floor((clientY - rect.top + getScrollTop()) / rowHeight)
  }

  // 源码 base_grid.cpp:MakeRowVisible 的 h = GetClientSize().GetHeight()（含表头行），
  // 故 h/lineHeight = 数据区可见行数 + 1；web 的 clientHeight 只含数据区，需补回表头行
  const rowsPerScreen = (viewport: HTMLDivElement) =>
    Math.max(1, Math.floor((viewport.clientHeight + rowHeight) / rowHeight))

  // MakeRowVisible：行不可见时滚动（row-1 / h/lineHeight-3 边距语义）
  const makeRowVisible = (row: number) => {
    const viewport = viewportRef.current
    if (!viewport) return
    const drawPerScreen = rowsPerScreen(viewport)
    const first = Math.floor(getScrollTop() / rowHeight)
    if (row < first + 1) scrollToRow(row - 1)
    else if (row > first + drawPerScreen - 3) scrollToRow(row - drawPerScreen + 3)
  }

  const scrollToRow = (row: number) => {
    const clamped = Math.max(0, Math.min(row, Math.max(0, cues.length - 1)))
    setScroll(clamped * rowHeight)
  }

  // base_grid.cpp OnActiveLineChanged：活动行变化时 MakeRowVisible。页面启动恢复选区
  // （session / 最近文件）、键盘移动、查找、撤销、Agent 等改 activeId 的路径都会走到这里；
  // 鼠标按下/拖动时源码先还原旧滚动位置、松开再滚动（OnMouseEvent / LeftUp），故按住指针
  // 期间不滚，交由 endDrag 处理。滚动恢复 effect 在 hook 顺序上更早，先 ScrollTo 再确保活动行可见
  useEffect(() => {
    if (!activeId || activeRowIndex < 0) return
    const token = scrollRestore?.token
    const last = lastScrolledActiveRef.current
    if (last?.activeId === activeId && last.restoreToken === token) return
    lastScrolledActiveRef.current = { activeId, restoreToken: token }
    if (dragRef.current || touchDragRef.current) return
    makeRowVisible(activeRowIndex)
  })

  const endDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    // 触摸拖动结束：未移动则视为轻点选择；移动过则仅结束滚动
    const touch = touchDragRef.current
    if (touch && touch.pointerId === event.pointerId) {
      touchDragRef.current = null
      if (event.currentTarget.hasPointerCapture(event.pointerId))
        event.currentTarget.releasePointerCapture(event.pointerId)
      if (event.type === 'pointerup' && !touch.moved) {
        const cue = cues.find((item) => item.id === touch.cueId)
        if (cue) onSelect(cue.id, { toggle: false, range: false })
      }
      return
    }
    const drag = dragRef.current
    dragRef.current = null
    if (!drag) return
    event.currentTarget.releasePointerCapture(event.pointerId)
    // 源码 LeftUp：MakeRowVisible(mid(0, row, GetRows()-1))，按释放位置取行
    const row = Math.max(0, Math.min(rowFromClientY(event.clientY), cues.length - 1))
    makeRowVisible(row)
    dragLastRowRef.current = -1
  }

  // 双击处理挂 viewport 委托：行的 pointerdown 会 setPointerCapture，dblclick 被
  // 重定向到 capture 元素（行上的监听永远收不到）。base_grid.cpp OnMouseEvent dclick
  // 分支：无修饰键时 ScrollToActiveLine + JumpToTime(Start) + SelectRow（onActivate）
  const onViewportDoubleClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
    const cue = cues[rowFromClientY(event.clientY)]
    if (!cue) return
    onActivate(cue)
  }

  const onViewportPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    // 只在行上起效（点空白/滚动条不改变选区，同源码 dlg 为空时跳过）
    const target = event.target as HTMLElement
    if (!target.closest('.subtitle-row')) return
    // 触摸屏（JS 滚动模式）：不立即选择，按下后拖动 = 滚动列表，轻点 = 选择
    if (event.pointerType === 'touch' && !nativeScroll) {
      const index = rowFromClientY(event.clientY)
      const cue = cues[index]
      if (!cue) return
      touchDragRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        scrollTop: getScrollTop(),
        scrollLeft: scrollHostRef.current?.scrollLeft ?? 0,
        moved: false,
        cueId: cue.id,
      }
      event.currentTarget.setPointerCapture(event.pointerId)
      return
    }
    const index = rowFromClientY(event.clientY)
    const cue = cues[index]
    if (!cue) return
    const shift = event.shiftKey
    const ctrl = event.ctrlKey || event.metaKey
    const alt = event.altKey
    // 锚点取当前 extendRow；行已删除或为空时退回点击行
    const anchorId = getAnchorId()
    const validAnchor = anchorId && cues.some((c) => c.id === anchorId) ? anchorId : cue.id
    // 源码 extendRow 在本事件内先设为点击行，仅 shift 块选分支恢复 old_extend：
    // 拖动块选锚点 = shift+单击 ? 原锚点行 : 点击行（plain/ctrl/alt 都以点击行为锚）
    const blockAnchorId = shift && !alt ? validAnchor : cue.id
    const blockAnchorIndex =
      shift && !alt
        ? Math.max(
            0,
            cues.findIndex((c) => c.id === validAnchor),
          )
        : index
    dragRef.current = { anchorIndex: blockAnchorIndex, anchorId: blockAnchorId }
    dragLastRowRef.current = index
    event.currentTarget.setPointerCapture(event.pointerId)
    if (ctrl && !shift && !alt) onSelect(cue.id, { toggle: true, range: false })
    else if (shift && !alt) onSelectRange(validAnchor, cue.id, ctrl)
    else if (alt && !shift && !ctrl) onSetActive(cue.id)
    else onSelect(cue.id, { toggle: false, range: false })
  }

  const onViewportPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    // 触摸拖动：同时滚动垂直（JS 虚拟滚动偏移）与水平（外层滚动容器）
    const touch = touchDragRef.current
    if (touch && touch.pointerId === event.pointerId) {
      const dx = event.clientX - touch.startX
      const dy = event.clientY - touch.startY
      if (!touch.moved && Math.hypot(dx, dy) < 6) return
      touch.moved = true
      event.preventDefault()
      setScroll(touch.scrollTop - dy)
      const host = scrollHostRef.current
      if (host) host.scrollLeft = touch.scrollLeft - dx
      return
    }
    const drag = dragRef.current
    if (!drag) return
    // holding 期间行号钳制到合法范围（源码 mid(0, row, GetRows()-1)）
    const row = Math.max(0, Math.min(rowFromClientY(event.clientY), cues.length - 1))
    // 滚动检查每次 move 都执行，与"是否换行"无关（源码 row != extendRow，锚点为比较基准）
    if (row !== drag.anchorIndex) {
      const viewport = viewportRef.current
      if (viewport) {
        // 边缘自动滚动（源码 ScrollTo(yPos ± 3)；阈值同 h/lineHeight，含表头行）
        const yPos = Math.floor(getScrollTop() / rowHeight)
        const drawPerScreen = rowsPerScreen(viewport)
        if (row <= yPos) scrollToRow(yPos - 3)
        else if (row > yPos + drawPerScreen - (row > drag.anchorIndex ? 3 : 1))
          scrollToRow(yPos + 3)
      }
    }
    if (row === dragLastRowRef.current) return
    dragLastRowRef.current = row
    const cue = cues[row]
    if (!cue) return
    // 活动行跟随鼠标（源码每次 mouse move SetActiveLine）
    onSelectRange(drag.anchorId, cue.id, event.ctrlKey || event.metaKey)
  }

  // base_grid.cpp OnKeyDown：方向/翻页/行首行尾移动，Alt 仅移活动行，Shift 扩选
  const moveByKeyboard = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.metaKey || (event.altKey && event.shiftKey)) return
    const activeIndex = Math.max(
      0,
      cues.findIndex((cue) => cue.id === activeId),
    )
    const pageSize = Math.max(1, Math.floor(height / rowHeight) - 2)
    let direction = 0
    let step = 1
    if (event.key === 'ArrowUp') direction = -1
    else if (event.key === 'ArrowDown') direction = 1
    else if (event.key === 'PageUp') {
      direction = -1
      step = pageSize
    } else if (event.key === 'PageDown') {
      direction = 1
      step = pageSize
    } else if (event.key === 'Home') {
      direction = -1
      step = cues.length
    } else if (event.key === 'End') {
      direction = 1
      step = cues.length
    } else return
    if (!cues.length) return
    event.preventDefault()
    event.stopPropagation()
    const nextIndex = Math.max(0, Math.min(cues.length - 1, activeIndex + direction * step))
    const next = cues[nextIndex]
    if (!next) return
    if (event.altKey && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
      onSetActive(next.id)
      return
    }
    if (event.shiftKey && !event.altKey && activeId) {
      onSelect(next.id, { toggle: false, range: true })
      makeRowVisible(nextIndex)
      return
    }
    onSelect(next.id, { toggle: false, range: false })
  }

  return (
    <section className="grid-panel" aria-label={tPlain('Subtitle lines')}>
      <div className="subtitle-grid-scroll" ref={scrollHostRef}>
        <div
          className="subtitle-grid-minwidth"
          style={{ minWidth: fixedWidth + fillMinWidth, fontFamily: gridFontFamily() }}
        >
          {/* 源码 base_grid.cpp 无任何 SetToolTip：网格文本单元格与表头的 hover 提示已移除；
              列 description 仅用于表头右键「列显隐」菜单项文案 */}
          <div
            className="subtitle-grid-header grid-columns"
            role="row"
            onContextMenu={(event) => event.preventDefault()}
          >
            {GRID_COLUMNS.map((column, index) => (
              <span
                className={`grid-header-cell${column.centered ? ' grid-cell-centered' : ''}${column.fill ? ' grid-fill' : ''}${isHidden(column, index) ? ' grid-hidden' : ''}`}
                style={cellStyle(column, index)}
                role="columnheader"
                key={column.key}
                onContextMenu={(event) => {
                  event.preventDefault()
                  setHeaderMenu({ x: event.clientX, y: event.clientY })
                }}
              >
                {tPlain(column.label)}
              </span>
            ))}
          </div>
          <div
            ref={viewportRef}
            className={`subtitle-grid-viewport${nativeScroll ? ' native-scroll' : ''}`}
            tabIndex={0}
            data-shortcut-context="Subtitle Grid"
            onPointerDown={onViewportPointerDown}
            onPointerMove={onViewportPointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            onDoubleClick={onViewportDoubleClick}
            onPointerDownCapture={() => {
              // Subtitle/Grid/Focus Allow：关闭时点击不夺取焦点（基_grid FocusGrid）；
              // preventScroll：触摸点行时不应连带滚动页面（焦点由触摸产生，不是键盘导航）
              if (getOptionBool('Subtitle/Grid/Focus Allow'))
                viewportRef.current?.focus({ preventScroll: true })
            }}
            onKeyDown={moveByKeyboard}
            onScroll={(event) => {
              // native 模式滚动事件回填真源；JS 模式视口不滚动（偏移由 transform 表达，
              // 切换实现时清零视口会触发一次 scroll，须忽略以免覆盖真源）
              if (!nativeScroll) return
              scrollTopRef.current = event.currentTarget.scrollTop
              setScrollTop(event.currentTarget.scrollTop)
              notifyScrollRow(event.currentTarget.scrollTop)
            }}
            role="grid"
            aria-rowcount={cues.length}
            onContextMenu={(event) => event.preventDefault()}
          >
            <div
              style={{
                // 末尾补足可滚动空间：源码 yPos 上限为 rows - 1（末行可停在表头下方）
                height: cues.length * rowHeight + Math.max(0, height - rowHeight),
                position: 'relative',
                // JS 虚拟列表：偏移由本层 transform 表达（无原生滚动，彻底消除滚动动画）
                transform: nativeScroll ? undefined : `translateY(${-scrollTop}px)`,
              }}
            >
              {(() => {
                // 当前视频帧号（IsDisplayed 按帧号比较，与行无关，提出循环）
                const frameNow =
                  hasVideo && frameRate.isLoaded() ? frameRate.frameAtTime(currentTimeMs) : null
                return cues.slice(range.start, range.end).map((cue, offset) => {
                  const index = range.start + offset
                  // Subtitle/Grid/Highlight Subtitles in Frame：当前帧可见行高亮
                  // IsDisplayed（base_grid.cpp）：按帧号比较 FrameAtTime(Start/End)，
                  // 不排除注释行，且需要视频已加载
                  const activeAtTime =
                    frameNow !== null &&
                    getOptionBool('Subtitle/Grid/Highlight Subtitles in Frame') &&
                    frameRate.frameAtTime(cue.startMs, 'start') <= frameNow &&
                    frameRate.frameAtTime(cue.endMs, 'end') >= frameNow
                  return (
                    <GridRow
                      key={cue.id}
                      cue={cue}
                      index={index}
                      rowHeight={rowHeight}
                      active={cue.id === activeId}
                      selected={selectedIds.has(cue.id)}
                      activeAtTime={activeAtTime}
                      collision={
                        activeCue !== null &&
                        activeCue.id !== cue.id &&
                        collidesWith(cue, activeCue)
                      }
                      textMode={textMode}
                      frameMode={frameMode}
                      frameRate={frameRate}
                      widths={widths}
                      hiddenColumns={hiddenColumns}
                      optionsVersion={optionsVersion}
                      onSelect={rowSelect}
                      onOpenContextMenu={openRowContextMenu}
                    />
                  )
                })
              })()}
            </div>
          </div>
          {/* 网格线覆盖层（绘制顺序同 base_grid.cpp OnPaint：表头下边线 → 行横线 →
              列竖线 → 活动边框最后画） */}
          <svg
            className="grid-lines"
            width="100%"
            height={rowHeight + height}
            shapeRendering="crispEdges"
            aria-hidden="true"
          >
            <rect
              className="grid-line-header"
              x={0}
              y={rowHeight - hairline}
              width={lineWidth}
              height={hairline}
            />
            {hLines.map((line, index) => (
              <rect
                className={`grid-line-h${line.active ? ' active' : ''}`}
                x={0}
                y={line.y - hairline}
                width={lineWidth}
                height={hairline}
                key={`h-${index}`}
              />
            ))}
            {vLineXs.map((x) => {
              // 竖线向列内收 1 个设备像素（x=0 在最左沿）
              const left = x === 0 ? 0 : x - hairline
              return (
                <g key={`v-${x}`}>
                  <rect
                    className="grid-line-v header"
                    x={left}
                    y={0}
                    width={hairline}
                    height={rowHeight}
                  />
                  {dataBottom > rowHeight && (
                    <rect
                      className="grid-line-v"
                      x={left}
                      y={rowHeight}
                      width={hairline}
                      height={dataBottom - rowHeight}
                    />
                  )}
                </g>
              )
            })}
            {activeVisible && (
              <>
                {/* 活动行贴顶时其上边线与表头下边线是同一个像素（不在 hLines 范围内），
                    由这里改色；其余上下边线已由 hLines 的 active 项处理 */}
                {activeTop >= rowHeight - 0.5 && activeTop <= rowHeight + 0.5 && (
                  <rect
                    className="grid-line-h active"
                    x={0}
                    y={activeTop - hairline}
                    width={lineWidth}
                    height={hairline}
                  />
                )}
                <rect
                  className="grid-line-v active"
                  x={0}
                  y={activeVertTop}
                  width={hairline}
                  height={activeVertBottom - activeVertTop}
                />
                {visibleWidth > 0 && (
                  <rect
                    className="grid-line-v active"
                    x={visibleWidth - hairline}
                    y={activeVertTop}
                    width={hairline}
                    height={activeVertBottom - activeVertTop}
                  />
                )}
              </>
            )}
          </svg>
        </div>
      </div>
      {/* 常驻竖向滚动条（base_grid.cpp 的 wxScrollBar：全高、rows<=1 时置灰）。
          放在滚动容器外：移动端字幕栏可横向滚动，滚动条不随内容左右移动 */}
      <div className={`grid-scrollbar${scrollGeom.enabled ? '' : ' disabled'}`} aria-hidden="true">
        <div
          className="grid-scrollbar-btn up"
          onPointerDown={() => scrollToPos(Math.round(getScrollTop() / rowHeight) - 1)}
        />
        <div className="grid-scrollbar-track" onPointerDown={onTrackPointerDown}>
          <div
            className="grid-scrollbar-thumb"
            style={{ top: scrollGeom.thumbTop, height: scrollGeom.thumbHeight }}
            onPointerDown={onThumbPointerDown}
            onPointerMove={onThumbPointerMove}
            onPointerUp={onThumbPointerUp}
            onPointerCancel={onThumbPointerUp}
          />
        </div>
        <div
          className="grid-scrollbar-btn down"
          onPointerDown={() => scrollToPos(Math.round(getScrollTop() / rowHeight) + 1)}
        />
      </div>

      {headerMenu && (
        <MenuPopup
          x={headerMenu.x}
          y={headerMenu.y}
          label={tPlain('Show column')}
          onClose={() => setHeaderMenu(null)}
        >
          {GRID_COLUMNS.filter((column) => column.canHide).map((column) => (
            <button
              className="menu-item"
              role="menuitemcheckbox"
              aria-checked={!hiddenColumns.has(column.key)}
              key={column.key}
              onClick={() => toggleColumn(column.key)}
            >
              <span className="menu-check">{!hiddenColumns.has(column.key) ? '✓' : ''}</span>
              <span className="menu-label">{tPlain(column.description)}</span>
            </button>
          ))}
        </MenuPopup>
      )}

      {context && (
        <MenuPopup
          x={context.x}
          y={context.y}
          label={tPlain('Grid context menu')}
          onClose={() => setContext(null)}
        >
          {getGridContext().map((item, index) => {
            if (item.separator)
              return <div className="menu-separator" role="separator" key={`sep-${index}`} />
            if (!item.command)
              return (
                <button className="menu-item" role="menuitem" disabled key={index}>
                  <span className="menu-label">{item.label}</span>
                </button>
              )
            return (
              <button
                className="menu-item"
                role="menuitem"
                key={item.command}
                disabled={!isCommandEnabled(item.command)}
                onClick={() => {
                  if (!isCommandEnabled(item.command!)) return
                  setContext(null)
                  onCommand(item.command!)
                }}
              >
                <span className="menu-label">
                  {item.label ?? tPlain(COMMANDS[item.command]?.label ?? item.command)}
                </span>
              </button>
            )
          })}
        </MenuPopup>
      )}
    </section>
  )
}

/**
 * AgentBridge 的 Aegisub Web 实现：把字幕、命令、VFS、Automation、媒体、截图、
 * 选项、UI 驱动等能力封装为与协议/工具无关的异步 API。App.tsx 传入最新状态访问器。
 */
import { documentToLuaRows } from '../automation/luaAssFile'
import type { DialogValue } from '../automation/luaDialog'
import {
  configureAutomationFilter,
  loadAutomationScript,
  runAutomationFilter,
  runAutomationMacro,
  unloadAutomationScript,
  type AutomationFilterInfo,
  type AutomationHost,
  type AutomationMacroInfo,
} from '../automation/luaEngine'
import { getOption, getOptionType, setOption } from '../config/options'
import { detectFormat, exportSubtitle } from '../core/formats'
import type { YcbcrColorspace } from '../core/resample'
import {
  compileMatcher,
  findNext,
  replaceAllMatches,
  type SearchReplaceSettings,
} from '../core/searchReplace'
import type {
  CoreCommand,
  CoreState,
  SubtitleCue,
  SubtitleDocument,
  SubtitleFormat,
} from '../core/types'
import type { Framerate } from '../core/vfr'
import type { MediaSource } from '../platform/types'
import {
  automationLocalScriptPath,
  readAutomationScriptFile,
  writeLocalAutomationScript,
} from '../storage/automationStore'
import { FONT_EXTENSIONS, importFontFiles } from '../storage/fontStore'
import {
  basename,
  copyFile,
  deletePath,
  dirExists,
  extname,
  fileExists,
  listDir,
  mkdir,
  normalizePath,
  readBytes,
  readFile,
  readTextFile,
  renamePath,
  stat as vfsStat,
  writeFile,
  writeTextFile,
} from '../storage/vfs'
import { logError, logInfo, logWarning } from '../ui/log'
import type {
  AgentBridge,
  CaptureResult,
  CaptureUiParams,
  CaptureVideoParams,
  LuaRunFilterParams,
  LuaRunMacroParams,
  LuaRunScriptParams,
  MediaKeyframesParams,
  MediaReadAudioParams,
  MediaReadRangeParams,
  MediaReadVideoParams,
  MediaSeekToCueParams,
  MediaSeekVideoParams,
  MediaTimecodesParams,
  ShiftTimesParams,
  SubtitleReadParams,
  SubtitleSearchParams,
  SubtitleSelectionParams,
  VfsListParams,
  VfsPathParams,
  VfsTransferParams,
  VfsWriteParams,
  VfsWriteTextParams,
} from './bridge'
import { getCommandHelp, isRunnableCommand, listCommands } from './commandQuery'
import { normalizeCoreCommands, verifyUpdateCueCommands } from './commandValidation'
import { encodeCanvasFrame, renderFrame } from './frameRenderer'
import { helpGet } from './helpDocs'
import { sanitizeMediaRange } from './mediaRange'
import {
  extractAudioClip,
  recordVideoClip,
  sampleVideoFrames,
  type VideoClipResult,
} from './mediaReader'
import { projectSelectedCues, resolveSelection } from './selection'
import { listSource, readSource, searchSource } from './sourceAccess'
import type { AudioPart, ImagePart, TodoItem, VideoPart } from './types'
import { captureUi } from './uiCapture'
import { uiAct, uiQuery, uiSnapshot, uiWaitFor } from './uiDriver'

export interface AutomationEntry {
  key: string
  filename: string
  code: string
  isGlobal: boolean
  stateId: number
  name: string
  description: string
  author: string
  version: string
  warnings: string[]
  macros: AutomationMacroInfo[]
  filters: AutomationFilterInfo[]
  error?: string
}

export interface AppBridgeDeps {
  getCore(): CoreState | null
  getSelectedIds(): string[]
  getActiveId(): string | null
  setSelection(ids: string[], activeId: string | null): void
  apply(commands: CoreCommand[], label: string): Promise<CoreState | null>
  undo(): Promise<void>
  redo(): Promise<void>
  executeCommand(id: string): void | Promise<void>
  isCommandEnabled(id: string): boolean
  isCommandChecked(id: string): boolean
  getAutomationScripts(): AutomationEntry[]
  setAutomationScripts(entries: AutomationEntry[]): void
  persistLocalAutomationScripts(entries: AutomationEntry[]): void
  createAgentHost(log: string[]): AutomationHost
  openSubtitleFromBytes(name: string, bytes: Uint8Array, format: SubtitleFormat): Promise<boolean>
  getVideoMedia(): MediaSource | null
  getAudioMedia(): MediaSource | null
  getVideoTimeMs(): number
  getAudioTimeMs(): number
  getVideoDurationMs(): number
  getAudioDurationMs(): number
  getFrameRate(): Framerate
  getFrameCount(): number
  getKeyframes(): number[]
  getKeyframesFromFile(): boolean
  getTimecodesFromFile(): boolean
  getVideoIntrinsicSize(): { width: number; height: number }
  getVideoColorspace(): YcbcrColorspace
  getDisplayMode(): string
  getVideoPlaybackMode(): string | null
  setVideoTime(ms: number): void
  setAudioTime(ms: number): void
  sendVideoAction(action: 'play' | 'stop' | 'toggle'): void
  sendAudioAction(action: string, range?: { startMs: number; endMs: number }): void
  getDialog(): string | null
  setStatus(message: string): void
  /** 复用视频栏现有截图管线生成原始分辨率画布（预览区挂载时由 PreviewPane 提供） */
  captureVideoFrame?(
    kind: 'full' | 'raw' | 'subs',
    timeMs?: number,
  ): Promise<HTMLCanvasElement | null>
  /** Agent 修改字幕或 VFS 文件前的自动保存检查点（按原有自动保存间隔节流） */
  beforeAgentMutation(): Promise<void>
  onFontsImported(): Promise<void>
}

// ---- 可注入的侧栏交互处理器（run_js 的 api.user.ask / api.todo.write 使用） ----
type UserAskHandler = (params: {
  question: string
  options?: string[]
}) => Promise<Record<string, unknown>>
type TodoHandler = (params: { items: TodoItem[] }) => Promise<Record<string, unknown>>

let userAskHandler: UserAskHandler | null = null
let todoHandler: TodoHandler | null = null

export function setAgentUserAskHandler(handler: UserAskHandler | null): void {
  userAskHandler = handler
}

export function setAgentTodoHandler(handler: TodoHandler | null): void {
  todoHandler = handler
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk))
  }
  return btoa(binary)
}

function base64ToBytes(base64: string): Uint8Array {
  const clean = base64.replace(/^data:[^;]+;base64,/, '')
  const binary = atob(clean)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function makeCueIndex(document: SubtitleDocument): (id: string) => number {
  const index = new Map<string, number>()
  document.cues.forEach((cue, ordinal) => index.set(cue.id, ordinal))
  return (id) => index.get(id) ?? -1
}

function textFromExport(result: string | Uint8Array): string {
  return typeof result === 'string' ? result : new TextDecoder('utf-8').decode(result)
}

function fileNameFromPath(path: string): string {
  const normalized = path.replace(/\\/g, '/')
  const index = normalized.lastIndexOf('/')
  return index >= 0 ? normalized.slice(index + 1) : normalized
}

// 工具与 run_js 共用。路径缺失或归一化到根目录时不能执行写操作。
function checkVfsWritePath(path: string): void {
  if (typeof path !== 'string' || !path.startsWith('/') || normalizePath(path) === '/') {
    throw new Error('VFS 写操作需要非根目录的绝对路径')
  }
}

function summarizeAutomationEntry(entry: AutomationEntry): Record<string, unknown> {
  return {
    key: entry.key,
    filename: entry.filename,
    name: entry.name,
    isGlobal: entry.isGlobal,
    stateId: entry.stateId,
    macros: entry.macros.map((macro) => ({
      name: macro.name,
      id: macro.id,
      description: macro.description,
      hasValidate: macro.hasValidate,
      hasIsActive: macro.hasIsActive,
    })),
    filters: entry.filters.map((filter) => ({
      name: filter.name,
      description: filter.description,
      priority: filter.priority,
      hasConfig: filter.hasConfig,
    })),
    ...(entry.error ? { error: entry.error } : {}),
  }
}

function makeAutomationEntry(
  code: string,
  path: string,
  filename: string,
  isGlobal: boolean,
  loaded: Awaited<ReturnType<typeof loadAutomationScript>>,
): AutomationEntry {
  return {
    key: path,
    filename,
    code,
    isGlobal,
    stateId: loaded.stateId,
    name: loaded.name,
    description: loaded.description,
    author: loaded.author,
    version: loaded.version,
    warnings: loaded.warnings,
    macros: loaded.macros,
    filters: loaded.filters,
    ...(loaded.error ? { error: loaded.error } : {}),
  }
}

export function createAppBridge(deps: AppBridgeDeps): AgentBridge {
  const requireCore = (): CoreState => {
    const core = deps.getCore()
    if (!core) throw new Error('当前没有打开的文档')
    return core
  }

  const findScriptEntry = (scriptRef: string): AutomationEntry => {
    const entries = deps.getAutomationScripts()
    const found =
      entries.find((entry) => entry.key === scriptRef) ??
      entries.find((entry) => entry.filename === scriptRef) ??
      entries.find((entry) => entry.filename === fileNameFromPath(scriptRef)) ??
      entries.find((entry) => entry.name === scriptRef)
    if (!found) throw new Error(`找不到已加载的 Automation 脚本: ${scriptRef}`)
    return found
  }

  const runLoadedMacro = async (
    entry: AutomationEntry,
    macroName: string,
    selectionIds?: string[],
  ): Promise<Record<string, unknown>> => {
    if (entry.stateId < 0) throw new Error(entry.error ?? '脚本未成功加载')
    await deps.beforeAgentMutation()
    const core = requireCore()
    const macro =
      entry.macros.find((item) => item.name === macroName || item.id === macroName) ??
      entry.macros.find((item) => item.name.toLowerCase() === macroName.toLowerCase())
    if (!macro) {
      throw new Error(
        `脚本 ${entry.filename} 没有宏 "${macroName}"；可用宏: ${entry.macros.map((item) => item.name).join(', ') || '（无）'}`,
      )
    }
    const rows = documentToLuaRows(core.document)
    const cueIndex = makeCueIndex(core.document)
    const currentSelected = deps.getSelectedIds()
    const activeId = deps.getActiveId()
    const fallbackSelected = currentSelected.length
      ? currentSelected
      : activeId
        ? [activeId]
        : core.document.cues[0]
          ? [core.document.cues[0].id]
          : []
    const effectiveSelected = selectionIds?.length ? selectionIds : fallbackSelected
    const selectedIndexes = effectiveSelected
      .map((cueId) => cueIndex(cueId))
      .filter((index) => index >= 0)
    const activeIndex = activeId ? cueIndex(activeId) : -1
    const hostLog: string[] = []
    const host = deps.createAgentHost(hostLog)
    const result = await runAutomationMacro(
      entry.stateId,
      macro.name,
      rows,
      selectedIndexes,
      activeIndex,
      host,
    )
    const combinedLog = [...result.log, ...hostLog]
    if (!result.ok) {
      return {
        ok: false,
        script: entry.filename,
        macro: macro.name,
        error: result.error ?? 'unknown error',
        commits: 0,
        log: combinedLog,
      }
    }
    let next: CoreState | null = core
    for (const commit of result.commits) {
      // 撤销点必须按顺序串行提交
      // oxlint-disable-next-line no-await-in-loop
      next = await deps.apply([{ type: 'replaceDocument', ...commit.payload }], commit.label)
      if (!next) throw new Error(`应用脚本提交失败（${commit.label}）`)
    }
    if (next) {
      const cues = next.document.cues
      let nextSelected = effectiveSelected.filter((id) => cues.some((cue) => cue.id === id))
      if (result.selected?.length) {
        const ids = result.selected
          .filter((index) => index >= 0 && index < cues.length)
          .map((index) => cues[index].id)
        if (ids.length) nextSelected = ids
      }
      let nextActive = activeId
      if (result.active !== null && result.active >= 0 && result.active < cues.length) {
        nextActive = cues[result.active].id
      }
      if (nextSelected.length || nextActive) {
        deps.setSelection(nextSelected, nextActive ?? nextSelected[0] ?? null)
      }
    }
    deps.setStatus(`Automation: ${macro.name}`)
    return {
      ok: true,
      script: entry.filename,
      macro: macro.name,
      commits: result.commits.length,
      selected: result.selected,
      active: result.active,
      log: combinedLog,
    }
  }

  const normalizeSearchSettings = (params: SubtitleSearchParams): SearchReplaceSettings => ({
    find: params.find,
    replaceWith: params.replaceWith ?? '',
    field: params.field ?? 'text',
    limitTo: params.limitTo ?? 'all',
    matchCase: params.matchCase === true,
    useRegex: params.useRegex === true,
    ignoreComments: params.ignoreComments === true,
    skipTags: params.skipTags === true,
  })

  const computeTimecodeRange = (
    params: MediaTimecodesParams,
    frameCount: number,
  ): { startFrame: number; endFrame: number; truncated: boolean } => {
    const rate = deps.getFrameRate()
    let startFrame = params.startFrame
    let endFrame = params.endFrame
    if (startFrame === undefined) {
      startFrame =
        params.startMs !== undefined
          ? rate.isLoaded()
            ? rate.frameAtTime(params.startMs, 'start')
            : Math.floor(params.startMs)
          : 0
    }
    if (endFrame === undefined) {
      endFrame =
        params.endMs !== undefined
          ? rate.isLoaded()
            ? rate.frameAtTime(params.endMs, 'end')
            : Math.ceil(params.endMs)
          : frameCount - 1
    }
    const maxFrame = Math.max(0, frameCount - 1)
    startFrame = Math.max(0, Math.min(maxFrame, Math.floor(startFrame)))
    endFrame = Math.max(startFrame, Math.min(maxFrame, Math.floor(endFrame)))
    return { startFrame, endFrame, truncated: false }
  }

  const captureVideo = async (params: CaptureVideoParams): Promise<CaptureResult> => {
    const core = requireCore()
    const rate = deps.getFrameRate()
    // timeMs 优先于 frame（模型可能同时传入两者，避免 frame 0 覆盖指定时间）
    let timeMs = params.timeMs
    if (timeMs === undefined && params.frame !== undefined) {
      if (rate.isLoaded()) timeMs = rate.timeAtFrame(params.frame, 'exact')
      else timeMs = params.frame * 1000
    }
    if (timeMs === undefined) timeMs = deps.getVideoTimeMs()
    const kind = params.kind ?? 'full'
    const media = deps.getVideoMedia()
    if (kind !== 'subs' && !media) {
      throw new Error('当前没有载入视频，无法截取视频画面（仅字幕请用 kind:"subs"）')
    }
    const videoSize = deps.getVideoIntrinsicSize()
    let sourceCanvas: HTMLCanvasElement | null = null
    // 未载入视频时预览画布隐藏，字幕截图按脚本分辨率离屏渲染。
    if (media && deps.captureVideoFrame) {
      sourceCanvas = await deps.captureVideoFrame(kind, timeMs)
    }
    const result = sourceCanvas
      ? await encodeCanvasFrame({
          source: sourceCanvas,
          kind,
          width: params.width,
          height: params.height,
          fit: params.fit,
          background: params.background,
          format: params.format,
          quality: params.quality,
        })
      : await renderFrame({
          media,
          document: core.document,
          timeMs,
          kind,
          width: params.width,
          height: params.height,
          fit: params.fit,
          background: params.background,
          format: params.format,
          quality: params.quality,
          colorspace: deps.getVideoColorspace(),
          videoSize,
        })
    let savedPath: string | undefined
    if (params.savePath) {
      await deps.beforeAgentMutation()
      await writeFile(params.savePath, result.bytes)
      savedPath = params.savePath
    }
    const summary = `视频截图（${kind}）：${result.width}×${result.height}，时间 ${Math.round(timeMs)}ms，格式 ${result.mimeType}${savedPath ? `，已保存到 ${savedPath}` : '，内存直传未落盘'}`
    const inline = params.inline !== false
    return {
      summary,
      width: result.width,
      height: result.height,
      mimeType: result.mimeType,
      ...(savedPath ? { savedPath } : {}),
      ...(inline ? { image: { mimeType: result.mimeType, data: result.data } } : {}),
    }
  }

  const captureUiResult = async (params: CaptureUiParams): Promise<CaptureResult> => {
    const output = await captureUi({
      scope: params.scope,
      ref: params.ref,
      selector: params.selector,
      maxWidth: params.maxWidth,
    })
    const inline = params.inline !== false
    return {
      summary: output.summary,
      width: output.width,
      height: output.height,
      mimeType: output.image.mimeType,
      ...(inline ? { image: output.image } : {}),
    }
  }

  /** 把媒体时间范围参数（ms / 帧号 / 字幕行）解析为绝对毫秒并裁剪到媒体时长 */
  const resolveMediaRange = (
    rawParams: MediaReadRangeParams,
    defaults: { currentMs: number; durationMs: number; defaultDurationMs: number },
  ): { startMs: number; endMs: number; truncated: boolean; reason?: string } => {
    const rate = deps.getFrameRate()
    const params = sanitizeMediaRange(rawParams)
    let startMs = params.startMs
    let endMs = params.endMs
    if (params.cueId !== undefined || params.cueIndex !== undefined) {
      const core = requireCore()
      const cue = params.cueId
        ? core.document.cues.find((item) => item.id === params.cueId)
        : core.document.cues[params.cueIndex ?? -1]
      if (!cue) throw new Error('找不到指定字幕行')
      if (startMs === undefined) startMs = cue.startMs
      if (endMs === undefined) endMs = cue.endMs
    }
    if (params.startFrame !== undefined) {
      if (!rate.isLoaded()) throw new Error('帧率/时间码未加载，无法按帧号定位')
      startMs = rate.timeAtFrame(params.startFrame, 'start')
    }
    if (params.endFrame !== undefined) {
      if (!rate.isLoaded()) throw new Error('帧率/时间码未加载，无法按帧号定位')
      endMs = rate.timeAtFrame(params.endFrame, 'end')
    }
    if (startMs === undefined) startMs = defaults.currentMs
    if (endMs === undefined) endMs = startMs + defaults.defaultDurationMs
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) throw new Error('时间范围无效')
    startMs = Math.max(0, startMs)
    let truncated = false
    const reasons: string[] = []
    if (defaults.durationMs > 0) {
      if (startMs >= defaults.durationMs) {
        throw new Error(
          `起始时间 ${Math.round(startMs)}ms 超出媒体时长 ${Math.round(defaults.durationMs)}ms`,
        )
      }
      if (endMs > defaults.durationMs) {
        endMs = defaults.durationMs
        truncated = true
        reasons.push('结束时间超出媒体时长，已截断到媒体末尾')
      }
    }
    if (endMs <= startMs) throw new Error('时间范围无效：endMs 必须大于 startMs')
    return { startMs, endMs, truncated, ...(reasons.length ? { reason: reasons.join('；') } : {}) }
  }

  return {
    state: {
      async getState() {
        const core = requireCore()
        const doc = core.document
        const rate = deps.getFrameRate()
        const videoMedia = deps.getVideoMedia()
        const audioMedia = deps.getAudioMedia()
        const videoTimeMs = deps.getVideoTimeMs()
        const fps = rate.isLoaded() ? rate.fps() : null
        const currentFrame =
          rate.isLoaded() && videoMedia ? rate.frameAtTime(videoTimeMs, 'exact') : null
        const keyframes = deps.getKeyframes()
        const selected = deps.getSelectedIds()
        const activeId = deps.getActiveId()
        const selection = resolveSelection(doc, selected, activeId)
        return {
          document: {
            name: doc.sourceName,
            format: doc.format,
            revision: doc.revision,
            cueCount: doc.cues.length,
            styleNames: doc.styles.map((style) => style.name),
            attachmentCount: doc.attachments.length,
            scriptInfoKeys: Object.keys(doc.scriptInfo),
          },
          selected,
          selectedRows: selection.rows,
          selectedLineNumbers: selection.lineNumbers,
          activeId,
          activeRow: selection.activeRow,
          activeLineNumber: selection.activeLineNumber,
          undoLabel: core.undoLabel,
          redoLabel: core.redoLabel,
          canUndo: core.canUndo,
          canRedo: core.canRedo,
          media: {
            hasVideo: Boolean(videoMedia),
            videoName: videoMedia?.name ?? null,
            dummy: Boolean(videoMedia?.dummy),
            videoTimeMs,
            videoDurationMs: deps.getVideoDurationMs(),
            hasAudio: Boolean(audioMedia),
            audioName: audioMedia?.name ?? null,
            audioTimeMs: deps.getAudioTimeMs(),
            audioDurationMs: deps.getAudioDurationMs(),
            displayMode: deps.getDisplayMode(),
            playbackMode: deps.getVideoPlaybackMode(),
            videoWidth: deps.getVideoIntrinsicSize().width,
            videoHeight: deps.getVideoIntrinsicSize().height,
            hasTimecodesFile: deps.getTimecodesFromFile(),
            hasKeyframesFile: deps.getKeyframesFromFile(),
          },
          frameRate: {
            loaded: rate.isLoaded(),
            fps,
            cfr: rate.isLoaded() ? rate.timecodes.length <= 1 : true,
            frameCount: deps.getFrameCount(),
            currentFrame,
            currentTimeMs: videoTimeMs,
          },
          fps,
          frameCount: deps.getFrameCount(),
          keyframeCount: keyframes.length,
          keyframeSource: deps.getKeyframesFromFile()
            ? 'keyframes-file'
            : videoMedia
              ? 'video'
              : 'none',
          scripts: deps.getAutomationScripts().map(summarizeAutomationEntry),
          dialog: deps.getDialog(),
        }
      },
    },

    subtitles: {
      async getDocument() {
        return requireCore().document
      },
      async read(params: SubtitleReadParams = {}) {
        const doc = requireCore().document
        if (params.format === 'ass') {
          const text = textFromExport(exportSubtitle(doc, 'ass', { clean: false }))
          return {
            revision: doc.revision,
            sourceName: doc.sourceName,
            format: 'ass',
            text,
            totalCues: doc.cues.length,
          }
        }
        const offset = Math.max(0, params.offset ?? 0)
        const limit = Math.max(1, Math.min(5000, params.limit ?? 100))
        let rows = doc.cues.map((cue, row) => ({ row, cue }))
        if (params.range) {
          const from = params.range.from ?? 0
          const to = params.range.to ?? doc.cues.length - 1
          rows = rows.filter((item) => item.row >= from && item.row <= to)
        }
        const filter = params.filter
        if (filter) {
          rows = rows.filter(({ cue }) => {
            if (filter.style !== undefined && cue.style !== filter.style) return false
            if (filter.actor !== undefined && cue.actor !== filter.actor) return false
            if (
              filter.textContains !== undefined &&
              !cue.text.toLowerCase().includes(filter.textContains.toLowerCase())
            )
              return false
            if (filter.comment !== undefined && cue.comment !== filter.comment) return false
            return true
          })
        }
        const totalMatched = rows.length
        const page = rows.slice(offset, offset + limit)
        const fields = params.fields
        const cues = page.map(({ row, cue }) => {
          if (!fields?.length) return { row, ...cue }
          const projected: Record<string, unknown> = { row }
          for (const field of fields) {
            if (field in cue) projected[field] = (cue as unknown as Record<string, unknown>)[field]
          }
          return projected
        })
        return {
          revision: doc.revision,
          sourceName: doc.sourceName,
          format: doc.format,
          totalCues: doc.cues.length,
          totalMatched,
          offset,
          returned: cues.length,
          truncated: offset + cues.length < totalMatched,
          nextOffset: offset + cues.length < totalMatched ? offset + cues.length : null,
          cues,
        }
      },
      async getSelection(params: SubtitleSelectionParams = {}) {
        const doc = requireCore().document
        const selectedIds = deps.getSelectedIds()
        const activeId = deps.getActiveId()
        const selection = resolveSelection(doc, selectedIds, activeId)
        const offset = Math.max(0, params.offset ?? 0)
        const limit = Math.max(1, Math.min(5000, params.limit ?? 100))
        const pageRows = selection.rows.slice(offset, offset + limit)
        const cues = projectSelectedCues(doc, pageRows, params.fields)
        return {
          revision: doc.revision,
          count: selection.rows.length,
          rows: selection.rows,
          lineNumbers: selection.lineNumbers,
          activeId,
          activeRow: selection.activeRow,
          activeLineNumber: selection.activeLineNumber,
          totalCues: doc.cues.length,
          offset,
          returned: cues.length,
          truncated: offset + cues.length < selection.rows.length,
          nextOffset: offset + cues.length < selection.rows.length ? offset + cues.length : null,
          cues,
        }
      },
      async getStyles() {
        return requireCore().document.styles
      },
      async getScriptInfo() {
        return requireCore().document.scriptInfo
      },
      async apply(commands: CoreCommand[], label?: string) {
        const doc = requireCore().document
        const normalized = normalizeCoreCommands(commands, doc)
        const effectiveLabel = label ?? 'agent edit'
        await deps.beforeAgentMutation()
        const next = await deps.apply(normalized, effectiveLabel)
        if (!next) throw new Error('字幕修改提交失败（apply 返回空）')
        const updatedCueIds = verifyUpdateCueCommands(normalized, next)
        return {
          ok: true,
          revision: next.document.revision,
          cueCount: next.document.cues.length,
          undoLabel: next.undoLabel,
          label: effectiveLabel,
          ...(updatedCueIds.length ? { updatedCueIds } : {}),
        }
      },
      async select(params: { ids: string[] }) {
        const doc = requireCore().document
        const valid = new Set(doc.cues.map((cue) => cue.id))
        const ids = (params.ids ?? []).filter((id) => valid.has(id))
        const active = deps.getActiveId()
        const nextActive = active && ids.includes(active) ? active : (ids[0] ?? null)
        deps.setSelection(ids, nextActive)
        const selection = resolveSelection(doc, ids, nextActive)
        return {
          ok: true,
          selected: ids,
          selectedRows: selection.rows,
          selectedLineNumbers: selection.lineNumbers,
          activeId: nextActive,
          activeRow: selection.activeRow,
          activeLineNumber: selection.activeLineNumber,
        }
      },
      async selectRange(params: { from: number; to: number }) {
        const doc = requireCore().document
        const from = Math.max(0, Math.min(doc.cues.length - 1, Math.min(params.from, params.to)))
        const to = Math.max(0, Math.min(doc.cues.length - 1, Math.max(params.from, params.to)))
        const ids = doc.cues.slice(from, to + 1).map((cue) => cue.id)
        const nextActive = ids[0] ?? null
        deps.setSelection(ids, nextActive)
        const selection = resolveSelection(doc, ids, nextActive)
        return {
          ok: true,
          from,
          to,
          selected: ids,
          selectedRows: selection.rows,
          selectedLineNumbers: selection.lineNumbers,
          activeId: nextActive,
          activeRow: selection.activeRow,
          activeLineNumber: selection.activeLineNumber,
        }
      },
      async selectAll() {
        const doc = requireCore().document
        const ids = doc.cues.map((cue) => cue.id)
        const active = deps.getActiveId()
        const nextActive = active && ids.includes(active) ? active : (ids[0] ?? null)
        deps.setSelection(ids, nextActive)
        const selection = resolveSelection(doc, ids, nextActive)
        return {
          ok: true,
          count: ids.length,
          selectedRows: selection.rows,
          selectedLineNumbers: selection.lineNumbers,
          activeId: nextActive,
          activeRow: selection.activeRow,
          activeLineNumber: selection.activeLineNumber,
        }
      },
      async setActive(params: { id: string | null }) {
        const doc = requireCore().document
        if (params.id !== null && !doc.cues.some((cue) => cue.id === params.id)) {
          throw new Error(`找不到字幕行: ${params.id}`)
        }
        const selectedIds = deps.getSelectedIds()
        deps.setSelection(selectedIds, params.id)
        const selection = resolveSelection(doc, selectedIds, params.id)
        return {
          ok: true,
          activeId: params.id,
          selectedRows: selection.rows,
          selectedLineNumbers: selection.lineNumbers,
          activeRow: selection.activeRow,
          activeLineNumber: selection.activeLineNumber,
        }
      },
      async undo() {
        await deps.beforeAgentMutation()
        await deps.undo()
        const core = deps.getCore()
        return {
          ok: true,
          canUndo: core?.canUndo ?? false,
          canRedo: core?.canRedo ?? false,
          undoLabel: core?.undoLabel ?? '',
          redoLabel: core?.redoLabel ?? '',
        }
      },
      async redo() {
        await deps.beforeAgentMutation()
        await deps.redo()
        const core = deps.getCore()
        return {
          ok: true,
          canUndo: core?.canUndo ?? false,
          canRedo: core?.canRedo ?? false,
          undoLabel: core?.undoLabel ?? '',
          redoLabel: core?.redoLabel ?? '',
        }
      },
      async search(params: SubtitleSearchParams) {
        const core = requireCore()
        const settings = normalizeSearchSettings(params)
        const matcher = compileMatcher(settings)
        const selectedIds = new Set(deps.getSelectedIds())
        const match = findNext(core.document.cues, settings, matcher, {
          activeId: deps.getActiveId(),
          selectedIds,
          fieldStart: core.textSelection.end,
        })
        if (!match) return { found: false }
        const row = core.document.cues.findIndex((cue) => cue.id === match.cueId)
        return { found: true, cueId: match.cueId, row, start: match.start, end: match.end }
      },
      async replaceAll(params: SubtitleSearchParams) {
        const core = requireCore()
        const settings = normalizeSearchSettings(params)
        const matcher = compileMatcher(settings)
        const selectedIds = new Set(deps.getSelectedIds())
        const { updates, count } = replaceAllMatches(
          core.document.cues,
          settings,
          matcher,
          selectedIds,
        )
        if (!updates.length) return { ok: true, count: 0, changedRows: 0 }
        const field = settings.field
        const commands: CoreCommand[] = updates.map((update) => ({
          type: 'updateCue',
          id: update.cueId,
          patch: { [field]: update.value },
        }))
        await deps.beforeAgentMutation()
        await deps.apply(commands, 'replace all')
        return { ok: true, count, changedRows: updates.length }
      },
      async shiftTimes(params: ShiftTimesParams) {
        const core = requireCore()
        const rate = deps.getFrameRate()
        const type = params.type ?? 'both'
        const shiftStart = type === 'both' || type === 0 || type === 'start' || type === 1
        const shiftEnd = type === 'both' || type === 0 || type === 'end' || type === 2
        const backward = params.backward === true ? -1 : 1
        const mode = params.mode ?? 'all'
        const modeNum =
          typeof mode === 'number' ? mode : mode === 'all' ? 0 : mode === 'selected' ? 1 : 2
        const selectedIds = new Set(deps.getSelectedIds())
        const useFrames = params.frames !== undefined && params.amountMs === undefined
        const magnitude = useFrames ? (params.frames ?? 0) : (params.amountMs ?? 0)
        if (useFrames && !rate.isLoaded()) {
          throw new Error('帧率/时间码未加载，无法按帧平移时间')
        }
        const shiftTime = (initialMs: number, kind: 'start' | 'end'): number => {
          if (useFrames) {
            const frame = rate.frameAtTime(initialMs, kind) + magnitude * backward
            return rate.timeAtFrame(frame, kind)
          }
          return initialMs + magnitude * backward
        }
        const commands: CoreCommand[] = []
        let selectionStarted = false
        for (const cue of core.document.cues) {
          const isSelected = selectedIds.has(cue.id)
          if (modeNum === 1 && !isSelected) continue
          if (modeNum === 2) {
            if (isSelected) selectionStarted = true
            else if (!selectionStarted) continue
          }
          const patch: Partial<SubtitleCue> = {}
          if (shiftStart) patch.startMs = shiftTime(cue.startMs, 'start')
          if (shiftEnd) patch.endMs = shiftTime(cue.endMs, 'end')
          if (Object.keys(patch).length) commands.push({ type: 'updateCue', id: cue.id, patch })
        }
        if (!commands.length) return { ok: true, shifted: 0 }
        await deps.beforeAgentMutation()
        await deps.apply(commands, 'shifting')
        return { ok: true, shifted: commands.length }
      },
      async exportText(params?: { format?: SubtitleFormat }) {
        const doc = requireCore().document
        const result = exportSubtitle(doc, params?.format ?? doc.format, { clean: true })
        return textFromExport(result)
      },
      async openFromVfs(params: { path: string; format?: SubtitleFormat }) {
        const bytes = await readBytes(params.path)
        if (!bytes) throw new Error(`VFS 文件不存在: ${params.path}`)
        const name = fileNameFromPath(params.path)
        const preview = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, 2048))
        const format = params.format ?? detectFormat(name, preview)
        await deps.beforeAgentMutation()
        const opened = await deps.openSubtitleFromBytes(name, bytes, format)
        if (!opened) throw new Error(`打开字幕失败: ${params.path}`)
        return { ok: true, path: params.path, name, format }
      },
      async saveToVfs(params: { path: string; format?: SubtitleFormat }) {
        const doc = requireCore().document
        const format = params.format ?? doc.format
        const exported = exportSubtitle(doc, format, { clean: false })
        await deps.beforeAgentMutation()
        if (typeof exported === 'string') {
          await writeTextFile(params.path, exported)
          return {
            ok: true,
            path: params.path,
            format,
            bytes: new TextEncoder().encode(exported).length,
          }
        }
        await writeFile(params.path, exported)
        return { ok: true, path: params.path, format, bytes: exported.byteLength }
      },
    },

    commands: {
      async list(params) {
        return listCommands(deps, params)
      },
      async run(params: { id: string }) {
        if (!params.id) throw new Error('缺少命令 id')
        if (!isRunnableCommand(deps, params.id)) {
          return { ok: false, id: params.id, error: '命令未注册或未启用，请用 list_commands 查询' }
        }
        await deps.beforeAgentMutation()
        await deps.executeCommand(params.id)
        return { ok: true, id: params.id, dialog: deps.getDialog() }
      },
    },

    vfs: {
      async list(params?: VfsListParams) {
        const entries = await listDir(params?.path ?? '/')
        return {
          path: params?.path ?? '/',
          count: entries.length,
          entries: entries.map((entry) => ({
            name: entry.name,
            path: entry.path,
            directory: entry.directory,
            size: entry.size,
            mtime: entry.mtime,
          })),
        }
      },
      async readText(params: VfsPathParams) {
        const content = await readTextFile(params.path)
        return { path: params.path, exists: content !== null, content }
      },
      async readBytes(params: VfsPathParams) {
        const bytes = await readBytes(params.path)
        if (!bytes) return { path: params.path, exists: false }
        return {
          path: params.path,
          exists: true,
          size: bytes.byteLength,
          base64: bytesToBase64(bytes),
        }
      },
      async writeText(params: VfsWriteTextParams) {
        checkVfsWritePath(params.path)
        if (typeof params.content !== 'string') throw new Error('缺少文本 content')
        await deps.beforeAgentMutation()
        await writeTextFile(params.path, params.content)
        return {
          ok: true,
          path: params.path,
          bytes: new TextEncoder().encode(params.content).length,
        }
      },
      async write(params: VfsWriteParams) {
        checkVfsWritePath(params.path)
        if (typeof params.base64 !== 'string') throw new Error('缺少二进制内容 base64')
        const bytes = base64ToBytes(params.base64)
        await deps.beforeAgentMutation()
        await writeFile(params.path, bytes)
        return { ok: true, path: params.path, bytes: bytes.byteLength }
      },
      async delete(params: VfsPathParams) {
        checkVfsWritePath(params.path)
        await deps.beforeAgentMutation()
        await deletePath(params.path)
        return { ok: true, path: params.path }
      },
      async mkdir(params: VfsPathParams) {
        checkVfsWritePath(params.path)
        await deps.beforeAgentMutation()
        await mkdir(params.path)
        return { ok: true, path: params.path }
      },
      async rename(params: VfsTransferParams) {
        checkVfsWritePath(params.from)
        checkVfsWritePath(params.to)
        await deps.beforeAgentMutation()
        await renamePath(params.from, params.to)
        return { ok: true, from: params.from, to: params.to }
      },
      async copy(params: VfsTransferParams) {
        checkVfsWritePath(params.from)
        checkVfsWritePath(params.to)
        await deps.beforeAgentMutation()
        await copyFile(params.from, params.to)
        return { ok: true, from: params.from, to: params.to }
      },
      async stat(params: VfsPathParams) {
        const entry = await vfsStat(params.path)
        if (!entry) return { path: params.path, exists: false }
        return {
          path: params.path,
          exists: true,
          name: entry.name,
          directory: Boolean(entry.directory),
          size: entry.size,
          mtime: entry.mtime,
        }
      },
      async exists(params: VfsPathParams) {
        const file = await fileExists(params.path)
        const dir = file ? false : await dirExists(params.path)
        return { path: params.path, exists: file || dir }
      },
    },

    fonts: {
      async import(params: VfsPathParams) {
        if (typeof params?.path !== 'string' || !params.path.startsWith('/')) {
          throw new Error('path 需要 VFS 绝对路径')
        }
        const path = normalizePath(params.path)
        if (!FONT_EXTENSIONS.includes(extname(path).toLowerCase())) {
          throw new Error('不支持的字体扩展名，支持 ' + FONT_EXTENSIONS.join('、'))
        }
        const blob = await readFile(path)
        if (!blob) throw new Error('找不到字体文件 ' + path)
        if (!blob.size) throw new Error('字体文件为空 ' + path)
        const file = new File([blob], basename(path), { type: blob.type })
        await deps.beforeAgentMutation()
        const { added, families } = await importFontFiles([file], { validate: true })
        if (added) await deps.onFontsImported()
        return { ok: true, path, added, families }
      },
    },

    automation: {
      async listScripts() {
        return deps.getAutomationScripts().map(summarizeAutomationEntry)
      },
      async load(params: { path: string }) {
        const path = params.path
        if (!path) throw new Error('缺少脚本路径 path')
        const existing = deps.getAutomationScripts().find((entry) => entry.key === path)
        if (existing)
          return { ok: !existing.error, alreadyLoaded: true, ...summarizeAutomationEntry(existing) }
        const code = await readAutomationScriptFile(path)
        if (code === null) throw new Error(`VFS 文件不存在: ${path}`)
        const filename = fileNameFromPath(path)
        const isGlobal = path.startsWith('/automation/autoload/')
        const loaded = await loadAutomationScript(code, path)
        const entry = makeAutomationEntry(code, path, filename, isGlobal, loaded)
        const next = [...deps.getAutomationScripts().filter((item) => item.key !== path), entry]
        deps.setAutomationScripts(next)
        if (!isGlobal) deps.persistLocalAutomationScripts(next)
        if (entry.error) return { ok: false, ...summarizeAutomationEntry(entry) }
        return { ok: true, ...summarizeAutomationEntry(entry) }
      },
      async unload(params: { path: string }) {
        const entry = findScriptEntry(params.path)
        if (entry.stateId >= 0) unloadAutomationScript(entry.stateId)
        const next = deps.getAutomationScripts().filter((item) => item.key !== entry.key)
        deps.setAutomationScripts(next)
        if (!entry.isGlobal) deps.persistLocalAutomationScripts(next)
        return { ok: true, path: entry.key, filename: entry.filename }
      },
      async reload(params: { path: string }) {
        const entry = findScriptEntry(params.path)
        const code = (await readAutomationScriptFile(entry.key)) ?? entry.code
        const loaded = await loadAutomationScript(code, entry.key)
        if (entry.stateId >= 0) unloadAutomationScript(entry.stateId)
        const nextEntry = makeAutomationEntry(
          code,
          entry.key,
          entry.filename,
          entry.isGlobal,
          loaded,
        )
        const next = deps
          .getAutomationScripts()
          .map((item) => (item.key === entry.key ? nextEntry : item))
        deps.setAutomationScripts(next)
        if (!entry.isGlobal) deps.persistLocalAutomationScripts(next)
        if (nextEntry.error) return { ok: false, ...summarizeAutomationEntry(nextEntry) }
        return { ok: true, ...summarizeAutomationEntry(nextEntry) }
      },
      async runMacro(params: LuaRunMacroParams) {
        const entry = findScriptEntry(params.script)
        return await runLoadedMacro(entry, params.macro, params.selection)
      },
      async runScript(params: LuaRunScriptParams) {
        const code = params.code ?? ''
        if (!code.trim()) throw new Error('缺少脚本代码 code')
        let filename = params.filename?.trim() || `__agent_${Date.now()}.lua`
        if (!/\.(lua|moon)$/i.test(filename)) filename += '.lua'
        if (params.keep) {
          await deps.beforeAgentMutation()
          const path = await writeLocalAutomationScript(filename, code)
          const loaded = await loadAutomationScript(code, path)
          const entry = makeAutomationEntry(code, path, filename, false, loaded)
          const next = [...deps.getAutomationScripts().filter((item) => item.key !== path), entry]
          deps.setAutomationScripts(next)
          deps.persistLocalAutomationScripts(next)
          if (entry.error) {
            if (entry.stateId >= 0) unloadAutomationScript(entry.stateId)
            throw new Error(`脚本加载失败: ${entry.error}`)
          }
          if (entry.macros.length === 0) {
            return {
              ok: true,
              kept: true,
              path,
              filename,
              script: summarizeAutomationEntry(entry),
              note: '脚本已保留为本地脚本，但没有注册宏，未执行',
            }
          }
          const macroName = params.macro ?? entry.macros[0].name
          const result = await runLoadedMacro(entry, macroName, params.selection)
          return { ...result, kept: true, path, filename }
        }
        const path = automationLocalScriptPath(filename)
        const loaded = await loadAutomationScript(code, path)
        if (!loaded.loaded || loaded.stateId < 0) {
          if (loaded.stateId >= 0) unloadAutomationScript(loaded.stateId)
          throw new Error(`脚本加载失败: ${loaded.error ?? 'unknown error'}`)
        }
        const entry = makeAutomationEntry(code, path, filename, false, loaded)
        try {
          if (entry.macros.length === 0) {
            throw new Error('脚本没有注册任何宏；如为导出过滤器请先 load 后用 run_filter')
          }
          const macroName = params.macro ?? entry.macros[0].name
          return await runLoadedMacro(entry, macroName, params.selection)
        } finally {
          unloadAutomationScript(loaded.stateId)
        }
      },
      async runFilter(params: LuaRunFilterParams) {
        const entry = findScriptEntry(params.script)
        if (entry.stateId < 0) throw new Error(entry.error ?? '脚本未成功加载')
        const core = requireCore()
        const filter =
          entry.filters.find((item) => item.name === params.filter) ??
          entry.filters.find((item) => item.name.toLowerCase() === params.filter.toLowerCase())
        if (!filter) {
          throw new Error(
            `脚本 ${entry.filename} 没有导出过滤器 "${params.filter}"；可用: ${entry.filters.map((item) => item.name).join(', ') || '（无）'}`,
          )
        }
        const rows = documentToLuaRows(core.document)
        const hostLog: string[] = []
        const host = deps.createAgentHost(hostLog)
        let config: Record<string, DialogValue> | null = null
        if (filter.hasConfig) {
          const configResult = await configureAutomationFilter(
            entry.stateId,
            filter.name,
            rows,
            host,
          )
          if (!configResult.ok) {
            return {
              ok: false,
              script: entry.filename,
              filter: filter.name,
              error: configResult.error ?? 'configure failed',
              log: [...configResult.log, ...hostLog],
            }
          }
          if (configResult.spec) {
            config = {}
            for (const control of configResult.spec.controls) {
              if (control.kind === 'label') continue
              if (control.kind === 'edit' || control.kind === 'textbox')
                config[control.name] = control.text
              else if (control.kind === 'intedit' || control.kind === 'floatedit')
                config[control.name] = control.value
              else if (
                control.kind === 'dropdown' ||
                control.kind === 'checkbox' ||
                control.kind === 'color' ||
                control.kind === 'coloralpha'
              )
                config[control.name] = control.value
            }
          }
          if (params.config) {
            config = { ...(config ?? {}) }
            for (const [key, value] of Object.entries(params.config)) {
              if (
                typeof value === 'string' ||
                typeof value === 'number' ||
                typeof value === 'boolean' ||
                value === null
              ) {
                config[key] = value
              }
            }
          }
        } else if (params.config) {
          config = {}
          for (const [key, value] of Object.entries(params.config)) {
            if (
              typeof value === 'string' ||
              typeof value === 'number' ||
              typeof value === 'boolean' ||
              value === null
            ) {
              config[key] = value
            }
          }
        }
        await deps.beforeAgentMutation()
        const result = await runAutomationFilter(entry.stateId, filter.name, rows, config, host)
        const log = [...result.log, ...hostLog]
        if (!result.ok) {
          return {
            ok: false,
            script: entry.filename,
            filter: filter.name,
            error: result.error ?? 'unknown error',
            log,
          }
        }
        const shouldApply = params.apply !== false
        if (shouldApply && result.payload) {
          await deps.beforeAgentMutation()
          await deps.apply(
            [{ type: 'replaceDocument', ...result.payload }],
            `Export filter: ${filter.name}`,
          )
        }
        return {
          ok: true,
          script: entry.filename,
          filter: filter.name,
          applied: shouldApply && Boolean(result.payload),
          configUsed: config,
          log,
        }
      },
    },

    media: {
      async getState() {
        const rate = deps.getFrameRate()
        const videoMedia = deps.getVideoMedia()
        const audioMedia = deps.getAudioMedia()
        const videoTimeMs = deps.getVideoTimeMs()
        const audioTimeMs = deps.getAudioTimeMs()
        return {
          video: videoMedia
            ? {
                name: videoMedia.name,
                dummy: Boolean(videoMedia.dummy),
                timeMs: videoTimeMs,
                durationMs: deps.getVideoDurationMs(),
                frame: rate.isLoaded() ? rate.frameAtTime(videoTimeMs, 'exact') : null,
                playbackMode: deps.getVideoPlaybackMode(),
              }
            : null,
          audio: audioMedia
            ? {
                name: audioMedia.name,
                timeMs: audioTimeMs,
                durationMs: deps.getAudioDurationMs(),
              }
            : null,
          displayMode: deps.getDisplayMode(),
          frameRate: {
            loaded: rate.isLoaded(),
            fps: rate.isLoaded() ? rate.fps() : null,
            cfr: rate.isLoaded() ? rate.timecodes.length <= 1 : true,
            frameCount: deps.getFrameCount(),
          },
          keyframeCount: deps.getKeyframes().length,
          keyframeSource: deps.getKeyframesFromFile()
            ? 'keyframes-file'
            : videoMedia
              ? 'video'
              : 'none',
        }
      },
      async seekVideo(params: MediaSeekVideoParams) {
        const rate = deps.getFrameRate()
        const currentMs = deps.getVideoTimeMs()
        let targetMs: number
        if (params.frame !== undefined) {
          if (!rate.isLoaded()) throw new Error('帧率/时间码未加载，无法按帧号跳转')
          targetMs = rate.timeAtFrame(params.frame, params.kind ?? 'exact')
        } else if (params.timeMs !== undefined) {
          targetMs = params.timeMs
        } else {
          throw new Error('seek_video 需要 timeMs 或 frame')
        }
        let snappedFrame: number | null = null
        if (params.snapKeyframe) {
          const keyframes = deps.getKeyframes()
          if (keyframes.length && rate.isLoaded()) {
            const targetFrame = rate.frameAtTime(targetMs, 'exact')
            let best: number | null = null
            for (const keyframe of keyframes) {
              if (keyframe <= targetFrame) best = keyframe
              else break
            }
            if (best === null) best = keyframes[0]
            snappedFrame = best
            targetMs = rate.timeAtFrame(best, 'exact')
          }
        }
        const duration = deps.getVideoDurationMs()
        if (duration > 0) targetMs = Math.max(0, Math.min(duration, targetMs))
        deps.setVideoTime(targetMs)
        if (params.wait) {
          const deadline = Date.now() + 1500
          while (Date.now() < deadline) {
            // oxlint-disable-next-line no-await-in-loop
            await sleep(50)
            if (Math.abs(deps.getVideoTimeMs() - targetMs) < 50) break
          }
        }
        return {
          ok: true,
          requestedMs: targetMs,
          previousMs: currentMs,
          actualMs: deps.getVideoTimeMs(),
          snappedFrame,
          frame: rate.isLoaded() ? rate.frameAtTime(deps.getVideoTimeMs(), 'exact') : null,
        }
      },
      async seekAudio(params: { timeMs: number }) {
        const duration = deps.getAudioDurationMs()
        const target =
          duration > 0 ? Math.max(0, Math.min(duration, params.timeMs)) : Math.max(0, params.timeMs)
        deps.setAudioTime(target)
        return { ok: true, requestedMs: target, actualMs: deps.getAudioTimeMs() }
      },
      async seekToCue(params: MediaSeekToCueParams) {
        const core = requireCore()
        const doc = core.document
        let cue: SubtitleCue | undefined
        if (params.id) cue = doc.cues.find((item) => item.id === params.id)
        else if (params.index !== undefined) cue = doc.cues[params.index]
        if (!cue) throw new Error('找不到指定字幕行')
        const rate = deps.getFrameRate()
        const edge = params.edge ?? 'start'
        let targetMs: number
        if (edge === 'end') {
          targetMs = cue.endMs
        } else if (rate.isLoaded() && deps.getVideoMedia()) {
          targetMs = rate.timeAtFrame(rate.frameAtTime(cue.startMs, 'start'), 'exact')
        } else {
          targetMs = cue.startMs
        }
        deps.setVideoTime(targetMs)
        return {
          ok: true,
          cueId: cue.id,
          edge,
          timeMs: targetMs,
          frame: rate.isLoaded() ? rate.frameAtTime(targetMs, 'exact') : null,
        }
      },
      async play() {
        deps.sendVideoAction('play')
        const audio = deps.getAudioMedia()
        if (audio) {
          deps.sendAudioAction('play-range', {
            startMs: deps.getAudioTimeMs(),
            endMs: deps.getAudioDurationMs(),
          })
        }
        return { ok: true, playing: true }
      },
      async pause() {
        deps.sendVideoAction('stop')
        deps.sendAudioAction('stop')
        return { ok: true, playing: false }
      },
      async togglePlayback() {
        deps.sendVideoAction('toggle')
        deps.sendAudioAction('toggle')
        return { ok: true }
      },
      async getTimecodes(params: MediaTimecodesParams = {}) {
        const rate = deps.getFrameRate()
        const loaded = rate.isLoaded()
        const frameCount = Math.max(0, deps.getFrameCount())
        const fps = loaded ? rate.fps() : null
        const cfr = loaded ? rate.timecodes.length <= 1 : true
        const source = deps.getTimecodesFromFile()
          ? 'timecodes-file'
          : deps.getVideoMedia()
            ? 'video'
            : 'none'
        if (!loaded || frameCount === 0) {
          return {
            loaded,
            fps,
            cfr,
            frameCount,
            source,
            currentTimeMs: deps.getVideoTimeMs(),
            currentFrame: null,
            frames: [],
            truncated: false,
            nextCursor: null,
          }
        }
        const range = computeTimecodeRange(params, frameCount)
        const limit = Math.max(1, Math.min(10000, params.limit ?? 2000))
        const currentFrame = rate.frameAtTime(deps.getVideoTimeMs(), 'exact')
        const base = {
          loaded: true,
          fps,
          cfr,
          frameCount,
          source,
          currentTimeMs: deps.getVideoTimeMs(),
          currentFrame,
          frameRange: [range.startFrame, range.endFrame] as [number, number],
        }
        if (cfr && params.enumerate !== true) {
          return {
            ...base,
            frames: [],
            note: 'CFR 恒定帧率：未展开逐帧时间码，可用 timeAtFrame 公式或传 enumerate:true',
            truncated: false,
            nextCursor: null,
          }
        }
        const endExclusive = Math.min(range.endFrame, range.startFrame + limit - 1)
        const frames: Array<{ frame: number; timeMs: number }> = []
        for (let frame = range.startFrame; frame <= endExclusive; frame += 1) {
          frames.push({ frame, timeMs: rate.timeAtFrame(frame, 'exact') })
        }
        const truncated = endExclusive < range.endFrame
        return {
          ...base,
          frames,
          truncated,
          nextCursor: truncated ? endExclusive + 1 : null,
        }
      },
      async getKeyframes(params: MediaKeyframesParams = {}) {
        const rate = deps.getFrameRate()
        const keyframes = deps.getKeyframes()
        const source = deps.getKeyframesFromFile()
          ? 'keyframes-file'
          : deps.getVideoMedia()
            ? 'video'
            : 'none'
        const currentFrame =
          rate.isLoaded() && deps.getVideoMedia()
            ? rate.frameAtTime(deps.getVideoTimeMs(), 'exact')
            : null
        const summary = {
          source,
          count: keyframes.length,
          first: keyframes[0] ?? null,
          last: keyframes[keyframes.length - 1] ?? null,
          currentFrame,
        }
        const hasRange =
          params.startMs !== undefined ||
          params.endMs !== undefined ||
          params.startFrame !== undefined ||
          params.endFrame !== undefined
        if (!hasRange) {
          return {
            ...summary,
            keyframes: [],
            note: '未给范围：仅返回摘要（总数/首尾）；传 startMs/endMs 或 startFrame/endFrame 查询区间',
            truncated: false,
            nextCursor: null,
          }
        }
        let startFrame = params.startFrame
        let endFrame = params.endFrame
        if (startFrame === undefined) {
          startFrame =
            params.startMs !== undefined && rate.isLoaded()
              ? rate.frameAtTime(params.startMs, 'start')
              : (params.startMs ?? 0)
        }
        if (endFrame === undefined) {
          endFrame =
            params.endMs !== undefined && rate.isLoaded()
              ? rate.frameAtTime(params.endMs, 'end')
              : Number.POSITIVE_INFINITY
        }
        const lower = startFrame ?? 0
        const upper = endFrame ?? Number.POSITIVE_INFINITY
        const limit = Math.max(1, Math.min(10000, params.limit ?? 2000))
        const filtered = keyframes.filter((frame) => frame >= lower && frame <= upper)
        const page = filtered.slice(0, limit)
        const truncated = filtered.length > page.length
        return {
          ...summary,
          range: [
            Number.isFinite(startFrame) ? startFrame : null,
            Number.isFinite(endFrame) ? endFrame : null,
          ],
          keyframes: params.includeTimes
            ? page.map((frame) => ({
                frame,
                timeMs: rate.isLoaded() ? rate.timeAtFrame(frame, 'exact') : frame * 1000,
              }))
            : page,
          totalInRange: filtered.length,
          truncated,
          nextCursor: truncated ? (page[page.length - 1] ?? 0) + 1 : null,
        }
      },
      async readAudio(params: MediaReadAudioParams = {}) {
        const audioMedia = deps.getAudioMedia()
        const videoMedia = deps.getVideoMedia()
        const sourcePref = params.source ?? 'auto'
        let media: MediaSource | null = null
        let source: 'audio' | 'video' | 'synthetic' = 'audio'
        if (sourcePref === 'video') {
          if (!videoMedia || videoMedia.dummy) throw new Error('当前没有可读取音轨的视频')
          media = videoMedia
          source = 'video'
        } else if (sourcePref === 'audio') {
          if (!audioMedia) throw new Error('当前没有载入音频')
          media = audioMedia
        } else if (audioMedia) {
          media = audioMedia
        } else if (videoMedia && !videoMedia.dummy) {
          media = videoMedia
          source = 'video'
        }
        if (!media) throw new Error('当前没有载入音频或带音轨的视频')
        if (media.syntheticAudio) source = 'synthetic'
        const durationMs =
          source === 'video' ? deps.getVideoDurationMs() : deps.getAudioDurationMs()
        const currentMs = source === 'video' ? deps.getVideoTimeMs() : deps.getAudioTimeMs()
        const range = resolveMediaRange(params, {
          currentMs,
          durationMs,
          defaultDurationMs: 5000,
        })
        const clip = await extractAudioClip(media, {
          startMs: range.startMs,
          endMs: range.endMs,
          mediaDurationMs: durationMs > 0 ? durationMs : undefined,
          sampleRate: params.sampleRate,
          channels: params.channels,
          maxDurationMs: params.maxDurationMs,
        })
        let savedPath: string | undefined
        if (params.savePath) {
          await deps.beforeAgentMutation()
          await writeFile(params.savePath, clip.bytes)
          savedPath = params.savePath
        }
        const inline = params.inline !== false
        const audio: AudioPart | undefined = inline
          ? {
              mimeType: 'audio/wav',
              data: bytesToBase64(clip.bytes),
              format: 'wav',
              durationMs: clip.durationMs,
              sampleRate: clip.sampleRate,
              channels: clip.channels,
            }
          : undefined
        const truncated = range.truncated || clip.truncated
        const truncatedReason =
          [range.reason, clip.truncatedReason].filter(Boolean).join('；') || undefined
        const summary = `音频片段（${media.name}，来源 ${source}）：${Math.round(clip.startMs)}–${Math.round(clip.endMs)}ms（${Math.round(clip.durationMs)}ms），WAV ${clip.sampleRate}Hz ${clip.channels}ch，${Math.max(1, Math.round(clip.bytes.byteLength / 1024))}KB，峰值 ${clip.stats.peak.toFixed(2)}，RMS ${clip.stats.rmsDb.toFixed(1)}dB，静音占比 ${Math.round(clip.stats.silenceRatio * 100)}%${truncated ? '，已截断' : ''}${savedPath ? `，已保存到 ${savedPath}` : inline ? '，随结果直传模型' : ''}`
        return {
          ok: true as const,
          summary,
          source,
          name: media.name,
          startMs: clip.startMs,
          endMs: clip.endMs,
          durationMs: clip.durationMs,
          truncated,
          ...(truncatedReason ? { truncatedReason } : {}),
          mimeType: 'audio/wav' as const,
          format: 'wav' as const,
          sampleRate: clip.sampleRate,
          channels: clip.channels,
          byteLength: clip.bytes.byteLength,
          stats: clip.stats,
          ...(audio ? { audio } : {}),
          ...(savedPath ? { savedPath } : {}),
        }
      },
      async readVideo(params: MediaReadVideoParams = {}) {
        const media = deps.getVideoMedia()
        if (!media) throw new Error('当前没有载入视频')
        const durationMs = deps.getVideoDurationMs()
        const range = resolveMediaRange(params, {
          currentMs: deps.getVideoTimeMs(),
          durationMs,
          defaultDurationMs: 5000,
        })
        const maxDurationMs = Math.max(200, Math.min(60_000, params.maxDurationMs ?? 15_000))
        let startMs = range.startMs
        let endMs = range.endMs
        const truncatedReasons: string[] = range.reason ? [range.reason] : []
        if (endMs - startMs > maxDurationMs) {
          endMs = startMs + maxDurationMs
          truncatedReasons.push(`超过单次视频时长上限 ${Math.round(maxDurationMs / 1000)}s，已截断`)
        }
        const truncated = range.truncated || endMs < range.endMs
        const includeVideo = params.includeVideo !== false && !media.dummy
        const requestedFrames = params.frames === undefined ? 4 : Math.round(params.frames)
        let mode: 'video' | 'frames' = 'frames'
        let clip: VideoClipResult | null = null
        const notes: string[] = []
        if (includeVideo) {
          try {
            clip = await recordVideoClip(media, {
              startMs,
              endMs,
              width: params.width,
              height: params.height,
              fps: params.fps,
              format: params.format,
            })
            mode = 'video'
          } catch (error) {
            notes.push(
              `视频录制不可用，已降级为采样帧：${error instanceof Error ? error.message : String(error)}`,
            )
          }
        } else if (media.dummy) {
          notes.push('Dummy 视频没有真实编码数据，已改为采样帧')
        }
        let frames: ImagePart[] | undefined
        let frameTimesMs: number[] | undefined
        let frameWidth: number | undefined
        let frameHeight: number | undefined
        if (mode === 'frames') {
          const core = requireCore()
          const frameCount = Math.max(1, Math.min(8, requestedFrames > 0 ? requestedFrames : 4))
          const sampled = await sampleVideoFrames({
            media,
            document: core.document,
            startMs,
            endMs,
            count: frameCount,
            width: params.width,
            height: params.height,
            maxEdge: 480,
            colorspace: deps.getVideoColorspace(),
            videoSize: deps.getVideoIntrinsicSize(),
          })
          if (sampled.frames.length) {
            frames = sampled.frames.map((frame) => frame.image)
            frameTimesMs = sampled.frames.map((frame) => Math.round(frame.timeMs))
            frameWidth = sampled.frames[0].width
            frameHeight = sampled.frames[0].height
          }
          if (sampled.errors.length) notes.push(`部分帧渲染失败：${sampled.errors.join('; ')}`)
          if (!frames?.length) throw new Error(notes.join('；') || '视频帧采样失败')
        }
        let savedPath: string | undefined
        if (params.savePath) {
          await deps.beforeAgentMutation()
          if (mode === 'video' && clip) {
            await writeFile(params.savePath, clip.bytes)
            savedPath = params.savePath
          } else if (frames?.length) {
            await writeFile(params.savePath, base64ToBytes(frames[0].data))
            savedPath = params.savePath
            notes.push('帧降级模式下 savePath 保存的是首帧图片')
          }
        }
        const inline = params.inline !== false
        const video: VideoPart | undefined =
          mode === 'video' && clip && inline
            ? {
                mimeType: clip.mimeType,
                data: bytesToBase64(clip.bytes),
                format: clip.format,
                durationMs: clip.durationMs,
                width: clip.width,
                height: clip.height,
                fps: clip.fps,
              }
            : undefined
        const width = clip?.width ?? frameWidth ?? deps.getVideoIntrinsicSize().width
        const height = clip?.height ?? frameHeight ?? deps.getVideoIntrinsicSize().height
        const baseSummary =
          mode === 'video' && clip
            ? `视频片段（${media.name}）：${Math.round(startMs)}–${Math.round(endMs)}ms（${Math.round(clip.durationMs)}ms），${clip.width}×${clip.height} @${clip.fps}fps，${clip.format.toUpperCase()}，${Math.max(1, Math.round(clip.bytes.byteLength / 1024))}KB（无音轨；音轨请用 read_media kind:"both" 或 media.readAudio）`
            : `视频采样帧（${media.name}）：${Math.round(startMs)}–${Math.round(endMs)}ms，${frames?.length ?? 0} 帧，${width}×${height}`
        const summary = `${baseSummary}${truncated ? '，已截断' : ''}${savedPath ? `，已保存到 ${savedPath}` : ''}`
        return {
          ok: true as const,
          summary,
          name: media.name,
          startMs,
          endMs,
          durationMs: endMs - startMs,
          truncated,
          ...(truncatedReasons.length ? { truncatedReason: truncatedReasons.join('；') } : {}),
          mode,
          width,
          height,
          ...(clip
            ? {
                mimeType: clip.mimeType,
                format: clip.format,
                fps: clip.fps,
                byteLength: clip.bytes.byteLength,
              }
            : {}),
          ...(video ? { video } : {}),
          ...(frames?.length ? { frames } : {}),
          ...(frameTimesMs?.length ? { frameTimesMs } : {}),
          ...(savedPath ? { savedPath } : {}),
          ...(notes.length ? { note: notes.join('；') } : {}),
        }
      },
    },

    capture: {
      video: captureVideo,
      ui: captureUiResult,
    },

    help: {
      get(query) {
        const result = helpGet(query)
        const topic = typeof query === 'string' ? query : query?.topic
        if (topic && result && typeof result === 'object' && 'error' in result) {
          return getCommandHelp(deps, topic) ?? result
        }
        return result
      },
    },

    source: {
      async list(params) {
        return listSource(params)
      },
      async search(params) {
        return await searchSource(params)
      },
      async read(params) {
        return await readSource(params)
      },
    },

    options: {
      async get(params: { key: string }) {
        const value = getOption(params.key)
        return { key: params.key, value, type: getOptionType(params.key) }
      },
      async set(params: { key: string; value: unknown }) {
        setOption(params.key, params.value)
        return {
          ok: true,
          key: params.key,
          value: getOption(params.key),
          type: getOptionType(params.key),
        }
      },
    },

    ui: {
      async snapshot(params) {
        return uiSnapshot(params)
      },
      async query(params) {
        return uiQuery(params)
      },
      async act(params) {
        const action = typeof params.action === 'string' ? params.action : ''
        if (
          action === 'click' ||
          action === 'dblclick' ||
          action === 'rightclick' ||
          action === 'type' ||
          action === 'press' ||
          action === 'drag' ||
          action === 'select' ||
          action === 'setValue'
        ) {
          await deps.beforeAgentMutation()
        }
        return await uiAct(params)
      },
      async waitFor(params) {
        return await uiWaitFor(params)
      },
    },

    todo: {
      async write(params) {
        if (todoHandler) return await todoHandler(params)
        return { ok: true, items: params.items ?? [] }
      },
    },

    user: {
      async ask(params) {
        if (!userAskHandler)
          throw new Error('当前没有可用的用户提问界面（请通过侧栏 ask_user 工具提问）')
        return await userAskHandler(params)
      },
    },

    log: {
      async info(params) {
        logInfo('agent', `[${params.tag ?? 'agent'}] ${params.message}`)
        return { ok: true }
      },
      async warning(params) {
        logWarning('agent', `[${params.tag ?? 'agent'}] ${params.message}`)
        return { ok: true }
      },
      async error(params) {
        logError('agent', `[${params.tag ?? 'agent'}] ${params.message}`)
        return { ok: true }
      },
    },
  }
}

/**
 * AgentBridge：主线程能力服务的协议无关接口。
 * 由 App.tsx 用最新闭包构造实现；工具执行器与页面内 JS 脚本共用同一实例。
 */
import type { CoreCommand, SubtitleDocument, SubtitleFormat, SubtitleStyle } from '../core/types'
import type { HelpQuery } from './helpDocs'
import type { SourceListParams, SourceReadParams, SourceSearchParams } from './sourceAccess'
import type { AudioPart, ImagePart, TodoItem, VideoPart } from './types'

export interface SubtitleReadParams {
  range?: { from?: number; to?: number }
  filter?: { style?: string; actor?: string; textContains?: string; comment?: boolean }
  fields?: string[]
  limit?: number
  offset?: number
  format?: 'json' | 'ass'
}

export interface SubtitleSelectionParams {
  fields?: string[]
  limit?: number
  offset?: number
}

export interface CommandListParams {
  query?: string
  offset?: number
  limit?: number
}

export interface SubtitleSearchParams {
  find: string
  replaceWith?: string
  field?: 'text' | 'style' | 'actor' | 'effect'
  matchCase?: boolean
  useRegex?: boolean
  ignoreComments?: boolean
  skipTags?: boolean
  limitTo?: 'all' | 'selected'
}

export interface ShiftTimesParams {
  amountMs?: number
  frames?: number
  /** start / end / both 或源码枚举 1 / 2 / 0 */
  type?: 'start' | 'end' | 'both' | 0 | 1 | 2
  /** all / selected 或源码模式枚举 0 / 1 / 2 */
  mode?: 'all' | 'selected' | number
  backward?: boolean
}

export interface MediaSeekVideoParams {
  timeMs?: number
  frame?: number
  kind?: 'exact' | 'start' | 'end'
  snapKeyframe?: boolean
  wait?: boolean
}

export interface MediaSeekToCueParams {
  id?: string
  index?: number
  edge?: 'start' | 'end'
}

export interface MediaTimecodesParams {
  startMs?: number
  endMs?: number
  startFrame?: number
  endFrame?: number
  limit?: number
  enumerate?: boolean
}

export interface MediaKeyframesParams {
  startMs?: number
  endMs?: number
  startFrame?: number
  endFrame?: number
  limit?: number
  includeTimes?: boolean
}

export interface MediaReadRangeParams {
  startMs?: number
  endMs?: number
  startFrame?: number
  endFrame?: number
  cueId?: string
  cueIndex?: number
}

export interface MediaReadAudioParams extends MediaReadRangeParams {
  /** auto：优先已载入音频，没有时回退视频文件的音轨；audio/video 强制指定来源 */
  source?: 'auto' | 'audio' | 'video'
  /** 输出采样率（默认 16000，范围 8000..48000） */
  sampleRate?: number
  /** 输出声道数（默认 1；2 为立体声） */
  channels?: 1 | 2
  /** 单次最大时长（默认 30000ms，硬上限 120000ms） */
  maxDurationMs?: number
  /** 是否返回 base64 AudioPart（默认 true） */
  inline?: boolean
  /** 同时保存 WAV 到 VFS 的路径（可选） */
  savePath?: string
}

export interface MediaReadVideoParams extends MediaReadRangeParams {
  /** 单次最大时长（默认 15000ms，硬上限 60000ms） */
  maxDurationMs?: number
  width?: number
  height?: number
  fps?: number
  format?: 'auto' | 'mp4' | 'webm'
  /** 降级为采样帧时的帧数（默认 4，最大 8） */
  frames?: number
  /** 是否录制真实视频片段（默认 true；false 时只采样帧） */
  includeVideo?: boolean
  /** 是否返回 base64 VideoPart（默认 true） */
  inline?: boolean
  /** 视频模式保存视频文件 / 帧模式保存首帧图片到 VFS（可选） */
  savePath?: string
}

export interface MediaAudioStats {
  peak: number
  rmsDb: number
  silenceRatio: number
}

export interface MediaReadAudioResult {
  ok: true
  summary: string
  source: 'audio' | 'video' | 'synthetic'
  name: string
  startMs: number
  endMs: number
  durationMs: number
  truncated: boolean
  truncatedReason?: string
  mimeType: 'audio/wav'
  format: 'wav'
  sampleRate: number
  channels: number
  byteLength: number
  stats: MediaAudioStats
  audio?: AudioPart
  savedPath?: string
}

export interface MediaReadVideoResult {
  ok: true
  summary: string
  name: string
  startMs: number
  endMs: number
  durationMs: number
  truncated: boolean
  truncatedReason?: string
  mode: 'video' | 'frames'
  mimeType?: string
  format?: string
  width: number
  height: number
  fps?: number
  byteLength?: number
  video?: VideoPart
  frames?: ImagePart[]
  frameTimesMs?: number[]
  savedPath?: string
  note?: string
}

export interface CaptureVideoParams {
  kind?: 'full' | 'raw' | 'subs'
  timeMs?: number
  frame?: number
  width?: number
  height?: number
  format?: 'png' | 'jpeg' | 'webp'
  quality?: number
  fit?: 'contain' | 'stretch'
  background?: string
  inline?: boolean
  savePath?: string
}

export interface CaptureUiParams {
  scope?: 'window' | 'workspace' | 'element' | 'viewport'
  ref?: string
  selector?: string
  maxWidth?: number
  inline?: boolean
}

export interface CaptureResult {
  summary: string
  image?: ImagePart
  width?: number
  height?: number
  mimeType?: string
  savedPath?: string
}

export interface VfsListParams {
  path?: string
}
export interface VfsPathParams {
  path: string
}
export interface VfsWriteTextParams {
  path: string
  content: string
}
export interface VfsWriteParams {
  path: string
  base64: string
}
export interface VfsTransferParams {
  from: string
  to: string
}

export interface LuaRunMacroParams {
  script: string
  macro: string
  selection?: string[]
}
export interface LuaRunScriptParams {
  code: string
  filename?: string
  macro?: string
  keep?: boolean
  selection?: string[]
}
export interface LuaRunFilterParams {
  script: string
  filter: string
  config?: Record<string, unknown>
  apply?: boolean
}

export interface AgentBridge {
  state: {
    getState(): Promise<Record<string, unknown>>
  }
  subtitles: {
    getDocument(): Promise<SubtitleDocument>
    read(params?: SubtitleReadParams): Promise<Record<string, unknown>>
    getSelection(params?: SubtitleSelectionParams): Promise<Record<string, unknown>>
    getStyles(): Promise<SubtitleStyle[]>
    getScriptInfo(): Promise<Record<string, string>>
    apply(commands: CoreCommand[], label?: string): Promise<Record<string, unknown>>
    select(params: { ids: string[] }): Promise<Record<string, unknown>>
    selectRange(params: { from: number; to: number }): Promise<Record<string, unknown>>
    selectAll(): Promise<Record<string, unknown>>
    setActive(params: { id: string | null }): Promise<Record<string, unknown>>
    undo(): Promise<Record<string, unknown>>
    redo(): Promise<Record<string, unknown>>
    search(params: SubtitleSearchParams): Promise<Record<string, unknown>>
    replaceAll(params: SubtitleSearchParams): Promise<Record<string, unknown>>
    shiftTimes(params: ShiftTimesParams): Promise<Record<string, unknown>>
    exportText(params?: { format?: SubtitleFormat }): Promise<string>
    openFromVfs(params: { path: string; format?: SubtitleFormat }): Promise<Record<string, unknown>>
    saveToVfs(params: { path: string; format?: SubtitleFormat }): Promise<Record<string, unknown>>
  }
  commands: {
    list(params?: CommandListParams): Promise<Record<string, unknown>>
    run(params: { id: string }): Promise<Record<string, unknown>>
  }
  vfs: {
    list(params?: VfsListParams): Promise<unknown>
    readText(params: VfsPathParams): Promise<Record<string, unknown>>
    readBytes(params: VfsPathParams): Promise<Record<string, unknown>>
    writeText(params: VfsWriteTextParams): Promise<Record<string, unknown>>
    write(params: VfsWriteParams): Promise<Record<string, unknown>>
    delete(params: VfsPathParams): Promise<Record<string, unknown>>
    mkdir(params: VfsPathParams): Promise<Record<string, unknown>>
    rename(params: VfsTransferParams): Promise<Record<string, unknown>>
    copy(params: VfsTransferParams): Promise<Record<string, unknown>>
    stat(params: VfsPathParams): Promise<Record<string, unknown>>
    exists(params: VfsPathParams): Promise<Record<string, unknown>>
  }
  fonts: {
    import(
      params: VfsPathParams,
    ): Promise<{ ok: true; path: string; added: number; families: string[] }>
  }
  automation: {
    listScripts(): Promise<Record<string, unknown>[]>
    load(params: { path: string }): Promise<Record<string, unknown>>
    reload(params: { path: string }): Promise<Record<string, unknown>>
    unload(params: { path: string }): Promise<Record<string, unknown>>
    runMacro(params: LuaRunMacroParams): Promise<Record<string, unknown>>
    runScript(params: LuaRunScriptParams): Promise<Record<string, unknown>>
    runFilter(params: LuaRunFilterParams): Promise<Record<string, unknown>>
  }
  media: {
    getState(): Promise<Record<string, unknown>>
    seekVideo(params: MediaSeekVideoParams): Promise<Record<string, unknown>>
    seekAudio(params: { timeMs: number }): Promise<Record<string, unknown>>
    seekToCue(params: MediaSeekToCueParams): Promise<Record<string, unknown>>
    play(): Promise<Record<string, unknown>>
    pause(): Promise<Record<string, unknown>>
    togglePlayback(): Promise<Record<string, unknown>>
    getTimecodes(params?: MediaTimecodesParams): Promise<Record<string, unknown>>
    getKeyframes(params?: MediaKeyframesParams): Promise<Record<string, unknown>>
    readAudio(params?: MediaReadAudioParams): Promise<MediaReadAudioResult>
    readVideo(params?: MediaReadVideoParams): Promise<MediaReadVideoResult>
  }
  capture: {
    video(params: CaptureVideoParams): Promise<CaptureResult>
    ui(params: CaptureUiParams): Promise<CaptureResult>
  }
  help: {
    get(query?: HelpQuery | string): unknown
  }
  source: {
    list(params?: SourceListParams): Promise<Record<string, unknown>>
    search(params: SourceSearchParams): Promise<Record<string, unknown>>
    read(params: SourceReadParams): Promise<Record<string, unknown>>
  }
  options: {
    get(params: { key: string }): Promise<Record<string, unknown>>
    set(params: { key: string; value: unknown }): Promise<Record<string, unknown>>
  }
  ui: {
    snapshot(params?: Record<string, unknown>): Promise<Record<string, unknown>>
    query(params?: Record<string, unknown>): Promise<Record<string, unknown>>
    act(params: Record<string, unknown>): Promise<Record<string, unknown>>
    waitFor(params?: Record<string, unknown>): Promise<Record<string, unknown>>
  }
  todo: {
    write(params: { items: TodoItem[] }): Promise<Record<string, unknown>>
  }
  user: {
    ask(params: { question: string; options?: string[] }): Promise<Record<string, unknown>>
  }
  log: {
    info(params: { tag?: string; message: string }): Promise<Record<string, unknown>>
    warning(params: { tag?: string; message: string }): Promise<Record<string, unknown>>
    error(params: { tag?: string; message: string }): Promise<Record<string, unknown>>
  }
}

/** 按命名空间/方法名调用 bridge（JS 脚本 api.* 代理与通用调试入口） */
export async function callBridgeMethod(
  bridge: AgentBridge,
  namespace: string,
  method: string,
  args: unknown[],
): Promise<unknown> {
  const target = (bridge as unknown as Record<string, unknown>)[namespace]
  if (!target || typeof target !== 'object') {
    throw new Error(`Unknown bridge namespace: ${namespace}`)
  }
  const fn = (target as Record<string, unknown>)[method]
  if (typeof fn !== 'function') {
    throw new Error(`Unknown bridge method: ${namespace}.${method}`)
  }
  return await (fn as (...callArgs: unknown[]) => unknown).apply(target, args)
}

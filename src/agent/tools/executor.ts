/** 工具执行器：把模型工具调用映射到 AgentBridge 能力，并统一裁剪/附带图片 */
import type { AgentBridge } from '../bridge'
import { sanitizeMediaRange } from '../mediaRange'
import type { SubagentRequest, SubagentRunResult } from '../subagent'
import type { AudioPart, ChatMessage, ImagePart, JsRunResult, TodoItem, VideoPart } from '../types'
import { executeWebRequest } from './requestTool'

export interface ToolExecutionResult {
  text: string
  images?: ImagePart[]
  audios?: AudioPart[]
  videos?: VideoPart[]
  isError?: boolean
  /** 子代理内部完整消息记录（仅 UI 展示，不发送给主模型） */
  subagentMessages?: ChatMessage[]
  /** 子代理等嵌套调用产生的 token 用量，由主循环累加 */
  usage?: { inputTokens: number; outputTokens: number }
}

export interface ToolExecutionContext {
  bridge: AgentBridge
  signal?: AbortSignal
  runJs?: (
    code: string,
    timeoutMs: number | undefined,
    signal?: AbortSignal,
  ) => Promise<JsRunResult>
  runSubagent?: (
    request: SubagentRequest,
    onProgress?: (messages: ChatMessage[]) => void,
  ) => Promise<SubagentRunResult>
  /** 子代理执行过程中的消息进度回调（由主循环注入，用于实时展示） */
  onSubagentProgress?: (messages: ChatMessage[]) => void
  todoWrite?: (items: TodoItem[]) => Promise<unknown>
  askUser?: (question: string, options?: string[]) => Promise<string>
  supportsVision?: boolean
  /** 有效音频输入能力（模型配置 && 协议支持） */
  supportsAudio?: boolean
  /** 有效视频输入能力（模型配置 && 协议支持） */
  supportsVideo?: boolean
  /** 视频直传方式：direct=video_url 内容块；frames=采样帧图等价传递 */
  videoTransport?: 'direct' | 'frames'
  maxResultChars?: number
}

const DEFAULT_MAX_RESULT_CHARS = 20000

function stringifyResult(value: unknown): string {
  if (typeof value === 'string') return value
  const seen = new WeakSet<object>()
  try {
    return JSON.stringify(
      value,
      (key, item) => {
        if (key === 'data' && typeof item === 'string' && item.length > 512) {
          return `[base64 ${item.length} chars omitted]`
        }
        if (typeof item === 'object' && item !== null) {
          if (seen.has(item)) return '[circular]'
          seen.add(item)
        }
        return item
      },
      0,
    )
  } catch {
    return String(value)
  }
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n...[truncated, ${text.length - maxChars} more chars]`
}

function asRecord(args: unknown): Record<string, unknown> {
  return args && typeof args === 'object' && !Array.isArray(args)
    ? (args as Record<string, unknown>)
    : {}
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function asStringArray(value: unknown): string[] | undefined {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : undefined
}

async function executeVfs(bridge: AgentBridge, args: Record<string, unknown>): Promise<unknown> {
  const action = String(args.action ?? '')
  const path = asString(args.path) ?? '/'
  switch (action) {
    case 'list':
      return await bridge.vfs.list({ path })
    case 'read':
    case 'readText':
      return await bridge.vfs.readText({ path })
    case 'write':
      return await bridge.vfs.write({ path, base64: asString(args.base64) ?? '' })
    case 'writeText':
      return await bridge.vfs.writeText({ path, content: asString(args.content) ?? '' })
    case 'delete':
      return await bridge.vfs.delete({ path })
    case 'mkdir':
      return await bridge.vfs.mkdir({ path })
    case 'rename':
      return await bridge.vfs.rename({ from: path, to: asString(args.to) ?? '' })
    case 'copy':
      return await bridge.vfs.copy({ from: path, to: asString(args.to) ?? '' })
    case 'stat':
      return await bridge.vfs.stat({ path })
    case 'exists':
      return await bridge.vfs.exists({ path })
    default:
      throw new Error(`Unknown vfs action: ${action}`)
  }
}

async function executeLua(bridge: AgentBridge, args: Record<string, unknown>): Promise<unknown> {
  const action = String(args.action ?? '')
  const path = asString(args.path) ?? asString(args.script) ?? ''
  const script = asString(args.script) ?? path
  switch (action) {
    case 'list_scripts':
      return await bridge.automation.listScripts()
    case 'load':
      return await bridge.automation.load({ path })
    case 'unload':
      return await bridge.automation.unload({ path })
    case 'reload':
      return await bridge.automation.reload({ path })
    case 'run_macro':
      return await bridge.automation.runMacro({
        script,
        macro: asString(args.macro) ?? '',
        selection: asStringArray(args.selection),
      })
    case 'run_script':
      return await bridge.automation.runScript({
        code: asString(args.code) ?? '',
        filename: asString(args.filename),
        macro: asString(args.macro),
        keep: asBoolean(args.keep),
        selection: asStringArray(args.selection),
      })
    case 'run_filter':
      return await bridge.automation.runFilter({
        script,
        filter: asString(args.filter) ?? '',
        config: asRecord(args.config),
        apply: asBoolean(args.apply),
      })
    default:
      throw new Error(`Unknown lua action: ${action}`)
  }
}

async function executeMedia(bridge: AgentBridge, args: Record<string, unknown>): Promise<unknown> {
  const action = String(args.action ?? '')
  switch (action) {
    case 'state':
      return await bridge.media.getState()
    case 'seek_video':
      return await bridge.media.seekVideo({
        timeMs: asNumber(args.timeMs),
        frame: asNumber(args.frame),
        kind: asString(args.kind) as 'exact' | 'start' | 'end' | undefined,
        snapKeyframe: asBoolean(args.snapKeyframe),
        wait: asBoolean(args.wait),
      })
    case 'seek_audio':
      return await bridge.media.seekAudio({ timeMs: asNumber(args.timeMs) ?? 0 })
    case 'seek_to_cue':
      return await bridge.media.seekToCue({
        id: asString(args.id),
        index: asNumber(args.index),
        edge: asString(args.edge) as 'start' | 'end' | undefined,
      })
    case 'play':
      return await bridge.media.play()
    case 'pause':
      return await bridge.media.pause()
    case 'toggle_playback':
      return await bridge.media.togglePlayback()
    case 'timecodes':
      return await bridge.media.getTimecodes({
        startMs: asNumber(args.startMs),
        endMs: asNumber(args.endMs),
        startFrame: asNumber(args.startFrame),
        endFrame: asNumber(args.endFrame),
        limit: asNumber(args.limit),
        enumerate: asBoolean(args.enumerate),
      })
    case 'keyframes':
      return await bridge.media.getKeyframes({
        startMs: asNumber(args.startMs),
        endMs: asNumber(args.endMs),
        startFrame: asNumber(args.startFrame),
        endFrame: asNumber(args.endFrame),
        limit: asNumber(args.limit),
        includeTimes: asBoolean(args.includeTimes),
      })
    default:
      throw new Error(`Unknown media action: ${action}`)
  }
}

async function executeReadMedia(
  bridge: AgentBridge,
  args: Record<string, unknown>,
  context: ToolExecutionContext,
): Promise<ToolExecutionResult> {
  const kind = asString(args.kind) ?? 'audio'
  if (kind !== 'audio' && kind !== 'video' && kind !== 'both') {
    throw new Error('kind 必须是 audio / video / both')
  }
  const range = sanitizeMediaRange({
    startMs: asNumber(args.startMs),
    endMs: asNumber(args.endMs),
    startFrame: asNumber(args.startFrame),
    endFrame: asNumber(args.endFrame),
    cueId: asString(args.cueId),
    cueIndex: asNumber(args.cueIndex),
  })
  const maxDurationMs = asNumber(args.maxDurationMs)
  const supportsAudio = context.supportsAudio === true
  const supportsVideo = context.supportsVideo === true
  const supportsVision = context.supportsVision !== false
  const videoTransport = context.videoTransport ?? 'direct'
  const inline = asBoolean(args.inline)
  const images: ImagePart[] = []
  const audios: AudioPart[] = []
  const videos: VideoPart[] = []
  const notes: string[] = []
  const summary: Record<string, unknown> = {
    kind,
    requestedRange: range,
    modelCapabilities: {
      vision: supportsVision,
      audio: supportsAudio,
      video: supportsVideo,
      videoTransport,
    },
  }
  let audioAttempted = false
  let videoAttempted = false
  let audioFailed = false
  let videoFailed = false

  if (kind === 'audio' || kind === 'both') {
    audioAttempted = true
    try {
      const result = await bridge.media.readAudio({
        ...range,
        source: asString(args.source) as 'auto' | 'audio' | 'video' | undefined,
        sampleRate: asNumber(args.sampleRate),
        channels: asNumber(args.channels) === 2 ? 2 : asNumber(args.channels) === 1 ? 1 : undefined,
        maxDurationMs,
        inline: supportsAudio && inline !== false,
        savePath: asString(args.saveAudioPath),
      })
      const { audio, summary: _summary, ...meta } = result
      const attached = Boolean(audio && supportsAudio && inline !== false)
      if (audio && attached) {
        audios.push(audio)
        notes.push('音频片段已作为 input_audio 随本次工具结果附带（内存直传，未落盘）。')
      } else if (!supportsAudio) {
        notes.push(
          '当前模型未启用音频输入（supportsAudio=false 或协议不支持）：音频数据未附带，仅返回元数据与音量统计；可改用字幕文本/截图，或在模型设置中开启音频能力。',
        )
      }
      summary.audio = { ...meta, attached }
    } catch (error) {
      audioFailed = true
      const message = error instanceof Error ? error.message : String(error)
      summary.audio = { error: message }
      notes.push(`音频读取失败：${message}`)
    }
  }

  if (kind === 'video' || kind === 'both') {
    videoAttempted = true
    try {
      const width = asNumber(args.width)
      const height = asNumber(args.height)
      const fps = asNumber(args.fps)
      const format = asString(args.format) as 'auto' | 'mp4' | 'webm' | undefined
      const requestedFrames = asNumber(args.frames)
      if (supportsVideo && videoTransport === 'direct') {
        const result = await bridge.media.readVideo({
          ...range,
          width,
          height,
          fps,
          format,
          maxDurationMs,
          includeVideo: true,
          inline: supportsVideo && inline !== false,
          frames: 0,
          savePath: asString(args.saveVideoPath),
        })
        const { video, frames, summary: _summary, ...meta } = result
        if (video && inline !== false) {
          videos.push(video)
          notes.push('视频片段已作为 video_url 随本次工具结果附带（内存直传，未落盘）。')
          summary.video = { ...meta, attached: true }
        } else if (frames?.length) {
          const picked = frames.slice(0, 4)
          if (supportsVision && inline !== false) {
            images.push(...picked)
            notes.push(`视频录制不可用，已降级为 ${picked.length} 张采样帧图片附带。`)
          } else {
            notes.push('视频录制不可用，且当前模型未启用视觉，仅返回元数据。')
          }
          summary.video = {
            ...meta,
            attached: supportsVision && inline !== false && picked.length > 0,
            mode: 'frames',
            framesAttached: supportsVision && inline !== false ? picked.length : 0,
          }
        } else {
          summary.video = { ...meta, attached: false }
        }
      } else if (supportsVideo && videoTransport === 'frames') {
        const frameCount = Math.max(1, Math.min(8, Math.round(requestedFrames ?? 4)))
        const result = await bridge.media.readVideo({
          ...range,
          width,
          height,
          fps,
          format,
          maxDurationMs,
          includeVideo: false,
          frames: frameCount,
          inline: false,
          savePath: asString(args.saveVideoPath),
        })
        const { frames, summary: _summary, ...meta } = result
        const picked = frames?.slice(0, frameCount) ?? []
        if (picked.length && supportsVision && inline !== false) {
          images.push(...picked)
          notes.push(
            `当前协议（OpenAI Responses，如 GPT-6.3 Astra）的视频读取通过 video_read 工具完成；本项目以等价的 ${picked.length} 张采样帧图片${supportsAudio && kind === 'both' ? ' + 音频片段' : ''}传递该时间范围。`,
          )
          summary.video = {
            ...meta,
            attached: true,
            mode: 'frames',
            framesAttached: picked.length,
          }
        } else {
          notes.push(
            picked.length
              ? '当前模型未启用视觉或 inline=false：视频采样帧未附带。'
              : '视频采样帧为空。',
          )
          summary.video = { ...meta, attached: false, mode: 'frames', framesAttached: 0 }
        }
      } else {
        const frameCount =
          supportsVision && inline !== false
            ? Math.max(1, Math.min(8, Math.round(requestedFrames ?? 4)))
            : 0
        const result = await bridge.media.readVideo({
          ...range,
          width,
          height,
          fps,
          format,
          maxDurationMs,
          includeVideo: false,
          frames: frameCount > 0 ? frameCount : 1,
          inline: false,
          savePath: asString(args.saveVideoPath),
        })
        const { frames, summary: _summary, ...meta } = result
        const picked = frameCount > 0 ? (frames?.slice(0, frameCount) ?? []) : []
        if (picked.length) {
          images.push(...picked)
          notes.push(
            `当前模型未启用视频输入（supportsVideo=false 或协议不支持）：视频未直传，已降级为 ${picked.length} 张采样帧图片${supportsAudio && kind === 'both' ? ' + 音频片段' : ''}；如需直接读取视频请在模型设置中开启视频能力。`,
          )
        } else {
          notes.push(
            '当前模型未启用视频/视觉输入：仅返回视频元数据与时间范围，未附带画面；可改用截图或启用模型视觉/视频能力。',
          )
        }
        summary.video = {
          ...meta,
          attached: picked.length > 0,
          mode: 'frames',
          framesAttached: picked.length,
        }
      }
    } catch (error) {
      videoFailed = true
      const message = error instanceof Error ? error.message : String(error)
      summary.video = { error: message }
      notes.push(`视频读取失败：${message}`)
    }
  }

  const failedAll =
    (audioAttempted && audioFailed && !videoAttempted) ||
    (videoAttempted && videoFailed && !audioAttempted) ||
    (audioAttempted && videoAttempted && audioFailed && videoFailed)
  if (notes.length) summary.notes = notes
  return {
    text: truncate(stringifyResult(summary), context.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS),
    ...(failedAll ? { isError: true } : {}),
    ...(images.length ? { images } : {}),
    ...(audios.length ? { audios } : {}),
    ...(videos.length ? { videos } : {}),
  }
}

async function executeSelectLines(
  bridge: AgentBridge,
  args: Record<string, unknown>,
): Promise<unknown> {
  const doc = await bridge.subtitles.getDocument()
  const idsInput = asStringArray(args.ids)
  const indexes = Array.isArray(args.indexes)
    ? args.indexes.filter((value): value is number => typeof value === 'number')
    : undefined
  let ids =
    idsInput ??
    indexes?.map((index) => doc.cues[index]?.id).filter((id): id is string => Boolean(id))
  const mode = asString(args.mode) ?? 'replace'
  if (ids && mode !== 'replace') {
    const state = await bridge.state.getState()
    const current = asStringArray(state.selected) ?? []
    const next = new Set(mode === 'add' ? current : current)
    for (const id of ids) {
      if (mode === 'toggle' && next.has(id)) next.delete(id)
      else next.add(id)
    }
    ids = [...next]
  }
  const result: Record<string, unknown> = {}
  if (ids) result.select = await bridge.subtitles.select({ ids })
  if (args.active !== undefined && args.active !== null) {
    let activeId: string | null = null
    if (typeof args.active === 'number') activeId = doc.cues[args.active]?.id ?? null
    else if (typeof args.active === 'string') activeId = args.active
    result.active = await bridge.subtitles.setActive({ id: activeId })
  }
  if (!ids && args.active === undefined) {
    throw new Error('select_lines requires ids, indexes or active')
  }
  return result
}

export async function executeTool(
  name: string,
  rawArgs: unknown,
  context: ToolExecutionContext,
): Promise<ToolExecutionResult> {
  const { bridge } = context
  const args = asRecord(rawArgs)
  const maxChars = context.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS
  try {
    switch (name) {
      case 'read_app_state':
        return { text: truncate(stringifyResult(await bridge.state.getState()), maxChars) }
      case 'read_subtitles':
        return {
          text: truncate(
            stringifyResult(
              await bridge.subtitles.read({
                range: asRecord(args.range) as { from?: number; to?: number },
                filter: asRecord(args.filter) as {
                  style?: string
                  actor?: string
                  textContains?: string
                  comment?: boolean
                },
                fields: asStringArray(args.fields),
                limit: asNumber(args.limit),
                offset: asNumber(args.offset),
                format: asString(args.format) as 'json' | 'ass' | undefined,
              }),
            ),
            maxChars,
          ),
        }
      case 'read_selection':
        return {
          text: truncate(
            stringifyResult(
              await bridge.subtitles.getSelection({
                fields: asStringArray(args.fields),
                limit: asNumber(args.limit),
                offset: asNumber(args.offset),
              }),
            ),
            maxChars,
          ),
        }
      case 'edit_subtitles': {
        const commands = Array.isArray(args.commands) ? args.commands : []
        return {
          text: truncate(
            stringifyResult(
              await bridge.subtitles.apply(
                commands as Parameters<AgentBridge['subtitles']['apply']>[0],
                asString(args.label),
              ),
            ),
            maxChars,
          ),
        }
      }
      case 'select_lines':
        return { text: truncate(stringifyResult(await executeSelectLines(bridge, args)), maxChars) }
      case 'list_commands':
        return {
          text: truncate(
            stringifyResult(await bridge.commands.list({ query: asString(args.query) })),
            maxChars,
          ),
        }
      case 'run_command':
        return {
          text: truncate(
            stringifyResult(await bridge.commands.run({ id: asString(args.id) ?? '' })),
            maxChars,
          ),
        }
      case 'vfs':
        return { text: truncate(stringifyResult(await executeVfs(bridge, args)), maxChars) }
      case 'lua':
        return { text: truncate(stringifyResult(await executeLua(bridge, args)), maxChars) }
      case 'options': {
        const action = asString(args.action)
        if (action === 'get') {
          return {
            text: truncate(
              stringifyResult(await bridge.options.get({ key: asString(args.key) ?? '' })),
              maxChars,
            ),
          }
        }
        if (action === 'set') {
          return {
            text: truncate(
              stringifyResult(
                await bridge.options.set({ key: asString(args.key) ?? '', value: args.value }),
              ),
              maxChars,
            ),
          }
        }
        throw new Error('options action must be get or set')
      }
      case 'run_js': {
        if (!context.runJs) throw new Error('run_js is not available in this environment')
        const result = await context.runJs(
          asString(args.code) ?? '',
          asNumber(args.timeoutMs),
          context.signal,
        )
        return { text: truncate(stringifyResult(result), maxChars) }
      }
      case 'web_request': {
        const result = await executeWebRequest(args, {
          signal: context.signal,
          saveFile: async (path, base64) => await bridge.vfs.write({ path, base64 }),
        })
        return { text: truncate(stringifyResult(result), maxChars) }
      }
      case 'media':
        return { text: truncate(stringifyResult(await executeMedia(bridge, args)), maxChars) }
      case 'read_media':
        return await executeReadMedia(bridge, args, context)
      case 'screenshot': {
        const target = asString(args.target) ?? 'video'
        if (target === 'ui') {
          const result = await bridge.capture.ui({
            scope: asString(args.scope) as
              | 'window'
              | 'workspace'
              | 'element'
              | 'viewport'
              | undefined,
            ref: asString(args.ref),
            selector: asString(args.selector),
            maxWidth: asNumber(args.maxWidth),
            inline: asBoolean(args.inline),
          })
          return formatCaptureResult(result, context)
        }
        const timeMs = asNumber(args.timeMs)
        const result = await bridge.capture.video({
          kind: asString(args.kind) as 'full' | 'raw' | 'subs' | undefined,
          timeMs,
          frame: timeMs === undefined ? asNumber(args.frame) : undefined,
          width: asNumber(args.width),
          height: asNumber(args.height),
          format: asString(args.format) as 'png' | 'jpeg' | 'webp' | undefined,
          quality: asNumber(args.quality),
          fit: asString(args.fit) as 'contain' | 'stretch' | undefined,
          background: asString(args.background),
          inline: asBoolean(args.inline),
          savePath: asString(args.savePath),
        })
        return formatCaptureResult(result, context)
      }
      case 'read_source': {
        const action = asString(args.action) ?? 'list'
        if (action === 'list') {
          const result = await bridge.source.list({
            prefix: asString(args.prefix) ?? asString(args.path),
            query: asString(args.query),
            limit: asNumber(args.limit),
          })
          return { text: truncate(stringifyResult(result), maxChars) }
        }
        if (action === 'search') {
          const result = await bridge.source.search({
            query: asString(args.query) ?? '',
            path: asString(args.path),
            glob: asString(args.glob),
            regex: asBoolean(args.regex),
            caseSensitive: asBoolean(args.caseSensitive),
            maxResults: asNumber(args.maxResults),
          })
          return { text: truncate(stringifyResult(result), maxChars) }
        }
        if (action === 'read') {
          const result = await bridge.source.read({
            path: asString(args.path) ?? '',
            startLine: asNumber(args.startLine),
            endLine: asNumber(args.endLine),
            maxLines: asNumber(args.maxLines),
          })
          return { text: truncate(stringifyResult(result), maxChars) }
        }
        throw new Error(`Unknown read_source action: ${action}`)
      }
      case 'subagent': {
        const task = asString(args.task)?.trim()
        if (!task) throw new Error('subagent.task 不能为空')
        if (!context.runSubagent) throw new Error('当前运行环境不支持 subagent')
        const result = await context.runSubagent(
          {
            task,
            role: asString(args.role),
            model: asString(args.model),
            maxSteps: asNumber(args.maxSteps),
          },
          context.onSubagentProgress,
        )
        if (!result.ok) {
          const partial = result.text ? `\n\n已获得的部分结果：\n${result.text}` : ''
          return {
            text: truncate(`子代理执行失败：${result.error ?? '未知错误'}${partial}`, maxChars),
            isError: true,
            usage: result.usage,
            subagentMessages: result.messages,
          }
        }
        return {
          text: truncate(
            stringifyResult({
              ok: true,
              model: result.modelLabel ?? result.modelId ?? 'unknown',
              role: result.role ?? 'subagent',
              result: result.text,
            }),
            maxChars,
          ),
          usage: result.usage,
          subagentMessages: result.messages,
        }
      }
      case 'help':
        return {
          text: truncate(
            stringifyResult(
              bridge.help.get({
                topic: asString(args.topic),
                search: asString(args.search),
              }),
            ),
            maxChars,
          ),
        }
      case 'ui_snapshot':
        return {
          text: truncate(
            stringifyResult(
              await bridge.ui.snapshot({
                scope: asString(args.scope),
                maxNodes: asNumber(args.maxNodes),
              }),
            ),
            maxChars,
          ),
        }
      case 'ui_action': {
        const action = asString(args.action)
        if (action === 'waitFor') {
          const result = await bridge.ui.waitFor({
            selector: asString(args.selectorWait) ?? asString(args.selector),
            text: asString(args.textWait) ?? asString(args.text),
            gone: asBoolean(args.gone),
            timeoutMs: asNumber(args.timeoutMs),
          })
          return { text: truncate(stringifyResult(result), maxChars) }
        }
        return {
          text: truncate(stringifyResult(await bridge.ui.act(args)), maxChars),
        }
      }
      case 'todo_write': {
        const items = (Array.isArray(args.items) ? args.items : []) as TodoItem[]
        const result = context.todoWrite
          ? await context.todoWrite(items)
          : await bridge.todo.write({ items })
        return { text: truncate(stringifyResult(result), maxChars) }
      }
      case 'ask_user': {
        const question = asString(args.question) ?? ''
        const options = asStringArray(args.options)
        const answer = context.askUser
          ? await context.askUser(question, options)
          : (((await bridge.user.ask({ question, options })) as { answer?: string }).answer ?? '')
        return { text: stringifyResult({ answer }) }
      }
      default:
        return { text: `Unknown tool: ${name}`, isError: true }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { text: `Error: ${message}`, isError: true }
  }
}

function formatCaptureResult(
  result: Awaited<ReturnType<AgentBridge['capture']['video']>>,
  context: ToolExecutionContext,
): ToolExecutionResult {
  const { image, ...summary } = result
  const textParts = [JSON.stringify(summary)]
  const images: ImagePart[] = []
  if (image) {
    if (context.supportsVision === false) {
      textParts.push(
        '当前模型配置为不支持视觉（supportsVision=false），截图未附图片；可改用 run_js 读取像素并返回摘要。',
      )
    } else {
      images.push(image)
      textParts.push('截图图片已随本次工具结果附带（内存直传，未落盘）。')
    }
  }
  return {
    text: truncate(textParts.join('\n'), context.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS),
    ...(images.length ? { images } : {}),
  }
}

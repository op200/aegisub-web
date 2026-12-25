/**
 * 协议无关 Agent 循环：请求模型 → 流式渲染 → 工具调用 → 回填结果 → 继续。
 * Agent 默认拥有全部工具与写权限，无需审批；支持并行只读工具、写工具串行、
 * 上下文裁剪/摘要压缩、功能介绍按任务注入与压缩后重注。
 */
import type { AgentBridge } from './bridge'
import {
  buildEnvironmentSummary,
  createIntroMessage,
  createSummaryMessage,
  estimateMessagesTokens,
  messagesToPlainText,
  placeholderForAudio,
  placeholderForImage,
  placeholderForVideo,
  SUBAGENT_SYSTEM_PROMPT,
  SYSTEM_PROMPT,
  type EnvironmentModelInfo,
  type EnvironmentModelOption,
} from './prompts'
import { findModel, findProvider, getAdapter, getProtocolMediaCapabilities } from './providers'
import {
  extractFinalAssistantText,
  resolveSubagentModelId,
  SUBAGENT_ALLOWED_TOOLS,
  SUBAGENT_BLOCKED_ARGS,
  type SubagentRequest,
  type SubagentRunResult,
} from './subagent'
import { executeTool, type ToolExecutionContext } from './tools/executor'
import { TOOL_DEFS } from './tools/schemas'
import {
  DEFAULT_CONTEXT_WINDOW,
  type AgentConfig,
  type AudioPart,
  type ChatMessage,
  type ContentPart,
  type ImagePart,
  type JsRunResult,
  type StreamEvent,
  type TodoItem,
  type ToolDef,
  type VideoPart,
} from './types'

export interface AgentLoopOptions {
  messages: ChatMessage[]
  config: AgentConfig
  modelId: string
  bridge: AgentBridge
  signal: AbortSignal
  onMessages: (messages: ChatMessage[]) => void
  runJs?: (
    code: string,
    timeoutMs: number | undefined,
    signal?: AbortSignal,
  ) => Promise<JsRunResult>
  todoWrite?: (items: TodoItem[]) => Promise<unknown>
  askUser?: (question: string, options?: string[]) => Promise<string>
  onUsage?: (usage: { inputTokens: number; outputTokens: number }) => void
  maxSteps?: number
  maxImagesPerRound?: number
  maxAudiosPerRound?: number
  maxVideosPerRound?: number
  compressionThreshold?: number
  /** 覆盖默认系统提示词（用于只读子代理等专用循环） */
  systemPrompt?: string
  /** 跳过功能介绍注入（子代理等短生命周期循环） */
  skipIntro?: boolean
  /** 仅允许列出的工具（子代理只读白名单）；省略允许全部工具 */
  allowedTools?: readonly string[]
  /** 按工具名禁用顶层参数，同步用于模型工具定义和执行前检查 */
  blockedToolArgs?: Readonly<Record<string, readonly string[]>>
}

export interface AgentLoopResult {
  messages: ChatMessage[]
  stopReason: 'completed' | 'cancelled' | 'max_steps' | 'error'
  error?: string
  usage: { inputTokens: number; outputTokens: number }
  /** 出错时已执行的模型轮数（用于子代理错误诊断） */
  steps?: number
  /** 出错前最近执行的工具名 */
  lastToolName?: string
}

function cloneImage<T extends { mimeType: string; data: string; detail?: 'low' | 'high' }>(
  image: T,
): T {
  return { ...image }
}

function cloneContentPart(part: ContentPart): ContentPart {
  if (part.type === 'image') return { type: 'image', image: cloneImage(part.image) }
  if (part.type === 'audio') return { type: 'audio', audio: { ...part.audio } }
  if (part.type === 'video') return { type: 'video', video: { ...part.video } }
  if (part.type === 'tool_result') {
    return {
      ...part,
      ...(part.images ? { images: part.images.map((image) => cloneImage(image)) } : {}),
      ...(part.audios ? { audios: part.audios.map((audio) => ({ ...audio })) } : {}),
      ...(part.preservedAudios
        ? { preservedAudios: part.preservedAudios.map((audio) => ({ ...audio })) }
        : {}),
      ...(part.subagentMessages ? { subagentMessages: cloneMessages(part.subagentMessages) } : {}),
      ...(part.videos ? { videos: part.videos.map((video) => ({ ...video })) } : {}),
    }
  }
  return { ...part }
}

export function cloneMessages(messages: ChatMessage[]): ChatMessage[] {
  return messages.map((message) => ({
    ...message,
    content: message.content.map(cloneContentPart),
    ...(message.meta ? { meta: { ...message.meta } } : {}),
  }))
}

/** 每个任务首次对话在第一条用户消息之前注入一次功能介绍（幂等） */
export function ensureIntro(messages: ChatMessage[]): ChatMessage[] {
  if (messages.some((message) => message.meta?.kind === 'intro')) return messages
  const intro = createIntroMessage()
  const firstUser = messages.findIndex((message) => message.role === 'user')
  if (firstUser < 0) messages.push(intro)
  else messages.splice(firstUser, 0, intro)
  return messages
}

function parseToolArguments(
  raw: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (!raw.trim()) return { ok: true, value: {} }
  try {
    return { ok: true, value: JSON.parse(raw) as unknown }
  } catch (error) {
    return {
      ok: false,
      error: `工具参数不是合法 JSON: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

interface StreamOutcome {
  content: ContentPart[]
  stopReason: string
  error?: string
  inputTokens: number
  outputTokens: number
}

async function streamAssistant(
  options: AgentLoopOptions,
  modelId: string,
  working: ChatMessage[],
  system: string,
): Promise<StreamOutcome> {
  const model = findModel(options.config, modelId)
  if (!model)
    return {
      content: [],
      stopReason: 'error',
      error: `未找到模型配置: ${modelId}`,
      inputTokens: 0,
      outputTokens: 0,
    }
  const provider = findProvider(options.config, model.providerId)
  if (!provider) {
    return {
      content: [],
      stopReason: 'error',
      error: `未找到模型供应商配置: ${model.providerId}`,
      inputTokens: 0,
      outputTokens: 0,
    }
  }
  const adapter = getAdapter(provider.protocol)
  let tools: ToolDef[] = model.supportsTools === false ? [] : TOOL_DEFS
  const { allowedTools, blockedToolArgs } = options
  if (allowedTools) tools = tools.filter((tool) => allowedTools.includes(tool.name))
  if (blockedToolArgs) {
    tools = tools.map((tool) => {
      const blocked = blockedToolArgs[tool.name]
      if (!blocked) return tool
      const properties = { ...(tool.parameters.properties as Record<string, unknown>) }
      for (const key of blocked) delete properties[key]
      return {
        ...tool,
        parameters: { ...tool.parameters, properties, additionalProperties: false },
      }
    })
  }
  const content: ContentPart[] = []
  const toolByIndex = new Map<number, Extract<ContentPart, { type: 'tool_call' }>>()
  let stopReason = 'stop'
  let error: string | undefined
  let inputTokens = 0
  let outputTokens = 0
  let lastEmit = 0
  const assistantId = `assistant-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const emit = (force: boolean) => {
    const now = Date.now()
    if (!force && now - lastEmit < 60) return
    lastEmit = now
    options.onMessages([
      ...working,
      {
        id: assistantId,
        role: 'assistant',
        content: content.map(cloneContentPart),
        createdAt: now,
      },
    ])
  }

  const handleEvent = (event: StreamEvent) => {
    switch (event.type) {
      case 'text_delta': {
        const last = content[content.length - 1]
        if (last && last.type === 'text') last.text += event.text
        else content.push({ type: 'text', text: event.text })
        emit(false)
        break
      }
      case 'reasoning_delta': {
        const last = content[content.length - 1]
        if (last && last.type === 'reasoning') last.text += event.text
        else content.push({ type: 'reasoning', text: event.text })
        emit(false)
        break
      }
      case 'reasoning_signature': {
        for (let index = content.length - 1; index >= 0; index -= 1) {
          const part = content[index]
          if (part.type === 'reasoning') {
            part.signature = event.signature
            break
          }
        }
        break
      }
      case 'tool_call_start': {
        const existing = toolByIndex.get(event.index)
        if (existing) {
          if (event.id) existing.id = event.id
          if (event.name) existing.name = event.name
        } else {
          const part: Extract<ContentPart, { type: 'tool_call' }> = {
            type: 'tool_call',
            id: event.id || `call_${event.index}`,
            name: event.name,
            arguments: '',
          }
          toolByIndex.set(event.index, part)
          content.push(part)
        }
        emit(false)
        break
      }
      case 'tool_call_delta': {
        let part = toolByIndex.get(event.index)
        if (!part) {
          part = {
            type: 'tool_call',
            id: `call_${event.index}`,
            name: '',
            arguments: '',
          }
          toolByIndex.set(event.index, part)
          content.push(part)
        }
        part.arguments += event.argumentsDelta
        emit(false)
        break
      }
      case 'tool_call_end':
        break
      case 'usage':
        if (event.inputTokens !== undefined) inputTokens = event.inputTokens
        if (event.outputTokens !== undefined) outputTokens = event.outputTokens
        break
      case 'done':
        stopReason = event.stopReason
        break
      case 'error':
        error = event.message
        break
    }
  }

  try {
    for await (const event of adapter.streamChat(provider, model, {
      system,
      messages: working,
      tools,
      signal: options.signal,
    })) {
      if (options.signal.aborted) {
        stopReason = 'cancelled'
        break
      }
      handleEvent(event)
      if (event.type === 'error') break
    }
  } catch (caught) {
    if (options.signal.aborted || (caught instanceof Error && caught.name === 'AbortError')) {
      stopReason = 'cancelled'
    } else {
      error = caught instanceof Error ? caught.message : String(caught)
      stopReason = 'error'
    }
  }
  emit(true)
  return { content, stopReason, error, inputTokens, outputTokens }
}

/** 裁剪较早的图片与过长工具结果（第一层上下文管理） */
export function pruneOldContent(messages: ChatMessage[], keepRecent = 6): ChatMessage[] {
  const boundary = Math.max(0, messages.length - keepRecent)
  return messages.map((message, index) => {
    if (index >= boundary) return message
    const content: ContentPart[] = []
    for (const part of message.content) {
      if (part.type === 'image') {
        content.push({ type: 'text', text: placeholderForImage(part.image) })
      } else if (part.type === 'audio') {
        content.push({ type: 'text', text: placeholderForAudio(part.audio) })
      } else if (part.type === 'video') {
        content.push({ type: 'text', text: placeholderForVideo(part.video) })
      } else if (part.type === 'tool_result') {
        const omissions: string[] = []
        if (part.images?.length) omissions.push(`${part.images.length} 张图片已省略`)
        if (part.audios?.length) omissions.push(`${part.audios.length} 段音频已省略`)
        if (part.videos?.length) omissions.push(`${part.videos.length} 段视频已省略`)
        const mediaNote = omissions.length ? `\n[${omissions.join('；')}]` : ''
        const body =
          part.content.length > 2400
            ? `${part.content.slice(0, 1200)}\n...[较早工具结果已截断]...\n${part.content.slice(-600)}`
            : part.content
        const preservedAudios = part.audios?.length
          ? [...(part.preservedAudios ?? []), ...part.audios]
          : part.preservedAudios
        content.push({
          ...part,
          content: `${body}${mediaNote}`,
          images: undefined,
          audios: undefined,
          videos: undefined,
          ...(preservedAudios?.length ? { preservedAudios } : {}),
        })
      } else if (part.type === 'tool_call' && part.arguments.length > 2000) {
        content.push({ ...part, arguments: `${part.arguments.slice(0, 2000)}…` })
      } else {
        content.push(part)
      }
    }
    return { ...message, content }
  })
}

async function summarizeWithModel(
  options: AgentLoopOptions,
  modelId: string,
  oldMessages: ChatMessage[],
): Promise<string> {
  const fallback = () => {
    const text = messagesToPlainText(oldMessages)
    return text.length > 6000
      ? `${text.slice(0, 4000)}\n...[中间省略]...\n${text.slice(-1800)}`
      : text
  }
  const model = findModel(options.config, modelId)
  const provider = model ? findProvider(options.config, model.providerId) : null
  if (!model || !provider) return fallback()
  const adapter = getAdapter(provider.protocol)
  try {
    let summary = ''
    const requestMessages: ChatMessage[] = [
      ...oldMessages,
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: '请把以上较早的对话压缩成简洁的中文摘要，保留：用户目标与偏好、关键字幕行 id/时间/文本、已完成的修改与结果、重要工具输出、未完成事项。只输出摘要正文，不要调用工具。',
          },
        ],
      },
    ]
    for await (const event of adapter.streamChat(provider, model, {
      system: '你负责压缩对话历史为简洁摘要，供后续继续任务使用。',
      messages: requestMessages,
      tools: [],
      signal: options.signal,
    })) {
      if (event.type === 'text_delta') summary += event.text
      else if (event.type === 'error') throw new Error(event.message)
      else if (event.type === 'done') break
    }
    return summary.trim() || fallback()
  } catch {
    return fallback()
  }
}

async function compressMessages(
  options: AgentLoopOptions,
  modelId: string,
  messages: ChatMessage[],
  contextWindow: number,
): Promise<ChatMessage[]> {
  const threshold = (options.compressionThreshold ?? 0.75) * contextWindow
  let working = cloneMessages(messages)
  if (estimateMessagesTokens(working) <= threshold) return working
  working = pruneOldContent(working, 6)
  if (estimateMessagesTokens(working) <= threshold) return working
  const keepCount = Math.min(6, Math.max(2, working.length - 2))
  let keepFrom = Math.max(0, working.length - keepCount)
  // 尽量从 user 消息开始保留最近一轮
  while (keepFrom < working.length && working[keepFrom].role === 'tool') keepFrom += 1
  const oldMessages = working.slice(0, keepFrom)
  const recent = working.slice(keepFrom)
  if (oldMessages.length === 0) return working
  const summaryText = await summarizeWithModel(options, modelId, oldMessages)
  const summary = createSummaryMessage(summaryText)
  const recentWithoutIntro = recent.filter((message) => message.meta?.kind !== 'intro')
  // 压缩后重新注入一次功能介绍，防止摘要丢失能力信息（子代理等 skipIntro 循环不注入）
  const intro = options.skipIntro ? [] : [createIntroMessage()]
  working = [summary, ...intro, ...recentWithoutIntro]
  return working
}

/** 内置 Agent 与 MCP 的子代理共用相同的模型选择、只读工具范围和上下文。 */
export function createSubagentRunner(
  options: Pick<AgentLoopOptions, 'config' | 'modelId' | 'bridge' | 'signal'>,
) {
  return async (
    request: SubagentRequest,
    onProgress?: (messages: ChatMessage[]) => void,
  ): Promise<SubagentRunResult> => {
    const resolved = resolveSubagentModelId(options.config, options.modelId, request.model)
    const role = request.role?.trim() || '只读分析'
    if (!resolved.ok) return { ok: false, error: resolved.error, role, text: '' }
    const model = findModel(options.config, resolved.modelId)
    const provider = model ? findProvider(options.config, model.providerId) : null
    const protocol = provider?.protocol ?? 'openai-chat'
    const protocolMedia = getProtocolMediaCapabilities(protocol)
    const modelLabel = model?.label ?? model?.model ?? resolved.modelId
    const requestedSteps = request.maxSteps ?? 12
    const subagentMaxSteps = Number.isFinite(requestedSteps)
      ? Math.max(1, Math.min(30, Math.round(requestedSteps)))
      : 12
    const supportsVision = model?.supportsVision !== false
    const supportsAudio = model?.supportsAudio === true && protocolMedia.audio
    const supportsVideo = model?.supportsVideo === true && protocolMedia.video !== false
    const systemPrompt = `${SUBAGENT_SYSTEM_PROMPT}\n\n当前子代理角色/任务类型：${role}\n当前模型能力：视觉=${supportsVision ? '支持' : '不支持'}，音频输入=${supportsAudio ? '支持' : '不支持'}，视频输入=${supportsVideo ? '支持' : '不支持'}。`
    const taskMessage: ChatMessage = {
      id: `subagent-task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      role: 'user',
      content: [{ type: 'text', text: request.task }],
      createdAt: Date.now(),
    }
    const result = await runAgentLoop({
      messages: [taskMessage],
      config: options.config,
      modelId: resolved.modelId,
      bridge: options.bridge,
      signal: options.signal,
      onMessages: (nestedMessages) => onProgress?.(nestedMessages),
      maxSteps: subagentMaxSteps,
      systemPrompt,
      skipIntro: true,
      allowedTools: SUBAGENT_ALLOWED_TOOLS,
      blockedToolArgs: SUBAGENT_BLOCKED_ARGS,
    })
    const text = extractFinalAssistantText(result.messages)
    const base = {
      text,
      modelId: resolved.modelId,
      modelLabel,
      role,
      usage: result.usage,
      messages: result.messages,
    }
    if (result.stopReason === 'completed') {
      if (!text) return { ok: false, error: '子代理已完成但没有返回文本结论', ...base }
      return { ok: true, ...base }
    }
    if (result.stopReason === 'cancelled') {
      return { ok: false, error: '子代理已取消（用户停止）', ...base }
    }
    const errorContext = result.steps
      ? `（第 ${result.steps} 步${result.lastToolName ? `，上一工具 ${result.lastToolName}` : ''}）`
      : ''
    return {
      ok: false,
      error: `${
        result.error ??
        (result.stopReason === 'max_steps'
          ? `子代理达到最大工具迭代次数（${subagentMaxSteps}）`
          : '子代理执行失败')
      }${errorContext}`,
      ...base,
    }
  }
}

export async function runAgentLoop(options: AgentLoopOptions): Promise<AgentLoopResult> {
  const maxSteps = options.maxSteps ?? 50
  const maxImagesPerRound = options.maxImagesPerRound ?? 4
  const maxAudiosPerRound = options.maxAudiosPerRound ?? 2
  const maxVideosPerRound = options.maxVideosPerRound ?? 2
  let working = options.skipIntro
    ? cloneMessages(options.messages)
    : ensureIntro(cloneMessages(options.messages))
  options.onMessages(working)
  const usage = { inputTokens: 0, outputTokens: 0 }
  const reportUsage = () => {
    options.onUsage?.({ ...usage })
  }

  const initialModel = findModel(options.config, options.modelId)
  const initialProvider = initialModel
    ? findProvider(options.config, initialModel.providerId)
    : null
  const initialProtocolMedia = getProtocolMediaCapabilities(
    initialProvider?.protocol ?? 'openai-chat',
  )
  const toolContext: ToolExecutionContext = {
    bridge: options.bridge,
    signal: options.signal,
    runJs: options.runJs,
    runSubagent: createSubagentRunner(options),
    todoWrite: options.todoWrite,
    askUser: options.askUser,
    supportsVision: initialModel?.supportsVision !== false,
    supportsAudio: initialModel?.supportsAudio === true && initialProtocolMedia.audio,
    supportsVideo: initialModel?.supportsVideo === true && initialProtocolMedia.video !== false,
    videoTransport: initialProtocolMedia.video === 'direct' ? 'direct' : 'frames',
  }

  interface MediaBudget {
    images: { remaining: number }
    audios: { remaining: number }
    videos: { remaining: number }
  }

  const executeCall = async (
    call: Extract<ContentPart, { type: 'tool_call' }>,
    budget: MediaBudget,
  ): Promise<ChatMessage> => {
    const toolCallId = call.id || `call_${Date.now()}`
    const makeResult = (
      text: string,
      isError?: boolean,
      images?: ImagePart[],
      audios?: AudioPart[],
      videos?: VideoPart[],
      subagentMessages?: ChatMessage[],
    ) => ({
      id: `tool-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      role: 'tool' as const,
      content: [
        {
          type: 'tool_result' as const,
          toolCallId,
          name: call.name,
          content: text,
          ...(isError ? { isError: true } : {}),
          ...(images?.length ? { images } : {}),
          ...(audios?.length ? { audios } : {}),
          ...(videos?.length ? { videos } : {}),
          ...(subagentMessages?.length ? { subagentMessages } : {}),
        },
      ],
      createdAt: Date.now(),
    })
    if (options.allowedTools && !options.allowedTools.includes(call.name)) {
      return makeResult(`Error: 工具 "${call.name}" 在当前运行模式中不可用`, true)
    }
    const parsed = parseToolArguments(call.arguments)
    if (!parsed.ok) return makeResult(`Error: ${parsed.error}`, true)
    const args = parsed.value
    if (args && typeof args === 'object') {
      const blocked = options.blockedToolArgs?.[call.name]?.find((key) => key in args)
      if (blocked) return makeResult(`Error: 只读子代理不可使用 ${call.name}.${blocked}`, true)
    }
    // 子代理运行期间在主对话里实时展示其内部步骤（仅 UI 占位，完成后由最终结果替换）
    const liveId = `tool-live-${toolCallId}`
    let liveShown = false
    const onSubagentProgress = (nested: ChatMessage[]) => {
      const liveMessage: ChatMessage = {
        id: liveId,
        role: 'tool',
        createdAt: Date.now(),
        content: [
          {
            type: 'tool_result',
            toolCallId,
            name: call.name,
            content: '',
            pending: true,
            subagentMessages: nested,
          },
        ],
      }
      working = liveShown
        ? working.map((message) => (message.id === liveId ? liveMessage : message))
        : [...working, liveMessage]
      liveShown = true
      options.onMessages(working)
    }
    const result = await (async () => {
      try {
        return await executeTool(call.name, args, {
          ...toolContext,
          onSubagentProgress,
        })
      } finally {
        if (liveShown) working = working.filter((message) => message.id !== liveId)
      }
    })()
    if (result.usage) {
      usage.inputTokens += result.usage.inputTokens
      usage.outputTokens += result.usage.outputTokens
      reportUsage()
    }
    const notes: string[] = []
    let images = result.images
    if (images?.length) {
      if (budget.images.remaining <= 0) {
        images = undefined
        notes.push(
          `[本轮图片数量已达上限 ${maxImagesPerRound}，后续图片未附带；可用 run_js 分析像素并返回文本摘要]`,
        )
      } else {
        if (images.length > budget.images.remaining) {
          images = images.slice(0, budget.images.remaining)
        }
        budget.images.remaining -= images.length
      }
    }
    let audios = result.audios
    if (audios?.length) {
      if (budget.audios.remaining <= 0) {
        audios = undefined
        notes.push(
          `[本轮音频片段数量已达上限 ${maxAudiosPerRound}，后续音频未附带；可分段读取或保存 WAV 后用 run_js 分析]`,
        )
      } else {
        if (audios.length > budget.audios.remaining) {
          audios = audios.slice(0, budget.audios.remaining)
        }
        budget.audios.remaining -= audios.length
      }
    }
    let videos = result.videos
    if (videos?.length) {
      if (budget.videos.remaining <= 0) {
        videos = undefined
        notes.push(
          `[本轮视频片段数量已达上限 ${maxVideosPerRound}，后续视频未附带；可缩短时间范围或保存视频后用 read_media 分段读取]`,
        )
      } else {
        if (videos.length > budget.videos.remaining) {
          videos = videos.slice(0, budget.videos.remaining)
        }
        budget.videos.remaining -= videos.length
      }
    }
    const text = notes.length ? `${result.text}\n${notes.join('\n')}` : result.text
    return makeResult(text, result.isError, images, audios, videos, result.subagentMessages)
  }

  let executedSteps = 0
  let lastToolName: string | undefined
  try {
    for (let step = 0; step < maxSteps; step += 1) {
      executedSteps = step + 1
      if (options.signal.aborted) {
        return { messages: working, stopReason: 'cancelled', usage }
      }
      const model = findModel(options.config, options.modelId)
      const contextWindow = model?.contextWindow ?? DEFAULT_CONTEXT_WINDOW
      // oxlint-disable-next-line no-await-in-loop -- 多轮工具迭代必须串行
      working = await compressMessages(options, options.modelId, working, contextWindow)
      options.onMessages(working)
      if (options.signal.aborted) {
        return { messages: working, stopReason: 'cancelled', usage }
      }
      let envSummary = ''
      try {
        // oxlint-disable-next-line no-await-in-loop -- 每轮读取最新环境摘要
        const state = await options.bridge.state.getState()
        const provider = model ? findProvider(options.config, model.providerId) : null
        const protocol = provider?.protocol ?? 'openai-chat'
        const protocolMedia = getProtocolMediaCapabilities(protocol)
        const modelInfo: EnvironmentModelInfo = {
          label: model?.label,
          model: model?.model,
          protocol,
          supportsVision: model?.supportsVision !== false,
          audio: model?.supportsAudio === true && protocolMedia.audio,
          video: model?.supportsVideo === true && protocolMedia.video !== false,
          videoTransport:
            protocolMedia.video === 'direct'
              ? 'direct'
              : protocolMedia.video === 'frames'
                ? 'frames'
                : 'none',
        }
        const modelOptions: EnvironmentModelOption[] = options.skipIntro
          ? []
          : options.config.models.map((item) => {
              const itemProvider = findProvider(options.config, item.providerId)
              const itemProtocol = itemProvider?.protocol ?? 'openai-chat'
              const itemMedia = getProtocolMediaCapabilities(itemProtocol)
              return {
                id: item.id,
                label: item.label,
                model: item.model,
                protocol: itemProtocol,
                supportsVision: item.supportsVision !== false,
                audio: item.supportsAudio === true && itemMedia.audio,
                video: item.supportsVideo === true && itemMedia.video !== false,
              }
            })
        envSummary = buildEnvironmentSummary(state, modelInfo, modelOptions)
      } catch {
        envSummary = ''
      }
      const baseSystemPrompt = options.systemPrompt ?? SYSTEM_PROMPT
      const system = envSummary
        ? `${baseSystemPrompt}\n\n# 当前环境（每轮自动更新）\n${envSummary}`
        : baseSystemPrompt

      // oxlint-disable-next-line no-await-in-loop -- 请求模型并等待完整流式响应
      const outcome = await streamAssistant(options, options.modelId, working, system)
      usage.inputTokens += outcome.inputTokens
      usage.outputTokens += outcome.outputTokens
      reportUsage()

      const assistantMessage: ChatMessage | null = outcome.content.length
        ? {
            id: `assistant-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            role: 'assistant',
            content: outcome.content,
            createdAt: Date.now(),
            ...(outcome.error ? { meta: { error: outcome.error } } : {}),
          }
        : null
      if (assistantMessage) working = [...working, assistantMessage]
      options.onMessages(working)

      if (outcome.stopReason === 'cancelled') {
        return { messages: working, stopReason: 'cancelled', usage }
      }
      if (outcome.error) {
        return {
          messages: working,
          stopReason: 'error',
          error: outcome.error,
          usage,
          steps: executedSteps,
          lastToolName,
        }
      }
      const toolCalls = outcome.content.filter(
        (part): part is Extract<ContentPart, { type: 'tool_call' }> => part.type === 'tool_call',
      )
      if (toolCalls.length === 0) {
        return { messages: working, stopReason: 'completed', usage }
      }

      const budget: MediaBudget = {
        images: { remaining: maxImagesPerRound },
        audios: { remaining: maxAudiosPerRound },
        videos: { remaining: maxVideosPerRound },
      }
      const parallelNames = new Set([
        'read_app_state',
        'read_subtitles',
        'list_commands',
        'help',
        'ui_snapshot',
      ])
      let index = 0
      while (index < toolCalls.length) {
        if (options.signal.aborted) {
          return { messages: working, stopReason: 'cancelled', usage }
        }
        const call = toolCalls[index]
        if (parallelNames.has(call.name)) {
          const batch: Array<Extract<ContentPart, { type: 'tool_call' }>> = []
          while (index < toolCalls.length && parallelNames.has(toolCalls[index].name)) {
            batch.push(toolCalls[index])
            index += 1
          }
          lastToolName = batch[batch.length - 1]?.name ?? lastToolName
          // oxlint-disable-next-line no-await-in-loop -- 只读工具批次并行执行后按序回填
          const results = await Promise.all(batch.map((item) => executeCall(item, budget)))
          working = [...working, ...results]
        } else {
          lastToolName = call.name
          // oxlint-disable-next-line no-await-in-loop -- 写工具必须串行
          const result = await executeCall(call, budget)
          working = [...working, result]
          index += 1
        }
        options.onMessages(working)
      }
    }
    return {
      messages: working,
      stopReason: 'max_steps',
      error: `已达到最大工具迭代次数（${maxSteps}）。可以回复「继续」让我接着执行，或拆分任务。`,
      usage,
    }
  } catch (error) {
    if (options.signal.aborted) {
      return { messages: working, stopReason: 'cancelled', usage }
    }
    return {
      messages: working,
      stopReason: 'error',
      error: error instanceof Error ? error.message : String(error),
      usage,
    }
  }
}

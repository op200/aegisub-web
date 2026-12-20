/**
 * OpenAI Responses API 适配器（POST /responses）。
 * - 支持文本 / 图片 / 音频直传（如 gpt-6.3-astra 的 input_image / input_audio audio_url；媒体 user 消息需 type:'message'）
 * - 工具定义为扁平结构 { type:'function', name, description, parameters }
 * - 函数调用为 output item（function_call / function_call_output），流事件按 response.* 细分
 * - 视频：Responses 原生 video_read 为托管/客户端工具协议；本项目在工具层以采样帧图+音频片段等价传递
 */
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  type AudioPart,
  type ChatMessage,
  type ContentPart,
  type ImagePart,
  type ProviderAdapter,
  type ProviderConfig,
  type StreamEvent,
  type VideoPart,
} from '../types'
import { fetchOpenAiCompatibleModels } from './modelsList'
import { normalizeFetchError, openaiChatAdapter, trimBaseUrl } from './openaiChat'
import { parseSse } from './sse'

function errorMessageFromBody(text: string): string {
  try {
    const parsed = JSON.parse(text) as {
      error?: { message?: string; code?: string; param?: string; type?: string } | string
      message?: string
      code?: string
      param?: string
    }
    if (typeof parsed.error === 'string') return parsed.error
    if (parsed.error && typeof parsed.error === 'object') {
      const message = parsed.error.message ?? ''
      const details = [parsed.error.code, parsed.error.param].filter(
        (item): item is string => typeof item === 'string' && item.length > 0,
      )
      if (message) return details.length ? `${message} [${details.join(', ')}]` : message
    }
    if (typeof parsed.message === 'string') {
      const details = [parsed.code, parsed.param].filter(
        (item): item is string => typeof item === 'string' && item.length > 0,
      )
      return details.length ? `${parsed.message} [${details.join(', ')}]` : parsed.message
    }
  } catch {
    // 非 JSON 错误体
  }
  return text.trim().slice(0, 500)
}

function imageInputPart(image: ImagePart): Record<string, unknown> {
  return {
    type: 'input_image',
    image_url: `data:${image.mimeType};base64,${image.data}`,
    ...(image.detail ? { detail: image.detail } : {}),
  }
}

function audioInputPart(audio: AudioPart): Record<string, unknown> {
  // Responses API 媒体用户消息/工具输出中的内联音频：{ type:'input_audio', audio_url:'data:audio/wav;base64,...' }
  // 注意：承载音频的 user 消息必须带 type:'message'，否则会被当作普通 EasyInputMessage 而丢弃音频块
  return {
    type: 'input_audio',
    audio_url: `data:${audio.mimeType};base64,${audio.data}`,
  }
}

function videoPlaceholder(video: VideoPart): Record<string, unknown> {
  return {
    type: 'input_text',
    text: `[视频片段 ${video.mimeType} 未直接发送：Responses API 的视频输入需经 video_read 工具，本项目在工具层降级为采样帧+音频]`,
  }
}

function convertUserContent(parts: ContentPart[]): string | Array<Record<string, unknown>> {
  const texts = parts
    .filter((part): part is Extract<ContentPart, { type: 'text' }> => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
  const images = parts
    .filter((part): part is Extract<ContentPart, { type: 'image' }> => part.type === 'image')
    .map((part) => part.image)
  const audios = parts
    .filter((part): part is Extract<ContentPart, { type: 'audio' }> => part.type === 'audio')
    .map((part) => part.audio)
  const videos = parts
    .filter((part): part is Extract<ContentPart, { type: 'video' }> => part.type === 'video')
    .map((part) => part.video)
  if (images.length === 0 && audios.length === 0 && videos.length === 0) return texts
  const content: Array<Record<string, unknown>> = []
  if (texts) content.push({ type: 'input_text', text: texts })
  for (const image of images) content.push(imageInputPart(image))
  for (const audio of audios) content.push(audioInputPart(audio))
  for (const video of videos) content.push(videoPlaceholder(video))
  return content
}

type ToolMediaMode = 'user_message' | 'tool_output'

function toolMediaUserItem(
  images: ImagePart[],
  audios: AudioPart[],
  videos: VideoPart[],
): Record<string, unknown> {
  const onlyImages = images.length > 0 && audios.length === 0 && videos.length === 0
  const onlyAudioVideo = images.length === 0 && (audios.length > 0 || videos.length > 0)
  const label = onlyImages
    ? '工具返回的截图如下：'
    : onlyAudioVideo
      ? '工具返回的音视频数据如下：'
      : '工具返回的多媒体数据如下：'
  return {
    type: 'message',
    role: 'user',
    content: [
      { type: 'input_text', text: label },
      ...images.map(imageInputPart),
      ...audios.map(audioInputPart),
      ...videos.map(videoPlaceholder),
    ],
  }
}

/** 内部消息 → Responses API input 项（导出供测试；system 由调用方放入 instructions） */
export function toResponsesInput(
  messages: ChatMessage[],
  mediaMode: ToolMediaMode = 'user_message',
): Array<Record<string, unknown>> {
  const output: Array<Record<string, unknown>> = []
  for (const message of messages) {
    if (message.role === 'system') {
      const text = message.content
        .filter((part): part is Extract<ContentPart, { type: 'text' }> => part.type === 'text')
        .map((part) => part.text)
        .join('\n')
      if (text) output.push({ role: 'system', content: text })
      continue
    }
    if (message.role === 'user') {
      const content = convertUserContent(message.content)
      // 含音频等媒体的 user 消息使用 Responses 的 MediaUserMessage 结构（必须带 type:'message'）
      output.push(
        Array.isArray(content)
          ? { type: 'message', role: 'user', content }
          : { role: 'user', content },
      )
      continue
    }
    if (message.role === 'assistant') {
      const text = message.content
        .filter((part): part is Extract<ContentPart, { type: 'text' }> => part.type === 'text')
        .map((part) => part.text)
        .join('')
      if (text) output.push({ role: 'assistant', content: text })
      for (const part of message.content) {
        if (part.type !== 'tool_call') continue
        output.push({
          type: 'function_call',
          call_id: part.id,
          name: part.name,
          arguments: part.arguments || '{}',
        })
      }
      continue
    }
    // tool 消息：function_call_output；媒体可放在 output 数组或紧随其后的 user 消息
    const pendingImages: ImagePart[] = []
    const pendingAudios: AudioPart[] = []
    const pendingVideos: VideoPart[] = []
    for (const part of message.content) {
      if (part.type !== 'tool_result') continue
      const images = part.images ?? []
      const audios = part.audios ?? []
      const videos = part.videos ?? []
      if (mediaMode === 'tool_output' && (images.length || audios.length || videos.length)) {
        output.push({
          type: 'function_call_output',
          call_id: part.toolCallId,
          output: [
            { type: 'input_text', text: part.content },
            ...images.map(imageInputPart),
            ...audios.map(audioInputPart),
            ...videos.map(videoPlaceholder),
          ],
        })
      } else {
        output.push({
          type: 'function_call_output',
          call_id: part.toolCallId,
          output: part.content,
        })
        if (images.length) pendingImages.push(...images)
        if (audios.length) pendingAudios.push(...audios)
        if (videos.length) pendingVideos.push(...videos)
      }
    }
    if (pendingImages.length || pendingAudios.length || pendingVideos.length) {
      output.push(toolMediaUserItem(pendingImages, pendingAudios, pendingVideos))
    }
  }
  return output
}

function buildHeaders(provider: ProviderConfig): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(provider.headers ?? {}),
  }
  if (provider.apiKey.trim()) headers.Authorization = `Bearer ${provider.apiKey.trim()}`
  return headers
}

interface ToolCallState {
  id: string
  name: string
  started: boolean
  ended: boolean
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** 端点拒绝音频输入时追加给模型的提醒，避免模型在未收到音频时根据字幕上下文猜测 */
export const AUDIO_REJECTED_NOTICE =
  '[音频未送达] 当前端点拒绝了音频输入（HTTP 400）。尽管工具结果 JSON 中显示 attached=true（仅表示系统曾尝试附带），本次请求已移除音频，你实际上听不到任何音频内容。不要重复调用 read_media 读取同一段音频，也不要根据字幕上下文或已有字幕猜测音频内容；请如实说明无法读取音频，或改用字幕文本/截图等其他依据。'

/** 移除消息中的音频并追加「音频未送达」提醒（仅用于重试请求，不修改界面保存的消息） */
export function stripAudioWithNotice(messages: ChatMessage[]): ChatMessage[] {
  let changed = false
  const stripped = messages.map((message) => {
    let messageChanged = false
    const content: ContentPart[] = []
    for (const part of message.content) {
      if (part.type === 'audio') {
        messageChanged = true
        content.push({ type: 'text', text: AUDIO_REJECTED_NOTICE })
      } else if (part.type === 'tool_result' && (part.audios?.length ?? 0) > 0) {
        messageChanged = true
        const nextPart = { ...part, content: `${part.content}\n\n${AUDIO_REJECTED_NOTICE}` }
        delete nextPart.audios
        content.push(nextPart)
      } else {
        content.push(part)
      }
    }
    if (!messageChanged) return message
    changed = true
    return { ...message, content }
  })
  return changed ? stripped : messages
}

function messagesHaveMedia(messages: ChatMessage[]): boolean {
  return messages.some((message) =>
    message.content.some(
      (part) =>
        part.type === 'image' ||
        part.type === 'audio' ||
        part.type === 'video' ||
        (part.type === 'tool_result' &&
          ((part.images?.length ?? 0) > 0 ||
            (part.audios?.length ?? 0) > 0 ||
            (part.videos?.length ?? 0) > 0)),
    ),
  )
}

function messagesHaveToolMedia(messages: ChatMessage[]): boolean {
  return messages.some(
    (message) =>
      message.role === 'tool' &&
      message.content.some(
        (part) =>
          part.type === 'tool_result' &&
          ((part.images?.length ?? 0) > 0 ||
            (part.audios?.length ?? 0) > 0 ||
            (part.videos?.length ?? 0) > 0),
      ),
  )
}

export const openaiResponsesAdapter: ProviderAdapter = {
  async *streamChat(provider, model, request): AsyncGenerator<StreamEvent, void, void> {
    const url = `${trimBaseUrl(provider.baseUrl)}/responses`
    const hasAudio = request.messages.some((message) =>
      message.content.some(
        (part) =>
          part.type === 'audio' || (part.type === 'tool_result' && (part.audios?.length ?? 0) > 0),
      ),
    )
    const buildBody = (
      mediaMode: ToolMediaMode,
      messages: ChatMessage[],
    ): Record<string, unknown> => {
      const body: Record<string, unknown> = {
        model: model.model,
        instructions: request.system,
        input: toResponsesInput(messages, mediaMode),
        stream: true,
        max_output_tokens: model.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
        ...(model.temperature !== undefined ? { temperature: model.temperature } : {}),
        ...(model.topP !== undefined ? { top_p: model.topP } : {}),
        ...(model.extraBody ?? {}),
        ...(provider.extraBody ?? {}),
      }
      if (model.reasoningEffort || model.reasoningMode === 'pro') {
        const existing = asRecord(body.reasoning) ?? {}
        body.reasoning = {
          ...existing,
          ...(model.reasoningMode === 'pro' ? { mode: 'pro' } : {}),
          ...(model.reasoningEffort ? { effort: model.reasoningEffort } : {}),
        }
      }
      if (model.supportsTools !== false && request.tools.length) {
        body.tools = request.tools.map((tool) => ({
          type: 'function',
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        }))
      }
      return body
    }
    const post = async (mediaMode: ToolMediaMode, messages: ChatMessage[]): Promise<Response> => {
      try {
        return await fetch(url, {
          method: 'POST',
          headers: buildHeaders(provider),
          body: JSON.stringify(buildBody(mediaMode, messages)),
          signal: request.signal,
        })
      } catch (error) {
        throw normalizeFetchError(error)
      }
    }
    // 默认把工具媒体作为独立的 user 消息发送；若端点返回 400，则回退到
    // 新版 Responses API 的 function_call_output.output 内容数组格式重试一次。
    const postWithMediaModeRetry = async (messages: ChatMessage[]): Promise<Response> => {
      let resp = await post('user_message', messages)
      if (!resp.ok && resp.status === 400 && messagesHaveToolMedia(messages)) {
        await resp.text().catch(() => '')
        resp = await post('tool_output', messages)
      }
      return resp
    }

    let activeMessages = request.messages
    let response = await postWithMediaModeRetry(activeMessages)
    let audioRejectedDetail: string | undefined
    if (!response.ok && response.status === 400 && hasAudio) {
      // 端点拒绝音频（如不支持原生音频的 Codex 中转）：移除音频并明确提醒模型，避免其根据字幕上下文猜测。
      // 不静默回退到 Chat Completions：部分中转的 Chat 接口会丢弃 input_audio 并返回 200。
      const text = await response.text().catch(() => '')
      audioRejectedDetail = errorMessageFromBody(text) || response.statusText
      activeMessages = stripAudioWithNotice(activeMessages)
      response = await postWithMediaModeRetry(activeMessages)
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      const detail = errorMessageFromBody(text) || response.statusText
      const error = new Error(
        audioRejectedDetail
          ? `HTTP ${response.status}: ${detail}（音频输入被端点拒绝：${audioRejectedDetail}；移除音频重试后仍失败）`
          : `HTTP ${response.status}: ${detail}`,
      )
      // 部分端点/模型只在 Chat Completions 接受图片等内容块：不含音频时 Responses 400 回退尝试一次
      if (response.status === 400 && messagesHaveMedia(activeMessages)) {
        let yielded = false
        try {
          for await (const event of openaiChatAdapter.streamChat(provider, model, {
            ...request,
            messages: activeMessages,
          })) {
            yielded = true
            yield event
          }
          return
        } catch (fallbackError) {
          if (yielded) throw fallbackError
        }
      }
      throw error
    }
    if (!response.body) throw new Error('Empty response body')

    const toolCalls = new Map<number, ToolCallState>()
    let emittedText = false
    let stopReason = 'stop'

    for await (const event of parseSse(response.body)) {
      if (!event.data) continue
      if (event.data === '[DONE]') break
      let payload: Record<string, unknown>
      try {
        payload = JSON.parse(event.data) as Record<string, unknown>
      } catch {
        throw new Error(`Invalid SSE JSON: ${event.data.slice(0, 200)}`)
      }
      const type = (payload.type as string | undefined) ?? event.event ?? ''
      if (type === 'error' || type === 'response.failed') {
        const error = asRecord(payload.error)
        const responseError = asRecord(asRecord(payload.response)?.error)
        const message =
          (typeof payload.error === 'string' ? payload.error : undefined) ??
          (typeof error?.message === 'string' ? error.message : undefined) ??
          (typeof responseError?.message === 'string' ? responseError.message : undefined) ??
          'Responses API error'
        yield { type: 'error', message }
        return
      }
      if (type === 'response.output_text.delta') {
        if (typeof payload.delta === 'string' && payload.delta) {
          emittedText = true
          yield { type: 'text_delta', text: payload.delta }
        }
        continue
      }
      if (
        type === 'response.reasoning_summary_text.delta' ||
        type === 'response.reasoning_text.delta' ||
        type === 'response.reasoning_summary.delta'
      ) {
        if (typeof payload.delta === 'string' && payload.delta) {
          yield { type: 'reasoning_delta', text: payload.delta }
        }
        continue
      }
      if (type === 'response.output_item.added') {
        const index = Number(payload.output_index ?? 0)
        const item = asRecord(payload.item)
        if (item?.type === 'function_call') {
          const callId = String(item.call_id ?? item.id ?? `call_${index}`)
          const name = String(item.name ?? '')
          toolCalls.set(index, { id: callId, name, started: true, ended: false })
          yield { type: 'tool_call_start', index, id: callId, name }
        }
        continue
      }
      if (type === 'response.function_call_arguments.delta') {
        const index = Number(payload.output_index ?? 0)
        let entry = toolCalls.get(index)
        if (!entry) {
          entry = {
            id: String(payload.item_id ?? `call_${index}`),
            name: '',
            started: false,
            ended: false,
          }
          toolCalls.set(index, entry)
        }
        if (!entry.started) {
          entry.started = true
          yield { type: 'tool_call_start', index, id: entry.id, name: entry.name }
        }
        if (typeof payload.delta === 'string' && payload.delta) {
          yield { type: 'tool_call_delta', index, argumentsDelta: payload.delta }
        }
        continue
      }
      if (type === 'response.function_call_arguments.done') {
        const index = Number(payload.output_index ?? 0)
        const entry = toolCalls.get(index)
        if (entry && !entry.ended) {
          entry.ended = true
          yield { type: 'tool_call_end', index }
        }
        continue
      }
      if (type === 'response.output_item.done') {
        const index = Number(payload.output_index ?? 0)
        const item = asRecord(payload.item)
        if (item?.type === 'function_call') {
          const callId = String(item.call_id ?? item.id ?? `call_${index}`)
          const name = String(item.name ?? '')
          let entry = toolCalls.get(index)
          if (!entry) {
            entry = { id: callId, name, started: false, ended: false }
            toolCalls.set(index, entry)
          }
          const changed = entry.id !== callId || (name && entry.name !== name)
          entry.id = callId
          if (name) entry.name = name
          if (!entry.started || changed) {
            entry.started = true
            yield { type: 'tool_call_start', index, id: callId, name: entry.name }
          }
          if (!entry.ended) {
            entry.ended = true
            yield { type: 'tool_call_end', index }
          }
        }
        continue
      }
      if (type === 'response.completed' || type === 'response.incomplete') {
        const completed = asRecord(payload.response)
        const usage = asRecord(completed?.usage)
        if (usage) {
          const inputTokens =
            typeof usage.input_tokens === 'number' ? usage.input_tokens : undefined
          const outputTokens =
            typeof usage.output_tokens === 'number' ? usage.output_tokens : undefined
          if (inputTokens !== undefined || outputTokens !== undefined) {
            yield { type: 'usage', inputTokens, outputTokens }
          }
        }
        const output = completed?.output
        if (Array.isArray(output)) {
          for (let index = 0; index < output.length; index += 1) {
            const item = asRecord(output[index])
            if (!item) continue
            if (item.type === 'function_call') {
              if (toolCalls.has(index)) continue
              const callId = String(item.call_id ?? item.id ?? `call_${index}`)
              const name = String(item.name ?? '')
              const args =
                typeof item.arguments === 'string'
                  ? item.arguments
                  : JSON.stringify(item.arguments ?? {})
              toolCalls.set(index, { id: callId, name, started: true, ended: true })
              yield { type: 'tool_call_start', index, id: callId, name }
              if (args) yield { type: 'tool_call_delta', index, argumentsDelta: args }
              yield { type: 'tool_call_end', index }
            } else if (item.type === 'message' && !emittedText) {
              const content = Array.isArray(item.content) ? item.content : []
              for (const rawPart of content) {
                const part = asRecord(rawPart)
                if (part?.type === 'output_text' && typeof part.text === 'string' && part.text) {
                  emittedText = true
                  yield { type: 'text_delta', text: part.text }
                }
              }
            }
          }
        }
        stopReason = toolCalls.size > 0 ? 'tool_calls' : 'stop'
        break
      }
    }
    for (const [index, entry] of toolCalls) {
      if (entry.started && !entry.ended) {
        entry.ended = true
        yield { type: 'tool_call_end', index }
      }
    }
    yield { type: 'done', stopReason }
  },

  async listModels(provider) {
    return await fetchOpenAiCompatibleModels(provider)
  },

  async testConnection(provider, model) {
    const base = trimBaseUrl(provider.baseUrl)
    if (!base) return { ok: false, message: 'Base URL is empty' }
    if (!model.model.trim()) return { ok: false, message: 'Model ID is empty' }
    try {
      const response = await fetch(`${base}/models`, { headers: buildHeaders(provider) })
      if (response.ok) return { ok: true, message: 'Connected (GET /models succeeded)' }
      if (response.status !== 404 && response.status !== 405) {
        const text = await response.text().catch(() => '')
        return {
          ok: false,
          message: `HTTP ${response.status}: ${errorMessageFromBody(text) || response.statusText}`,
        }
      }
    } catch {
      // 某些端点不提供 GET /models，退化为 POST 最小请求探测
    }
    try {
      const response = await fetch(`${base}/responses`, {
        method: 'POST',
        headers: buildHeaders(provider),
        body: JSON.stringify({
          model: model.model,
          input: 'ping',
          max_output_tokens: 1,
          stream: false,
        }),
      })
      if (response.ok) return { ok: true, message: 'Connected (POST /responses succeeded)' }
      const text = await response.text().catch(() => '')
      return {
        ok: false,
        message: `HTTP ${response.status}: ${errorMessageFromBody(text) || response.statusText}`,
      }
    } catch (error) {
      const normalized = normalizeFetchError(error)
      return { ok: false, message: normalized.message }
    }
  },
}

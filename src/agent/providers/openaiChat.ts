/**
 * OpenAI Chat Completions 适配器（基线协议）。
 * 覆盖 OpenAI 与绝大多数 OpenAI 兼容端点（DeepSeek / Gemini 兼容端点 / OpenRouter /
 * Ollama / LM Studio / vLLM 等）。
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
import { parseSse } from './sse'

export function trimBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '')
}

function errorMessageFromBody(text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string }
    if (typeof parsed.error === 'string') return parsed.error
    if (parsed.error && typeof parsed.error === 'object' && parsed.error.message)
      return parsed.error.message
    if (typeof parsed.message === 'string') return parsed.message
  } catch {
    // 非 JSON 错误体
  }
  return text.trim().slice(0, 500)
}

export function normalizeFetchError(error: unknown): Error {
  if (error instanceof Error && error.name === 'AbortError') return error
  const message = error instanceof Error ? error.message : String(error)
  return new Error(
    `Network request failed: ${message}. 请检查网络连接、Base URL，或供应商是否允许浏览器跨域（CORS）访问。`,
  )
}

function imageDataUrl(image: ImagePart): string {
  return `data:${image.mimeType};base64,${image.data}`
}

export interface OpenAiContentOptions {
  /** 视频内容块字段：video_url（OpenRouter/Qwen/vLLM 等默认）或 input_video（部分兼容端点） */
  videoInputFormat?: 'video_url' | 'input_video'
}

function imageBlock(image: ImagePart): Record<string, unknown> {
  return {
    type: 'image_url',
    image_url: { url: imageDataUrl(image), ...(image.detail ? { detail: image.detail } : {}) },
  }
}

function audioBlock(audio: AudioPart): Record<string, unknown> {
  return {
    type: 'input_audio',
    input_audio: { data: audio.data, format: audio.format },
  }
}

function videoBlock(video: VideoPart, options?: OpenAiContentOptions): Record<string, unknown> {
  const url = `data:${video.mimeType};base64,${video.data}`
  if (options?.videoInputFormat === 'input_video') {
    return { type: 'input_video', input_video: { url } }
  }
  return { type: 'video_url', video_url: { url } }
}

function convertUserContent(
  parts: ContentPart[],
  options?: OpenAiContentOptions,
): string | Array<Record<string, unknown>> {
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
  if (texts) content.push({ type: 'text', text: texts })
  for (const image of images) content.push(imageBlock(image))
  for (const audio of audios) content.push(audioBlock(audio))
  for (const video of videos) content.push(videoBlock(video, options))
  return content
}

function toolMediaUserContent(
  images: ImagePart[],
  audios: AudioPart[],
  videos: VideoPart[],
  options?: OpenAiContentOptions,
): Record<string, unknown> {
  const onlyImages = images.length > 0 && audios.length === 0 && videos.length === 0
  const onlyAudioVideo = images.length === 0 && (audios.length > 0 || videos.length > 0)
  const label = onlyImages
    ? '工具返回的截图如下：'
    : onlyAudioVideo
      ? '工具返回的音视频数据如下：'
      : '工具返回的多媒体数据如下：'
  return {
    role: 'user',
    content: [
      { type: 'text', text: label },
      ...images.map(imageBlock),
      ...audios.map(audioBlock),
      ...videos.map((video) => videoBlock(video, options)),
    ],
  }
}

/** 内部消息 → OpenAI Chat Completions messages（导出供测试） */
export function toOpenAiMessages(
  messages: ChatMessage[],
  options?: OpenAiContentOptions,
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
      output.push({ role: 'user', content: convertUserContent(message.content, options) })
      continue
    }
    if (message.role === 'assistant') {
      const text = message.content
        .filter((part): part is Extract<ContentPart, { type: 'text' }> => part.type === 'text')
        .map((part) => part.text)
        .join('')
      const toolCalls = message.content
        .filter(
          (part): part is Extract<ContentPart, { type: 'tool_call' }> => part.type === 'tool_call',
        )
        .map((part) => ({
          id: part.id,
          type: 'function',
          function: { name: part.name, arguments: part.arguments || '{}' },
        }))
      const entry: Record<string, unknown> = {
        role: 'assistant',
        content: text || (toolCalls.length ? null : ''),
      }
      if (toolCalls.length) entry.tool_calls = toolCalls
      output.push(entry)
      continue
    }
    // tool 消息：每个 tool_result 对应一条 role: tool；图片/音频/视频退化为紧随其后的 user 消息
    const pendingImages: ImagePart[] = []
    const pendingAudios: AudioPart[] = []
    const pendingVideos: VideoPart[] = []
    for (const part of message.content) {
      if (part.type !== 'tool_result') continue
      output.push({ role: 'tool', tool_call_id: part.toolCallId, content: part.content })
      if (part.images?.length) pendingImages.push(...part.images)
      if (part.audios?.length) pendingAudios.push(...part.audios)
      if (part.videos?.length) pendingVideos.push(...part.videos)
    }
    if (pendingImages.length || pendingAudios.length || pendingVideos.length) {
      output.push(toolMediaUserContent(pendingImages, pendingAudios, pendingVideos, options))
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

export const openaiChatAdapter: ProviderAdapter = {
  async *streamChat(provider, model, request): AsyncGenerator<StreamEvent, void, void> {
    const url = `${trimBaseUrl(provider.baseUrl)}/chat/completions`
    const body: Record<string, unknown> = {
      model: model.model,
      messages: [
        { role: 'system', content: request.system },
        ...toOpenAiMessages(request.messages, { videoInputFormat: model.videoInputFormat }),
      ],
      stream: true,
      max_tokens: model.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
      ...(model.temperature !== undefined ? { temperature: model.temperature } : {}),
      ...(model.topP !== undefined ? { top_p: model.topP } : {}),
      ...(model.reasoningEffort ? { reasoning_effort: model.reasoningEffort } : {}),
      ...(model.extraBody ?? {}),
      ...(provider.extraBody ?? {}),
    }
    if (model.supportsTools !== false && request.tools.length) {
      body.tools = request.tools.map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }))
    }
    if (provider.supportsStreamOptions !== false) {
      body.stream_options = { include_usage: true }
    }

    let response: Response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: buildHeaders(provider),
        body: JSON.stringify(body),
        signal: request.signal,
      })
    } catch (error) {
      throw normalizeFetchError(error)
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw new Error(
        `HTTP ${response.status}: ${errorMessageFromBody(text) || response.statusText}`,
      )
    }
    if (!response.body) throw new Error('Empty response body')

    let finishReason: string | null = null
    let sawDone = false
    const toolIndexes = new Set<number>()
    const endedToolIndexes = new Set<number>()

    for await (const event of parseSse(response.body)) {
      const data = event.data
      if (!data) continue
      if (data === '[DONE]') {
        sawDone = true
        break
      }
      let payload: Record<string, unknown>
      try {
        payload = JSON.parse(data) as Record<string, unknown>
      } catch {
        throw new Error(`Invalid SSE JSON: ${data.slice(0, 200)}`)
      }
      const error = payload.error as { message?: string } | string | undefined
      if (error) {
        yield {
          type: 'error',
          message: typeof error === 'string' ? error : (error.message ?? 'Provider error'),
        }
        return
      }
      if (payload.usage && typeof payload.usage === 'object') {
        const usage = payload.usage as { prompt_tokens?: number; completion_tokens?: number }
        yield {
          type: 'usage',
          inputTokens: usage.prompt_tokens,
          outputTokens: usage.completion_tokens,
        }
      }
      const choices = payload.choices as
        | Array<{
            delta?: {
              content?: string | null
              reasoning_content?: string | null
              reasoning?: string | null
              tool_calls?: Array<{
                index?: number
                id?: string
                function?: { name?: string; arguments?: string }
              }>
            }
            finish_reason?: string | null
          }>
        | undefined
      const choice = choices?.[0]
      if (!choice) continue
      if (choice.finish_reason) finishReason = choice.finish_reason
      const delta = choice.delta
      if (!delta) continue
      if (typeof delta.content === 'string' && delta.content) {
        yield { type: 'text_delta', text: delta.content }
      }
      const reasoning = delta.reasoning_content ?? delta.reasoning
      if (typeof reasoning === 'string' && reasoning) {
        yield { type: 'reasoning_delta', text: reasoning }
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const call of delta.tool_calls) {
          const index = call.index ?? 0
          if (!toolIndexes.has(index)) {
            toolIndexes.add(index)
            yield {
              type: 'tool_call_start',
              index,
              id: call.id ?? `call_${index}`,
              name: call.function?.name ?? '',
            }
          } else if (call.function?.name) {
            // 个别兼容实现把 name 放在后续 chunk：重新声明让循环补全名称
            yield {
              type: 'tool_call_start',
              index,
              id: call.id ?? '',
              name: call.function.name,
            }
          }
          if (call.function?.arguments) {
            yield { type: 'tool_call_delta', index, argumentsDelta: call.function.arguments }
          }
        }
      }
    }
    for (const index of toolIndexes) {
      if (endedToolIndexes.has(index)) continue
      endedToolIndexes.add(index)
      yield { type: 'tool_call_end', index }
    }
    yield {
      type: 'done',
      stopReason: sawDone ? (finishReason ?? 'stop') : (finishReason ?? 'stop'),
    }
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
      if (response.ok) {
        return { ok: true, message: 'Connected (GET /models succeeded)' }
      }
      if (response.status !== 404 && response.status !== 405) {
        const text = await response.text().catch(() => '')
        return {
          ok: false,
          message: `HTTP ${response.status}: ${errorMessageFromBody(text) || response.statusText}`,
        }
      }
      // /models 不存在：退回最小 chat 请求
      const probe = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: buildHeaders(provider),
        body: JSON.stringify({
          model: model.model,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 1,
          stream: false,
        }),
      })
      if (probe.ok) return { ok: true, message: 'Connected (minimal chat request succeeded)' }
      const text = await probe.text().catch(() => '')
      return {
        ok: false,
        message: `HTTP ${probe.status}: ${errorMessageFromBody(text) || probe.statusText}`,
      }
    } catch (error) {
      return { ok: false, message: normalizeFetchError(error).message }
    }
  },
}

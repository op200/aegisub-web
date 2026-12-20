/**
 * Anthropic Messages API 适配器。
 * - system 顶层字段；内容块 text / thinking / tool_use / tool_result / image
 * - 浏览器直连附加 anthropic-dangerous-direct-browser-access: true
 * - 工具结果放在 user 消息的 tool_result 块中；thinking 块带 signature 原样回传
 */
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  type ChatMessage,
  type ContentPart,
  type ImagePart,
  type ProviderAdapter,
  type ProviderConfig,
  type StreamEvent,
} from '../types'
import { fetchAnthropicModels } from './modelsList'
import { normalizeFetchError, trimBaseUrl } from './openaiChat'
import { parseSse } from './sse'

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

function imageBlock(image: ImagePart): Record<string, unknown> {
  return {
    type: 'image',
    source: { type: 'base64', media_type: image.mimeType, data: image.data },
  }
}

function toolResultBlock(
  part: Extract<ContentPart, { type: 'tool_result' }>,
): Record<string, unknown> {
  const skippedMedia = [
    ...(part.audios?.length
      ? [`[${part.audios.length} 段音频未发送：Anthropic Messages 协议不支持音频输入]`]
      : []),
    ...(part.videos?.length
      ? [`[${part.videos.length} 段视频未发送：Anthropic Messages 协议不支持视频输入]`]
      : []),
  ]
  if (part.images?.length || skippedMedia.length) {
    return {
      type: 'tool_result',
      tool_use_id: part.toolCallId,
      is_error: part.isError === true,
      content: [
        { type: 'text', text: [part.content, ...skippedMedia].join('\n') },
        ...(part.images ?? []).map((image) => imageBlock(image)),
      ],
    }
  }
  return {
    type: 'tool_result',
    tool_use_id: part.toolCallId,
    ...(part.isError ? { is_error: true } : {}),
    content: part.content,
  }
}

function parseToolInput(argumentsText: string): Record<string, unknown> {
  if (!argumentsText.trim()) return {}
  try {
    const parsed = JSON.parse(argumentsText) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

/** 内部消息 → Anthropic messages（导出供测试；system 由调用方单独放入顶层字段） */
export function toAnthropicMessages(
  messages: ChatMessage[],
): Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> {
  const output: Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> = []
  const push = (role: 'user' | 'assistant', blocks: Array<Record<string, unknown>>) => {
    if (!blocks.length) return
    const last = output[output.length - 1]
    if (last && last.role === role) last.content.push(...blocks)
    else output.push({ role, content: blocks })
  }
  for (const message of messages) {
    if (message.role === 'system') {
      // 历史中的 system 上下文块（功能介绍 / 压缩摘要）作为 user 文本保留在历史里，只出现一次
      const text = message.content
        .filter((part): part is Extract<ContentPart, { type: 'text' }> => part.type === 'text')
        .map((part) => part.text)
        .join('\n')
      if (text) push('user', [{ type: 'text', text }])
      continue
    }
    if (message.role === 'user') {
      const blocks: Array<Record<string, unknown>> = []
      for (const part of message.content) {
        if (part.type === 'text' && part.text) blocks.push({ type: 'text', text: part.text })
        else if (part.type === 'image') blocks.push(imageBlock(part.image))
        else if (part.type === 'audio') {
          blocks.push({
            type: 'text',
            text: `[音频片段 ${part.audio.mimeType} 未发送：Anthropic Messages 协议不支持音频输入]`,
          })
        } else if (part.type === 'video') {
          blocks.push({
            type: 'text',
            text: `[视频片段 ${part.video.mimeType} 未发送：Anthropic Messages 协议不支持视频输入]`,
          })
        }
      }
      push('user', blocks)
      continue
    }
    if (message.role === 'assistant') {
      const blocks: Array<Record<string, unknown>> = []
      for (const part of message.content) {
        if (part.type === 'text' && part.text) blocks.push({ type: 'text', text: part.text })
        else if (part.type === 'reasoning' && part.signature) {
          blocks.push({ type: 'thinking', thinking: part.text, signature: part.signature })
        } else if (part.type === 'tool_call') {
          blocks.push({
            type: 'tool_use',
            id: part.id,
            name: part.name,
            input: parseToolInput(part.arguments),
          })
        }
      }
      push('assistant', blocks)
      continue
    }
    // tool 消息 → user 消息里的 tool_result 块
    const blocks: Array<Record<string, unknown>> = []
    for (const part of message.content) {
      if (part.type === 'tool_result') blocks.push(toolResultBlock(part))
    }
    push('user', blocks)
  }
  return output
}

function buildHeaders(provider: ProviderConfig): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    'anthropic-version': '2023-06-01',
    'anthropic-dangerous-direct-browser-access': 'true',
    ...(provider.headers ?? {}),
    ...(provider.apiKey.trim() ? { 'x-api-key': provider.apiKey.trim() } : {}),
  }
}

function mapStopReason(reason: string | null | undefined): string {
  if (reason === 'end_turn' || reason === 'stop_sequence') return 'stop'
  if (reason === 'tool_use') return 'tool_calls'
  if (reason === 'max_tokens') return 'length'
  return reason ?? 'stop'
}

export const anthropicAdapter: ProviderAdapter = {
  async *streamChat(provider, model, request): AsyncGenerator<StreamEvent, void, void> {
    const url = `${trimBaseUrl(provider.baseUrl)}/messages`
    const body: Record<string, unknown> = {
      model: model.model,
      max_tokens: model.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
      system: request.system,
      messages: toAnthropicMessages(request.messages),
      stream: true,
      ...(model.temperature !== undefined ? { temperature: model.temperature } : {}),
      ...(model.topP !== undefined ? { top_p: model.topP } : {}),
      ...(model.extraBody ?? {}),
      ...(provider.extraBody ?? {}),
    }
    if (model.reasoningEffort) {
      const existing =
        body.output_config &&
        typeof body.output_config === 'object' &&
        !Array.isArray(body.output_config)
          ? (body.output_config as Record<string, unknown>)
          : {}
      body.output_config = { ...existing, effort: model.reasoningEffort }
    }
    if (model.supportsTools !== false && request.tools.length) {
      body.tools = request.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
      }))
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

    const blocks = new Map<number, { type: string; signature: string }>()
    const toolIndexes = new Set<number>()
    let stopReason: string | null = null

    for await (const event of parseSse(response.body)) {
      if (!event.data) continue
      let payload: Record<string, unknown>
      try {
        payload = JSON.parse(event.data) as Record<string, unknown>
      } catch {
        throw new Error(`Invalid SSE JSON: ${event.data.slice(0, 200)}`)
      }
      const type = (payload.type as string | undefined) ?? event.event ?? ''
      if (type === 'error') {
        const error = payload.error as { message?: string } | undefined
        yield { type: 'error', message: error?.message ?? 'Anthropic API error' }
        return
      }
      if (type === 'message_start') {
        const message = payload.message as { usage?: { input_tokens?: number } } | undefined
        if (message?.usage?.input_tokens !== undefined) {
          yield { type: 'usage', inputTokens: message.usage.input_tokens }
        }
        continue
      }
      if (type === 'content_block_start') {
        const index = Number(payload.index ?? 0)
        const block = payload.content_block as
          | { type?: string; id?: string; name?: string }
          | undefined
        const blockType = block?.type ?? 'text'
        blocks.set(index, { type: blockType, signature: '' })
        if (blockType === 'tool_use') {
          toolIndexes.add(index)
          yield {
            type: 'tool_call_start',
            index,
            id: block?.id ?? `call_${index}`,
            name: block?.name ?? '',
          }
        }
        continue
      }
      if (type === 'content_block_delta') {
        const index = Number(payload.index ?? 0)
        const delta = payload.delta as
          | {
              type?: string
              text?: string
              thinking?: string
              partial_json?: string
              signature?: string
            }
          | undefined
        if (!delta) continue
        if (delta.type === 'text_delta' && delta.text) {
          yield { type: 'text_delta', text: delta.text }
        } else if (delta.type === 'thinking_delta' && delta.thinking) {
          yield { type: 'reasoning_delta', text: delta.thinking }
        } else if (delta.type === 'signature_delta' && delta.signature) {
          const block = blocks.get(index)
          if (block) block.signature += delta.signature
        } else if (delta.type === 'input_json_delta' && delta.partial_json) {
          yield { type: 'tool_call_delta', index, argumentsDelta: delta.partial_json }
        }
        continue
      }
      if (type === 'content_block_stop') {
        const index = Number(payload.index ?? 0)
        const block = blocks.get(index)
        if (block?.type === 'tool_use') {
          toolIndexes.delete(index)
          yield { type: 'tool_call_end', index }
        } else if (block?.type === 'thinking' && block.signature) {
          yield { type: 'reasoning_signature', signature: block.signature }
        }
        blocks.delete(index)
        continue
      }
      if (type === 'message_delta') {
        const delta = payload.delta as { stop_reason?: string | null } | undefined
        if (delta?.stop_reason) stopReason = delta.stop_reason
        const usage = payload.usage as { output_tokens?: number } | undefined
        if (usage?.output_tokens !== undefined) {
          yield { type: 'usage', outputTokens: usage.output_tokens }
        }
        continue
      }
      if (type === 'message_stop') {
        yield { type: 'done', stopReason: mapStopReason(stopReason) }
        return
      }
    }
    yield { type: 'done', stopReason: mapStopReason(stopReason) }
  },

  async listModels(provider) {
    return await fetchAnthropicModels(provider)
  },

  async testConnection(provider, model) {
    const base = trimBaseUrl(provider.baseUrl)
    if (!base) return { ok: false, message: 'Base URL is empty' }
    if (!model.model.trim()) return { ok: false, message: 'Model ID is empty' }
    try {
      const response = await fetch(`${base}/messages`, {
        method: 'POST',
        headers: buildHeaders(provider),
        body: JSON.stringify({
          model: model.model,
          max_tokens: 1,
          messages: [{ role: 'user', content: 'ping' }],
        }),
      })
      if (response.ok) return { ok: true, message: 'Connected (POST /messages succeeded)' }
      const text = await response.text().catch(() => '')
      return {
        ok: false,
        message: `HTTP ${response.status}: ${errorMessageFromBody(text) || response.statusText}`,
      }
    } catch (error) {
      return { ok: false, message: normalizeFetchError(error).message }
    }
  },
}

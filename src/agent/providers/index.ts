import type { ModelConfig, Protocol, ProviderAdapter, ProviderConfig } from '../types'
import { anthropicAdapter } from './anthropic'
import { openaiChatAdapter } from './openaiChat'
import { openaiResponsesAdapter } from './openaiResponses'

export const PROVIDER_ADAPTERS: Record<Protocol, ProviderAdapter> = {
  'openai-chat': openaiChatAdapter,
  'openai-responses': openaiResponsesAdapter,
  'anthropic-messages': anthropicAdapter,
}

export function getAdapter(protocol: Protocol): ProviderAdapter {
  return PROVIDER_ADAPTERS[protocol] ?? openaiChatAdapter
}

/** 协议级音视频传输能力（与具体模型能力相乘得到最终有效能力） */
export interface ProtocolMediaCapabilities {
  audio: boolean
  /** direct=可发送视频内容块；frames=需以采样帧图+音频等价传递；false=不支持 */
  video: 'direct' | 'frames' | false
}

export function getProtocolMediaCapabilities(protocol: Protocol): ProtocolMediaCapabilities {
  if (protocol === 'openai-responses') return { audio: true, video: 'frames' }
  if (protocol === 'anthropic-messages') return { audio: false, video: false }
  return { audio: true, video: 'direct' }
}

export function findProvider(config: { providers: ProviderConfig[] }, id: string) {
  return config.providers.find((provider) => provider.id === id) ?? null
}

export function findModel(config: { models: ModelConfig[] }, id: string) {
  return config.models.find((model) => model.id === id) ?? null
}

export { anthropicAdapter, openaiChatAdapter, openaiResponsesAdapter }

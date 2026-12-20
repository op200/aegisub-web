/**
 * OpenAI 兼容 GET /v1/models 与 Anthropic GET /v1/models 的模型列表拉取与元数据补全。
 * - 标准响应：{ object:'list', data:[{ id, object:'model', created, owned_by }] }
 * - 兼容扩展字段：context_length / architecture.input_modalities / supported_parameters（OpenRouter）、
 *   context_window / max_output_tokens / capabilities（部分网关）、{ models:[...] } 或顶层数组
 * - 端点未提供元数据时按内置目录（GPT-6.2 Sol / GPT-6.3 Astra 等）与名称启发式补全
 */
import type { ProviderConfig, RemoteModelInfo } from '../types'

export interface ModelCatalogEntry {
  label: string
  contextWindow: number
  maxOutputTokens: number
  supportsTools: boolean
  supportsVision: boolean
  supportsAudio: boolean
  supportsVideo: boolean
  reasoning: boolean
  reasoningEfforts?: string[]
}

const GPT_6_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

/** 内置模型目录（键为规范化后的模型 id；顺序即下拉排序优先级） */
export const MODEL_CATALOG: Record<string, ModelCatalogEntry> = {
  'gpt-6.2-sol': {
    label: 'GPT-6.2 Sol',
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
    supportsTools: true,
    supportsVision: true,
    supportsAudio: false,
    supportsVideo: false,
    reasoning: true,
    reasoningEfforts: GPT_6_EFFORTS,
  },
  'gpt-6.3-astra': {
    label: 'GPT-6.3 Astra',
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
    supportsTools: true,
    supportsVision: true,
    supportsAudio: true,
    supportsVideo: true,
    reasoning: true,
    reasoningEfforts: GPT_6_EFFORTS,
  },
  'gpt-6.2-astra': {
    label: 'GPT-6.2 Astra',
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
    supportsTools: true,
    supportsVision: true,
    supportsAudio: false,
    supportsVideo: false,
    reasoning: true,
    reasoningEfforts: GPT_6_EFFORTS,
  },
  'gemini-2.5-flash': {
    label: 'Gemini 2.5 Flash',
    contextWindow: 1_000_000,
    maxOutputTokens: 8192,
    supportsTools: true,
    supportsVision: true,
    supportsAudio: true,
    supportsVideo: false,
    reasoning: true,
  },
  'gemini-2.5-pro': {
    label: 'Gemini 2.5 Pro',
    contextWindow: 1_000_000,
    maxOutputTokens: 8192,
    supportsTools: true,
    supportsVision: true,
    supportsAudio: true,
    supportsVideo: false,
    reasoning: true,
  },
  'claude-sonnet-4-5': {
    label: 'Claude Sonnet 4.5',
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    supportsTools: true,
    supportsVision: true,
    supportsAudio: false,
    supportsVideo: false,
    reasoning: true,
  },
  'claude-haiku-4-5': {
    label: 'Claude Haiku 4.5',
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    supportsTools: true,
    supportsVision: true,
    supportsAudio: false,
    supportsVideo: false,
    reasoning: true,
  },
  'deepseek-chat': {
    label: 'DeepSeek Chat',
    contextWindow: 64_000,
    maxOutputTokens: 8192,
    supportsTools: true,
    supportsVision: false,
    supportsAudio: false,
    supportsVideo: false,
    reasoning: false,
  },
  'deepseek-reasoner': {
    label: 'DeepSeek Reasoner',
    contextWindow: 64_000,
    maxOutputTokens: 8192,
    supportsTools: true,
    supportsVision: false,
    supportsAudio: false,
    supportsVideo: false,
    reasoning: true,
  },
  'qwen3.8-omni-flash': {
    label: 'Qwen3.8 Omni Flash',
    contextWindow: 1_000_000,
    maxOutputTokens: 8192,
    supportsTools: true,
    supportsVision: true,
    supportsAudio: true,
    supportsVideo: true,
    reasoning: true,
  },
  'qwen-plus': {
    label: 'Qwen Plus',
    contextWindow: 128_000,
    maxOutputTokens: 8192,
    supportsTools: true,
    supportsVision: false,
    supportsAudio: false,
    supportsVideo: false,
    reasoning: true,
  },
  'qwen-max': {
    label: 'Qwen Max',
    contextWindow: 32_000,
    maxOutputTokens: 8192,
    supportsTools: true,
    supportsVision: false,
    supportsAudio: false,
    supportsVideo: false,
    reasoning: true,
  },
  'glm-4-flash': {
    label: 'GLM-4 Flash',
    contextWindow: 128_000,
    maxOutputTokens: 8192,
    supportsTools: true,
    supportsVision: false,
    supportsAudio: false,
    supportsVideo: false,
    reasoning: false,
  },
  'moonshot-v1-8k': {
    label: 'Moonshot v1 8k',
    contextWindow: 8192,
    maxOutputTokens: 8192,
    supportsTools: true,
    supportsVision: false,
    supportsAudio: false,
    supportsVideo: false,
    reasoning: false,
  },
}

const CATALOG_ORDER = Object.keys(MODEL_CATALOG)

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value.filter((item): item is string => typeof item === 'string')
  return items.length ? items : undefined
}

function asStringList(value: unknown): string[] | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed ? [trimmed] : undefined
  }
  if (!Array.isArray(value)) return undefined
  const items = value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean)
  return items.length ? items : undefined
}

/** 去掉 OpenRouter 等 provider/ 前缀与 :free 等变体后缀，便于查内置目录 */
export function normalizeModelId(id: string): string {
  const trimmed = id.trim()
  const withoutProvider = trimmed.includes('/')
    ? trimmed.slice(trimmed.lastIndexOf('/') + 1)
    : trimmed
  return withoutProvider.replace(/:(free|beta|extended|exacto|nitro|online)$/i, '')
}

function lookupCatalog(id: string): ModelCatalogEntry | undefined {
  const base = normalizeModelId(id).toLowerCase()
  return (
    MODEL_CATALOG[base] ??
    MODEL_CATALOG[base.replace(/\./g, '-')] ??
    MODEL_CATALOG[base.replace(/-/g, '.')]
  )
}

const ACRONYMS: Record<string, string> = {
  gpt: 'GPT',
  glm: 'GLM',
  vl: 'VL',
  llm: 'LLM',
  ai: 'AI',
  tts: 'TTS',
  api: 'API',
}

const DISPLAY_WORDS: Record<string, string> = {
  sol: 'Sol',
  astra: 'Astra',
  luna: 'Luna',
  terra: 'Terra',
  omni: 'Omni',
  flash: 'Flash',
  pro: 'Pro',
  max: 'Max',
  mini: 'mini',
  nano: 'nano',
  vision: 'Vision',
  reasoner: 'Reasoner',
  chat: 'Chat',
  coder: 'Coder',
  sonnet: 'Sonnet',
  haiku: 'Haiku',
  opus: 'Opus',
  claude: 'Claude',
  gemini: 'Gemini',
  qwen: 'Qwen',
  deepseek: 'DeepSeek',
  llama: 'Llama',
  mistral: 'Mistral',
  kimi: 'Kimi',
  moonshot: 'Moonshot',
  plus: 'Plus',
  turbo: 'Turbo',
  instruct: 'Instruct',
  thinking: 'Thinking',
}

/** 由模型 id 生成可读的显示名（如 gpt-6.2-sol → GPT 6.2 Sol） */
export function prettifyModelLabel(id: string): string {
  const base = normalizeModelId(id)
  if (!base) return id
  return base
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((token) => {
      const lower = token.toLowerCase()
      if (ACRONYMS[lower]) return ACRONYMS[lower]
      if (DISPLAY_WORDS[lower]) return DISPLAY_WORDS[lower]
      if (/^v\d/i.test(token)) return token.toUpperCase()
      if (/^\d+(\.\d+)*$/.test(token)) return token
      return token.charAt(0).toUpperCase() + token.slice(1)
    })
    .join(' ')
}

function heuristicMetadata(id: string): ModelCatalogEntry {
  const lower = id.toLowerCase()
  const supportsVision =
    /(vision|omni|gpt-4o|gpt-4\.1|gpt-4\.5|gpt-5|gpt-6|gemini|claude|qwen.*(vl|omni)|llava|pixtral|internvl|glm-4v|glm-4\.5v|kimi.*vision|grok.*vision)/.test(
      lower,
    )
  const supportsAudio = /(audio|omni)/.test(lower)
  const supportsVideo = /(omni|video)/.test(lower)
  const reasoning =
    /(reasoner|thinking|o[1-4](\b|-)|gpt-6|gpt-5|claude.*(opus|sonnet).*4|gemini.*(pro|flash)|qwq)/.test(
      lower,
    )
  return {
    label: prettifyModelLabel(id),
    contextWindow: 128_000,
    maxOutputTokens: 8192,
    supportsTools: true,
    supportsVision,
    supportsAudio,
    supportsVideo,
    reasoning,
  }
}

function pickBool(value: boolean | undefined, fallback: boolean): boolean {
  return value === undefined ? fallback : value
}

/** 合并内置目录、名称启发式与端点返回的元数据（端点显式字段优先） */
export function resolveModelMetadata(
  id: string,
  hints: Partial<RemoteModelInfo> = {},
): RemoteModelInfo {
  const catalog = lookupCatalog(id)
  const heuristic = heuristicMetadata(id)
  const label =
    hints.label && hints.label.trim() && hints.label.trim() !== id
      ? hints.label.trim()
      : (catalog?.label ?? heuristic.label)
  const reasoningEfforts = hints.reasoningEfforts?.length
    ? hints.reasoningEfforts
    : catalog?.reasoningEfforts
  return {
    id,
    label,
    ...(hints.created !== undefined ? { created: hints.created } : {}),
    ...(hints.ownedBy ? { ownedBy: hints.ownedBy } : {}),
    contextWindow: hints.contextWindow ?? catalog?.contextWindow ?? heuristic.contextWindow,
    maxOutputTokens: hints.maxOutputTokens ?? catalog?.maxOutputTokens ?? heuristic.maxOutputTokens,
    supportsTools: pickBool(hints.supportsTools, catalog?.supportsTools ?? heuristic.supportsTools),
    supportsVision: pickBool(
      hints.supportsVision,
      catalog?.supportsVision ?? heuristic.supportsVision,
    ),
    supportsAudio: pickBool(hints.supportsAudio, catalog?.supportsAudio ?? heuristic.supportsAudio),
    supportsVideo: pickBool(hints.supportsVideo, catalog?.supportsVideo ?? heuristic.supportsVideo),
    reasoning: pickBool(hints.reasoning, catalog?.reasoning ?? heuristic.reasoning),
    ...(reasoningEfforts?.length ? { reasoningEfforts: [...reasoningEfforts] } : {}),
    known: Boolean(catalog),
  }
}

function extractInputModalities(item: Record<string, unknown>): string[] | undefined {
  const architecture = asRecord(item.architecture)
  const fromArch =
    asStringArray(architecture?.input_modalities) ?? asStringArray(architecture?.modalities)
  if (fromArch) return fromArch.map((value) => value.toLowerCase())
  const modalities = item.modalities
  if (Array.isArray(modalities)) {
    const list = asStringArray(modalities)
    if (list) return list.map((value) => value.toLowerCase())
  }
  const modalObject = asRecord(modalities)
  const fromObject = asStringArray(modalObject?.input)
  if (fromObject) return fromObject.map((value) => value.toLowerCase())
  const inputModalities = asStringArray(item.input_modalities)
  if (inputModalities) return inputModalities.map((value) => value.toLowerCase())
  return undefined
}

function parseModelItem(raw: unknown): RemoteModelInfo | null {
  if (typeof raw === 'string') {
    const id = raw.trim()
    return id ? resolveModelMetadata(id) : null
  }
  const item = asRecord(raw)
  if (!item) return null
  const id = [item.id, item.model, item.name, item.slug]
    .find((value): value is string => typeof value === 'string' && value.trim().length > 0)
    ?.trim()
  if (!id) return null
  const hints: Partial<RemoteModelInfo> = {}
  const displayName = [item.display_name, item.displayName, item.label, item.name].find(
    (value): value is string =>
      typeof value === 'string' && value.trim().length > 0 && value.trim() !== id,
  )
  if (displayName) hints.label = displayName.trim()
  const created = [item.created, item.created_at].find(
    (value): value is number => typeof value === 'number',
  )
  if (created !== undefined) hints.created = created
  const ownedBy = [item.owned_by, item.ownedBy, item.provider].find(
    (value): value is string => typeof value === 'string',
  )
  if (ownedBy) hints.ownedBy = ownedBy
  const topProvider = asRecord(item.top_provider)
  const limits = asRecord(item.limits)
  const contextWindow = [
    item.context_window,
    item.contextWindow,
    item.context_length,
    item.max_context_length,
    item.max_input_tokens,
    topProvider?.context_length,
    limits?.context_window,
  ].find((value): value is number => typeof value === 'number' && value > 0)
  if (contextWindow) hints.contextWindow = contextWindow
  const maxOutputTokens = [
    item.max_output_tokens,
    item.maxOutputTokens,
    item.max_completion_tokens,
    topProvider?.max_completion_tokens,
    limits?.max_output_tokens,
  ].find((value): value is number => typeof value === 'number' && value > 0)
  if (maxOutputTokens) hints.maxOutputTokens = maxOutputTokens
  const modalities = extractInputModalities(item)
  if (modalities) {
    hints.supportsVision = modalities.some(
      (value) => value === 'image' || value === 'images' || value === 'vision',
    )
    hints.supportsAudio = modalities.includes('audio')
    hints.supportsVideo = modalities.includes('video')
  }
  const capabilities = asRecord(item.capabilities)
  const itemReasoning = asRecord(item.reasoning)
  const capabilityReasoning = asRecord(capabilities?.reasoning)
  const reasoningEfforts =
    asStringList(item.reasoning_efforts) ??
    asStringList(item.reasoningEfforts) ??
    asStringList(item.supported_reasoning_efforts) ??
    asStringList(item.reasoning_effort_levels) ??
    asStringList(item.reasoning_effort) ??
    asStringList(itemReasoning?.efforts) ??
    asStringList(itemReasoning?.effort) ??
    asStringList(capabilities?.reasoning_efforts) ??
    asStringList(capabilities?.reasoningEfforts) ??
    asStringList(capabilityReasoning?.efforts) ??
    asStringList(capabilityReasoning?.effort)
  if (reasoningEfforts?.length) {
    hints.reasoningEfforts = reasoningEfforts
    hints.reasoning = true
  }
  if (capabilities) {
    if (typeof capabilities.tools === 'boolean') hints.supportsTools = capabilities.tools
    if (typeof capabilities.function_calling === 'boolean')
      hints.supportsTools = capabilities.function_calling
    if (typeof capabilities.vision === 'boolean') hints.supportsVision = capabilities.vision
    if (typeof capabilities.audio === 'boolean') hints.supportsAudio = capabilities.audio
    if (typeof capabilities.video === 'boolean') hints.supportsVideo = capabilities.video
    if (typeof capabilities.reasoning === 'boolean') hints.reasoning = capabilities.reasoning
  }
  if (capabilityReasoning) {
    if (typeof capabilityReasoning.supported === 'boolean') {
      hints.reasoning = capabilityReasoning.supported
    } else if (reasoningEfforts?.length) {
      hints.reasoning = true
    }
  }
  const supportedParameters =
    asStringArray(item.supported_parameters) ?? asStringArray(item.supportedParameters)
  if (supportedParameters) {
    const lower = supportedParameters.map((value) => value.toLowerCase())
    if (lower.some((value) => value === 'tools' || value === 'tool_choice')) {
      hints.supportsTools = true
    }
    if (lower.some((value) => value.includes('reasoning'))) hints.reasoning = true
  }
  if (typeof item.supports_tools === 'boolean') hints.supportsTools = item.supports_tools
  if (typeof item.supports_vision === 'boolean') hints.supportsVision = item.supports_vision
  if (typeof item.supports_audio === 'boolean') hints.supportsAudio = item.supports_audio
  if (typeof item.supports_video === 'boolean') hints.supportsVideo = item.supports_video
  if (typeof item.reasoning === 'boolean') hints.reasoning = item.reasoning
  return resolveModelMetadata(id, hints)
}

const NON_CHAT_MODEL =
  /(embedding|embed-|embed_|whisper|tts-|dall-e|gpt-image|sora|moderation|transcribe|rerank|realtime|speech|^(davinci|babbage|curie|ada))/i

export function isLikelyChatModel(id: string): boolean {
  return !NON_CHAT_MODEL.test(id)
}

function catalogRank(id: string): number {
  const base = normalizeModelId(id).toLowerCase()
  const index = CATALOG_ORDER.findIndex(
    (key) => key === base || key === base.replace(/\./g, '-') || key === base.replace(/-/g, '.'),
  )
  return index === -1 ? Number.MAX_SAFE_INTEGER : index
}

function compareRemoteModels(a: RemoteModelInfo, b: RemoteModelInfo): number {
  const rankA = catalogRank(a.id)
  const rankB = catalogRank(b.id)
  if (rankA !== rankB) return rankA - rankB
  return a.id.localeCompare(b.id)
}

/** 解析 /models 响应（兼容 {data}、{models}、顶层数组），去重、过滤非对话模型并排序 */
export function parseModelsResponse(payload: unknown): RemoteModelInfo[] {
  const root = asRecord(payload)
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(root?.data)
      ? root.data
      : Array.isArray(root?.models)
        ? root.models
        : []
  const seen = new Set<string>()
  const parsed: RemoteModelInfo[] = []
  for (const raw of list) {
    const info = parseModelItem(raw)
    if (!info || seen.has(info.id)) continue
    seen.add(info.id)
    parsed.push(info)
  }
  const chatModels = parsed.filter((info) => isLikelyChatModel(info.id))
  const chosen = chatModels.length ? chatModels : parsed
  return chosen.sort(compareRemoteModels)
}

function extractErrorMessage(text: string): string {
  try {
    const parsed = JSON.parse(text) as {
      error?: { message?: string } | string
      message?: string
      detail?: string
    }
    if (typeof parsed.error === 'string') return parsed.error
    if (parsed.error && typeof parsed.error === 'object' && parsed.error.message) {
      return parsed.error.message
    }
    if (typeof parsed.message === 'string') return parsed.message
    if (typeof parsed.detail === 'string') return parsed.detail
  } catch {
    // 非 JSON 错误体
  }
  return text.trim().slice(0, 300)
}

function networkError(error: unknown): Error {
  if (error instanceof Error && error.name === 'AbortError') return error
  const message = error instanceof Error ? error.message : String(error)
  return new Error(
    `Network request failed: ${message}. 请检查网络连接、Base URL，或供应商是否允许浏览器跨域（CORS）访问。`,
  )
}

function trimBase(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '')
}

/** OpenAI 兼容 GET {baseUrl}/models（OpenAI / OpenRouter / Qwen / Ollama / vLLM 等） */
export async function fetchOpenAiCompatibleModels(
  provider: ProviderConfig,
): Promise<RemoteModelInfo[]> {
  const base = trimBase(provider.baseUrl)
  if (!base) throw new Error('Base URL is empty')
  const headers: Record<string, string> = { ...(provider.headers ?? {}) }
  if (provider.apiKey.trim()) headers.Authorization = `Bearer ${provider.apiKey.trim()}`
  let response: Response
  try {
    response = await fetch(`${base}/models`, { headers })
  } catch (error) {
    throw networkError(error)
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(`HTTP ${response.status}: ${extractErrorMessage(text) || response.statusText}`)
  }
  const payload = await response.json().catch(() => null)
  return parseModelsResponse(payload)
}

/** Anthropic GET {baseUrl}/models（x-api-key + anthropic-version，自动翻页） */
export async function fetchAnthropicModels(provider: ProviderConfig): Promise<RemoteModelInfo[]> {
  const base = trimBase(provider.baseUrl)
  if (!base) throw new Error('Base URL is empty')
  const headers: Record<string, string> = {
    'anthropic-version': '2023-06-01',
    'anthropic-dangerous-direct-browser-access': 'true',
    ...(provider.headers ?? {}),
    ...(provider.apiKey.trim() ? { 'x-api-key': provider.apiKey.trim() } : {}),
  }
  const collected: RemoteModelInfo[] = []
  let afterId: string | undefined
  for (let page = 0; page < 5; page += 1) {
    const url = `${base}/models?limit=1000${afterId ? `&after_id=${encodeURIComponent(afterId)}` : ''}`
    let response: Response
    try {
      // oxlint-disable-next-line no-await-in-loop -- 分页按顺序拉取
      response = await fetch(url, { headers })
    } catch (error) {
      throw networkError(error)
    }
    if (!response.ok) {
      // oxlint-disable-next-line no-await-in-loop -- 分页按顺序拉取
      const text = await response.text().catch(() => '')
      throw new Error(
        `HTTP ${response.status}: ${extractErrorMessage(text) || response.statusText}`,
      )
    }
    // oxlint-disable-next-line no-await-in-loop -- 分页按顺序拉取
    const payload = await response.json().catch(() => null)
    collected.push(...parseModelsResponse(payload))
    const root = asRecord(payload)
    const hasMore = root?.has_more === true
    const lastId = typeof root?.last_id === 'string' ? root.last_id : undefined
    if (!hasMore || !lastId) break
    afterId = lastId
  }
  const seen = new Set<string>()
  const deduped: RemoteModelInfo[] = []
  for (const model of collected) {
    if (seen.has(model.id)) continue
    seen.add(model.id)
    deduped.push(model)
  }
  return deduped.sort(compareRemoteModels)
}

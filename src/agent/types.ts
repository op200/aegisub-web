/**
 * AI Agent 侧栏的协议无关类型定义。
 * 内部消息模型与供应商协议（OpenAI Chat Completions / Anthropic Messages）解耦，
 * 适配器负责双向转换；工具定义、流事件与 JS 执行结果类型也集中于此。
 */

export type Protocol = 'openai-chat' | 'openai-responses' | 'anthropic-messages'

/** 思考强度（常见值 none/minimal/low/medium/high/xhigh/max，允许供应商自定义值） */
export type ReasoningEffort = string

/** OpenAI Responses 推理模式（standard 为默认，仅 pro 时显式发送） */
export type ReasoningMode = 'standard' | 'pro'

export interface ProviderConfig {
  id: string
  name: string
  protocol: Protocol
  baseUrl: string
  apiKey: string
  headers?: Record<string, string>
  extraBody?: Record<string, unknown>
  /** 是否发送 stream_options.include_usage（部分 OpenAI 兼容实现不支持） */
  supportsStreamOptions?: boolean
}

export interface ModelConfig {
  id: string
  providerId: string
  /** wire model：请求体里的 model 字段 */
  model: string
  label: string
  /** 默认 128000 */
  contextWindow?: number
  /** 默认 8192 */
  maxOutputTokens?: number
  temperature?: number
  /** top_p（可选，0..1） */
  topP?: number
  /** 思考强度（默认供应商默认；不同模型支持范围不同） */
  reasoningEffort?: ReasoningEffort
  /** OpenAI Responses 推理模式（standard 默认不发送，pro 显式发送） */
  reasoningMode?: ReasoningMode
  /** 默认 true */
  supportsTools?: boolean
  /** 默认 true；false 时截图工具不向模型附图片块 */
  supportsVision?: boolean
  /** 是否支持音频输入（默认 false）；系统提示词会告知模型当前能力 */
  supportsAudio?: boolean
  /** 是否支持视频输入（默认 false）；openai-chat 用 video_url，openai-responses 用采样帧+音频等价传递 */
  supportsVideo?: boolean
  /** openai-chat 视频内容块字段（默认 video_url；部分兼容端点用 input_video） */
  videoInputFormat?: 'video_url' | 'input_video'
  extraBody?: Record<string, unknown>
}

export interface AgentConfig {
  providers: ProviderConfig[]
  models: ModelConfig[]
}

/** 从 /v1/models 拉取并补全元数据后的远端模型信息 */
export interface RemoteModelInfo {
  id: string
  label?: string
  created?: number
  ownedBy?: string
  contextWindow?: number
  maxOutputTokens?: number
  supportsTools?: boolean
  supportsVision?: boolean
  supportsAudio?: boolean
  supportsVideo?: boolean
  reasoning?: boolean
  /** 可选思考强度（目录或端点提供的 reasoning_efforts 等字段） */
  reasoningEfforts?: string[]
  /** 命中内置模型目录 */
  known?: boolean
}

export interface ToolDef {
  name: string
  description: string
  /** JSON Schema（type: 'object'） */
  parameters: Record<string, unknown>
  readOnly: boolean
  /** 审批分级：read=只读，low=低风险（自动执行），write=写操作，danger=高危 */
  risk: 'read' | 'low' | 'write' | 'danger'
}

export interface ImagePart {
  /** image/png | image/jpeg | image/webp */
  mimeType: string
  /** base64（不含 data: 前缀） */
  data: string
  detail?: 'low' | 'high'
}

export interface AudioPart {
  /** audio/wav | audio/mpeg ... */
  mimeType: string
  /** base64（不含 data: 前缀） */
  data: string
  /** OpenAI input_audio.format：wav / mp3 */
  format: 'wav' | 'mp3'
  durationMs?: number
  sampleRate?: number
  channels?: number
}

export interface VideoPart {
  /** video/mp4 | video/webm */
  mimeType: string
  /** base64（不含 data: 前缀） */
  data: string
  /** 容器格式：mp4 / webm */
  format: string
  durationMs?: number
  width?: number
  height?: number
  fps?: number
}

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string; signature?: string }
  | { type: 'tool_call'; id: string; name: string; arguments: string }
  | {
      type: 'tool_result'
      toolCallId: string
      /** 工具名（仅用于 UI 渲染，不发送给模型） */
      name?: string
      content: string
      isError?: boolean
      /** 截图/采样帧类工具的内存图片，随工具结果直传模型（不落盘） */
      images?: ImagePart[]
      /** 音频片段（WAV base64），随工具结果直传模型 */
      audios?: AudioPart[]
      /** 上下文裁剪后保留给 UI 播放与持久化的音频片段（不发送给模型） */
      preservedAudios?: AudioPart[]
      /** 子代理内部完整消息记录（仅用于 UI 展示与持久化，不发送给主模型） */
      subagentMessages?: ChatMessage[]
      /** 工具仍在执行中（用于子代理流式进度占位） */
      pending?: boolean
      /** 视频片段（MP4/WebM base64），随工具结果直传模型 */
      videos?: VideoPart[]
    }
  | { type: 'image'; image: ImagePart }
  | { type: 'audio'; audio: AudioPart }
  | { type: 'video'; video: VideoPart }

export interface ChatMessage {
  id?: string
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: ContentPart[]
  /** 供应商私有回传数据 / UI 元信息（kind: 'intro' | 'compressed' | 'error' 等） */
  meta?: Record<string, unknown>
  createdAt?: number
}

export type StreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  | { type: 'reasoning_signature'; signature: string }
  | { type: 'tool_call_start'; index: number; id: string; name: string }
  | { type: 'tool_call_delta'; index: number; argumentsDelta: string }
  | { type: 'tool_call_end'; index: number }
  | { type: 'usage'; inputTokens?: number; outputTokens?: number }
  | { type: 'done'; stopReason: string }
  | { type: 'error'; message: string }

export interface ProviderAdapter {
  streamChat(
    provider: ProviderConfig,
    model: ModelConfig,
    request: {
      system: string
      messages: ChatMessage[]
      tools: ToolDef[]
      signal: AbortSignal
    },
  ): AsyncIterable<StreamEvent>
  testConnection(
    provider: ProviderConfig,
    model: ModelConfig,
  ): Promise<{ ok: boolean; message: string }>
  /** 从 /models 拉取模型列表并补全元数据（可选） */
  listModels?(provider: ProviderConfig): Promise<RemoteModelInfo[]>
}

export interface TodoItem {
  content: string
  status?: 'pending' | 'in_progress' | 'completed'
  priority?: 'high' | 'medium' | 'low'
}

export interface JsRunResult {
  result: unknown
  logs: string[]
  durationMs: number
  rpcCalls: Array<{ ns: string; method: string; argsSummary: string }>
}

/** localStorage 中的侧栏 UI 偏好 */
export interface AgentUiState {
  open: boolean
  width: number
  modelId: string
}

export const DEFAULT_AGENT_UI_STATE: AgentUiState = {
  open: false,
  width: 420,
  modelId: '',
}

export const DEFAULT_CONTEXT_WINDOW = 128000
export const DEFAULT_MAX_OUTPUT_TOKENS = 8192

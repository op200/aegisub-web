/**
 * 只读子代理（subagent）公共定义：
 * 主代理把图像/音视频识别等占用大量上下文的任务委派给独立上下文的子代理，
 * 子代理只返回精简文本结论，不把图片/音频/视频与中间工具结果带回主对话。
 */
import type { AgentConfig, ChatMessage } from './types'

/** 子代理可用的只读工具白名单（禁止修改字幕/VFS/界面，禁止递归创建子代理） */
export const SUBAGENT_ALLOWED_TOOLS = [
  'read_app_state',
  'read_subtitles',
  'read_selection',
  'list_commands',
  'read_media',
  'screenshot',
  'help',
  'ui_snapshot',
  'read_source',
  'web_request',
] as const

/** 这些工具读数据时也可选择写入 VFS。仅在子代理中禁用保存参数。 */
export const SUBAGENT_BLOCKED_ARGS = {
  read_media: ['saveAudioPath', 'saveVideoPath'],
  screenshot: ['savePath'],
  web_request: ['savePath'],
} as const

export interface SubagentRequest {
  /** 给子代理的完整任务说明（目标、时间范围/行号、期望输出） */
  task: string
  /** 可选角色/任务类型，例如 图像识别、音频转写、视频分析 */
  role?: string
  /** 可选：指定已配置的模型 id / wire model / 名称；省略沿用主代理当前模型 */
  model?: string
  /** 可选最大工具迭代次数（默认 12，限制 1..30） */
  maxSteps?: number
}

export interface SubagentRunResult {
  ok: boolean
  text: string
  error?: string
  modelId?: string
  modelLabel?: string
  role?: string
  usage?: { inputTokens: number; outputTokens: number }
  /** 子代理内部完整消息记录（用于主对话 UI 展示） */
  messages?: ChatMessage[]
}

export type SubagentModelResolution = { ok: true; modelId: string } | { ok: false; error: string }

/** 解析子代理使用的模型：支持当前模型、模型 id、wire model 或显示名称（不区分大小写） */
export function resolveSubagentModelId(
  config: AgentConfig,
  currentModelId: string,
  requested?: string,
): SubagentModelResolution {
  const query = requested?.trim()
  if (!query || query === 'current' || query === 'same' || query === 'default') {
    if (!config.models.some((model) => model.id === currentModelId)) {
      return { ok: false, error: `当前模型配置不存在: ${currentModelId}` }
    }
    return { ok: true, modelId: currentModelId }
  }
  const candidates = new Set<string>([query])
  const bracketIndex = query.indexOf('[')
  if (bracketIndex > 0) {
    const prefix = query.slice(0, bracketIndex).trim()
    if (prefix) candidates.add(prefix)
  }
  // 兼容模型误把环境摘要里的 "名称[id=...; 视觉=...]" 整段复制过来的情况
  const idMatch = /\bid\s*[:=]\s*([^\s,;\]）)]+)/i.exec(query)
  if (idMatch?.[1]) candidates.add(idMatch[1].trim())
  const wireMatch = /\bmodel\s*[:=]\s*([^\s,;\]）)]+)/i.exec(query)
  if (wireMatch?.[1]) candidates.add(wireMatch[1].trim())

  const candidateList = [...candidates].filter(Boolean)
  const lowerList = candidateList.map((candidate) => candidate.toLowerCase())
  const matched =
    config.models.find((model) => candidateList.some((candidate) => model.id === candidate)) ??
    config.models.find((model) => candidateList.some((candidate) => model.model === candidate)) ??
    config.models.find((model) =>
      lowerList.some((candidate) => (model.label ?? '').toLowerCase() === candidate),
    ) ??
    config.models.find((model) =>
      lowerList.some((candidate) => model.id.toLowerCase() === candidate),
    ) ??
    config.models.find((model) =>
      lowerList.some((candidate) => model.model.toLowerCase() === candidate),
    )
  if (matched) return { ok: true, modelId: matched.id }

  // 容错匹配：模型可能把 wire model 与 id 后缀拼接（如 gpt-6.3-astra-4hn4k）或省略分隔符
  const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '')
  const queryNorm = normalize(query)
  const segments = query
    .toLowerCase()
    .split(/[-_/\s]+/)
    .filter((segment) => segment.length >= 4)
  const scored = config.models
    .map((model) => {
      const normalizedCandidates = [model.id, model.model, model.label ?? '']
        .map(normalize)
        .filter(Boolean)
      let score = 0
      for (const candidate of normalizedCandidates) {
        if (queryNorm === candidate) score = Math.max(score, 100)
        else if (queryNorm.length >= candidate.length && queryNorm.includes(candidate)) {
          score = Math.max(score, 80 + candidate.length)
        } else if (candidate.includes(queryNorm) && queryNorm.length >= 4) {
          score = Math.max(score, 70 + queryNorm.length)
        }
      }
      for (const segment of segments) {
        if (model.id.toLowerCase().endsWith(segment)) score = Math.max(score, 60 + segment.length)
      }
      return { model, score }
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
  if (scored.length && (scored.length === 1 || scored[0].score > scored[1].score)) {
    return { ok: true, modelId: scored[0].model.id }
  }

  const available = config.models
    .map((model) => `${model.label || model.model} (id=${model.id}, model=${model.model})`)
    .join('；')
  return {
    ok: false,
    error: `未找到子代理模型 "${query}"。已配置模型: ${available || '无'}`,
  }
}

/** 提取子代理最后一条含文本的 assistant 回复作为最终结论 */
export function extractFinalAssistantText(messages: ChatMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.role !== 'assistant') continue
    const text = message.content
      .filter((part): part is Extract<typeof part, { type: 'text' }> => part.type === 'text')
      .map((part) => part.text)
      .join('\n')
      .trim()
    if (text) return text
  }
  return ''
}

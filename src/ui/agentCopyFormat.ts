import type { ChatMessage, ContentPart, ImagePart } from '../agent/types'

function textOfMessage(message: ChatMessage): string {
  return message.content
    .filter((part): part is Extract<ContentPart, { type: 'text' }> => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
}

function imagesOfMessage(message: ChatMessage): ImagePart[] {
  return message.content
    .filter((part): part is Extract<ContentPart, { type: 'image' }> => part.type === 'image')
    .map((part) => part.image)
}

/** 复制单条消息：包含文本、推理、工具调用与工具结果等完整内容 */
export function formatMessageContentForCopy(message: ChatMessage): string {
  if (message.role === 'user') {
    const text = textOfMessage(message).trim()
    const images = imagesOfMessage(message)
    const parts: string[] = []
    if (text) parts.push(text)
    if (images.length) parts.push(`[${images.length} image${images.length > 1 ? 's' : ''}]`)
    return parts.join('\n')
  }
  if (message.role === 'assistant') {
    const parts: string[] = []
    for (const part of message.content) {
      if (part.type === 'text' && part.text.trim()) parts.push(part.text.trim())
      else if (part.type === 'reasoning' && part.text.trim()) {
        parts.push(`[Reasoning]\n${part.text.trim()}`)
      } else if (part.type === 'tool_call') {
        parts.push(`[Tool call: ${part.name}]\n${part.arguments}`)
      }
    }
    return parts.join('\n\n')
  }
  if (message.role === 'tool') {
    const parts: string[] = []
    for (const part of message.content) {
      if (part.type !== 'tool_result') continue
      const lines = [
        `[Tool result: ${part.name ?? 'tool'}${part.isError ? ' (error)' : ''}]`,
        part.content,
      ]
      if (part.images?.length) lines.push(`[${part.images.length} image(s)]`)
      const audioCount = part.audios?.length ?? part.preservedAudios?.length ?? 0
      if (audioCount) lines.push(`[${audioCount} audio clip(s)]`)
      if (part.videos?.length) lines.push(`[${part.videos.length} video clip(s)]`)
      if (part.subagentMessages?.length) {
        lines.push(`[Subagent transcript]\n${formatFullLogForCopy(part.subagentMessages)}`)
      }
      parts.push(lines.join('\n'))
    }
    return parts.join('\n\n')
  }
  return textOfMessage(message).trim()
}

/** 复制完整对话：只保留用户与助手的对话正文，不包含系统提示、工具日志与推理过程 */
export function formatConversationForCopy(messages: ChatMessage[]): string {
  const blocks: string[] = []
  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'assistant') continue
    if (message.role === 'user') {
      const parts: string[] = []
      const text = textOfMessage(message).trim()
      const images = imagesOfMessage(message)
      if (text) parts.push(text)
      if (images.length) parts.push(`[${images.length} image${images.length > 1 ? 's' : ''}]`)
      if (!parts.length) continue
      blocks.push(`## User\n${parts.join('\n')}`)
      continue
    }
    const text = message.content
      .filter((part): part is Extract<ContentPart, { type: 'text' }> => part.type === 'text')
      .map((part) => part.text.trim())
      .filter(Boolean)
      .join('\n\n')
    if (!text) continue
    blocks.push(`## Assistant\n${text}`)
  }
  return blocks.join('\n\n')
}

/** 复制完整日志：包含系统提示、用户/助手消息、推理、工具调用与工具结果及错误信息 */
export function formatFullLogForCopy(messages: ChatMessage[], error?: string | null): string {
  const blocks: string[] = []
  for (const message of messages) {
    if (message.role === 'system') {
      const text = textOfMessage(message).trim()
      if (text) {
        const label = message.meta?.kind === 'intro' ? 'System (intro)' : 'System'
        blocks.push(`## ${label}\n${text}`)
      }
      continue
    }
    const body = formatMessageContentForCopy(message)
    if (!body) continue
    const heading =
      message.role === 'user' ? 'User' : message.role === 'assistant' ? 'Assistant' : 'Tool'
    blocks.push(`## ${heading}\n${body}`)
  }
  if (error?.trim()) blocks.push(`## Error\n${error.trim()}`)
  return blocks.join('\n\n')
}

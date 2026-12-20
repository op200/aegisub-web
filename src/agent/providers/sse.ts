/** 通用 Server-Sent Events 解析（OpenAI Chat / Anthropic Messages 共用） */

export interface SseEvent {
  event?: string
  data: string
  id?: string
}

function parseBlock(block: string): SseEvent | null {
  let event: string | undefined
  let id: string | undefined
  const dataLines: string[] = []
  for (const rawLine of block.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(':')) continue
    const colon = rawLine.indexOf(':')
    const field = colon < 0 ? rawLine : rawLine.slice(0, colon)
    let value = colon < 0 ? '' : rawLine.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') event = value
    else if (field === 'data') dataLines.push(value)
    else if (field === 'id') id = value
  }
  if (dataLines.length === 0 && !event) return null
  return { event, data: dataLines.join('\n'), id }
}

/** 按 SSE 规范逐事件解析响应体流（兼容跨 chunk 断行与 CRLF） */
export async function* parseSse(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<SseEvent, void, void> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- 流式读取必须按块串行
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      buffer = buffer.replace(/\r\n/g, '\n')
      let index = buffer.indexOf('\n\n')
      while (index >= 0) {
        const block = buffer.slice(0, index)
        buffer = buffer.slice(index + 2)
        const parsed = parseBlock(block)
        if (parsed) yield parsed
        index = buffer.indexOf('\n\n')
      }
    }
    buffer += decoder.decode()
    buffer = buffer.replace(/\r\n/g, '\n')
    if (buffer.trim()) {
      for (const block of buffer.split('\n\n')) {
        const parsed = parseBlock(block)
        if (parsed) yield parsed
      }
    }
  } finally {
    reader.releaseLock()
  }
}

/** 从 SSE 响应体逐条读取 data（自动忽略 [DONE]） */
export async function* parseSseData(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<string, void, void> {
  for await (const event of parseSse(body)) {
    if (!event.data || event.data === '[DONE]') continue
    yield event.data
  }
}

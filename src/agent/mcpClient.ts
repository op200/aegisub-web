import type { ToolExecutionResult } from './tools/executor'
import { TOOL_DEFS } from './tools/schemas'

export const MCP_TOOLS = TOOL_DEFS.map(({ name, description, parameters, readOnly }) => ({
  name,
  description,
  inputSchema: parameters,
  annotations: { readOnlyHint: readOnly },
}))

export function relayEndpoints(address: string): { ws: string; mcp: string } | null {
  const raw = address.trim()
  if (!raw || /[\\?#\s]/.test(raw)) return null
  if (!/^([a-z]+:\/\/|(?:\[[^\]]+\]|[^:/]+):\d+(?:\/|$))/i.test(raw)) return null
  try {
    const url = new URL(raw.includes('://') ? raw : 'ws://' + raw)
    if (url.username || url.password || !['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol))
      return null
    const secure = url.protocol === 'https:' || url.protocol === 'wss:'
    url.protocol = secure ? 'wss:' : 'ws:'
    const base = url.pathname.replace(/\/+$/, '').replace(/\/(ws|mcp)$/, '')
    url.pathname = base + '/ws'
    const ws = url.href
    url.protocol = secure ? 'https:' : 'http:'
    url.pathname = base + '/mcp'
    return { ws, mcp: url.href }
  } catch {
    return null
  }
}

/** 配对码只用于 hello，绝不拼进 WebSocket 或对外的 MCP 地址。 */
export function parseRelayConnection(input: string) {
  const raw = input.trim()
  const line = /^aegisub-mcp[ \t]+(wss?:\/\/\S+)[ \t]+([A-Za-z0-9_-]{22})$/.exec(raw)
  const endpoints = relayEndpoints(line ? line[1] : raw)
  return endpoints && { ...endpoints, token: line?.[2] ?? '' }
}

export type McpStatus = 'disconnected' | 'connecting' | 'connected'
export type McpFailure =
  | 'unauthorized'
  | 'forbidden'
  | 'busy'
  | 'protocol'
  | 'timeout'
  | 'closed'
  | 'unreachable'

interface ClientOptions {
  url: string
  token: string
  onReady: () => void
  onClose: (failure?: McpFailure) => void
  execute: (name: string, args: unknown, signal: AbortSignal) => Promise<ToolExecutionResult>
}

function resultMessage(id: string, result: ToolExecutionResult) {
  return {
    type: 'result',
    id,
    ...(result.isError && { isError: true }),
    content: [
      { type: 'text', text: result.text },
      ...(result.images ?? []).map(({ data, mimeType }) => ({ type: 'image', data, mimeType })),
      ...(result.audios ?? []).map(({ data, mimeType }) => ({ type: 'audio', data, mimeType })),
      ...(result.videos ?? []).map(({ data, mimeType }, index) => ({
        type: 'resource',
        resource: {
          uri: 'aegisub://media/' + encodeURIComponent(id) + '/' + index,
          mimeType,
          blob: data,
        },
      })),
    ],
  }
}

/** 串行执行，确保后续调用读到最新的字幕和选区。断开时丢弃排队任务。 */
export function connectRelay({ url, token, onReady, onClose, execute }: ClientOptions): () => void {
  const socket = new WebSocket(url)
  const calls = new Map<string, { name: string; args: unknown; controller: AbortController }>()
  let ready = false
  let closed = false
  let running = false
  const timeout = setTimeout(() => close('timeout'), 10_000)

  function close(failure?: McpFailure) {
    if (closed) return
    closed = true
    clearTimeout(timeout)
    for (const call of calls.values()) call.controller.abort()
    calls.clear()
    socket.close()
    onClose(failure)
  }

  // Map 保留提交顺序，取消排队的请求时可立即释放参数和名额。
  async function drain() {
    if (running) return
    running = true
    try {
      for (const [id, call] of calls) {
        const { controller, name, args } = call
        const { signal } = controller
        let result: ToolExecutionResult
        try {
          // oxlint-disable-next-line no-await-in-loop -- 同一文档的调用必须按到达顺序执行
          result = await execute(name, args, signal)
        } catch (error) {
          result = { isError: true, text: error instanceof Error ? error.message : String(error) }
        }
        if (!signal.aborted && socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify(resultMessage(id, result)))
        }
        if (calls.get(id) === call) calls.delete(id)
        controller.abort()
      }
    } catch {
      close('closed')
    } finally {
      running = false
    }
  }

  socket.onopen = () => {
    if (closed) return
    socket.send(
      JSON.stringify({ type: 'hello', version: 1, ...(token && { token }), tools: MCP_TOOLS }),
    )
    token = ''
  }
  socket.onclose = (event) => {
    if (event.code === 4401) close('unauthorized')
    else if (event.code === 4403) close('forbidden')
    else if (event.code === 4409) close('busy')
    else if (event.code === 4400) close('protocol')
    else close(ready ? 'closed' : 'unreachable')
  }
  socket.onmessage = (event) => {
    if (closed) return
    let message: unknown
    try {
      message = JSON.parse(event.data)
    } catch {
      return close('protocol')
    }
    if (!message || typeof message !== 'object' || !('type' in message)) return close('protocol')
    if (!ready) {
      if (message.type !== 'ready') return close('protocol')
      clearTimeout(timeout)
      ready = true
      onReady()
      return
    }
    if (!('id' in message) || typeof message.id !== 'string' || !message.id)
      return close('protocol')
    const { id } = message
    if (message.type === 'cancel') {
      calls.get(id)?.controller.abort()
      calls.delete(id)
      return
    }
    if (
      message.type !== 'call' ||
      !('name' in message) ||
      typeof message.name !== 'string' ||
      calls.has(id) ||
      calls.size >= 64
    )
      return close('protocol')
    calls.set(id, {
      name: message.name,
      args: 'arguments' in message ? message.arguments : {},
      controller: new AbortController(),
    })
    void drain()
  }
  return () => close()
}

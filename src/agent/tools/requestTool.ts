/**
 * 原生网络请求工具：
 * - ws:/wss: 走 WebSocket（建立连接、发送消息、收集响应）
 * - 其余协议（http:/https:/data:/blob:/file: 等）直接交给浏览器 fetch，不限制协议白名单
 * - 仍受浏览器 CORS、混合内容、页面权限等安全策略约束；复杂请求可在 run_js 中直接调用
 *   fetch / XMLHttpRequest / WebSocket / EventSource 等浏览器 API
 */

export interface WebSocketLike {
  binaryType: BinaryType
  onopen: ((event: Event) => void) | null
  onmessage: ((event: MessageEvent) => void) | null
  onerror: ((event: Event) => void) | null
  onclose: ((event: CloseEvent) => void) | null
  send(data: string): void
  close(code?: number, reason?: string): void
}

export type WebSocketConstructor = new (url: string, protocols?: string | string[]) => WebSocketLike

export interface WebRequestDeps {
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  WebSocketImpl?: WebSocketConstructor
  saveFile?: (path: string, base64: string) => Promise<unknown>
}

const DEFAULT_TIMEOUT_MS = 30_000
const MIN_TIMEOUT_MS = 1_000
const MAX_TIMEOUT_MS = 300_000
const DEFAULT_MAX_BYTES = 2_000_000
const MAX_MAX_BYTES = 20_000_000
const DEFAULT_WS_WAIT_MS = 3_000

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function asInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

function asEnum<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value.filter((item): item is string => typeof item === 'string' && item.length > 0)
  return items.length ? items : undefined
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const normalized = base64.replace(/\s+/g, '')
  let binary: string
  try {
    binary = atob(normalized)
  } catch {
    throw new Error('bodyBase64 不是合法的 base64')
  }
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const chunk = bytes.subarray(offset, offset + chunkSize)
    let part = ''
    for (let index = 0; index < chunk.length; index += 1) {
      part += String.fromCharCode(chunk[index])
    }
    binary += part
  }
  return btoa(binary)
}

function resolveUrl(raw: string): URL {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error('url 不能为空')
  try {
    const base = typeof location !== 'undefined' && location.href ? location.href : undefined
    return base ? new URL(trimmed, base) : new URL(trimmed)
  } catch {
    throw new Error(`无效的 URL：${trimmed}`)
  }
}

function buildRequestHeaders(input: unknown): Record<string, string> {
  const headers: Record<string, string> = {}
  if (!input || typeof input !== 'object') return headers
  if (Array.isArray(input)) {
    for (const item of input) {
      if (Array.isArray(item) && typeof item[0] === 'string' && item[1] !== undefined) {
        headers[item[0]] = String(item[1])
      } else if (item && typeof item === 'object') {
        const record = item as Record<string, unknown>
        const name =
          typeof record.name === 'string'
            ? record.name
            : typeof record.key === 'string'
              ? record.key
              : undefined
        if (name && record.value !== undefined) headers[name] = String(record.value)
      }
    }
    return headers
  }
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (value === undefined || value === null) continue
    headers[key] = String(value)
  }
  return headers
}

function ensureHeader(headers: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase()
  if (Object.keys(headers).some((key) => key.toLowerCase() === lower)) return
  headers[name] = value
}

function buildRequestBody(
  args: Record<string, unknown>,
  headers: Record<string, string>,
  method: string,
): BodyInit | undefined {
  const contentType = asString(args.contentType)
  let body: BodyInit | undefined
  if (typeof args.bodyBase64 === 'string') {
    body = base64ToBytes(args.bodyBase64)
    if (contentType) ensureHeader(headers, 'Content-Type', contentType)
  } else if (args.body !== undefined && args.body !== null) {
    if (typeof args.body === 'string') {
      body = args.body
      if (contentType) ensureHeader(headers, 'Content-Type', contentType)
    } else {
      body = JSON.stringify(args.body)
      ensureHeader(headers, 'Content-Type', contentType ?? 'application/json')
    }
  }
  if ((method === 'GET' || method === 'HEAD') && body !== undefined) {
    throw new Error(`${method} 请求不能携带请求体`)
  }
  return body
}

async function readResponseBytes(
  response: Response,
  maxBytes: number,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; truncated: boolean }> {
  if (!response.body) {
    const buffer = new Uint8Array(await response.arrayBuffer())
    if (buffer.length > maxBytes) {
      return { bytes: buffer.slice(0, maxBytes), truncated: true }
    }
    return { bytes: buffer, truncated: false }
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- 顺序读取响应流
    const { done, value } = await reader.read()
    if (done) break
    if (!value || value.length === 0) continue
    const remaining = maxBytes - total
    if (value.length > remaining) {
      if (remaining > 0) {
        chunks.push(value.slice(0, remaining))
        total += remaining
      }
      truncated = true
      // oxlint-disable-next-line no-await-in-loop -- 截断后取消剩余流
      await reader.cancel().catch(() => undefined)
      break
    }
    chunks.push(value)
    total += value.length
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  return { bytes, truncated }
}

function headersToRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {}
  headers.forEach((value, key) => {
    record[key] = value
  })
  return record
}

function tryDecodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

function isProbablyText(text: string): boolean {
  if (!text) return true
  const sample = text.slice(0, 2048)
  let control = 0
  for (let index = 0; index < sample.length; index += 1) {
    const code = sample.charCodeAt(index)
    if (code === 0) return false
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) control += 1
  }
  return control / sample.length < 0.05
}

function decodeResponse(
  bytes: Uint8Array,
  contentType: string | undefined,
  responseType: 'auto' | 'text' | 'json' | 'base64',
  truncated: boolean,
): { body: unknown; encoding: 'json' | 'text' | 'base64' | 'empty'; note?: string } {
  if (bytes.length === 0) return { body: null, encoding: 'empty' }
  if (responseType === 'base64') return { body: bytesToBase64(bytes), encoding: 'base64' }
  const text = new TextDecoder('utf-8').decode(bytes)
  if (responseType === 'text') return { body: text, encoding: 'text' }
  if (responseType === 'json') {
    try {
      return { body: JSON.parse(text), encoding: 'json' }
    } catch (error) {
      const hint = truncated ? '（响应因 maxBytes 被截断）' : ''
      throw new Error(
        `响应不是合法 JSON${hint}：${errorMessage(error)}；内容片段：${text.slice(0, 300)}`,
        { cause: error },
      )
    }
  }
  const ct = (contentType ?? '').toLowerCase()
  const isJsonType = ct.includes('json') || ct.includes('+json')
  if (isJsonType) {
    try {
      return { body: JSON.parse(text), encoding: 'json' }
    } catch (error) {
      return {
        body: text,
        encoding: 'text',
        note: `响应 Content-Type 为 JSON 但解析失败${truncated ? '（响应被截断）' : ''}：${errorMessage(error)}`,
      }
    }
  }
  if (
    ct.startsWith('text/') ||
    ct.includes('xml') ||
    ct.includes('javascript') ||
    ct.includes('x-www-form-urlencoded') ||
    ct.includes('event-stream') ||
    ct.includes('graphql')
  ) {
    return { body: text, encoding: 'text' }
  }
  if (ct && !ct.startsWith('application/octet-stream')) {
    return { body: bytesToBase64(bytes), encoding: 'base64' }
  }
  const strict = tryDecodeUtf8(bytes)
  if (strict !== null && isProbablyText(strict)) {
    const trimmed = strict.trimStart()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return { body: JSON.parse(strict), encoding: 'json' }
      } catch {
        // 按普通文本返回
      }
    }
    return { body: strict, encoding: 'text' }
  }
  return { body: bytesToBase64(bytes), encoding: 'base64' }
}

function describeFetchError(error: unknown, parsed: URL): string {
  return `请求失败：${errorMessage(error)}。可能原因：跨域 CORS 被拒绝、网络不可达、混合内容（HTTPS 页面请求 HTTP）或浏览器 fetch 不支持该协议（${parsed.protocol}）。可改用 run_js 直接调用 fetch/XMLHttpRequest/WebSocket（仍受浏览器安全策略限制）。`
}

async function executeFetchRequest(
  parsed: URL,
  args: Record<string, unknown>,
  deps: WebRequestDeps,
): Promise<Record<string, unknown>> {
  const fetchImpl = deps.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined)
  if (!fetchImpl) throw new Error('当前环境不支持 fetch')
  if (deps.signal?.aborted) throw new Error('请求已取消')
  const startedAt = performance.now()
  const method = (asString(args.method) ?? 'GET').trim().toUpperCase() || 'GET'
  const headers = buildRequestHeaders(args.headers)
  const body = buildRequestBody(args, headers, method)
  const timeoutMs = asInt(args.timeoutMs, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS)
  const maxBytes = asInt(args.maxBytes, DEFAULT_MAX_BYTES, 1, MAX_MAX_BYTES)
  const credentials = asEnum(
    args.credentials,
    ['omit', 'same-origin', 'include'] as const,
    'same-origin',
  )
  const redirect = asEnum(args.redirect, ['follow', 'error', 'manual'] as const, 'follow')
  const mode = asEnum(args.mode, ['cors', 'same-origin', 'no-cors'] as const, 'cors')
  const responseType = asEnum(
    args.responseType,
    ['auto', 'text', 'json', 'base64'] as const,
    'auto',
  )

  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)
  const onExternalAbort = () => controller.abort()
  deps.signal?.addEventListener('abort', onExternalAbort, { once: true })

  let response: Response | null = null
  let bytes = new Uint8Array(0)
  let truncated = false
  try {
    response = await fetchImpl(parsed.href, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      signal: controller.signal,
      credentials,
      redirect,
      mode,
    })
    const read = await readResponseBytes(response, maxBytes)
    bytes = read.bytes
    truncated = read.truncated
  } catch (error) {
    if (timedOut) {
      throw new Error(`请求超时（${timeoutMs}ms）：${parsed.href}`, { cause: error })
    }
    if (deps.signal?.aborted) throw new Error('请求已取消', { cause: error })
    throw new Error(describeFetchError(error, parsed), { cause: error })
  } finally {
    clearTimeout(timer)
    deps.signal?.removeEventListener('abort', onExternalAbort)
  }
  if (!response) throw new Error('请求失败：没有收到响应')

  const contentType = response.headers.get('content-type') ?? undefined
  const decoded = decodeResponse(bytes, contentType, responseType, truncated)
  const notes: string[] = []
  if (decoded.note) notes.push(decoded.note)
  let responseBody = decoded.body
  const savePath = asString(args.savePath)
  if (savePath) {
    if (!deps.saveFile) throw new Error('savePath 需要 VFS 写入能力（当前环境不支持）')
    await deps.saveFile(savePath, bytesToBase64(bytes))
    if (decoded.encoding === 'base64') {
      responseBody = null
      notes.push('响应已保存到 VFS，二进制内容未内联返回')
    }
    if (truncated) notes.push('响应超过 maxBytes 被截断，保存的文件也是截断内容')
  }
  const opaque = response.type === 'opaque'
  if (opaque) notes.push('no-cors 响应为不透明响应，浏览器不暴露状态码、响应头与内容')

  return {
    transport: 'fetch',
    protocol: parsed.protocol,
    url: response.url || parsed.href,
    method,
    status: response.status,
    statusText: response.statusText,
    ok: response.ok,
    redirected: response.redirected,
    type: response.type,
    contentType: contentType ?? null,
    headers: headersToRecord(response.headers),
    bytes: bytes.length,
    truncated,
    body: responseBody,
    bodyEncoding: decoded.encoding,
    durationMs: Math.round(performance.now() - startedAt),
    ...(opaque ? { opaque: true } : {}),
    ...(savePath ? { savedPath: savePath } : {}),
    ...(notes.length ? { note: notes.join('；') } : {}),
  }
}

function normalizeWsSends(value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      if (item === undefined) return []
      return [typeof item === 'string' ? item : (JSON.stringify(item) ?? String(item))]
    })
  }
  return [JSON.stringify(value) ?? String(value)]
}

async function executeWebSocketRequest(
  parsed: URL,
  args: Record<string, unknown>,
  deps: WebRequestDeps,
): Promise<Record<string, unknown>> {
  const WebSocketImpl =
    deps.WebSocketImpl ??
    (typeof WebSocket !== 'undefined' ? (WebSocket as unknown as WebSocketConstructor) : undefined)
  if (!WebSocketImpl) throw new Error('当前环境不支持 WebSocket')
  if (deps.signal?.aborted) throw new Error('请求已取消')

  const startedAt = performance.now()
  const waitMs = asInt(args.waitMs, DEFAULT_WS_WAIT_MS, 100, 60_000)
  const timeoutMs = asInt(
    args.timeoutMs,
    Math.max(10_000, waitMs + 5_000),
    MIN_TIMEOUT_MS,
    MAX_TIMEOUT_MS,
  )
  const maxMessages = asInt(args.maxMessages, 20, 1, 200)
  const maxBytes = asInt(args.maxBytes, DEFAULT_MAX_BYTES, 1, MAX_MAX_BYTES)
  const protocols = asStringArray(args.protocols)
  const sends = normalizeWsSends(args.send)
  const notes: string[] = []
  if (args.headers !== undefined) {
    notes.push('浏览器 WebSocket API 不支持自定义请求头，headers 已忽略')
  }

  return await new Promise<Record<string, unknown>>((resolve, reject) => {
    let ws: WebSocketLike
    try {
      ws = protocols?.length
        ? new WebSocketImpl(parsed.href, protocols)
        : new WebSocketImpl(parsed.href)
    } catch (error) {
      reject(
        new Error(
          `WebSocket 连接失败：${errorMessage(error)}。可能原因：地址/子协议无效、混合内容（HTTPS 页面不能连接 ws://）或浏览器不支持。`,
          { cause: error },
        ),
      )
      return
    }

    const messages: Array<{ data: string; bytes: number; binary: boolean }> = []
    let opened = false
    let settled = false
    let timedOut = false
    let truncated = false
    let totalBytes = 0
    let closeCode: number | undefined
    let closeReason: string | undefined
    let errorNote: string | undefined
    let waitTimer: ReturnType<typeof setTimeout> | undefined
    let totalTimer: ReturnType<typeof setTimeout> | undefined
    const encoder = new TextEncoder()

    const cleanup = () => {
      if (waitTimer !== undefined) clearTimeout(waitTimer)
      if (totalTimer !== undefined) clearTimeout(totalTimer)
      deps.signal?.removeEventListener('abort', onAbort)
    }
    const finish = () => {
      if (settled) return
      settled = true
      cleanup()
      try {
        ws.close()
      } catch {
        // 已关闭
      }
      resolve({
        transport: 'websocket',
        protocol: parsed.protocol,
        url: parsed.href,
        opened,
        sent: opened ? sends.length : 0,
        messages,
        bytes: totalBytes,
        truncated,
        timedOut,
        durationMs: Math.round(performance.now() - startedAt),
        ...(closeCode !== undefined ? { closeCode } : {}),
        ...(closeReason ? { closeReason } : {}),
        ...(errorNote ? { error: errorNote } : {}),
        ...(notes.length ? { note: notes.join('；') } : {}),
      })
    }
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      cleanup()
      try {
        ws.close()
      } catch {
        // 已关闭
      }
      reject(error)
    }
    const onAbort = () => fail(new Error('请求已取消'))
    deps.signal?.addEventListener('abort', onAbort, { once: true })

    totalTimer = setTimeout(() => {
      timedOut = true
      if (opened) finish()
      else fail(new Error(`WebSocket 连接超时（${timeoutMs}ms）：${parsed.href}`))
    }, timeoutMs)

    ws.binaryType = 'arraybuffer'
    ws.onopen = () => {
      opened = true
      try {
        for (const message of sends) ws.send(message)
      } catch (error) {
        fail(new Error(`WebSocket 发送失败：${errorMessage(error)}`, { cause: error }))
        return
      }
      waitTimer = setTimeout(() => {
        timedOut = true
        finish()
      }, waitMs)
    }
    ws.onmessage = (event) => {
      if (settled) return
      if (messages.length >= maxMessages) {
        truncated = true
        finish()
        return
      }
      const raw = (event as { data?: unknown }).data
      if (raw instanceof ArrayBuffer) {
        let data = new Uint8Array(raw)
        if (totalBytes + data.length > maxBytes) {
          truncated = true
          data = data.slice(0, Math.max(0, maxBytes - totalBytes))
        }
        if (data.length > 0) {
          messages.push({ data: bytesToBase64(data), bytes: data.length, binary: true })
          totalBytes += data.length
        }
      } else if (ArrayBuffer.isView(raw)) {
        let data = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
        if (totalBytes + data.length > maxBytes) {
          truncated = true
          data = data.slice(0, Math.max(0, maxBytes - totalBytes))
        }
        if (data.length > 0) {
          messages.push({ data: bytesToBase64(data), bytes: data.length, binary: true })
          totalBytes += data.length
        }
      } else {
        const text = typeof raw === 'string' ? raw : String(raw ?? '')
        const encoded = encoder.encode(text)
        if (totalBytes + encoded.length > maxBytes) {
          truncated = true
          const remaining = Math.max(0, maxBytes - totalBytes)
          const clipped = new TextDecoder().decode(encoded.slice(0, remaining))
          const clippedBytes = encoder.encode(clipped).length
          if (clipped.length > 0) {
            messages.push({ data: clipped, bytes: clippedBytes, binary: false })
            totalBytes += clippedBytes
          }
        } else {
          messages.push({ data: text, bytes: encoded.length, binary: false })
          totalBytes += encoded.length
        }
      }
      if (truncated || messages.length >= maxMessages) {
        if (messages.length >= maxMessages) truncated = true
        finish()
      }
    }
    ws.onerror = () => {
      if (!opened) {
        fail(
          new Error(
            `WebSocket 连接失败（${parsed.href}）。可能原因：跨域/混合内容限制、网络不可达、地址无效或服务器拒绝连接。`,
          ),
        )
      } else {
        errorNote = 'WebSocket 发生错误'
      }
    }
    ws.onclose = (event) => {
      closeCode = typeof event?.code === 'number' ? event.code : undefined
      closeReason = typeof event?.reason === 'string' ? event.reason : undefined
      finish()
    }
  })
}

/** 执行 web_request 工具：按协议路由到 WebSocket 或 fetch */
export async function executeWebRequest(
  rawArgs: unknown,
  deps: WebRequestDeps = {},
): Promise<Record<string, unknown>> {
  const args =
    rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
      ? (rawArgs as Record<string, unknown>)
      : {}
  const url = asString(args.url) ?? ''
  const parsed = resolveUrl(url)
  if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
    return await executeWebSocketRequest(parsed, args, deps)
  }
  return await executeFetchRequest(parsed, args, deps)
}

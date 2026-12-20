import { describe, expect, it, vi } from 'vitest'

import { executeWebRequest, type WebSocketConstructor, type WebSocketLike } from './requestTool'

function asFetch(impl: unknown): typeof fetch {
  return impl as typeof fetch
}

describe('web_request tool', () => {
  it('sends custom method, headers and JSON body and parses JSON response', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://example.com/api/items?x=1')
      expect(init?.method).toBe('POST')
      const headers = new Headers(init?.headers)
      expect(headers.get('authorization')).toBe('Bearer token')
      expect(headers.get('content-type')).toBe('application/json')
      expect(init?.body).toBe('{"name":"测试"}')
      return new Response(JSON.stringify({ ok: true, echo: '测试' }), {
        status: 201,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      })
    })
    const result = await executeWebRequest(
      {
        url: 'https://example.com/api/items?x=1',
        method: 'post',
        headers: { Authorization: 'Bearer token' },
        body: { name: '测试' },
      },
      { fetchImpl: asFetch(fetchMock) },
    )
    expect(result).toMatchObject({
      transport: 'fetch',
      protocol: 'https:',
      status: 201,
      ok: true,
      bodyEncoding: 'json',
      body: { ok: true, echo: '测试' },
      truncated: false,
    })
    expect(result.headers).toMatchObject({ 'content-type': 'application/json; charset=utf-8' })
  })

  it('passes non-http protocols to fetch without a scheme whitelist', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe('data:text/plain,hello')
      return new Response('hello', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      })
    })
    const result = await executeWebRequest(
      { url: 'data:text/plain,hello' },
      { fetchImpl: asFetch(fetchMock) },
    )
    expect(result).toMatchObject({
      transport: 'fetch',
      protocol: 'data:',
      body: 'hello',
      bodyEncoding: 'text',
    })
  })

  it('supports base64 bodies, binary responses and savePath', async () => {
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.method).toBe('PUT')
      expect(init?.body).toBeInstanceOf(Uint8Array)
      expect(Array.from(init?.body as Uint8Array)).toEqual([1, 2, 3])
      return new Response(png, {
        status: 200,
        headers: { 'content-type': 'image/png' },
      })
    })
    const saveFile = vi.fn(async () => ({}))
    const result = await executeWebRequest(
      {
        url: 'https://example.com/img.png',
        method: 'PUT',
        bodyBase64: 'AQID',
        savePath: '/downloads/img.png',
      },
      { fetchImpl: asFetch(fetchMock), saveFile },
    )
    expect(result).toMatchObject({
      bodyEncoding: 'base64',
      body: null,
      savedPath: '/downloads/img.png',
      bytes: 8,
      truncated: false,
    })
    expect(saveFile).toHaveBeenCalledWith('/downloads/img.png', Buffer.from(png).toString('base64'))
  })

  it('truncates responses exceeding maxBytes', async () => {
    const result = await executeWebRequest(
      { url: 'https://example.com/text', maxBytes: 5 },
      {
        fetchImpl: asFetch(
          vi.fn(async () => {
            return new Response('0123456789', {
              status: 200,
              headers: { 'content-type': 'text/plain' },
            })
          }),
        ),
      },
    )
    expect(result).toMatchObject({
      bytes: 5,
      truncated: true,
      body: '01234',
      bodyEncoding: 'text',
    })
  })

  it('reports CORS/network errors and respects pre-aborted signals', async () => {
    await expect(
      executeWebRequest(
        { url: 'https://example.com/fail' },
        {
          fetchImpl: asFetch(
            vi.fn(async () => {
              throw new TypeError('Failed to fetch')
            }),
          ),
        },
      ),
    ).rejects.toThrow('CORS')

    const fetchMock = vi.fn()
    const controller = new AbortController()
    controller.abort()
    await expect(
      executeWebRequest(
        { url: 'https://example.com/aborted' },
        { fetchImpl: asFetch(fetchMock), signal: controller.signal },
      ),
    ).rejects.toThrow('请求已取消')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('routes ws/wss to WebSocket, sends messages and collects responses', async () => {
    class FakeWebSocket implements WebSocketLike {
      static last: FakeWebSocket | undefined
      binaryType: BinaryType = 'blob'
      onopen: ((event: Event) => void) | null = null
      onmessage: ((event: MessageEvent) => void) | null = null
      onerror: ((event: Event) => void) | null = null
      onclose: ((event: CloseEvent) => void) | null = null
      sent: string[] = []
      closed = false
      constructor(
        public url: string,
        public protocols?: string | string[],
      ) {
        FakeWebSocket.last = this
        queueMicrotask(() => {
          this.onopen?.({} as Event)
          this.onmessage?.({ data: 'hello' } as MessageEvent)
          const binary = new TextEncoder().encode('bin').buffer as ArrayBuffer
          this.onmessage?.({ data: binary } as MessageEvent)
          this.onclose?.({ code: 1000, reason: 'done' } as CloseEvent)
        })
      }
      send(data: string) {
        this.sent.push(data)
      }
      close() {
        this.closed = true
      }
    }
    const result = await executeWebRequest(
      {
        url: 'wss://example.com/socket',
        protocols: ['chat'],
        headers: { Authorization: 'Bearer token' },
        send: ['a', { b: 1 }],
        waitMs: 1000,
      },
      { WebSocketImpl: FakeWebSocket as unknown as WebSocketConstructor },
    )
    expect(result).toMatchObject({
      transport: 'websocket',
      protocol: 'wss:',
      opened: true,
      sent: 2,
      closeCode: 1000,
      closeReason: 'done',
      truncated: false,
      timedOut: false,
    })
    expect(result.messages).toEqual([
      { data: 'hello', bytes: 5, binary: false },
      { data: 'Ymlu', bytes: 3, binary: true },
    ])
    expect(String(result.note)).toContain('不支持自定义请求头')
    expect(FakeWebSocket.last?.url).toBe('wss://example.com/socket')
    expect(FakeWebSocket.last?.protocols).toEqual(['chat'])
    expect(FakeWebSocket.last?.sent).toEqual(['a', '{"b":1}'])
  })
})

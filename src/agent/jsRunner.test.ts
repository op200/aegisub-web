import { describe, expect, it, vi } from 'vitest'

import type { AgentBridge } from './bridge'
import { runJsInPage } from './jsRunner'

describe('runJsInPage network requests', () => {
  it('allows custom JS to send arbitrary fetch requests', async () => {
    const originalFetch = globalThis.fetch
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe('https://example.com/echo')
      expect(init?.method).toBe('POST')
      expect(init?.body).toBe('ping')
      return new Response('pong', {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      })
    })
    globalThis.fetch = fetchMock as unknown as typeof fetch
    try {
      const result = await runJsInPage(
        {} as AgentBridge,
        `const response = await fetch('https://example.com/echo', { method: 'POST', body: 'ping' })
return { status: response.status, text: await response.text() }`,
      )
      expect(result.result).toEqual({ status: 200, text: 'pong' })
      expect(fetchMock).toHaveBeenCalledTimes(1)
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

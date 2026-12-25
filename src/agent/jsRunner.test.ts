import { describe, expect, it, vi } from 'vitest'

import type { AgentBridge } from './bridge'
import { runJsInPage } from './jsRunner'

it('rejects new bridge calls when a pending question resumes after cancellation', async () => {
  const controller = new AbortController()
  const apply = vi.fn()
  const ask = vi.fn(
    () =>
      new Promise<string>((resolve) => {
        controller.signal.addEventListener('abort', () => resolve('stopped'), { once: true })
      }),
  )
  const bridge = { user: { ask }, subtitles: { apply } } as unknown as AgentBridge
  const run = runJsInPage(
    bridge,
    'await api.user.ask({ question: "Proceed?" }); await api.subtitles.apply([])',
    { signal: controller.signal },
  )
  expect(ask).toHaveBeenCalledOnce()
  controller.abort()
  await expect(run).rejects.toMatchObject({ name: 'AbortError' })
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(apply).not.toHaveBeenCalled()
})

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

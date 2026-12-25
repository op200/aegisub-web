import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AgentBridge } from './bridge'
import { executeMcpTool } from './mcpExecutor'
import * as store from './store'
import { SUBAGENT_ALLOWED_TOOLS } from './subagent'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('MCP Agent tools', () => {
  it('validates calls and passes only valid, live edits to the same bridge without a model', async () => {
    const load = vi.spyOn(store, 'loadAgentConfig')
    const apply = vi.fn(async () => ({ revision: 3 }))
    const bridge = { subtitles: { apply } } as unknown as AgentBridge
    const { signal } = new AbortController()
    const commands = [{ type: 'updateCue', id: 'a', patch: { text: 'edited' } }]
    const args = { commands, label: 'change text' }
    const invalid = await executeMcpTool('edit_subtitles', { commands: 'bad' }, bridge, signal)
    expect(invalid.isError).toBe(true)
    expect(invalid.text).toContain('args.commands')
    expect((await executeMcpTool('no_such_tool', {}, bridge, signal)).isError).toBe(true)
    expect(
      (await executeMcpTool('edit_subtitles', args, bridge, AbortSignal.abort())).isError,
    ).toBe(true)
    expect(apply).not.toHaveBeenCalled()

    const result = await executeMcpTool('edit_subtitles', args, bridge, signal)
    expect(result).toEqual({ text: '{"revision":3}' })
    expect(apply).toHaveBeenCalledWith(commands, args.label)
    expect(load).not.toHaveBeenCalled()
  })

  it('routes interactive tools and page scripts to the supplied sidebar handlers', async () => {
    const ask = vi.fn(async () => ({ answer: 'yes' }))
    const write = vi.fn(async () => ({ ok: true }))
    const bridge = { user: { ask }, todo: { write } } as unknown as AgentBridge
    const { signal } = new AbortController()
    const question = { question: 'Continue?', options: ['yes', 'no'] }
    const answer = await executeMcpTool('ask_user', question, bridge, signal)
    expect(answer.text).toBe('{"answer":"yes"}')
    expect(ask).toHaveBeenCalledWith(question)
    const items = [{ content: 'check', status: 'completed' }]
    await executeMcpTool('todo_write', { items }, bridge, signal)
    expect(write).toHaveBeenCalledWith({ items })
    const code = 'return await api.user.ask({question: "Confirm?"})'
    const script = await executeMcpTool('run_js', { code }, bridge, signal)
    expect(ask).toHaveBeenLastCalledWith({ question: 'Confirm?' })
    expect(JSON.parse(script.text)).toMatchObject({ result: { answer: 'yes' } })
  })

  it('preserves screenshot, audio and video content independent of local model capabilities', async () => {
    const image = { mimeType: 'image/png', data: 'QQ==' }
    const audio = { mimeType: 'audio/wav', format: 'wav', data: 'Qg==' }
    const video = { mimeType: 'video/mp4', format: 'mp4', data: 'Qw==' }
    const readVideo = vi.fn(async () => ({ video }))
    const bridge = {
      capture: { ui: async () => ({ image, summary: 'ui' }) },
      media: { readAudio: async () => ({ audio }), readVideo },
    } as unknown as AgentBridge
    const { signal } = new AbortController()
    const screenshot = await executeMcpTool('screenshot', { target: 'ui' }, bridge, signal)
    expect(screenshot.images).toEqual([image])
    const result = await executeMcpTool('read_media', { kind: 'both' }, bridge, signal)
    expect(result.audios).toEqual([audio])
    expect(result.videos).toEqual([video])
    expect(readVideo).toHaveBeenCalledWith(
      expect.objectContaining({ includeVideo: true, inline: true }),
    )
  })

  it('delegates to the selected local model with the usual read-only tools and returns only its conclusion', async () => {
    vi.spyOn(store, 'loadAgentConfig').mockResolvedValue({
      providers: [
        {
          id: 'p',
          name: 'Mock',
          apiKey: 'test',
          protocol: 'openai-chat',
          baseUrl: 'https://mock.example',
        },
      ],
      models: ['first', 'selected'].map((id) => ({ id, label: id, model: id, providerId: 'p' })),
    })
    vi.spyOn(store, 'loadAgentUiState').mockReturnValue({
      open: false,
      width: 420,
      modelId: 'selected',
    })
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit) =>
        new Response(
          'data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    )
    vi.stubGlobal('fetch', fetchMock)
    const bridge = { state: { getState: async () => ({}) } } as AgentBridge
    const result = await executeMcpTool(
      'subagent',
      { task: 'review' },
      bridge,
      new AbortController().signal,
    )
    expect(JSON.parse(result.text)).toMatchObject({ ok: true, result: 'done' })
    expect(result.subagentMessages).toBeUndefined()
    const body = JSON.parse(String(fetchMock.mock.calls[0][1].body)) as {
      model: string
      tools: { function: { name: string } }[]
    }
    expect(body.model).toBe('selected')
    expect(body.tools.map((tool) => tool.function.name).sort()).toEqual(
      [...SUBAGENT_ALLOWED_TOOLS].sort(),
    )
  })
})

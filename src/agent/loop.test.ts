import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AgentBridge } from './bridge'
import { AGENT_INTRO_GUIDE } from './helpDocs'
import { createSubagentRunner, ensureIntro, pruneOldContent, runAgentLoop } from './loop'
import { buildEnvironmentSummary } from './prompts'
import type { AgentConfig, ChatMessage } from './types'

function sseResponse(events: Array<Record<string, unknown> | string>): Response {
  const encoder = new TextEncoder()
  const body = events
    .map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`)
    .join('')
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(body))
        controller.close()
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  )
}

function textStream(text: string): Response {
  return sseResponse([
    { choices: [{ delta: { content: text }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 4 } },
    '[DONE]',
  ])
}

function toolCallStream(name: string, args: string): Response {
  return sseResponse([
    {
      choices: [
        {
          delta: {
            tool_calls: [{ index: 0, id: 'call_1', function: { name, arguments: '' } }],
          },
        },
      ],
    },
    {
      choices: [
        {
          delta: { tool_calls: [{ index: 0, function: { arguments: args } }] },
          finish_reason: 'tool_calls',
        },
      ],
    },
    '[DONE]',
  ])
}

function responsesToolCallStream(callId: string, name: string, args: string): Response {
  const item = {
    type: 'function_call',
    id: `fc_${callId}`,
    call_id: callId,
    name,
    arguments: args,
  }
  return sseResponse([
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { ...item, arguments: '' },
    },
    {
      type: 'response.function_call_arguments.delta',
      output_index: 0,
      item_id: `fc_${callId}`,
      delta: args,
    },
    { type: 'response.output_item.done', output_index: 0, item },
    {
      type: 'response.completed',
      response: { usage: { input_tokens: 10, output_tokens: 4 }, output: [] },
    },
  ])
}

function responsesTextStream(text: string): Response {
  return sseResponse([
    { type: 'response.output_text.delta', delta: text },
    {
      type: 'response.completed',
      response: { usage: { input_tokens: 10, output_tokens: 4 }, output: [] },
    },
  ])
}

const config: AgentConfig = {
  providers: [
    {
      id: 'p1',
      name: 'Mock',
      protocol: 'openai-chat',
      baseUrl: 'https://mock.example/v1',
      apiKey: 'sk-test',
    },
  ],
  models: [
    {
      id: 'm1',
      providerId: 'p1',
      model: 'mock-model',
      label: 'Mock',
      supportsTools: true,
      supportsVision: true,
    },
  ],
}

function stubBridge(overrides: Partial<AgentBridge['subtitles']> = {}): AgentBridge {
  const state = {
    document: {
      name: 'test.ass',
      format: 'ass',
      revision: 1,
      cueCount: 2,
      styleNames: ['Default'],
    },
    selected: [],
    activeId: null,
    undoLabel: '',
    redoLabel: '',
    media: { videoTimeMs: 0, videoDurationMs: 1000 },
    fps: 24,
    frameCount: 24,
    keyframeCount: 0,
    scripts: [],
    dialog: null,
  }
  return {
    state: { getState: async () => state },
    subtitles: {
      getDocument: async () => ({}) as never,
      read: async () => ({}),
      getSelection: async () => ({}),
      getStyles: async () => [],
      getScriptInfo: async () => ({}),
      apply: async () => ({ ok: true }),
      select: async () => ({ ok: true }),
      selectRange: async () => ({ ok: true }),
      selectAll: async () => ({ ok: true }),
      setActive: async () => ({ ok: true }),
      undo: async () => ({ ok: true }),
      redo: async () => ({ ok: true }),
      search: async () => ({ found: false }),
      replaceAll: async () => ({ ok: true }),
      shiftTimes: async () => ({ ok: true }),
      exportText: async () => '',
      openFromVfs: async () => ({ ok: true }),
      saveToVfs: async () => ({ ok: true }),
      ...overrides,
    },
    commands: { list: async () => ({ count: 0, commands: {} }), run: async () => ({ ok: true }) },
    vfs: {} as AgentBridge['vfs'],
    fonts: { import: async ({ path }) => ({ ok: true, path, added: 1, families: ['Demo'] }) },
    automation: {} as AgentBridge['automation'],
    media: {} as AgentBridge['media'],
    capture: {} as AgentBridge['capture'],
    help: { get: () => ({}) },
    source: {
      list: async () => ({ files: [] }),
      search: async () => ({ matches: [] }),
      read: async () => ({ content: '' }),
    },
    options: {} as AgentBridge['options'],
    ui: {} as AgentBridge['ui'],
    todo: { write: async (params) => ({ ok: true, ...params }) },
    user: { ask: async () => ({ answer: '' }) },
    log: {} as AgentBridge['log'],
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('agent loop helpers', () => {
  it('shows selected row numbers and active row in environment summary', () => {
    const summary = buildEnvironmentSummary({
      document: { name: 'test.ass', format: 'ass', revision: 1, cueCount: 5 },
      selected: ['a', 'c'],
      selectedRows: [0, 2],
      selectedLineNumbers: [1, 3],
      activeId: 'c',
      activeRow: 2,
      activeLineNumber: 3,
      undoLabel: '',
      redoLabel: '',
    })
    expect(summary).toContain('选区: 2 行（0 基行号: 0, 2；1 基显示行号: 1, 3）')
    expect(summary).toContain('活动行: 行 2（显示第 3 行）')
    expect(summary).toContain('read_selection')
  })

  it('injects the intro message once before the first user message', () => {
    const messages: ChatMessage[] = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]
    ensureIntro(messages)
    expect(messages[0].meta?.kind).toBe('intro')
    expect(messages[1].role).toBe('user')
    const count = messages.length
    ensureIntro(messages)
    expect(messages.length).toBe(count)
  })

  it('prunes old images and oversized tool results', () => {
    const messages: ChatMessage[] = [
      {
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolCallId: 'c1',
            content: 'x'.repeat(4000),
            images: [{ mimeType: 'image/png', data: 'QUJD' }],
          },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'image', image: { mimeType: 'image/png', data: 'QUJD' } },
          { type: 'text', text: 'hi' },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'recent' }] },
    ]
    const pruned = pruneOldContent(messages, 1)
    const toolPart = pruned[0].content[0]
    expect(toolPart.type).toBe('tool_result')
    if (toolPart.type === 'tool_result') {
      expect(toolPart.images).toBeUndefined()
      expect(toolPart.content).toContain('较早工具结果已截断')
    }
    expect(pruned[1].content[0].type).toBe('text')
    expect(pruned[2]).toBe(messages[2])
  })

  it('prunes old audio/video attachments to text notes', () => {
    const messages: ChatMessage[] = [
      {
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolCallId: 'c1',
            content: 'media',
            audios: [{ mimeType: 'audio/wav', data: 'QUJD', format: 'wav' }],
            videos: [{ mimeType: 'video/mp4', data: 'REVG', format: 'mp4' }],
          },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'recent' }] },
    ]
    const pruned = pruneOldContent(messages, 1)
    const part = pruned[0].content[0]
    expect(part.type).toBe('tool_result')
    if (part.type === 'tool_result') {
      expect(part.audios).toBeUndefined()
      expect(part.videos).toBeUndefined()
      expect(part.preservedAudios).toEqual([{ mimeType: 'audio/wav', data: 'QUJD', format: 'wav' }])
      expect(part.content).toContain('1 段音频已省略')
      expect(part.content).toContain('1 段视频已省略')
    }
  })
})

describe('runAgentLoop', () => {
  it('streams a text response, injects intro once and reports usage', async () => {
    const fetchMock = vi.fn(async () => textStream('Hello!'))
    vi.stubGlobal('fetch', fetchMock)
    const updates: ChatMessage[][] = []
    const result = await runAgentLoop({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      config,
      modelId: 'm1',
      bridge: stubBridge(),
      signal: new AbortController().signal,
      onMessages: (messages) => updates.push(messages),
    })
    expect(result.stopReason).toBe('completed')
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 4 })
    expect(result.messages.filter((message) => message.meta?.kind === 'intro')).toHaveLength(1)
    const assistant = result.messages.find((message) => message.role === 'assistant')
    expect(assistant?.content).toEqual([{ type: 'text', text: 'Hello!' }])
    expect(updates.length).toBeGreaterThan(0)

    const requestInit = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1]
    const body = JSON.parse(String(requestInit.body)) as {
      messages: Array<{ role: string; content: string }>
      tools: Array<{ function: { name: string } }>
    }
    expect(body.messages[0].role).toBe('system')
    expect(body.messages[1].role).toBe('system')
    expect(body.messages[1].content).toBe(AGENT_INTRO_GUIDE)
    expect(body.messages[2]).toEqual({ role: 'user', content: 'hi' })
    expect(body.tools.length).toBeGreaterThan(10)
  })

  it('executes a read-only tool call and feeds the result back to the model', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(toolCallStream('read_app_state', '{}'))
      .mockResolvedValueOnce(textStream('Done'))
    vi.stubGlobal('fetch', fetchMock)
    const bridge = stubBridge()
    const result = await runAgentLoop({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'state?' }] }],
      config,
      modelId: 'm1',
      bridge,
      signal: new AbortController().signal,
      onMessages: () => undefined,
    })
    expect(result.stopReason).toBe('completed')
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const toolMessage = result.messages.find((message) => message.role === 'tool')
    expect(toolMessage?.content[0].type).toBe('tool_result')
    if (toolMessage?.content[0].type === 'tool_result') {
      expect(toolMessage.content[0].toolCallId).toBe('call_1')
      expect(toolMessage.content[0].content).toContain('test.ass')
    }
    const secondBody = JSON.parse(
      String((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body),
    ) as { messages: Array<{ role: string; tool_call_id?: string }> }
    expect(secondBody.messages.some((message) => message.role === 'tool')).toBe(true)
    expect(result.messages.filter((message) => message.meta?.kind === 'intro')).toHaveLength(1)
  })

  it('executes write tools directly without approval', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        toolCallStream('edit_subtitles', '{"commands":[{"type":"deleteCues","ids":["c1"]}]}'),
      )
      .mockResolvedValueOnce(textStream('Okay'))
    vi.stubGlobal('fetch', fetchMock)
    const apply = vi.fn(async () => ({ ok: true }))
    const result = await runAgentLoop({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'edit' }] }],
      config,
      modelId: 'm1',
      bridge: stubBridge({ apply }),
      signal: new AbortController().signal,
      onMessages: () => undefined,
    })
    expect(apply).toHaveBeenCalledWith([{ type: 'deleteCues', ids: ['c1'] }], undefined)
    const toolMessage = result.messages.find((message) => message.role === 'tool')
    if (toolMessage?.content[0].type === 'tool_result') {
      expect(toolMessage.content[0].isError).toBeFalsy()
      expect(toolMessage.content[0].content).toContain('"ok":true')
    }
    expect(result.stopReason).toBe('completed')
  })

  it('supports read_source tool calls', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(toolCallStream('read_source', '{"action":"read","path":"src/a.ts"}'))
      .mockResolvedValueOnce(textStream('Read'))
    vi.stubGlobal('fetch', fetchMock)
    const bridge = stubBridge()
    const read = vi.fn(async () => ({ path: 'src/a.ts', content: 'export const x = 1' }))
    bridge.source.read = read
    const result = await runAgentLoop({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'how does it work?' }] }],
      config,
      modelId: 'm1',
      bridge,
      signal: new AbortController().signal,
      onMessages: () => undefined,
    })
    expect(read).toHaveBeenCalledWith({
      path: 'src/a.ts',
      startLine: undefined,
      endLine: undefined,
      maxLines: undefined,
    })
    const toolMessage = result.messages.find((message) => message.role === 'tool')
    if (toolMessage?.content[0].type === 'tool_result') {
      expect(toolMessage.content[0].content).toContain('export const x = 1')
    }
  })

  it('delegates a read-only subagent and only feeds its conclusion back', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        toolCallStream('subagent', JSON.stringify({ task: '识别当前画面文字', role: '图像识别' })),
      )
      .mockResolvedValueOnce(textStream('画面文字：Hello'))
      .mockResolvedValueOnce(textStream('识别完成：Hello'))
    vi.stubGlobal('fetch', fetchMock)
    const result = await runAgentLoop({
      messages: [{ role: 'user', content: [{ type: 'text', text: '识别画面文字' }] }],
      config,
      modelId: 'm1',
      bridge: stubBridge(),
      signal: new AbortController().signal,
      onMessages: () => undefined,
    })
    expect(result.stopReason).toBe('completed')
    expect(fetchMock).toHaveBeenCalledTimes(3)
    const subagentBody = JSON.parse(
      String((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body),
    ) as {
      messages: Array<{ role: string; content: unknown }>
      tools: Array<{ function: { name: string } }>
    }
    expect(String(subagentBody.messages[0].content)).toContain('只读子代理')
    expect(subagentBody.messages.some((message) => message.role === 'system')).toBe(true)
    expect(subagentBody.messages).toHaveLength(2)
    const toolNames = subagentBody.tools.map((tool) => tool.function.name)
    expect(toolNames).toContain('screenshot')
    expect(toolNames).toContain('read_media')
    expect(toolNames).not.toContain('edit_subtitles')
    expect(toolNames).not.toContain('subagent')
    expect(toolNames).not.toContain('ask_user')
    const toolMessage = result.messages.find((message) => message.role === 'tool')
    if (toolMessage?.content[0].type === 'tool_result') {
      expect(toolMessage.content[0].isError).toBeFalsy()
      expect(toolMessage.content[0].content).toContain('画面文字：Hello')
      expect(toolMessage.content[0].images).toBeUndefined()
    }
    expect(result.usage).toEqual({ inputTokens: 20, outputTokens: 8 })
  })

  it.each([
    ['read_media', { kind: 'audio' }, 'saveAudioPath'],
    ['read_media', { kind: 'video' }, 'saveVideoPath'],
    ['screenshot', { target: 'video' }, 'savePath'],
    ['web_request', { url: 'https://mock.example/file' }, 'savePath'],
  ] as const)('hides and rejects subagent %s save parameters (%j, %s)', async (name, args, key) => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(toolCallStream(name, JSON.stringify({ ...args, [key]: '/out' })))
      .mockResolvedValueOnce(textStream('Done'))
    vi.stubGlobal('fetch', fetchMock)
    const bridge = stubBridge()
    const save = vi.fn()
    bridge.media.readAudio = bridge.media.readVideo = bridge.capture.video = bridge.vfs.write = save
    const run = createSubagentRunner({
      config,
      modelId: 'm1',
      bridge,
      signal: new AbortController().signal,
    })
    const result = await run({ task: 'review' })
    const body = JSON.parse(fetchMock.mock.calls[0][1].body) as {
      tools: { function: { name: string; parameters: { properties: object } } }[]
    }
    const params = body.tools.find((tool) => tool.function.name === name)?.function.parameters
    expect(params).toMatchObject({ additionalProperties: false })
    expect(params?.properties).not.toHaveProperty(key)
    expect(result.messages?.find((message) => message.role === 'tool')?.content[0]).toMatchObject({
      isError: true,
      content: expect.stringContaining(name + '.' + key),
    })
    expect(save).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('keeps subagent network payloads intact and allows the parent to save files', async () => {
    const url = 'https://mock.example/file'
    const body = { savePath: 'payload data' }
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(toolCallStream('subagent', '{"task":"review"}'))
      .mockResolvedValueOnce(
        toolCallStream('web_request', JSON.stringify({ url, method: 'POST', body })),
      )
      .mockResolvedValueOnce(new Response('ok'))
      .mockResolvedValueOnce(textStream('Done'))
      .mockResolvedValueOnce(
        toolCallStream('web_request', JSON.stringify({ url, savePath: '/out' })),
      )
      .mockResolvedValueOnce(new Response('ok'))
      .mockResolvedValueOnce(textStream('Saved'))
    vi.stubGlobal('fetch', fetchMock)
    const bridge = stubBridge()
    bridge.vfs.write = vi.fn(async () => ({ ok: true }))
    const result = await runAgentLoop({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'review and save' }] }],
      config,
      modelId: 'm1',
      bridge,
      signal: new AbortController().signal,
      onMessages: () => undefined,
    })
    expect(result.stopReason).toBe('completed')
    expect(fetchMock).toHaveBeenCalledWith(
      url,
      expect.objectContaining({ method: 'POST', body: JSON.stringify(body) }),
    )
    expect(fetchMock.mock.calls[4][1].body).toContain('"saveAudioPath"')
    expect(bridge.vfs.write).toHaveBeenCalledExactlyOnceWith({ path: '/out', base64: 'b2s=' })
  })

  it('runs subagent audio transcription with Responses tool-result media', async () => {
    const responsesConfig: AgentConfig = {
      providers: [
        {
          id: 'p2',
          name: 'OpenAI',
          protocol: 'openai-responses',
          baseUrl: 'https://mock.example/v1',
          apiKey: 'sk-test',
        },
      ],
      models: [
        {
          id: 'astra',
          providerId: 'p2',
          model: 'gpt-6.3-astra',
          label: 'Astra',
          supportsTools: true,
          supportsVision: true,
          supportsAudio: true,
          supportsVideo: true,
        },
      ],
    }
    const bridge = stubBridge()
    const readAudio = vi.fn(async (_params: unknown) => ({
      ok: true,
      summary: '音频片段',
      source: 'audio',
      name: '07.mkv',
      startMs: 135520,
      endMs: 138690,
      durationMs: 3170,
      truncated: false,
      mimeType: 'audio/wav',
      format: 'wav',
      sampleRate: 16000,
      channels: 1,
      byteLength: 101484,
      stats: { peak: 0.1, rmsDb: -20, silenceRatio: 0.2 },
      audio: { mimeType: 'audio/wav', data: 'QUJD', format: 'wav' },
    }))
    bridge.media = { readAudio } as unknown as AgentBridge['media']
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        responsesToolCallStream(
          'call_subagent',
          'subagent',
          JSON.stringify({
            task: '读取第128行音频并转写',
            role: '音频转写',
            model: 'astra',
            maxSteps: 10,
          }),
        ),
      )
      .mockResolvedValueOnce(
        responsesToolCallStream(
          'call_media',
          'read_media',
          JSON.stringify({
            kind: 'audio',
            cueId: '131',
            cueIndex: 127,
            startMs: 0,
            endMs: 0,
            startFrame: 0,
            endFrame: 0,
            inline: true,
          }),
        ),
      )
      .mockResolvedValueOnce(responsesTextStream('你好世界'))
      .mockResolvedValueOnce(responsesTextStream('已转写：你好世界'))
    vi.stubGlobal('fetch', fetchMock)
    const updates: ChatMessage[][] = []
    const result = await runAgentLoop({
      messages: [{ role: 'user', content: [{ type: 'text', text: '读取当前行音频并填入' }] }],
      config: responsesConfig,
      modelId: 'astra',
      bridge,
      signal: new AbortController().signal,
      onMessages: (messages) => updates.push(messages),
    })
    expect(result.stopReason).toBe('completed')
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(
      updates.some((messages) =>
        messages.some(
          (message) =>
            message.role === 'tool' &&
            message.content.some(
              (part) =>
                part.type === 'tool_result' &&
                part.pending === true &&
                (part.subagentMessages?.length ?? 0) > 0,
            ),
        ),
      ),
    ).toBe(true)
    expect(readAudio).toHaveBeenCalledTimes(1)
    const mediaParams = readAudio.mock.calls[0][0] as Record<string, unknown>
    expect(mediaParams).toMatchObject({ cueId: '131', cueIndex: 127, inline: true })
    expect(mediaParams.startMs).toBeUndefined()
    expect(mediaParams.endMs).toBeUndefined()
    expect(mediaParams.startFrame).toBeUndefined()
    expect(mediaParams.endFrame).toBeUndefined()

    const subagentSecondBody = JSON.parse(
      String((fetchMock.mock.calls[2] as unknown as [string, RequestInit])[1].body),
    ) as { input: Array<Record<string, unknown>> }
    const toolOutput = subagentSecondBody.input.find((item) => item.type === 'function_call_output')
    expect(toolOutput).toBeDefined()
    const mediaMessage = subagentSecondBody.input[subagentSecondBody.input.length - 1]
    expect(mediaMessage).toMatchObject({ type: 'message', role: 'user' })
    expect(
      (mediaMessage.content as Array<Record<string, unknown>>).some(
        (part) => part.type === 'input_audio' && part.audio_url === 'data:audio/wav;base64,QUJD',
      ),
    ).toBe(true)

    const finalToolMessage = result.messages.find((message) => message.role === 'tool')
    if (finalToolMessage?.content[0].type === 'tool_result') {
      expect(finalToolMessage.content[0].isError).toBeFalsy()
      expect(finalToolMessage.content[0].content).toContain('你好世界')
      expect(finalToolMessage.content[0].audios).toBeUndefined()
      expect(finalToolMessage.content[0].pending).toBeUndefined()
      expect(finalToolMessage.content[0].subagentMessages?.length).toBeGreaterThan(1)
      const nestedToolMessage = finalToolMessage.content[0].subagentMessages?.find(
        (message) => message.role === 'tool',
      )
      expect(nestedToolMessage?.content[0].type).toBe('tool_result')
      if (nestedToolMessage?.content[0].type === 'tool_result') {
        expect(nestedToolMessage.content[0].audios).toHaveLength(1)
      }
    }
    expect(result.usage).toEqual({ inputTokens: 40, outputTokens: 16 })
  })

  it('attaches audio from read_media and degrades video per model capability', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        toolCallStream('read_media', '{"kind":"both","startMs":0,"endMs":1000}'),
      )
      .mockResolvedValueOnce(textStream('Heard'))
    vi.stubGlobal('fetch', fetchMock)
    const bridge = stubBridge()
    const readAudio = vi.fn(async () => ({
      ok: true as const,
      summary: 'audio',
      source: 'audio' as const,
      name: 'a.wav',
      startMs: 0,
      endMs: 1000,
      durationMs: 1000,
      truncated: false,
      mimeType: 'audio/wav' as const,
      format: 'wav' as const,
      sampleRate: 16000,
      channels: 1,
      byteLength: 32044,
      stats: { peak: 0.5, rmsDb: -6, silenceRatio: 0 },
      audio: {
        mimeType: 'audio/wav',
        data: 'QUJD',
        format: 'wav' as const,
        durationMs: 1000,
      },
    }))
    const readVideo = vi.fn(async () => ({
      ok: true as const,
      summary: 'frames',
      name: 'v.mp4',
      startMs: 0,
      endMs: 1000,
      durationMs: 1000,
      truncated: false,
      mode: 'frames' as const,
      width: 320,
      height: 180,
      frames: [{ mimeType: 'image/jpeg', data: 'REVG' }],
      frameTimesMs: [500],
    }))
    bridge.media = { readAudio, readVideo } as unknown as AgentBridge['media']
    const audioConfig: AgentConfig = {
      ...config,
      models: [{ ...config.models[0], supportsAudio: true, supportsVideo: false }],
    }
    const result = await runAgentLoop({
      messages: [{ role: 'user', content: [{ type: 'text', text: 'listen' }] }],
      config: audioConfig,
      modelId: 'm1',
      bridge,
      signal: new AbortController().signal,
      onMessages: () => undefined,
    })
    expect(result.stopReason).toBe('completed')
    expect(readAudio).toHaveBeenCalledWith(
      expect.objectContaining({ startMs: 0, endMs: 1000, inline: true }),
    )
    expect(readVideo).toHaveBeenCalledWith(
      expect.objectContaining({ includeVideo: false, inline: false }),
    )
    const toolMessage = result.messages.find((message) => message.role === 'tool')
    const part = toolMessage?.content[0]
    expect(part?.type).toBe('tool_result')
    if (part?.type === 'tool_result') {
      expect(part.audios).toHaveLength(1)
      expect(part.images).toHaveLength(1)
      expect(part.videos).toBeUndefined()
      expect(part.content).toContain('未启用视频输入')
    }
    const secondBody = String((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body)
    expect(secondBody).toContain('"type":"input_audio"')
    expect(secondBody).toContain('"type":"image_url"')
    expect(secondBody).toContain('音频输入=是')
    expect(secondBody).toContain('视频输入=否')
  })
})

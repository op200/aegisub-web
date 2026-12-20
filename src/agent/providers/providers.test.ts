import { describe, expect, it } from 'vitest'

import type { ChatMessage } from '../types'
import { toAnthropicMessages } from './anthropic'
import {
  anthropicAdapter,
  getProtocolMediaCapabilities,
  openaiChatAdapter,
  openaiResponsesAdapter,
} from './index'
import { toOpenAiMessages, trimBaseUrl } from './openaiChat'
import { toResponsesInput } from './openaiResponses'
import { parseSse } from './sse'

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
}

describe('parseSse', () => {
  it('handles split chunks, CRLF, comments and multiline data', async () => {
    const events = []
    for await (const event of parseSse(
      streamOf([
        ': ping\r\n',
        'event: message\r\ndata: {"a":',
        '1}\r\n\r\n',
        'data: line1\ndata: line2\n\n',
      ]),
    )) {
      events.push(event)
    }
    expect(events).toEqual([
      { event: 'message', data: '{"a":1}', id: undefined },
      { event: undefined, data: 'line1\nline2', id: undefined },
    ])
  })
})

describe('toOpenAiMessages', () => {
  it('converts system, assistant tool calls and tool results with images', () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: [{ type: 'text', text: 'intro' }], meta: { kind: 'intro' } },
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'thinking' },
          { type: 'text', text: 'calling' },
          { type: 'tool_call', id: 'c1', name: 'screenshot', arguments: '{"target":"ui"}' },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolCallId: 'c1',
            name: 'screenshot',
            content: 'ok',
            images: [{ mimeType: 'image/png', data: 'QUJD' }],
          },
        ],
      },
    ]
    expect(toOpenAiMessages(messages)).toEqual([
      { role: 'system', content: 'intro' },
      { role: 'user', content: 'hello' },
      {
        role: 'assistant',
        content: 'calling',
        tool_calls: [
          {
            id: 'c1',
            type: 'function',
            function: { name: 'screenshot', arguments: '{"target":"ui"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'c1', content: 'ok' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '工具返回的截图如下：' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
        ],
      },
    ])
  })

  it('converts audio/video content parts and tool result media', () => {
    const messages: ChatMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'listen' },
          { type: 'audio', audio: { mimeType: 'audio/wav', data: 'QUJD', format: 'wav' } },
          { type: 'video', video: { mimeType: 'video/mp4', data: 'REVG', format: 'mp4' } },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolCallId: 'c2',
            content: 'ok',
            audios: [{ mimeType: 'audio/wav', data: 'QUJD', format: 'wav' }],
            videos: [{ mimeType: 'video/mp4', data: 'REVG', format: 'mp4' }],
          },
        ],
      },
    ]
    const converted = toOpenAiMessages(messages)
    expect(converted[0]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'listen' },
        { type: 'input_audio', input_audio: { data: 'QUJD', format: 'wav' } },
        { type: 'video_url', video_url: { url: 'data:video/mp4;base64,REVG' } },
      ],
    })
    expect(converted[1]).toEqual({ role: 'tool', tool_call_id: 'c2', content: 'ok' })
    expect(converted[2]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: '工具返回的音视频数据如下：' },
        { type: 'input_audio', input_audio: { data: 'QUJD', format: 'wav' } },
        { type: 'video_url', video_url: { url: 'data:video/mp4;base64,REVG' } },
      ],
    })
    const legacy = toOpenAiMessages(messages, { videoInputFormat: 'input_video' })
    const legacyContent = (legacy[0] as { content: Array<Record<string, unknown>> }).content
    expect(legacyContent[2]).toEqual({
      type: 'input_video',
      input_video: { url: 'data:video/mp4;base64,REVG' },
    })
  })

  it('trims trailing slashes from base urls', () => {
    expect(trimBaseUrl(' https://api.example.com/v1/// ')).toBe('https://api.example.com/v1')
  })
})

describe('toAnthropicMessages', () => {
  it('merges system context into user turn and keeps thinking signatures', () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: [{ type: 'text', text: 'intro' }], meta: { kind: 'intro' } },
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'thinking', signature: 'sig' },
          { type: 'tool_call', id: 't1', name: 'read_subtitles', arguments: '{"limit":5}' },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolCallId: 't1',
            name: 'read_subtitles',
            content: 'result',
            images: [{ mimeType: 'image/png', data: 'QUJD' }],
          },
        ],
      },
    ]
    expect(toAnthropicMessages(messages)).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'intro' },
          { type: 'text', text: 'hello' },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'thinking', signature: 'sig' },
          { type: 'tool_use', id: 't1', name: 'read_subtitles', input: { limit: 5 } },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 't1',
            is_error: false,
            content: [
              { type: 'text', text: 'result' },
              {
                type: 'image',
                source: { type: 'base64', media_type: 'image/png', data: 'QUJD' },
              },
            ],
          },
        ],
      },
    ])
  })

  it('degrades audio/video to text placeholders', () => {
    const messages: ChatMessage[] = [
      {
        role: 'user',
        content: [{ type: 'audio', audio: { mimeType: 'audio/wav', data: 'QUJD', format: 'wav' } }],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolCallId: 't1',
            content: 'ok',
            videos: [{ mimeType: 'video/mp4', data: 'REVG', format: 'mp4' }],
          },
        ],
      },
    ]
    const converted = toAnthropicMessages(messages)
    const blocks = converted.flatMap((message) => message.content)
    const textBlock = blocks.find((block) => block.type === 'text')
    expect(String(textBlock?.text)).toContain('Anthropic')
    const toolBlock = blocks.find((block) => block.type === 'tool_result')
    expect(toolBlock).toMatchObject({ type: 'tool_result', tool_use_id: 't1' })
    expect(JSON.stringify(toolBlock?.content)).toContain('视频')
  })
})

describe('openai-responses', () => {
  it('converts input items with system, assistant tool calls, tool outputs and audio', () => {
    const messages: ChatMessage[] = [
      { role: 'system', content: [{ type: 'text', text: 'intro' }] },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'listen' },
          { type: 'audio', audio: { mimeType: 'audio/wav', data: 'QUJD', format: 'wav' } },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'calling' },
          { type: 'tool_call', id: 'call_1', name: 'read_media', arguments: '{"kind":"audio"}' },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolCallId: 'call_1',
            content: 'ok',
            audios: [{ mimeType: 'audio/wav', data: 'QUJD', format: 'wav' }],
          },
        ],
      },
    ]
    expect(toResponsesInput(messages)).toEqual([
      { role: 'system', content: 'intro' },
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'listen' },
          { type: 'input_audio', audio_url: 'data:audio/wav;base64,QUJD' },
        ],
      },
      { role: 'assistant', content: 'calling' },
      {
        type: 'function_call',
        call_id: 'call_1',
        name: 'read_media',
        arguments: '{"kind":"audio"}',
      },
      { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: '工具返回的音视频数据如下：' },
          { type: 'input_audio', audio_url: 'data:audio/wav;base64,QUJD' },
        ],
      },
    ])
  })

  it('supports tool output media mode and retries with it when user media message returns 400', async () => {
    const messages: ChatMessage[] = [
      {
        role: 'assistant',
        content: [{ type: 'tool_call', id: 'call_1', name: 'read_media', arguments: '{}' }],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolCallId: 'call_1',
            content: 'ok',
            audios: [{ mimeType: 'audio/wav', data: 'QUJD', format: 'wav' }],
          },
        ],
      },
    ]
    expect(toResponsesInput(messages, 'tool_output')).toEqual([
      { type: 'function_call', call_id: 'call_1', name: 'read_media', arguments: '{}' },
      {
        type: 'function_call_output',
        call_id: 'call_1',
        output: [
          { type: 'input_text', text: 'ok' },
          { type: 'input_audio', audio_url: 'data:audio/wav;base64,QUJD' },
        ],
      },
    ])

    const originalFetch = globalThis.fetch
    const bodies: Array<Record<string, unknown>> = []
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      if (bodies.length === 1) {
        return new Response(JSON.stringify({ error: { message: 'bad request' } }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(
        streamOf([
          `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'ok' })}\n\n`,
          `data: ${JSON.stringify({
            type: 'response.completed',
            response: { usage: { input_tokens: 1, output_tokens: 1 }, output: [] },
          })}\n\n`,
        ]),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      )
    }) as typeof fetch
    try {
      const events = []
      for await (const streamEvent of openaiResponsesAdapter.streamChat(
        {
          id: 'p',
          name: 'p',
          protocol: 'openai-responses',
          baseUrl: 'https://example.com/v1',
          apiKey: 'k',
        },
        { id: 'm', providerId: 'p', model: 'gpt-6.3-astra', label: 'Astra' },
        { system: 'sys', messages, tools: [], signal: new AbortController().signal },
      )) {
        events.push(streamEvent)
      }
      expect(bodies).toHaveLength(2)
      const firstInput = bodies[0].input as Array<Record<string, unknown>>
      expect(firstInput[firstInput.length - 1]).toMatchObject({ role: 'user' })
      const secondInput = bodies[1].input as Array<Record<string, unknown>>
      const output = secondInput.find((item) => item.type === 'function_call_output')
        ?.output as Array<Record<string, unknown>>
      expect(Array.isArray(output)).toBe(true)
      expect(output.some((part) => part.type === 'input_audio')).toBe(true)
      expect(events).toContainEqual({ type: 'text_delta', text: 'ok' })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('falls back to chat completions when Responses keeps rejecting image media with 400', async () => {
    const messages: ChatMessage[] = [
      {
        role: 'assistant',
        content: [{ type: 'tool_call', id: 'call_1', name: 'read_media', arguments: '{}' }],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolCallId: 'call_1',
            content: 'ok',
            images: [{ mimeType: 'image/png', data: 'QUJD' }],
          },
        ],
      },
    ]
    const originalFetch = globalThis.fetch
    const urls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      urls.push(url)
      if (url.endsWith('/responses')) {
        return new Response(
          JSON.stringify({ error: { message: 'bad', code: 'invalid_request_error' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(
        streamOf([
          `data: ${JSON.stringify({
            choices: [{ delta: { content: '图像结果' }, finish_reason: 'stop' }],
          })}\n\n`,
          'data: [DONE]\n\n',
        ]),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      )
    }) as typeof fetch
    try {
      const events = []
      for await (const streamEvent of openaiResponsesAdapter.streamChat(
        {
          id: 'p',
          name: 'p',
          protocol: 'openai-responses',
          baseUrl: 'https://example.com/v1',
          apiKey: 'k',
        },
        { id: 'm', providerId: 'p', model: 'gpt-6.3-astra', label: 'Astra' },
        { system: 'sys', messages, tools: [], signal: new AbortController().signal },
      )) {
        events.push(streamEvent)
      }
      expect(urls).toEqual([
        'https://example.com/v1/responses',
        'https://example.com/v1/responses',
        'https://example.com/v1/chat/completions',
      ])
      expect(events).toContainEqual({ type: 'text_delta', text: '图像结果' })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('strips audio and tells the model when Responses rejects audio with 400', async () => {
    const messages: ChatMessage[] = [
      {
        role: 'assistant',
        content: [{ type: 'tool_call', id: 'call_1', name: 'read_media', arguments: '{}' }],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolCallId: 'call_1',
            content: 'ok',
            audios: [{ mimeType: 'audio/wav', data: 'QUJD', format: 'wav' }],
          },
        ],
      },
    ]
    const originalFetch = globalThis.fetch
    const urls: string[] = []
    const bodies: Array<Record<string, unknown>> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      urls.push(url)
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      if (bodies.length <= 2) {
        return new Response(
          JSON.stringify({
            error: { message: 'The request could not be processed.', code: 'invalid_request' },
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(
        streamOf([
          `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: '无法读取音频' })}\n\n`,
          `data: ${JSON.stringify({
            type: 'response.completed',
            response: { usage: { input_tokens: 1, output_tokens: 1 }, output: [] },
          })}\n\n`,
        ]),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      )
    }) as typeof fetch
    try {
      const events = []
      for await (const streamEvent of openaiResponsesAdapter.streamChat(
        {
          id: 'p',
          name: 'p',
          protocol: 'openai-responses',
          baseUrl: 'https://example.com/v1',
          apiKey: 'k',
        },
        { id: 'm', providerId: 'p', model: 'gpt-6.3-astra', label: 'Astra' },
        { system: 'sys', messages, tools: [], signal: new AbortController().signal },
      )) {
        events.push(streamEvent)
      }
      expect(urls).toEqual([
        'https://example.com/v1/responses',
        'https://example.com/v1/responses',
        'https://example.com/v1/responses',
      ])
      expect(JSON.stringify(bodies[0].input)).toContain('input_audio')
      const retried = JSON.stringify(bodies[2].input)
      expect(retried).not.toContain('input_audio')
      expect(retried).toContain('音频未送达')
      expect(events).toContainEqual({ type: 'text_delta', text: '无法读取音频' })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('throws with audio rejection detail when the audio-stripped retry also fails', async () => {
    const messages: ChatMessage[] = [
      {
        role: 'assistant',
        content: [{ type: 'tool_call', id: 'call_1', name: 'read_media', arguments: '{}' }],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolCallId: 'call_1',
            content: 'ok',
            audios: [{ mimeType: 'audio/wav', data: 'QUJD', format: 'wav' }],
          },
        ],
      },
    ]
    const originalFetch = globalThis.fetch
    const urls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      urls.push(url)
      return new Response(
        JSON.stringify({
          error: { message: 'The request could not be processed.', code: 'invalid_request' },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      )
    }) as typeof fetch
    try {
      const received: unknown[] = []
      await expect(
        (async () => {
          for await (const event of openaiResponsesAdapter.streamChat(
            {
              id: 'p',
              name: 'p',
              protocol: 'openai-responses',
              baseUrl: 'https://example.com/v1',
              apiKey: 'k',
            },
            { id: 'm', providerId: 'p', model: 'gpt-6.3-astra', label: 'Astra' },
            { system: 'sys', messages, tools: [], signal: new AbortController().signal },
          )) {
            received.push(event)
          }
        })(),
      ).rejects.toThrow('移除音频重试后仍失败')
      expect(received).toEqual([])
      expect(urls).toEqual([
        'https://example.com/v1/responses',
        'https://example.com/v1/responses',
        'https://example.com/v1/responses',
      ])
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('maps Responses SSE events to stream events', async () => {
    const event = (type: string, payload: Record<string, unknown>) =>
      `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`
    const sse = [
      event('response.output_text.delta', { delta: 'hi' }),
      event('response.output_item.added', {
        output_index: 1,
        item: {
          type: 'function_call',
          id: 'fc_1',
          call_id: 'call_1',
          name: 'read_media',
          arguments: '',
        },
      }),
      event('response.function_call_arguments.delta', {
        output_index: 1,
        item_id: 'fc_1',
        delta: '{"kind":"audio"}',
      }),
      event('response.output_item.done', {
        output_index: 1,
        item: {
          type: 'function_call',
          id: 'fc_1',
          call_id: 'call_1',
          name: 'read_media',
          arguments: '{"kind":"audio"}',
        },
      }),
      event('response.completed', {
        response: { usage: { input_tokens: 10, output_tokens: 5 }, output: [] },
      }),
    ]
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(streamOf(sse), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      })) as typeof fetch
    try {
      const events = []
      for await (const streamEvent of openaiResponsesAdapter.streamChat(
        {
          id: 'p',
          name: 'p',
          protocol: 'openai-responses',
          baseUrl: 'https://example.com/v1',
          apiKey: 'k',
        },
        {
          id: 'm',
          providerId: 'p',
          model: 'gpt-6.3-astra',
          label: 'Astra',
          supportsAudio: true,
        },
        {
          system: 'sys',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
          tools: [],
          signal: new AbortController().signal,
        },
      )) {
        events.push(streamEvent)
      }
      expect(events).toContainEqual({ type: 'text_delta', text: 'hi' })
      expect(events).toContainEqual({
        type: 'tool_call_start',
        index: 1,
        id: 'call_1',
        name: 'read_media',
      })
      expect(events).toContainEqual({
        type: 'tool_call_delta',
        index: 1,
        argumentsDelta: '{"kind":"audio"}',
      })
      expect(events).toContainEqual({ type: 'tool_call_end', index: 1 })
      expect(events).toContainEqual({ type: 'usage', inputTokens: 10, outputTokens: 5 })
      expect(events[events.length - 1]).toEqual({ type: 'done', stopReason: 'tool_calls' })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('reports protocol media capabilities', () => {
    expect(getProtocolMediaCapabilities('openai-chat')).toEqual({ audio: true, video: 'direct' })
    expect(getProtocolMediaCapabilities('openai-responses')).toEqual({
      audio: true,
      video: 'frames',
    })
    expect(getProtocolMediaCapabilities('anthropic-messages')).toEqual({
      audio: false,
      video: false,
    })
  })
})

describe('model request parameters', () => {
  async function consume(iterable: AsyncIterable<unknown>): Promise<void> {
    for await (const event of iterable) {
      void event
    }
  }

  it('maps reasoning effort, reasoning mode and top_p per protocol', async () => {
    const originalFetch = globalThis.fetch
    const bodies: Array<Record<string, unknown>> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      const url = String(input)
      const sse = url.endsWith('/messages')
        ? ['event: message_stop\ndata: {"type":"message_stop"}\n\n']
        : ['data: [DONE]\n\n']
      return new Response(streamOf(sse), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      })
    }) as typeof fetch
    const request = {
      system: 'sys',
      messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }],
      tools: [],
      signal: new AbortController().signal,
    }
    try {
      await consume(
        openaiChatAdapter.streamChat(
          {
            id: 'p',
            name: 'p',
            protocol: 'openai-chat',
            baseUrl: 'https://example.com/v1',
            apiKey: 'k',
          },
          {
            id: 'm',
            providerId: 'p',
            model: 'gpt-6.2-sol',
            label: 'Sol',
            topP: 0.9,
            reasoningEffort: 'high',
          },
          request,
        ),
      )
      await consume(
        openaiResponsesAdapter.streamChat(
          {
            id: 'p',
            name: 'p',
            protocol: 'openai-responses',
            baseUrl: 'https://example.com/v1',
            apiKey: 'k',
          },
          {
            id: 'm',
            providerId: 'p',
            model: 'gpt-6.2-sol',
            label: 'Sol',
            topP: 0.8,
            reasoningEffort: 'xhigh',
            reasoningMode: 'pro',
          },
          request,
        ),
      )
      await consume(
        anthropicAdapter.streamChat(
          {
            id: 'p',
            name: 'p',
            protocol: 'anthropic-messages',
            baseUrl: 'https://example.com/v1',
            apiKey: 'k',
          },
          {
            id: 'm',
            providerId: 'p',
            model: 'claude-sonnet-4-5',
            label: 'Claude',
            topP: 0.7,
            reasoningEffort: 'medium',
          },
          request,
        ),
      )
    } finally {
      globalThis.fetch = originalFetch
    }
    expect(bodies[0]).toMatchObject({ reasoning_effort: 'high', top_p: 0.9 })
    expect(bodies[1]).toMatchObject({ top_p: 0.8, reasoning: { effort: 'xhigh', mode: 'pro' } })
    expect(bodies[2]).toMatchObject({ top_p: 0.7, output_config: { effort: 'medium' } })
  })
})

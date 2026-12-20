import { describe, expect, it } from 'vitest'

import {
  fetchAnthropicModels,
  fetchOpenAiCompatibleModels,
  parseModelsResponse,
  prettifyModelLabel,
  resolveModelMetadata,
} from './modelsList'

describe('modelsList', () => {
  it('resolves catalog metadata for gpt-6.2-sol and gpt-6.3-astra', () => {
    const sol = resolveModelMetadata('gpt-6.2-sol')
    expect(sol).toMatchObject({
      label: 'GPT-6.2 Sol',
      contextWindow: 1_050_000,
      maxOutputTokens: 128_000,
      supportsTools: true,
      supportsVision: true,
      supportsAudio: false,
      supportsVideo: false,
      reasoning: true,
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      known: true,
    })
    const astra = resolveModelMetadata('openai/gpt-6.3-astra')
    expect(astra).toMatchObject({
      label: 'GPT-6.3 Astra',
      supportsAudio: true,
      supportsVideo: true,
      known: true,
    })
  })

  it('parses standard OpenAI /v1/models payload and filters non-chat models', () => {
    const models = parseModelsResponse({
      object: 'list',
      data: [
        { id: 'gpt-6.2-sol', object: 'model', created: 1, owned_by: 'openai' },
        { id: 'text-embedding-3-large', object: 'model' },
        { id: 'whisper-1', object: 'model' },
        { id: 'custom-model-x', object: 'model' },
      ],
    })
    expect(models.map((model) => model.id)).toEqual(['gpt-6.2-sol', 'custom-model-x'])
    expect(models[0].contextWindow).toBe(1_050_000)
    expect(models[1]).toMatchObject({
      label: 'Custom Model X',
      supportsTools: true,
      supportsVision: false,
    })
  })

  it('parses rich metadata from compatible providers', () => {
    const models = parseModelsResponse({
      data: [
        {
          id: 'acme/vision-omni',
          name: 'Acme Vision Omni',
          context_length: 200_000,
          top_provider: { max_completion_tokens: 32_000 },
          architecture: { input_modalities: ['text', 'image', 'audio', 'video'] },
          supported_parameters: ['tools', 'reasoning_effort'],
          reasoning_efforts: ['low', 'high'],
        },
        {
          id: 'acme/text-only',
          context_window: 64_000,
          max_output_tokens: 4096,
          capabilities: { tools: true, vision: false, reasoning: false },
          modalities: { input: ['text'] },
        },
      ],
    })
    expect(models.find((model) => model.id === 'acme/vision-omni')).toMatchObject({
      label: 'Acme Vision Omni',
      contextWindow: 200_000,
      maxOutputTokens: 32_000,
      supportsTools: true,
      supportsVision: true,
      supportsAudio: true,
      supportsVideo: true,
      reasoning: true,
      reasoningEfforts: ['low', 'high'],
    })
    expect(models.find((model) => model.id === 'acme/text-only')).toMatchObject({
      contextWindow: 64_000,
      maxOutputTokens: 4096,
      supportsVision: false,
      reasoning: false,
    })
  })

  it('parses { models: [...] } and top-level arrays and prettifies labels', () => {
    expect(parseModelsResponse({ models: ['claude-sonnet-4-5'] })[0]).toMatchObject({
      id: 'claude-sonnet-4-5',
      label: 'Claude Sonnet 4.5',
      contextWindow: 200_000,
    })
    expect(prettifyModelLabel('qwen3.8-omni-flash')).toBe('Qwen3.8 Omni Flash')
  })

  it('parses nested reasoning effort capabilities from compatible gateways', () => {
    const models = parseModelsResponse({
      data: [
        {
          id: 'gateway/reasoning-model',
          capabilities: {
            reasoning: { supported: true, efforts: ['low', 'medium', 'high'] },
          },
        },
        {
          id: 'gateway/reasoning-string',
          reasoning_effort: 'high',
        },
      ],
    })
    expect(models.find((model) => model.id === 'gateway/reasoning-model')).toMatchObject({
      reasoning: true,
      reasoningEfforts: ['low', 'medium', 'high'],
    })
    expect(models.find((model) => model.id === 'gateway/reasoning-string')).toMatchObject({
      reasoning: true,
      reasoningEfforts: ['high'],
    })
  })

  it('fetches OpenAI-compatible /models with bearer auth', async () => {
    const originalFetch = globalThis.fetch
    let capturedUrl = ''
    let capturedAuth = ''
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input)
      capturedAuth = new Headers(init?.headers).get('authorization') ?? ''
      return new Response(JSON.stringify({ object: 'list', data: [{ id: 'gpt-6.2-sol' }] }), {
        status: 200,
      })
    }) as typeof fetch
    try {
      const models = await fetchOpenAiCompatibleModels({
        id: 'p',
        name: 'p',
        protocol: 'openai-chat',
        baseUrl: 'https://example.com/v1/',
        apiKey: 'sk-test',
      })
      expect(capturedUrl).toBe('https://example.com/v1/models')
      expect(capturedAuth).toBe('Bearer sk-test')
      expect(models[0]).toMatchObject({ id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('fetches Anthropic /models with x-api-key and pagination', async () => {
    const originalFetch = globalThis.fetch
    const urls: string[] = []
    let capturedKey = ''
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      urls.push(String(input))
      capturedKey = new Headers(init?.headers).get('x-api-key') ?? ''
      const firstPage = urls.length === 1
      return new Response(
        JSON.stringify(
          firstPage
            ? {
                data: [
                  { id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5', type: 'model' },
                ],
                has_more: true,
                last_id: 'claude-sonnet-4-5',
              }
            : {
                data: [{ id: 'claude-haiku-4-5', display_name: 'Claude Haiku 4.5', type: 'model' }],
                has_more: false,
              },
        ),
        { status: 200 },
      )
    }) as typeof fetch
    try {
      const models = await fetchAnthropicModels({
        id: 'p',
        name: 'p',
        protocol: 'anthropic-messages',
        baseUrl: 'https://api.anthropic.com/v1',
        apiKey: 'sk-ant',
      })
      expect(capturedKey).toBe('sk-ant')
      expect(urls).toHaveLength(2)
      expect(urls[1]).toContain('after_id=claude-sonnet-4-5')
      expect(models.map((model) => model.id).sort()).toEqual([
        'claude-haiku-4-5',
        'claude-sonnet-4-5',
      ])
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

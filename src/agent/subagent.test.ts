import { describe, expect, it, vi } from 'vitest'

import type { AgentBridge } from './bridge'
import { buildEnvironmentSummary } from './prompts'
import { extractFinalAssistantText, resolveSubagentModelId } from './subagent'
import { executeTool } from './tools/executor'
import type { AgentConfig, ChatMessage } from './types'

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
      model: 'mock-text',
      label: 'Text Model',
      supportsTools: true,
      supportsVision: false,
    },
    {
      id: 'm2',
      providerId: 'p1',
      model: 'mock-vision',
      label: 'Vision Model',
      supportsTools: true,
      supportsVision: true,
      supportsAudio: true,
    },
  ],
}

describe('subagent helpers', () => {
  it('resolves current, id, wire model and display name', () => {
    expect(resolveSubagentModelId(config, 'm1')).toEqual({ ok: true, modelId: 'm1' })
    expect(resolveSubagentModelId(config, 'm1', 'same')).toEqual({ ok: true, modelId: 'm1' })
    expect(resolveSubagentModelId(config, 'm1', 'm2')).toEqual({ ok: true, modelId: 'm2' })
    expect(resolveSubagentModelId(config, 'm1', 'mock-vision')).toEqual({
      ok: true,
      modelId: 'm2',
    })
    expect(resolveSubagentModelId(config, 'm1', 'vision model')).toEqual({
      ok: true,
      modelId: 'm2',
    })
    expect(resolveSubagentModelId(config, 'm1', 'Vision Model[id=m2]')).toEqual({
      ok: true,
      modelId: 'm2',
    })
    expect(resolveSubagentModelId(config, 'm1', 'Vision Model (id=m2; 视觉=是 音频=是)')).toEqual({
      ok: true,
      modelId: 'm2',
    })
    expect(resolveSubagentModelId(config, 'm1', 'id=m2')).toEqual({
      ok: true,
      modelId: 'm2',
    })
    expect(resolveSubagentModelId(config, 'm1', 'mock-vision-m2')).toEqual({
      ok: true,
      modelId: 'm2',
    })
    expect(resolveSubagentModelId(config, 'm1', 'mockvisionm2')).toEqual({
      ok: true,
      modelId: 'm2',
    })
  })

  it('reports configured models when requested model is unknown', () => {
    const result = resolveSubagentModelId(config, 'm1', 'missing')
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toContain('missing')
      expect(result.error).toContain('Vision Model')
      expect(result.error).toContain('m2')
    }
  })

  it('extracts the last non-empty assistant text and skips tool-only messages', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'task' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '先看截图' },
          { type: 'tool_call', id: 'c1', name: 'screenshot', arguments: '{}' },
        ],
      },
      { role: 'tool', content: [{ type: 'tool_result', toolCallId: 'c1', content: 'ok' }] },
      { role: 'assistant', content: [{ type: 'reasoning', text: '思考' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: '识别结果：' },
          { type: 'text', text: 'Hello' },
        ],
      },
    ]
    expect(extractFinalAssistantText(messages)).toBe('识别结果：\nHello')
    expect(extractFinalAssistantText([])).toBe('')
  })

  it('mentions subagent delegation and configured models in environment summary', () => {
    const summary = buildEnvironmentSummary(
      { document: { name: 'a.ass', format: 'ass', cueCount: 1 } },
      {
        label: 'Text Model',
        model: 'mock-text',
        supportsVision: false,
        audio: false,
        video: false,
      },
      [
        { id: 'm1', label: 'Text Model', supportsVision: false, audio: false, video: false },
        { id: 'm2', label: 'Vision Model', supportsVision: true, audio: true, video: false },
      ],
    )
    expect(summary).toContain('可委派模型')
    expect(summary).toContain('Vision Model')
    expect(summary).toContain('视觉=是')
    expect(summary).toContain('subagent')
  })
})

describe('subagent tool execution', () => {
  it('returns the subagent conclusion and usage', async () => {
    const runSubagent = vi.fn(async () => ({
      ok: true,
      text: '画面文字：Hello',
      modelId: 'm2',
      modelLabel: 'Vision Model',
      role: '图像识别',
      usage: { inputTokens: 100, outputTokens: 20 },
    }))
    const result = await executeTool(
      'subagent',
      { task: '识别当前画面文字', role: '图像识别', model: 'Vision Model' },
      { bridge: {} as AgentBridge, runSubagent },
    )
    expect(runSubagent).toHaveBeenCalledWith(
      {
        task: '识别当前画面文字',
        role: '图像识别',
        model: 'Vision Model',
        maxSteps: undefined,
      },
      undefined,
    )
    expect(result.isError).toBeUndefined()
    expect(result.text).toContain('画面文字：Hello')
    expect(result.text).toContain('Vision Model')
    expect(result.usage).toEqual({ inputTokens: 100, outputTokens: 20 })
  })

  it('marks subagent failures as tool errors and preserves partial text', async () => {
    const runSubagent = vi.fn(async () => ({
      ok: false,
      text: '已读取部分帧',
      error: '已达到最大工具迭代次数',
      usage: { inputTokens: 5, outputTokens: 2 },
    }))
    const result = await executeTool(
      'subagent',
      { task: '分析视频' },
      { bridge: {} as AgentBridge, runSubagent },
    )
    expect(result.isError).toBe(true)
    expect(result.text).toContain('已达到最大工具迭代次数')
    expect(result.text).toContain('已读取部分帧')
    expect(result.usage).toEqual({ inputTokens: 5, outputTokens: 2 })
  })
})

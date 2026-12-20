import { describe, expect, it } from 'vitest'

import type { ChatMessage } from '../agent/types'
import {
  formatConversationForCopy,
  formatFullLogForCopy,
  formatMessageContentForCopy,
} from './agentCopyFormat'

const messages: ChatMessage[] = [
  {
    id: 'sys',
    role: 'system',
    content: [{ type: 'text', text: '系统指南' }],
    meta: { kind: 'intro' },
  },
  {
    id: 'u1',
    role: 'user',
    content: [
      { type: 'text', text: '读取当前行的音频' },
      { type: 'image', image: { mimeType: 'image/png', data: 'AAA' } },
    ],
  },
  {
    id: 'a1',
    role: 'assistant',
    content: [
      { type: 'reasoning', text: '先读取选区' },
      { type: 'tool_call', id: 'call_1', name: 'read_selection', arguments: '{"limit":1}' },
    ],
  },
  {
    id: 't1',
    role: 'tool',
    content: [
      {
        type: 'tool_result',
        toolCallId: 'call_1',
        name: 'read_selection',
        content: '{"rows":[127]}',
        audios: [{ mimeType: 'audio/wav', data: 'QUJD', format: 'wav' }],
      },
    ],
  },
  {
    id: 'a2',
    role: 'assistant',
    content: [{ type: 'text', text: '已识别为“你好”。' }],
  },
]

describe('agent copy formatting', () => {
  it('copies conversation as dialogue without system or tool logs', () => {
    const text = formatConversationForCopy(messages)
    expect(text).toContain('## User\n读取当前行的音频\n[1 image]')
    expect(text).toContain('## Assistant\n已识别为“你好”。')
    expect(text).not.toContain('系统指南')
    expect(text).not.toContain('[Tool call')
    expect(text).not.toContain('[Tool result')
    expect(text).not.toContain('[Reasoning]')
    expect(text).not.toContain('read_selection')
  })

  it('copies full log including system prompt, tool calls, tool results and errors', () => {
    const text = formatFullLogForCopy(messages, '请求失败')
    expect(text).toContain('## System (intro)\n系统指南')
    expect(text).toContain('[Reasoning]\n先读取选区')
    expect(text).toContain('[Tool call: read_selection]\n{"limit":1}')
    expect(text).toContain('[Tool result: read_selection]\n{"rows":[127]}')
    expect(text).toContain('[1 audio clip(s)]')
    expect(text).toContain('## Error\n请求失败')
  })

  it('keeps full message content when copying a single message', () => {
    expect(formatMessageContentForCopy(messages[2])).toContain('[Tool call: read_selection]')
    expect(formatMessageContentForCopy(messages[2])).toContain('[Reasoning]')
  })

  it('includes nested subagent transcript in full log', () => {
    const withSubagent: ChatMessage[] = [
      {
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolCallId: 'call_s',
            name: 'subagent',
            content: '{"ok":true}',
            subagentMessages: [
              { role: 'user', content: [{ type: 'text', text: '识别音频' }] },
              { role: 'assistant', content: [{ type: 'text', text: '识别结果' }] },
            ],
          },
        ],
      },
    ]
    const log = formatFullLogForCopy(withSubagent)
    expect(log).toContain('[Subagent transcript]')
    expect(log).toContain('## User\n识别音频')
    expect(log).toContain('## Assistant\n识别结果')
  })
})

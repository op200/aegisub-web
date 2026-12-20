import { describe, expect, it } from 'vitest'

import {
  loadAgentUiState,
  normalizeAgentSession,
  sortAgentSessionSummaries,
  summarizeAgentSession,
  updateAgentUiState,
} from './store'

describe('agent UI state', () => {
  it('falls back to defaults for missing or corrupted storage', () => {
    localStorage.clear()
    const defaults = loadAgentUiState()
    expect(defaults.open).toBe(false)
    expect(defaults.width).toBeGreaterThanOrEqual(320)
    expect(defaults.modelId).toBe('')
    localStorage.setItem('aegisub.agent.ui', '{not json')
    expect(loadAgentUiState()).toEqual(defaults)
  })

  it('merges updates and ignores legacy approval fields', () => {
    localStorage.clear()
    const next = updateAgentUiState({ open: true, width: 512, modelId: 'm1' })
    expect(next.open).toBe(true)
    expect(next.width).toBe(512)
    expect(loadAgentUiState()).toEqual({ open: true, width: 512, modelId: 'm1' })
    localStorage.setItem(
      'aegisub.agent.ui',
      JSON.stringify({ open: true, approvalMode: 'ask', allowedTools: ['vfs'], width: 400 }),
    )
    expect(loadAgentUiState()).toEqual({ open: true, width: 400, modelId: '' })
  })
})

describe('agent session summaries', () => {
  it('normalizes persisted composer drafts', () => {
    const base = {
      id: 's1',
      title: 'first',
      createdAt: 1,
      updatedAt: 2,
      messages: [],
    }
    expect(normalizeAgentSession({ ...base, draft: 'unsent draft' }).draft).toBe('unsent draft')
    expect(normalizeAgentSession({ ...base, draft: '' }).draft).toBeUndefined()
    expect(
      normalizeAgentSession({ ...base, draft: 123 as unknown as string }).draft,
    ).toBeUndefined()
  })

  it('summarizes sessions and sorts by updatedAt descending', () => {
    const summary = summarizeAgentSession({
      id: 's1',
      title: 'first',
      createdAt: 100,
      updatedAt: 300,
      modelId: 'm1',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
      ],
    })
    expect(summary).toEqual({
      id: 's1',
      title: 'first',
      createdAt: 100,
      updatedAt: 300,
      modelId: 'm1',
      messageCount: 2,
    })
    const sorted = sortAgentSessionSummaries([
      { id: 'old', title: '', createdAt: 1, updatedAt: 10, messageCount: 0 },
      summary,
      { id: 'mid', title: '', createdAt: 2, updatedAt: 200, messageCount: 1 },
    ])
    expect(sorted.map((item) => item.id)).toEqual(['s1', 'mid', 'old'])
  })
})

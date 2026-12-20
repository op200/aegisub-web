import { describe, expect, it } from 'vitest'

import { AGENT_INTRO_GUIDE, BRIDGE_METHODS, helpGet } from './helpDocs'
import { TOOL_DEFS } from './tools/schemas'

describe('helpDocs registry', () => {
  it('provides a help entry for every bridge method and namespace', () => {
    for (const [namespace, methods] of Object.entries(BRIDGE_METHODS)) {
      const namespaceHelp = helpGet({ topic: namespace }) as Record<string, unknown>
      expect(namespaceHelp.error, `namespace ${namespace}`).toBeUndefined()
      expect(namespaceHelp.kind).toBe('namespace')
      expect(namespaceHelp.methods).toEqual(methods)
      for (const method of methods) {
        const entry = helpGet({ topic: `${namespace}.${method}` }) as Record<string, unknown>
        expect(entry.error, `${namespace}.${method}`).toBeUndefined()
        expect(entry.kind).toBe('api')
        expect(entry.id).toBe(`${namespace}.${method}`)
        expect(String(entry.title ?? '').length).toBeGreaterThan(0)
        expect(String(entry.summary ?? '').length).toBeGreaterThan(0)
      }
    }
  })

  it('provides a tool help entry for every registered tool', () => {
    for (const tool of TOOL_DEFS) {
      const entry = helpGet({ topic: `tool:${tool.name}` }) as Record<string, unknown>
      expect(entry.error, tool.name).toBeUndefined()
      expect(entry.kind).toBe('tool')
      expect(String(entry.title ?? '').length).toBeGreaterThan(0)
    }
  })

  it('keeps the intro guide aligned with tools and namespaces', () => {
    const intro = helpGet({ topic: 'intro' }) as { topic: string; content: string }
    expect(intro.topic).toBe('intro')
    expect(intro.content).toBe(AGENT_INTRO_GUIDE)
    for (const tool of TOOL_DEFS) {
      expect(AGENT_INTRO_GUIDE, `tool ${tool.name}`).toContain(tool.name)
    }
    for (const namespace of Object.keys(BRIDGE_METHODS)) {
      expect(AGENT_INTRO_GUIDE, `namespace ${namespace}`).toContain(namespace)
    }
    expect(AGENT_INTRO_GUIDE).toContain('help({topic:"intro"})')
  })

  it('supports search, list and unknown topics', () => {
    const search = helpGet({ search: 'keyframe' }) as { count: number; results: unknown[] }
    expect(search.count).toBeGreaterThan(0)
    expect(search.results.length).toBe(search.count)
    const list = helpGet() as { topics: string[] }
    expect(list.topics).toContain('intro')
    expect(list.topics).toContain('tool:screenshot')
    const unknown = helpGet({ topic: 'does.not.exist' }) as { error?: string }
    expect(unknown.error).toContain('Unknown help topic')
  })
})

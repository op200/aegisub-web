import { describe, expect, it } from 'vitest'

import type { AgentBridge } from './bridge'
import { AGENT_INTRO_GUIDE, BRIDGE_METHODS, HELP_ENTRIES, helpGet } from './helpDocs'
import { runJsInPage } from './jsRunner'
import { MCP_TOOLS } from './mcpClient'
import { SUBAGENT_SYSTEM_PROMPT, SYSTEM_PROMPT } from './prompts'
import { TOOL_DEFS } from './tools/schemas'
import { validateToolArgs } from './tools/validate'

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
      expect(entry.summary).toBe(tool.description)
      expect(entry.inputSchema).toEqual(tool.parameters)
      expect(entry.inputSchema).not.toBe(tool.parameters)
      expect(entry.returns).toBeTruthy()
      expect(validateToolArgs(tool.parameters, entry.example), tool.name).toEqual({
        ok: true,
        errors: [],
      })
    }
  })

  it('returns the documented bridge result when an API example is pasted into run_js', async () => {
    const bridge = Object.fromEntries(
      Object.entries(BRIDGE_METHODS).map(([ns, methods]) => [
        ns,
        Object.fromEntries(
          methods.map((method) => [
            method,
            async () => ({
              id: ns + '.' + method,
              activeId: 'cue-1',
            }),
          ]),
        ),
      ]),
    ) as unknown as AgentBridge
    await Promise.all(
      HELP_ENTRIES.map(async (entry) => {
        if (entry.kind !== 'api' || typeof entry.example !== 'string') return
        const { result } = await runJsInPage(bridge, entry.example)
        expect(result, entry.id).toMatchObject({ id: entry.id })
      }),
    )
  })

  it('documents edits and VFS writes in both discovery and tool help', () => {
    const edit = helpGet('tool:edit_subtitles') as { inputSchema: Record<string, unknown> }
    expect(edit.inputSchema).toMatchObject({
      properties: {
        commands: {
          items: {
            properties: {
              style: { type: 'object' },
              attachment: { required: ['name', 'group', 'data'] },
              cues: { type: 'array' },
              info: { type: 'object' },
              styles: { type: 'array' },
            },
          },
        },
      },
    })
    expect(helpGet('tool:lua')).toMatchObject({
      inputSchema: { properties: { apply: { type: 'boolean', default: true } } },
    })
    for (const name of ['read_media', 'screenshot', 'web_request', 'todo_write']) {
      expect(MCP_TOOLS.find((tool) => tool.name === name)?.annotations.readOnlyHint, name).toBe(
        false,
      )
    }
  })

  it('keeps the default guide and discovery text short, with details on demand', () => {
    expect(AGENT_INTRO_GUIDE.length).toBeLessThan(1500)
    expect(SYSTEM_PROMPT.length).toBeLessThan(1000)
    expect(SUBAGENT_SYSTEM_PROMPT.length).toBeLessThan(500)
    expect(JSON.stringify(helpGet()).length).toBeLessThan(900)
    expect(helpGet()).not.toHaveProperty('namespaces')
    expect(helpGet('list')).toMatchObject({ namespaces: BRIDGE_METHODS })
    const descriptions = JSON.stringify(TOOL_DEFS, (key, value: unknown) =>
      key === 'description' ? '' : value,
    )
    expect(JSON.stringify(TOOL_DEFS).length - descriptions.length).toBeLessThan(4500)
    expect(helpGet('subtitles.apply')).toMatchObject({
      params: '(commands: CoreCommand[], label?: string)',
      example: expect.stringContaining('api.subtitles.apply(['),
    })
  })

  it('searches arguments, examples and return fields, and pages all tool entries', () => {
    const search = (query: string, offset = 0) =>
      helpGet({ search: query, offset }) as {
        count: number
        returned: number
        nextOffset?: number
        results: { id: string }[]
      }
    const first = search('tool:')
    expect(first).toMatchObject({ count: TOOL_DEFS.length, returned: 20, nextOffset: 20 })
    const last = search('tool:', first.nextOffset)
    expect(last.nextOffset).toBeUndefined()
    expect([...first.results, ...last.results].map((entry) => entry.id)).toEqual(
      TOOL_DEFS.map((tool) => 'tool:' + tool.name),
    )
    for (const [query, id] of [
      ['MAXRESULTS', 'source.search'],
      ['maxResults', 'tool:read_source'],
      ['runAgentLoop', 'source.search'],
      ['updatedCueIds', 'tool:edit_subtitles'],
    ]) {
      expect(search(query).results.map((entry) => entry.id)).toContain(id)
    }
    expect(helpGet({ search: 'unfindable-12345' })).toMatchObject({ count: 0, results: [] })
    expect(helpGet({ search: 'tool:', offset: 1000 })).toMatchObject({
      count: TOOL_DEFS.length,
      results: [],
    })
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

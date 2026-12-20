import { describe, expect, it } from 'vitest'

import { listSource, readSource, searchSource } from './sourceAccess'

describe('sourceAccess', () => {
  it('lists bundled source files with prefix and query filters', () => {
    const all = listSource() as { files: string[]; total: number }
    expect(all.total).toBeGreaterThan(20)
    expect(all.files).toContain('src/agent/sourceAccess.ts')
    expect(all.files).toContain('src/ui/App.tsx')
    const agentFiles = listSource({ prefix: 'src/agent' }) as { files: string[] }
    expect(agentFiles.files.every((path) => path.startsWith('src/agent/'))).toBe(true)
    expect(agentFiles.files).toContain('src/agent/helpDocs.ts')
    const filtered = listSource({ query: 'AgentSidebar' }) as { files: string[] }
    expect(filtered.files).toEqual(['src/ui/components/AgentSidebar.tsx'])
  })

  it('reads source ranges and reports missing files', async () => {
    const result = (await readSource({
      path: '/src/agent/sourceAccess.ts',
      startLine: 1,
      endLine: 5,
    })) as { path: string; totalLines: number; content: string; truncated: boolean }
    expect(result.path).toBe('src/agent/sourceAccess.ts')
    expect(result.totalLines).toBeGreaterThan(50)
    expect(result.content.split('\n')[0]).toBe('/**')
    expect(result.truncated).toBe(true)
    await expect(readSource({ path: 'src/not-exist.ts' })).rejects.toThrow('源码文件不存在')
  })

  it('searches text and regex across source files', async () => {
    const text = (await searchSource({
      query: 'export async function runAgentLoop',
      glob: 'src/agent/*.ts',
      maxResults: 5,
    })) as { matches: Array<{ path: string; line: number; text: string }>; truncated: boolean }
    expect(text.matches.some((match) => match.path === 'src/agent/loop.ts')).toBe(true)
    expect(text.matches[0]?.line).toBeGreaterThan(0)
    const regex = (await searchSource({
      query: 'export (async )?function run(AgentLoop|JsInPage)',
      path: 'src/agent',
      regex: true,
    })) as { matches: Array<{ path: string }> }
    const paths = regex.matches.map((match) => match.path)
    expect(paths).toContain('src/agent/loop.ts')
    expect(paths).toContain('src/agent/jsRunner.ts')
  })
})

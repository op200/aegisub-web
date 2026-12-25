import { describe, expect, it, vi } from 'vitest'

import { listSource, readSource, searchSource } from './sourceAccess'

const lines = Array.from({ length: 200 }, (_, i) => String(i) + '\\"'.repeat(90))
vi.mock(import('./sourceGlob'), async (load) => ({
  SOURCE_MODULES: {
    ...(await load()).SOURCE_MODULES,
    'test/escaped.ts': async () => lines.join('\n'),
    'test/long.ts': async () => 'x'.repeat(25_000),
  },
}))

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

  it('matches zero or more directories for **/ while * stays in one directory', async () => {
    const find = async (glob: string) => {
      const result = await searchSource({
        query: '^export (async )?function (runAgentLoop|executeTool)',
        glob,
        regex: true,
      })
      return (result.matches as Array<{ path: string }>).map((item) => item.path)
    }
    const files = ['src/agent/loop.ts', 'src/agent/tools/executor.ts']
    expect(await find('src/agent/**/*.ts')).toEqual(files)
    expect(await find('src/agent/*.ts')).toEqual([files[0]])
    expect(await find('**/src/**/agent/**/loo?.ts')).toEqual([files[0]])
  })

  it('keeps escaped lines intact and resumes at nextLine within the JSON budget', async () => {
    const path = 'test/escaped.ts'
    const first = await readSource({ path })
    const nextLine = Number(first.nextLine)
    expect(JSON.stringify(first).length).toBeLessThanOrEqual(20_000)
    expect(first.truncated).toBe(true)
    expect(first.endLine).toBe(nextLine - 1)
    expect(first.content).toBe(lines.slice(0, nextLine - 1).join('\n'))
    const next = await readSource({ path, startLine: nextLine, maxLines: 2 })
    expect(next.content).toBe(lines.slice(nextLine - 1, nextLine + 1).join('\n'))
    expect(await readSource({ path, startLine: lines.length })).toMatchObject({
      nextLine: null,
      truncated: false,
      content: lines.at(-1),
    })
    await expect(readSource({ path: 'test/long.ts' })).rejects.toThrow('第 1 行过长')
  })

  it('pages files and search hits by complete entries with nextOffset', async () => {
    const first = listSource({ prefix: 'test/', limit: 1 })
    expect(first).toMatchObject({ files: ['test/escaped.ts'], nextOffset: 1, truncated: true })
    expect(listSource({ prefix: 'test/', offset: Number(first.nextOffset) })).toMatchObject({
      files: ['test/long.ts'],
      nextOffset: null,
      truncated: false,
    })
    const search = { query: '"', path: 'test/', maxResults: 200 }
    const page = await searchSource(search)
    const offset = Number(page.nextOffset)
    expect(page.truncated).toBe(true)
    expect(offset).toBeGreaterThan(0)
    expect(JSON.stringify(page).length).toBeLessThanOrEqual(20_000)
    expect(page.matchCount).toBe(offset)
    expect(await searchSource({ ...search, offset, maxResults: 1 })).toMatchObject({
      matches: [{ path: 'test/escaped.ts', line: offset + 1, text: lines[offset] }],
    })
    expect(await searchSource({ ...search, offset: lines.length - 1 })).toMatchObject({
      nextOffset: null,
      truncated: false,
      matchCount: 1,
    })
  })
})

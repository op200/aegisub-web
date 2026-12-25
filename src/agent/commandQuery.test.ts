import { describe, expect, it, vi } from 'vitest'

import { COMMAND_REGISTRY } from '../ui/commandRegistry'
import { createAppBridge, type AppBridgeDeps, type AutomationEntry } from './appBridge'
import { getCommandHelp, listCommands } from './commandQuery'

// 命令查询不依赖媒体解码，Node 测试环境没有解析 WASM 地址所需的 location。
vi.mock('./mediaReader', () => ({}))

const macro = {
  id: 'automation/lua/test/Fix lines',
  name: 'Fix lines',
  scriptName: 'Test',
  description: 'Normalize the spacing',
  help: '',
  hasValidate: true,
  hasIsActive: true,
}

function commandDeps(macros = [macro]) {
  const script: AutomationEntry = {
    key: 'test',
    filename: 'test.lua',
    code: '',
    name: 'Test',
    isGlobal: false,
    stateId: 1,
    description: '',
    version: '',
    author: '',
    warnings: [],
    filters: [],
    macros,
  }
  return {
    getAutomationScripts: () => [script],
    isCommandEnabled: (id: string) => id !== 'video/play',
    isCommandChecked: (id: string) => id === macro.id,
  }
}

describe('editor command documentation', () => {
  it('paginates every registered command in order, including a duplicate macro ID only once', () => {
    const deps = commandDeps([macro, macro])
    const ids = [...Object.keys(COMMAND_REGISTRY), macro.id]
    let page = listCommands(deps)
    expect(page).toMatchObject({ count: ids.length, offset: 0, returned: 50, nextOffset: 50 })
    const seen = Object.keys(page.commands)
    while (page.nextOffset !== undefined) {
      expect(page.nextOffset).toBe(seen.length)
      page = listCommands(deps, { offset: page.nextOffset, limit: 150 })
      expect(page.count).toBe(ids.length)
      expect(page.returned).toBeGreaterThan(0)
      expect(page.returned).toBeLessThanOrEqual(100)
      expect(JSON.stringify(page).length).toBeLessThan(20_000)
      seen.push(...Object.keys(page.commands))
    }
    expect(seen).toEqual(ids)
    expect(page).not.toHaveProperty('nextOffset')
  })

  it('matches command IDs, labels and help text before applying the offset', () => {
    const deps = commandDeps()
    const page = listCommands(deps, { query: ' VIDEO/PLAY ', offset: 1, limit: 1 })
    expect(page).toMatchObject({
      count: 2,
      returned: 1,
      commands: { 'video/play/line': { label: 'Play line' } },
    })
    expect(page).not.toHaveProperty('nextOffset')
    expect(listCommands(deps, { query: 'Test: Fix' }).commands[macro.id]).toBeDefined()
    expect(listCommands(deps, { query: 'SPACING' }).commands[macro.id]).toEqual({
      label: 'Test: Fix lines',
      help: macro.description,
      enabled: true,
      checked: true,
    })
    expect(listCommands(deps, { offset: 50_000 })).toMatchObject({ returned: 0, commands: {} })
  })

  it('resolves exact command IDs through bridge help without replacing API topics', async () => {
    const bridge = createAppBridge(commandDeps() as AppBridgeDeps)
    const play = {
      kind: 'command',
      id: 'video/play',
      label: 'Play',
      help: 'Play the video starting on this position',
      enabled: false,
      checked: false,
    }
    expect(bridge.help.get({ topic: 'video/play' })).toEqual(play)
    expect(bridge.help.get('command:video/play')).toEqual(play)
    expect(bridge.help.get(macro.id)).toMatchObject({ id: macro.id, help: macro.description })
    expect(bridge.help.get('commands.list')).toMatchObject({ kind: 'api' })
    expect(bridge.help.get('video/pla')).toHaveProperty('error')
    expect(await bridge.commands.list({ query: 'video/play', limit: 1 })).toMatchObject({
      nextOffset: 1,
    })
  })

  it('rejects unknown macros and disabled commands before dispatch', async () => {
    const executeCommand = vi.fn()
    const bridge = createAppBridge({ ...commandDeps(), executeCommand } as unknown as AppBridgeDeps)
    const results = await Promise.all(
      ['automation/lua/no-such-macro', 'video/play'].map((id) => bridge.commands.run({ id })),
    )
    expect(results).toEqual([
      expect.objectContaining({ ok: false, id: 'automation/lua/no-such-macro' }),
      expect.objectContaining({ ok: false, id: 'video/play' }),
    ])
    expect(executeCommand).not.toHaveBeenCalled()
  })

  it('uses the actual encoded size of macro entries and resumes at the first unreturned ID', () => {
    const macros = Array.from({ length: 30 }, (_, i) => ({
      ...macro,
      id: macro.id + i,
      name: '长'.repeat(2000),
      help: '\u0001'.repeat(2000),
    }))
    const deps = commandDeps(macros)
    const query = 'automation/lua/test/'
    const first = listCommands(deps, { query })
    expect(first.returned).toBeGreaterThan(0)
    expect(first.returned).toBeLessThan(macros.length)
    expect(first.nextOffset).toBe(first.returned)
    expect(JSON.stringify(first).length).toBeLessThan(20_000)
    const second = listCommands(deps, { query, offset: first.nextOffset })
    expect(Object.keys(second.commands)[0]).toBe(macros[first.returned].id)
    const huge = { ...macro, id: macro.id + 'x'.repeat(20_000) }
    const unusual = commandDeps([huge, macro])
    expect(listCommands(unusual, { query, limit: 1 })).toMatchObject({
      count: 2,
      omitted: 1,
      returned: 0,
      nextOffset: 1,
    })
    expect(getCommandHelp(unusual, huge.id)).toHaveProperty('error')
  })
})

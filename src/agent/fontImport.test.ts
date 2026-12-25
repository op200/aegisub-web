import { afterEach, describe, expect, it, vi } from 'vitest'

import * as db from '../storage/db'
import * as fontStore from '../storage/fontStore'
import * as vfs from '../storage/vfs'
import { createAppBridge, type AppBridgeDeps } from './appBridge'
import { MCP_TOOLS } from './mcpClient'
import { executeMcpTool } from './mcpExecutor'
import { SUBAGENT_ALLOWED_TOOLS } from './subagent'
import { executeTool } from './tools/executor'
import { getToolDef } from './tools/schemas'

// The font bridge uses no media decoder or browser WASM loader.
vi.mock('./mediaReader', () => ({}))

const path = '/fonts/Demo.TTF'
const args = { action: 'import', path }

function setup(file: Blob | null) {
  const readFile = vi.spyOn(vfs, 'readFile').mockResolvedValue(file)
  const onFontsImported = vi.fn(async () => {})
  const beforeAgentMutation = vi.fn(async () => {})
  const bridge = createAppBridge({
    onFontsImported,
    beforeAgentMutation,
  } as unknown as AppBridgeDeps)
  return {
    bridge,
    readFile,
    onFontsImported,
    beforeAgentMutation,
    signal: new AbortController().signal,
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('VFS font import', () => {
  it('shares a strict write tool between the main Agent and MCP, excluding read-only subagents', () => {
    const tool = getToolDef('fonts')
    expect(tool).toMatchObject({
      readOnly: false,
      risk: 'write',
      parameters: {
        additionalProperties: false,
        required: ['action', 'path'],
        properties: { action: { enum: ['import'] }, path: { type: 'string' } },
      },
    })
    expect(MCP_TOOLS.find((entry) => entry.name === 'fonts')).toMatchObject({
      inputSchema: tool?.parameters,
      annotations: { readOnlyHint: false },
    })
    expect(SUBAGENT_ALLOWED_TOOLS).not.toContain('fonts')
  })

  it.each([
    [{ path }, 'action'],
    [{ action: 'import' }, 'path'],
    [{ ...args, action: 'delete' }, 'action'],
    [{ ...args, path: 1 }, 'path'],
    [{ ...args, base64: 'AA==' }, 'base64'],
  ] as const)('rejects %j before reading the VFS', async (input, field) => {
    const { bridge, signal, readFile } = setup(null)
    const result = await executeMcpTool('fonts', input, bridge, signal)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('args.' + field)
    expect(readFile).not.toHaveBeenCalled()
  })

  it.each([
    ['relative path', 'Demo.ttf', null, '绝对路径'],
    ['missing', path, null, '找不到字体文件'],
    ['unsupported extension', '/fonts/Demo.txt', new Blob(['not a font']), '扩展名'],
    ['empty', path, new Blob(), '字体文件为空'],
    ['invalid font data', path, new Blob(['not a font file']), '无效或不完整'],
    ['incomplete WOFF', '/fonts/Demo.woff', new Blob(['wOFF invalid header']), '无效或不完整'],
  ] as const)(
    'rejects %s without writing the font store or refreshing',
    async (_, filePath, data, reason) => {
      const { bridge, signal, onFontsImported } = setup(data)
      const open = vi.spyOn(db, 'openMainDatabase')
      const result = await executeMcpTool('fonts', { ...args, path: filePath }, bridge, signal)
      expect(result.isError).toBe(true)
      expect(result.text).toContain(reason)
      expect(open).not.toHaveBeenCalled()
      expect(onFontsImported).not.toHaveBeenCalled()
    },
  )

  it('passes the same VFS bytes from MCP and Agent and refreshes only for new faces', async () => {
    const file = new Blob([new Uint8Array([0, 1, 2, 255])])
    const { bridge, signal, readFile, beforeAgentMutation, onFontsImported } = setup(file)
    const families = ['Demo', '示例']
    const store = vi
      .spyOn(fontStore, 'importFontFiles')
      .mockResolvedValueOnce({ added: 2, families })
      .mockResolvedValueOnce({ added: 0, families })

    const first = await executeMcpTool('fonts', args, bridge, signal)
    expect(JSON.parse(first.text)).toEqual({ ok: true, path, added: 2, families })
    expect(readFile).toHaveBeenCalledWith(path)
    expect(beforeAgentMutation).toHaveBeenCalledBefore(store)
    expect(store).toHaveBeenCalledWith([expect.any(File)], { validate: true })
    const imported = store.mock.calls[0][0][0]
    expect(imported.name).toBe('Demo.TTF')
    expect(await imported.arrayBuffer()).toEqual(await file.arrayBuffer())
    expect(onFontsImported).toHaveBeenCalledTimes(1)

    const repeated = await executeTool('fonts', args, { bridge })
    expect(JSON.parse(repeated.text)).toEqual({ ok: true, path, added: 0, families })
    expect(store).toHaveBeenCalledTimes(2)
    expect(onFontsImported).toHaveBeenCalledTimes(1)
  })
})

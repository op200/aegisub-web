import { afterEach, expect, it, vi } from 'vitest'

import * as vfs from '../storage/vfs'
import { createAppBridge, type AppBridgeDeps } from './appBridge'
import { executeMcpTool } from './mcpExecutor'

vi.mock('./mediaReader', () => ({}))

afterEach(() => {
  vi.restoreAllMocks()
})

it.each([
  { action: 'rename', to: '/new' },
  { action: 'rename', path: '/fonts/..', to: '/new' },
  { action: 'rename', path: '/fonts', to: '/' },
  { action: 'copy', path: '/fonts/test.ttf' },
  { action: 'delete', path: '/.' },
  { action: 'write', path: '/fonts/test.ttf' },
  { action: 'writeText', path: '/note.txt' },
])('rejects incomplete or root VFS mutations before touching the editor (%j)', async (args) => {
  const beforeAgentMutation = vi.fn()
  const bridge = createAppBridge({ beforeAgentMutation } as unknown as AppBridgeDeps)
  const result = await executeMcpTool('vfs', args, bridge, new AbortController().signal)
  expect(result.isError).toBe(true)
  expect(beforeAgentMutation).not.toHaveBeenCalled()
})

it('accepts explicit empty content but protects the same paths from malformed run_js calls', async () => {
  const beforeAgentMutation = vi.fn()
  const bridge = createAppBridge({ beforeAgentMutation } as unknown as AppBridgeDeps)
  const save = vi.spyOn(vfs, 'writeTextFile').mockResolvedValue(undefined)
  const { signal } = new AbortController()
  const path = '/note.txt'
  const code = 'return api.vfs.writeText({path:"/note.txt"})'
  expect((await executeMcpTool('run_js', { code }, bridge, signal)).isError).toBe(true)
  expect(beforeAgentMutation).not.toHaveBeenCalled()
  const write = await executeMcpTool(
    'vfs',
    { action: 'writeText', path, content: '' },
    bridge,
    signal,
  )
  expect(write.isError).toBeUndefined()
  expect(save).toHaveBeenCalledExactlyOnceWith(path, '')
})

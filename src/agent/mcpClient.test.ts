import { afterEach, describe, expect, it, vi } from 'vitest'

import { connectRelay, parseRelayConnection, relayEndpoints } from './mcpClient'

describe('relay addresses', () => {
  it.each([
    [' 127.0.0.1:7801 ', 'ws://127.0.0.1:7801/ws', 'http://127.0.0.1:7801/mcp'],
    ['ws://[::1]:8020/ws', 'ws://[::1]:8020/ws', 'http://[::1]:8020/mcp'],
    ['https://example.org/path/mcp/', 'wss://example.org/path/ws', 'https://example.org/path/mcp'],
    ['wss://example.org/ws', 'wss://example.org/ws', 'https://example.org/mcp'],
  ])('normalizes %s', (address, ws, mcp) => {
    expect(relayEndpoints(address)).toEqual({ ws, mcp })
  })
  it.each([
    '',
    'ws://host:65536',
    'ftp://host',
    'ws://user:pw@host',
    'ws://host/ws?token=secret',
    'ws://host/#secret',
    'aegisub-mcp',
    'invalid',
    'ws:/host',
  ])('rejects %s', (value) => {
    expect(relayEndpoints(value)).toBeNull()
  })
})

describe('one-line connection', () => {
  const token = 'aBCd-0123456789_xyZabc'

  it('separates the pairing code from both endpoints', () => {
    expect(parseRelayConnection('  aegisub-mcp ws://127.0.0.1:7801/ws ' + token + '\r\n')).toEqual({
      ws: 'ws://127.0.0.1:7801/ws',
      mcp: 'http://127.0.0.1:7801/mcp',
      token,
    })
    expect(parseRelayConnection('aegisub-mcp  wss://[::1]:9443/path/ws\t' + token)).toEqual({
      ws: 'wss://[::1]:9443/path/ws',
      mcp: 'https://[::1]:9443/path/mcp',
      token,
    })
  })

  it('still accepts a manually entered local address', () => {
    expect(parseRelayConnection('localhost:7801')).toEqual({
      ws: 'ws://localhost:7801/ws',
      mcp: 'http://localhost:7801/mcp',
      token: '',
    })
  })

  it.each([
    'aegisub-mcp ws://host/ws',
    'aegisub-mcp ws://host/ws tooShort',
    'aegisub-mcp ws://host/ws ' + token + ' extra',
    'aegisub-mcp ws://host/ws\n' + token,
    'aegisub-mcp ws://user:pw@host/ws ' + token,
    'aegisub-mcp ws://host/ws?key=' + token + ' ' + token,
    'aegisub-mcp http://host/mcp ' + token,
    'aegisub-mcp ws://host/ws ' + token + '\nws://other/ws',
  ])('rejects incomplete or unsafe input %s', (value) => {
    expect(parseRelayConnection(value)).toBeNull()
  })
})

class FakeSocket {
  readyState = 1
  onopen?: () => void
  onmessage?: (event: { data: string }) => void
  onclose?: (event: { code: number }) => void
  send = vi.fn<(data: string) => void>()
  close = vi.fn()
  receive(value: unknown) {
    this.onmessage?.({ data: JSON.stringify(value) })
  }
}

function setup() {
  const socket = new FakeSocket()
  vi.stubGlobal(
    'WebSocket',
    Object.assign(
      vi.fn(function () {
        return socket
      }),
      { OPEN: 1 },
    ),
  )
  const onClose = vi.fn()
  const onReady = vi.fn()
  const execute = vi.fn<Parameters<typeof connectRelay>[0]['execute']>()
  const disconnect = connectRelay({
    url: 'ws://localhost/ws',
    token: 'example',
    onClose,
    onReady,
    execute,
  })
  socket.onopen?.()
  return { socket, onClose, onReady, execute, disconnect }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('rejects calls before ready and closes only once', () => {
  const { socket, onClose, onReady, execute, disconnect } = setup()
  expect(JSON.parse(socket.send.mock.calls[0][0])).toMatchObject({
    type: 'hello',
    token: 'example',
  })
  socket.receive({ type: 'call', id: '1', name: 'read_selection' })
  socket.receive({ type: 'ready' })
  disconnect()
  expect(onClose).toHaveBeenCalledExactlyOnceWith('protocol')
  expect(onReady).not.toHaveBeenCalled()
  expect(execute).not.toHaveBeenCalled()
})

it('applies a handshake timeout and handles authentication failure', () => {
  vi.useFakeTimers()
  const first = setup()
  vi.advanceTimersByTime(10000)
  expect(first.onClose).toHaveBeenCalledExactlyOnceWith('timeout')
  const second = setup()
  second.socket.onclose?.({ code: 4401 })
  expect(second.onClose).toHaveBeenCalledExactlyOnceWith('unauthorized')
})

it('forwards media and never sends a late response after disconnect', async () => {
  const { socket, execute, disconnect } = setup()
  socket.receive({ type: 'ready' })
  execute.mockResolvedValueOnce({
    text: 'media',
    images: [{ data: 'AA==', mimeType: 'image/png' }],
    audios: [{ data: 'AQ==', mimeType: 'audio/wav', format: 'wav' }],
    videos: [{ data: 'Ag==', mimeType: 'video/webm', format: 'webm' }],
  })
  socket.receive({ type: 'call', id: 'A', name: 'read_media' })
  await vi.waitFor(() => expect(socket.send).toHaveBeenCalledTimes(2))
  expect(JSON.parse(socket.send.mock.calls[1][0])).toEqual({
    type: 'result',
    id: 'A',
    content: [
      { type: 'text', text: 'media' },
      { type: 'image', data: 'AA==', mimeType: 'image/png' },
      { type: 'audio', data: 'AQ==', mimeType: 'audio/wav' },
      {
        type: 'resource',
        resource: { uri: 'aegisub://media/A/0', mimeType: 'video/webm', blob: 'Ag==' },
      },
    ],
  })
  let resolveLate!: (result: { text: string }) => void
  execute.mockReturnValueOnce(
    new Promise((resolve) => {
      resolveLate = resolve
    }),
  )
  socket.receive({ type: 'call', id: 'B', name: 'read_media' })
  for (let index = 0; index < 80; index++) {
    const id = 'cancelled-' + index
    socket.receive({ type: 'call', id, name: 'edit_subtitles' })
    socket.receive({ type: 'cancel', id })
  }
  expect(socket.close).not.toHaveBeenCalled()
  socket.receive({ type: 'call', id: 'C', name: 'edit_subtitles' })
  await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2))
  disconnect()
  expect(execute.mock.calls[1][2].aborted).toBe(true)
  resolveLate({ text: 'late' })
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(execute).toHaveBeenCalledTimes(2)
  expect(socket.send).toHaveBeenCalledTimes(2)
})

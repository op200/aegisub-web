import { describe, expect, it, vi } from 'vitest'

import type {
  AgentBridge,
  MediaReadAudioParams,
  MediaReadAudioResult,
  MediaReadVideoResult,
} from '../bridge'
import { helpGet } from '../helpDocs'
import type { AudioPart, ImagePart, VideoPart } from '../types'
import { executeTool } from './executor'

it.each([
  ['lua', { action: 'run_script', code: 'error()' }],
  ['ui_action', { action: 'waitFor', selector: '#missing' }],
] as const)('propagates %s failures to the caller', async (tool, args) => {
  const failure = { ok: false, error: 'failed' }
  const fail = vi.fn(async () => failure)
  const bridge = {
    automation: { runScript: fail },
    ui: { waitFor: fail },
  } as unknown as AgentBridge
  const result = await executeTool(tool, args, { bridge })
  expect(result.isError).toBe(true)
  expect(JSON.parse(result.text)).toEqual(failure)
})

describe('Agent and MCP documentation queries', () => {
  const list = vi.fn(async () => ({ count: 0, commands: {} }))
  const bridge = {
    help: { get: helpGet },
    commands: { list, run: async () => ({ ok: false, error: 'disabled' }) },
  } as unknown as AgentBridge
  it('marks unknown topics and failed commands as errors but accepts empty searches', async () => {
    const missing = await executeTool('help', { topic: 'not.a.topic' }, { bridge })
    expect(missing.isError).toBe(true)
    expect(JSON.parse(missing.text).hint).toContain('help({})')
    expect((await executeTool('run_command', { id: 'disabled' }, { bridge })).isError).toBe(true)
    const none = await executeTool('help', { search: 'no-such-query-123' }, { bridge })
    expect(none.isError).toBeUndefined()
    expect(JSON.parse(none.text)).toMatchObject({ count: 0, results: [] })
  })

  it('passes pagination through and validates the declared bounds', async () => {
    const args = { query: 'play', offset: 3, limit: 5 }
    await executeTool('list_commands', args, { bridge })
    expect(list).toHaveBeenCalledWith(args)
    const page = await executeTool('help', { search: 'tool:', offset: 2, limit: 1 }, { bridge })
    expect(JSON.parse(page.text)).toMatchObject({ offset: 2, returned: 1, nextOffset: 3 })
    expect((await executeTool('help', { limit: 51 }, { bridge })).isError).toBe(true)
    expect((await executeTool('list_commands', { offset: -1 }, { bridge })).isError).toBe(true)
    expect((await executeTool('list_commands', { limit: 0 }, { bridge })).isError).toBe(true)
  })

  it.each(['help', 'list_commands', 'read_source'])(
    'rejects unknown %s fields instead of returning unrelated results',
    async (name) => {
      const args = name === 'read_source' ? { action: 'list', qurey: 'play' } : { qurey: 'play' }
      const result = await executeTool(name, args, { bridge })
      expect(result.isError).toBe(true)
      expect(result.text).toContain('args.qurey: unknown property')
    },
  )

  it('never emits broken JSON when the caller supplies a smaller result budget', async () => {
    const short = await executeTool('help', { topic: 'intro' }, { bridge, maxResultChars: 100 })
    expect(short.isError).toBe(true)
    expect(JSON.parse(short.text)).toHaveProperty('error')
  })
})

function audioResult(audio?: AudioPart): MediaReadAudioResult {
  return {
    ok: true,
    summary: '音频片段',
    source: 'audio',
    name: 'test.wav',
    startMs: 0,
    endMs: 1000,
    durationMs: 1000,
    truncated: false,
    mimeType: 'audio/wav',
    format: 'wav',
    sampleRate: 16000,
    channels: 1,
    byteLength: 32044,
    stats: { peak: 0.4, rmsDb: -8, silenceRatio: 0.1 },
    ...(audio ? { audio } : {}),
  }
}

function videoResult(options: { video?: VideoPart; frames?: ImagePart[] }): MediaReadVideoResult {
  return {
    ok: true,
    summary: '视频片段',
    name: 'test.mp4',
    startMs: 0,
    endMs: 1000,
    durationMs: 1000,
    truncated: false,
    mode: options.video ? 'video' : 'frames',
    width: 320,
    height: 180,
    ...(options.video
      ? {
          video: options.video,
          mimeType: options.video.mimeType,
          format: options.video.format,
          fps: 8,
          byteLength: 1000,
        }
      : {}),
    ...(options.frames ? { frames: options.frames } : {}),
  }
}

function stubBridge(media: Partial<AgentBridge['media']>): AgentBridge {
  return { media: media as AgentBridge['media'] } as AgentBridge
}

describe('read_media tool', () => {
  it('attaches audio and video parts when model supports both', async () => {
    const audio: AudioPart = {
      mimeType: 'audio/wav',
      data: 'QUJD',
      format: 'wav',
      durationMs: 1000,
    }
    const video: VideoPart = {
      mimeType: 'video/mp4',
      data: 'REVG',
      format: 'mp4',
      durationMs: 1000,
    }
    const readAudio = vi.fn(async () => audioResult(audio))
    const readVideo = vi.fn(async () => videoResult({ video }))
    const result = await executeTool(
      'read_media',
      { kind: 'both', startMs: 0, endMs: 1000 },
      {
        bridge: stubBridge({ readAudio, readVideo }),
        supportsVision: true,
        supportsAudio: true,
        supportsVideo: true,
        videoTransport: 'direct',
      },
    )
    expect(result.isError).toBeUndefined()
    expect(result.audios).toEqual([audio])
    expect(result.videos).toEqual([video])
    expect(result.images).toBeUndefined()
    expect(JSON.parse(result.text)).toMatchObject({
      audio: { attached: true },
      video: { attached: true },
    })
  })

  it.each([1, 8])('respects frames=%i when direct video falls back to images', async (count) => {
    const frames = Array.from({ length: 8 }, (): ImagePart => ({
      mimeType: 'image/jpeg',
      data: 'Rg==',
    }))
    const readVideo = vi.fn(async () => videoResult({ frames }))
    const result = await executeTool(
      'read_media',
      { kind: 'video', frames: count },
      {
        bridge: stubBridge({ readVideo }),
        supportsVision: true,
        supportsVideo: true,
        videoTransport: 'direct',
      },
    )
    expect(readVideo).toHaveBeenCalledWith(
      expect.objectContaining({ includeVideo: true, frames: count }),
    )
    expect(result.images).toHaveLength(count)
    expect(JSON.parse(result.text).video.framesAttached).toBe(count)
  })

  it('uses sampled frames plus audio for Responses-style video transport', async () => {
    const audio: AudioPart = { mimeType: 'audio/wav', data: 'QUJD', format: 'wav' }
    const frames: ImagePart[] = [
      { mimeType: 'image/jpeg', data: 'Rg==' },
      { mimeType: 'image/jpeg', data: 'Rw==' },
    ]
    const readAudio = vi.fn(async () => audioResult(audio))
    const readVideo = vi.fn(async () => videoResult({ frames }))
    const result = await executeTool(
      'read_media',
      { kind: 'both', startMs: 0, endMs: 1000, frames: 2 },
      {
        bridge: stubBridge({ readAudio, readVideo }),
        supportsVision: true,
        supportsAudio: true,
        supportsVideo: true,
        videoTransport: 'frames',
      },
    )
    expect(readVideo).toHaveBeenCalledWith(
      expect.objectContaining({ includeVideo: false, frames: 2, inline: false }),
    )
    expect(result.videos).toBeUndefined()
    expect(result.audios).toHaveLength(1)
    expect(result.images).toHaveLength(2)
    expect(JSON.parse(result.text).video).toMatchObject({ mode: 'frames', framesAttached: 2 })
  })

  it('ignores zero placeholder range fields when cue range is given', async () => {
    const audio: AudioPart = { mimeType: 'audio/wav', data: 'QUJD', format: 'wav' }
    const readAudio = vi.fn(async (_params: MediaReadAudioParams) => audioResult(audio))
    await executeTool(
      'read_media',
      {
        kind: 'audio',
        cueId: '131',
        cueIndex: 127,
        startMs: 0,
        endMs: 0,
        startFrame: 0,
        endFrame: 0,
        inline: true,
      },
      {
        bridge: stubBridge({ readAudio }),
        supportsVision: true,
        supportsAudio: true,
        supportsVideo: true,
        videoTransport: 'frames',
      },
    )
    expect(readAudio).toHaveBeenCalledTimes(1)
    const params = readAudio.mock.calls[0][0] as Record<string, unknown>
    expect(params).toMatchObject({ cueId: '131', cueIndex: 127, inline: true })
    expect(params.startMs).toBeUndefined()
    expect(params.endMs).toBeUndefined()
    expect(params.startFrame).toBeUndefined()
    expect(params.endFrame).toBeUndefined()
  })

  it('degrades to metadata only when model has no audio/video/vision', async () => {
    const readAudio = vi.fn(async () => audioResult())
    const readVideo = vi.fn(async () =>
      videoResult({ frames: [{ mimeType: 'image/jpeg', data: 'Rg==' }] }),
    )
    const result = await executeTool(
      'read_media',
      { kind: 'both', startMs: 0, endMs: 1000 },
      {
        bridge: stubBridge({ readAudio, readVideo }),
        supportsVision: false,
        supportsAudio: false,
        supportsVideo: false,
      },
    )
    expect(readAudio).toHaveBeenCalledWith(expect.objectContaining({ inline: false }))
    expect(result.audios).toBeUndefined()
    expect(result.videos).toBeUndefined()
    expect(result.images).toBeUndefined()
    expect(result.text).toContain('未启用音频输入')
    expect(result.text).toContain('未启用视频/视觉输入')
  })

  it('returns isError when audio read fails', async () => {
    const readAudio = vi.fn(async () => {
      throw new Error('当前没有载入音频或带音轨的视频')
    })
    const result = await executeTool(
      'read_media',
      { kind: 'audio' },
      {
        bridge: stubBridge({ readAudio }),
        supportsVision: true,
        supportsAudio: true,
        supportsVideo: false,
      },
    )
    expect(result.isError).toBe(true)
    expect(result.text).toContain('当前没有载入音频')
  })
})

describe('screenshot tool', () => {
  it('prefers timeMs over frame when both are provided', async () => {
    const video = vi.fn(async () => ({
      summary: 'ok',
      width: 320,
      height: 180,
      mimeType: 'image/png',
    }))
    const result = await executeTool(
      'screenshot',
      { target: 'video', kind: 'full', timeMs: 45963, frame: 0, width: 320, height: 180 },
      {
        bridge: {
          capture: { video },
        } as unknown as AgentBridge,
      },
    )
    expect(result.isError).toBeUndefined()
    expect(video).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'full',
        timeMs: 45963,
        frame: undefined,
        width: 320,
        height: 180,
      }),
    )
  })
})

describe('subtitle tool result limits', () => {
  it.each(['read_subtitles', 'read_selection'])(
    'returns a complete page of %s with a usable cursor',
    async (tool) => {
      const rows = Array.from({ length: 3000 }, (_, i) => i * 2)
      const lineNumbers = rows.map((row) => row + 1)
      const read = async ({ offset = 0 }) => ({
        offset,
        returned: 100,
        truncated: true,
        nextOffset: offset + 100,
        ...(tool === 'read_selection'
          ? { count: rows.length, rows, lineNumbers }
          : { totalMatched: rows.length }),
        cues: rows.slice(offset, offset + 100).map((row) => ({ row, text: '字幕'.repeat(150) })),
      })
      const bridge = { subtitles: { read, getSelection: read } } as unknown as AgentBridge
      const first = await executeTool(tool, { offset: 20 }, { bridge })
      expect(first.isError).toBeUndefined()
      expect(first.text.length).toBeLessThanOrEqual(20000)
      const page = JSON.parse(first.text)
      expect(page.returned).toBeGreaterThan(0)
      expect(page.returned).toBeLessThan(100)
      expect(page.cues).toHaveLength(page.returned)
      expect(page.nextOffset).toBe(20 + page.returned)
      expect(page.truncated).toBe(true)
      if (tool === 'read_selection') {
        expect(page.count).toBe(3000)
        expect(page.rows).toEqual(rows.slice(20, page.nextOffset))
        expect(page.lineNumbers).toEqual(lineNumbers.slice(20, page.nextOffset))
      }
      const next = await executeTool(tool, { offset: page.nextOffset }, { bridge })
      expect(JSON.parse(next.text).cues[0].row).toBe(rows[page.nextOffset])
    },
  )

  it('reports an oversized cue or ASS export without cutting JSON in half', async () => {
    const text = 'x'.repeat(21000)
    const read = async ({ format }: { format?: string }) =>
      format === 'ass' ? { text } : { cues: [{ text }] }
    const bridge = { subtitles: { read } } as unknown as AgentBridge
    const results = await Promise.all(
      ['json', 'ass'].map((format) => executeTool('read_subtitles', { format }, { bridge })),
    )
    for (const result of results) {
      expect(result.isError).toBe(true)
      expect(JSON.parse(result.text).error).toBeTruthy()
    }
  })
})

describe('read_selection tool', () => {
  it('returns selected row numbers and cue data via subtitles.getSelection', async () => {
    const getSelection = vi.fn(async () => ({
      count: 2,
      rows: [0, 2],
      lineNumbers: [1, 3],
      activeRow: 2,
      activeLineNumber: 3,
      cues: [
        { row: 0, lineNumber: 1, id: 'a', text: 'first' },
        { row: 2, lineNumber: 3, id: 'c', text: 'third' },
      ],
    }))
    const result = await executeTool(
      'read_selection',
      { fields: ['id', 'text'], limit: 10 },
      {
        bridge: {
          subtitles: { getSelection },
        } as unknown as AgentBridge,
      },
    )
    expect(result.isError).toBeUndefined()
    expect(getSelection).toHaveBeenCalledWith({
      fields: ['id', 'text'],
      limit: 10,
      offset: undefined,
    })
    expect(result.text).toContain('"rows":[0,2]')
    expect(result.text).toContain('"lineNumbers":[1,3]')
    expect(result.text).toContain('"text":"third"')
  })
})

describe('web_request tool', () => {
  it('executes fetch requests and saves responses to VFS', async () => {
    const originalFetch = globalThis.fetch
    const write = vi.fn(async () => ({}))
    globalThis.fetch = (async () => {
      return new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } })
    }) as typeof fetch
    try {
      const result = await executeTool(
        'web_request',
        { url: 'https://example.com/test', savePath: '/tmp/out.txt' },
        { bridge: { vfs: { write } } as unknown as AgentBridge },
      )
      expect(result.isError).toBeUndefined()
      expect(result.text).toContain('/tmp/out.txt')
      expect(write).toHaveBeenCalledWith({ path: '/tmp/out.txt', base64: 'b2s=' })
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

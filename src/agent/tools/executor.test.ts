import { describe, expect, it, vi } from 'vitest'

import type {
  AgentBridge,
  MediaReadAudioParams,
  MediaReadAudioResult,
  MediaReadVideoResult,
} from '../bridge'
import type { AudioPart, ImagePart, VideoPart } from '../types'
import { executeTool } from './executor'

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
    expect(result.text).toContain('input_audio')
    expect(result.text).toContain('video_url')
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
    expect(result.text).toContain('video_read')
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

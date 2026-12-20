import { describe, expect, it } from 'vitest'

import {
  advanceSequentialAudioTiming,
  createAudioChunkTimingState,
  encodedAudioChunkDurationMs,
  opusPacketDurationMs,
} from './audioChunkTiming'

describe('audioChunkTiming', () => {
  it('parses Opus packet durations from TOC', () => {
    // config=1 (SILK NB 20ms), code=0 -> 1 frame = 20ms
    expect(opusPacketDurationMs(new Uint8Array([0x08]))).toBe(20)
    // config=1, code=1 -> 2 frames = 40ms
    expect(opusPacketDurationMs(new Uint8Array([0x09]))).toBe(40)
    // config=1, code=3, count byte=3 -> 3 frames = 60ms
    expect(opusPacketDurationMs(new Uint8Array([0x0b, 3]))).toBe(60)
  })

  it('prefers Opus TOC over container duration for laced packets', () => {
    const data = new Uint8Array([0x08])
    expect(encodedAudioChunkDurationMs({ duration: 60000 }, data, 'opus', 48000, 20)).toBe(20)
    expect(encodedAudioChunkDurationMs({ duration: 0 }, data, 'opus', 48000, 20)).toBe(20)
  })

  it('builds an absolute sequential timeline ignoring broken container timestamps', () => {
    const state = createAudioChunkTimingState()
    const opus20ms = new Uint8Array([0x08])
    const first = advanceSequentialAudioTiming(state, { duration: 0 }, opus20ms, 'opus', 48000)
    const second = advanceSequentialAudioTiming(state, { duration: 0 }, opus20ms, 'opus', 48000)
    const third = advanceSequentialAudioTiming(state, { duration: 0 }, opus20ms, 'opus', 48000)
    expect(first).toEqual({ startMs: 0, durationMs: 20 })
    expect(second).toEqual({ startMs: 20, durationMs: 20 })
    expect(third).toEqual({ startMs: 40, durationMs: 20 })
    expect(state.nextTsMs).toBe(60)
  })
})

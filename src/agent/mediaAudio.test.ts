import { describe, expect, it } from 'vitest'

import {
  clampAudioRange,
  computeAudioStats,
  encodePcmWav,
  mixAndResample,
  slicePcm,
  synthesizeSyntheticAudio,
} from './mediaAudio'

describe('mediaAudio', () => {
  it('clamps range by max duration', () => {
    const range = clampAudioRange(1000, 60_000, {
      sampleRate: 16000,
      channels: 1,
      maxDurationMs: 5000,
    })
    expect(range.startMs).toBe(1000)
    expect(range.endMs).toBe(6000)
    expect(range.durationMs).toBe(5000)
    expect(range.truncated).toBe(true)
    expect(range.truncatedReason).toContain('单次上限')
  })

  it('clamps to media duration', () => {
    const range = clampAudioRange(4000, 9000, { mediaDurationMs: 5000, maxDurationMs: 30_000 })
    expect(range.endMs).toBe(5000)
    expect(range.truncated).toBe(true)
    expect(range.truncatedReason).toContain('媒体时长')
  })

  it('truncates by byte cap', () => {
    // 8k stereo 16-bit = 32000 B/s，maxBytes 32044 只够约 1 秒
    const range = clampAudioRange(0, 10_000, {
      sampleRate: 8000,
      channels: 2,
      maxDurationMs: 30_000,
      maxBytes: 32044,
    })
    expect(range.durationMs).toBeLessThanOrEqual(1000)
    expect(range.truncated).toBe(true)
  })

  it('mixes stereo to mono and resamples', () => {
    const pcm = {
      sampleRate: 8000,
      channels: [new Float32Array([1, 1, 1, 1]), new Float32Array([0, 0, 0, 0])],
      durationMs: 0.5,
    }
    const out = mixAndResample(pcm, 16000, 1)
    expect(out.sampleRate).toBe(16000)
    expect(out.channels).toHaveLength(1)
    expect(out.channels[0].length).toBe(8)
    expect(out.channels[0][0]).toBeCloseTo(0.5)
  })

  it('keeps stereo channels when target is stereo', () => {
    const pcm = {
      sampleRate: 8000,
      channels: [new Float32Array([1, 1]), new Float32Array([0, 0])],
      durationMs: 0.25,
    }
    const out = mixAndResample(pcm, 8000, 2)
    expect(out.channels).toHaveLength(2)
    expect(Array.from(out.channels[0])).toEqual([1, 1])
    expect(Array.from(out.channels[1])).toEqual([0, 0])
  })

  it('slices pcm range', () => {
    const pcm = {
      sampleRate: 1000,
      channels: [new Float32Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])],
      durationMs: 10,
    }
    const out = slicePcm(pcm, 2, 5)
    expect(Array.from(out.channels[0])).toEqual([2, 3, 4])
  })

  it('computes stats for silence and constant tone', () => {
    const silent = computeAudioStats({
      sampleRate: 16000,
      channels: [new Float32Array(1600)],
      durationMs: 100,
    })
    expect(silent.peak).toBe(0)
    expect(silent.silenceRatio).toBe(1)
    const tone = computeAudioStats({
      sampleRate: 16000,
      channels: [new Float32Array(1600).fill(0.5)],
      durationMs: 100,
    })
    expect(tone.peak).toBeCloseTo(0.5)
    expect(tone.rmsDb).toBeCloseTo(-6.02, 1)
    expect(tone.silenceRatio).toBe(0)
  })

  it('synthesizes deterministic noise and encodes 16-bit wav', () => {
    const noise = synthesizeSyntheticAudio('noise', 0, 100, 8000, 1)
    expect(noise.channels[0].length).toBe(800)
    expect(Math.abs(noise.channels[0][0])).toBeGreaterThan(0)
    const again = synthesizeSyntheticAudio('noise', 0, 100, 8000, 1)
    expect(Array.from(noise.channels[0].slice(0, 10))).toEqual(
      Array.from(again.channels[0].slice(0, 10)),
    )
    const bytes = encodePcmWav(noise)
    expect(bytes.byteLength).toBe(44 + 800 * 2)
    expect(String.fromCharCode(...bytes.slice(0, 4))).toBe('RIFF')
    expect(String.fromCharCode(...bytes.slice(8, 12))).toBe('WAVE')
    const blank = synthesizeSyntheticAudio('blank', 0, 100, 8000, 1)
    expect(blank.channels[0].every((value) => value === 0)).toBe(true)
  })
})

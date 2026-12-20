/**
 * 音频片段处理的纯函数（无浏览器依赖，可在 Node 单测中直接验证）：
 * 范围/大小限制、声道混合与重采样、合成音频、音量统计与 WAV 编码。
 */
import { encodeWav } from '../core/audioClip'

export interface PcmAudio {
  sampleRate: number
  channels: Float32Array[]
  durationMs: number
}

export interface AudioClipStats {
  peak: number
  rmsDb: number
  silenceRatio: number
}

export const DEFAULT_AUDIO_SAMPLE_RATE = 16000
export const DEFAULT_AUDIO_MAX_DURATION_MS = 30_000
export const HARD_AUDIO_MAX_DURATION_MS = 120_000
export const DEFAULT_AUDIO_MAX_BYTES = 6 * 1024 * 1024

export interface AudioRangeLimits {
  sampleRate?: number
  channels?: number
  maxDurationMs?: number
  maxBytes?: number
  mediaDurationMs?: number
}

export interface ClampedAudioRange {
  startMs: number
  endMs: number
  durationMs: number
  sampleRate: number
  channels: number
  truncated: boolean
  truncatedReason?: string
}

export function clampSampleRate(rate: number): number {
  if (!Number.isFinite(rate)) return DEFAULT_AUDIO_SAMPLE_RATE
  return Math.max(8000, Math.min(48000, Math.round(rate)))
}

/** 把请求时间范围裁剪到媒体时长与单次上限（时长 + WAV 字节上限）内 */
export function clampAudioRange(
  startMs: number,
  endMs: number,
  limits: AudioRangeLimits = {},
): ClampedAudioRange {
  const sampleRate = clampSampleRate(limits.sampleRate ?? DEFAULT_AUDIO_SAMPLE_RATE)
  const channels = limits.channels === 2 ? 2 : 1
  const maxDurationMs = Math.max(
    100,
    Math.min(HARD_AUDIO_MAX_DURATION_MS, limits.maxDurationMs ?? DEFAULT_AUDIO_MAX_DURATION_MS),
  )
  const maxBytes = Math.max(44, limits.maxBytes ?? DEFAULT_AUDIO_MAX_BYTES)
  const start = Math.max(0, Number.isFinite(startMs) ? startMs : 0)
  let end = Math.max(start + 1, Number.isFinite(endMs) ? endMs : start + 1000)
  let truncated = false
  const reasons: string[] = []
  if (limits.mediaDurationMs && limits.mediaDurationMs > 0 && end > limits.mediaDurationMs) {
    end = Math.max(start + 1, limits.mediaDurationMs)
    truncated = true
    reasons.push('超出媒体时长，已截断到媒体末尾')
  }
  const requestedDuration = end - start
  let allowedDuration = maxDurationMs
  const bytesPerSecond = sampleRate * channels * 2
  const byteLimitedDuration = Math.floor(((maxBytes - 44) / bytesPerSecond) * 1000)
  if (allowedDuration > byteLimitedDuration) allowedDuration = byteLimitedDuration
  if (requestedDuration > allowedDuration) {
    end = start + allowedDuration
    truncated = true
    reasons.push(
      `超过单次上限（${Math.round(allowedDuration / 1000)}s / ${Math.round(maxBytes / 1024)}KB），已截断`,
    )
  }
  return {
    startMs: start,
    endMs: end,
    durationMs: Math.max(0, end - start),
    sampleRate,
    channels,
    truncated,
    ...(reasons.length ? { truncatedReason: reasons.join('；') } : {}),
  }
}

/** 截取 [startMs, endMs) 区间的 PCM（保持源采样率与声道数） */
export function slicePcm(audio: PcmAudio, startMs: number, endMs: number): PcmAudio {
  const rate = audio.sampleRate
  const totalFrames = audio.channels[0]?.length ?? 0
  const start = Math.max(0, Math.floor((startMs / 1000) * rate))
  const end = Math.min(totalFrames, Math.ceil((endMs / 1000) * rate))
  if (end <= start) {
    return {
      sampleRate: rate,
      channels: audio.channels.map(() => new Float32Array(0)),
      durationMs: 0,
    }
  }
  const channels = audio.channels.map((channel) => channel.slice(start, end))
  return { sampleRate: rate, channels, durationMs: ((end - start) / rate) * 1000 }
}

/** 声道混合（mono 平均 / stereo 取对应声道）+ 线性插值重采样 */
export function mixAndResample(
  audio: PcmAudio,
  targetRate: number,
  targetChannels: number,
): PcmAudio {
  const srcRate = audio.sampleRate
  const rate = clampSampleRate(targetRate)
  const outChannelCount = targetChannels === 2 ? 2 : 1
  const srcChannels = audio.channels.filter((channel) => channel.length > 0)
  const srcFrames = srcChannels[0]?.length ?? 0
  if (!srcFrames) {
    return {
      sampleRate: rate,
      channels: Array.from({ length: outChannelCount }, () => new Float32Array(0)),
      durationMs: 0,
    }
  }
  const outFrames = Math.max(1, Math.round((srcFrames / srcRate) * rate))
  const ratio = srcRate / rate
  const out: Float32Array[] = []
  for (let channelIndex = 0; channelIndex < outChannelCount; channelIndex += 1) {
    const target = new Float32Array(outFrames)
    for (let frame = 0; frame < outFrames; frame += 1) {
      const pos = frame * ratio
      const index = Math.min(srcFrames - 1, Math.floor(pos))
      const next = Math.min(srcFrames - 1, index + 1)
      const frac = pos - index
      if (outChannelCount === 1) {
        let sum = 0
        for (const channel of srcChannels) {
          sum += channel[index] * (1 - frac) + channel[next] * frac
        }
        target[frame] = sum / srcChannels.length
      } else {
        const channel = srcChannels[Math.min(channelIndex, srcChannels.length - 1)]
        target[frame] = channel[index] * (1 - frac) + channel[next] * frac
      }
    }
    out.push(target)
  }
  return { sampleRate: rate, channels: out, durationMs: (outFrames / rate) * 1000 }
}

/** 音量统计：峰值、RMS（dBFS）与 20ms 窗口静音占比（供不支持音频的模型做文本降级） */
export function computeAudioStats(audio: PcmAudio): AudioClipStats {
  const frames = audio.channels[0]?.length ?? 0
  const channelCount = Math.max(1, audio.channels.length)
  if (!frames) return { peak: 0, rmsDb: -120, silenceRatio: 1 }
  let peak = 0
  let sumSquares = 0
  const windowFrames = Math.max(1, Math.round(audio.sampleRate * 0.02))
  let silentWindows = 0
  let windows = 0
  let windowSum = 0
  let windowCount = 0
  for (let frame = 0; frame < frames; frame += 1) {
    let mono = 0
    for (let channel = 0; channel < channelCount; channel += 1) {
      const value = audio.channels[channel]?.[frame] ?? 0
      const abs = Math.abs(value)
      if (abs > peak) peak = abs
      mono += value
    }
    mono /= channelCount
    sumSquares += mono * mono
    windowSum += mono * mono
    windowCount += 1
    if (windowCount >= windowFrames) {
      windows += 1
      if (Math.sqrt(windowSum / windowCount) < 0.005) silentWindows += 1
      windowSum = 0
      windowCount = 0
    }
  }
  if (windowCount > 0) {
    windows += 1
    if (Math.sqrt(windowSum / windowCount) < 0.005) silentWindows += 1
  }
  const rms = Math.sqrt(sumSquares / frames)
  const rmsDb = rms > 0 ? 20 * Math.log10(rms) : -120
  return {
    peak: Math.min(1, peak),
    rmsDb: Math.max(-120, Math.min(0, rmsDb)),
    silenceRatio: windows ? silentWindows / windows : 1,
  }
}

/** 生成合成音频（Blank / Noise）区间 PCM；噪声用确定性 xorshift32，便于复现 */
export function synthesizeSyntheticAudio(
  kind: 'blank' | 'noise',
  startMs: number,
  endMs: number,
  sampleRate: number,
  channels: number,
): PcmAudio {
  const rate = clampSampleRate(sampleRate)
  const channelCount = channels === 2 ? 2 : 1
  const frames = Math.max(1, Math.round(((endMs - startMs) / 1000) * rate))
  const out: Float32Array[] = []
  for (let channel = 0; channel < channelCount; channel += 1) {
    const data = new Float32Array(frames)
    if (kind === 'noise') {
      let state = (0x9e3779b9 ^ Math.round(startMs) ^ (channel * 0x85ebca6b)) >>> 0 || 1
      for (let frame = 0; frame < frames; frame += 1) {
        state ^= state << 13
        state >>>= 0
        state ^= state >>> 17
        state ^= state << 5
        state >>>= 0
        data[frame] = ((state >>> 8) / 0xffffff) * 1.2 - 0.6
      }
    }
    out.push(data)
  }
  return { sampleRate: rate, channels: out, durationMs: (frames / rate) * 1000 }
}

/** 编码为 16-bit PCM WAV 字节 */
export function encodePcmWav(audio: PcmAudio): Uint8Array {
  return encodeWav(audio.channels, audio.sampleRate)
}

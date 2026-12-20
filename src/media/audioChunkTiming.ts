/**
 * 编码音频包时间戳归一化：
 * web-demuxer 对 MKV lacing 的 Opus 只在每个块首包给时间戳（其余为 0、duration 为 0），
 * 而 Firefox 的 AudioDecoder 会原样沿用输入包时间戳，导致输出大量 0 时间戳。
 * 这里按包时长顺序补全连续时间戳（Opus 从 TOC 字节解析帧长与帧数），
 * 遇到真实的大间隔（>100ms）再对齐容器时间戳。
 */
export const DEFAULT_AUDIO_CHUNK_MS = 20

export interface AudioChunkTimingState {
  /** 下一个包的期望起始时间（ms）；null 表示尚未收到首包 */
  nextTsMs: number | null
  /** 上一个包的时长（ms），供缺少 duration 的编码兜底 */
  lastDurMs: number
}

export function createAudioChunkTimingState(): AudioChunkTimingState {
  return { nextTsMs: null, lastDurMs: 0 }
}

/** 解析 Opus 包时长（ms）：TOC 字节给出帧长与帧数；非法返回 null */
export function opusPacketDurationMs(data: Uint8Array): number | null {
  if (data.length === 0) return null
  const toc = data[0]
  const config = toc >> 3
  let frameMs: number
  if (config < 12) frameMs = [10, 20, 40, 60][config & 3]
  else if (config < 16) frameMs = [10, 20][config & 1]
  else frameMs = [2.5, 5, 10, 20][config & 3]
  const code = toc & 3
  let frames = code === 0 ? 1 : code === 1 || code === 2 ? 2 : data.length > 1 ? data[1] & 0x3f : 1
  if (frames <= 0) frames = 1
  return frameMs * frames
}

/** 编码包时长（ms）：优先容器 duration；Opus 按 TOC 解析；其它按常见帧长兜底 */
export function encodedAudioChunkDurationMs(
  chunk: { duration?: number | null },
  data: Uint8Array,
  codec: string,
  sampleRate: number,
  fallbackMs: number,
): number {
  const normalized = (codec || '').toLowerCase()
  if (normalized === 'opus') {
    // Opus TOC 给出的包时长最准确；容器 duration 在 lacing 时可能是整块时长
    const opus = opusPacketDurationMs(data)
    if (opus !== null) return opus
  }
  if (chunk.duration && chunk.duration > 0) return chunk.duration / 1000
  const rate = sampleRate || 48000
  if (normalized === 'aac' || normalized.startsWith('mp4a')) return (1024 / rate) * 1000
  if (normalized === 'mp3') return (1152 / rate) * 1000
  return fallbackMs || DEFAULT_AUDIO_CHUNK_MS
}

/**
 * 按连续包时长归一化：完全忽略容器时间戳，从 state.nextTsMs（默认 0）起累加。
 * 适用于从文件头顺序读取，或 web-demuxer 对 MKV 音轨给出的包时间戳不可靠（大量为 0）的场景。
 */
export function advanceSequentialAudioTiming(
  state: AudioChunkTimingState,
  raw: { duration?: number | null },
  data: Uint8Array,
  codec: string,
  sampleRate: number,
): { startMs: number; durationMs: number } {
  const durationMs = encodedAudioChunkDurationMs(raw, data, codec, sampleRate, state.lastDurMs)
  state.lastDurMs = durationMs
  const startMs = state.nextTsMs ?? 0
  state.nextTsMs = startMs + durationMs
  return { startMs, durationMs }
}

export function normalizeAudioChunkSequential(
  raw: EncodedAudioChunk,
  state: AudioChunkTimingState,
  codec: string,
  sampleRate: number,
): EncodedAudioChunk {
  const data = new Uint8Array(raw.byteLength)
  raw.copyTo(data)
  const { startMs, durationMs } = advanceSequentialAudioTiming(state, raw, data, codec, sampleRate)
  return new EncodedAudioChunk({
    type: raw.type,
    timestamp: Math.round(startMs * 1000),
    duration: Math.round(durationMs * 1000),
    data,
  })
}

/** 归一化一个编码包：复制数据并写入连续时间戳与解析出的时长 */
export function normalizeAudioChunk(
  raw: EncodedAudioChunk,
  state: AudioChunkTimingState,
  codec: string,
  sampleRate: number,
): EncodedAudioChunk {
  const data = new Uint8Array(raw.byteLength)
  raw.copyTo(data)
  const durMs = encodedAudioChunkDurationMs(raw, data, codec, sampleRate, state.lastDurMs)
  state.lastDurMs = durMs
  const rawTsMs = raw.timestamp / 1000
  let tsMs: number
  if (state.nextTsMs === null) {
    tsMs = rawTsMs
  } else {
    const expected = state.nextTsMs
    const gap = rawTsMs - expected
    tsMs = raw.timestamp !== 0 && Math.abs(gap) > 100 ? rawTsMs : expected
  }
  state.nextTsMs = tsMs + durMs
  return new EncodedAudioChunk({
    type: raw.type,
    timestamp: Math.round(tsMs * 1000),
    duration: Math.round(durMs * 1000),
    data,
  })
}

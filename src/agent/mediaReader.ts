/**
 * 已载入媒体（视频/音频）的指定时间范围提取：
 * - 音频：WAV 16-bit PCM（合成音频 / web-demuxer + WebCodecs 区间解码 / WebAudio 整文件解码回退）
 * - 视频：MediaRecorder 录制 canvas 帧流（MP4 优先，回退 WebM）；不支持或 Dummy 视频时降级为采样帧图
 * - 输出统一按上限裁剪（时长/字节），并计算音量统计供不支持音频的模型做文本降级
 */
import { encodeWav } from '../core/audioClip'
import type { YcbcrColorspace } from '../core/resample'
import type { SubtitleDocument } from '../core/types'
import {
  createAudioChunkTimingState,
  normalizeAudioChunkSequential,
} from '../media/audioChunkTiming'
import {
  AVSEEK_FLAG_BACKWARD,
  openDemuxer,
  readEncodedChunks,
  type DemuxProbe,
} from '../media/demux'
import { audioDataToChannels } from '../media/pcm'
import type { MediaSource } from '../platform/types'
import { renderFrame } from './frameRenderer'
import {
  clampAudioRange,
  computeAudioStats,
  mixAndResample,
  slicePcm,
  synthesizeSyntheticAudio,
  type AudioClipStats,
  type PcmAudio,
} from './mediaAudio'
import type { ImagePart } from './types'

export interface AudioClipOptions {
  startMs: number
  endMs: number
  mediaDurationMs?: number
  sampleRate?: number
  channels?: 1 | 2
  maxDurationMs?: number
  maxBytes?: number
}

export interface AudioClipResult {
  bytes: Uint8Array
  startMs: number
  endMs: number
  durationMs: number
  sampleRate: number
  channels: number
  truncated: boolean
  truncatedReason?: string
  stats: AudioClipStats
}

interface DecodedAudioChunk {
  timestampMs: number
  sampleRate: number
  channels: Float32Array[]
  frames: number
}

/** 把解码后的音频块按时间戳拼装到 [startMs, endMs) 区间（纯函数，导出供测试） */
export function assembleDecodedChunks(
  chunks: DecodedAudioChunk[],
  startMs: number,
  endMs: number,
): PcmAudio {
  const ordered = [...chunks].sort((a, b) => {
    const ta = Number.isFinite(a.timestampMs) ? a.timestampMs : Number.MAX_SAFE_INTEGER
    const tb = Number.isFinite(b.timestampMs) ? b.timestampMs : Number.MAX_SAFE_INTEGER
    return ta - tb
  })
  const sampleRate = ordered[0]?.sampleRate || 48000
  const maxChannels = Math.max(1, ...ordered.map((chunk) => chunk.channels.length))
  const rangeFrames = Math.max(1, Math.ceil(((endMs - startMs) / 1000) * sampleRate))
  const output: Float32Array[] = Array.from(
    { length: maxChannels },
    () => new Float32Array(rangeFrames),
  )
  const timestamps = ordered
    .map((chunk) => chunk.timestampMs)
    .filter((value) => Number.isFinite(value))
  const hasTimeline =
    timestamps.length > 0 &&
    timestamps.some((value) => value > 0) &&
    timestamps[timestamps.length - 1] >= timestamps[0]
  let sequentialMs = hasTimeline ? 0 : startMs
  let writtenEnd = 0
  for (const chunk of ordered) {
    const chunkMs = (chunk.frames / chunk.sampleRate) * 1000
    const chunkStartMs =
      hasTimeline && Number.isFinite(chunk.timestampMs) ? chunk.timestampMs : sequentialMs
    sequentialMs += chunkMs
    const chunkEndMs = chunkStartMs + chunkMs
    const overlapStart = Math.max(startMs, chunkStartMs)
    const overlapEnd = Math.min(endMs, chunkEndMs)
    if (overlapEnd <= overlapStart) continue
    const srcOffset = Math.max(
      0,
      Math.round(((overlapStart - chunkStartMs) / 1000) * chunk.sampleRate),
    )
    const destOffset = Math.max(0, Math.round(((overlapStart - startMs) / 1000) * sampleRate))
    const frames = Math.min(
      Math.round(((overlapEnd - overlapStart) / 1000) * sampleRate),
      chunk.frames - srcOffset,
      rangeFrames - destOffset,
    )
    if (frames <= 0) continue
    for (let channel = 0; channel < maxChannels; channel += 1) {
      const source = chunk.channels[Math.min(channel, chunk.channels.length - 1)]
      if (!source) continue
      const count = Math.min(frames, source.length - srcOffset)
      if (count > 0) output[channel].set(source.subarray(srcOffset, srcOffset + count), destOffset)
    }
    if (destOffset + frames > writtenEnd) writtenEnd = destOffset + frames
  }
  const framesWritten = Math.max(1, Math.min(rangeFrames, writtenEnd || rangeFrames))
  return {
    sampleRate,
    channels: output.map((channel) => channel.subarray(0, framesWritten)),
    durationMs: (framesWritten / sampleRate) * 1000,
  }
}

/** 通过 web-demuxer + WebCodecs AudioDecoder 只解码目标区间（大文件/mkv 等容器） */
async function decodeRangeWithDemux(
  media: MediaSource,
  startMs: number,
  endMs: number,
): Promise<PcmAudio | null> {
  if (!media.file || typeof AudioDecoder === 'undefined') return null
  let probe: DemuxProbe | null = null
  let decoder: AudioDecoder | null = null
  let reader: ReadableStreamDefaultReader<EncodedAudioChunk> | null = null
  try {
    probe = await openDemuxer(media.file, { audioStreamIndex: media.audioStreamIndex })
    if (!probe.audioStream) return null
    const config =
      media.audioStreamIndex === undefined
        ? await probe.demuxer.getDecoderConfig('audio')
        : probe.demuxer.genDecoderConfig('audio', probe.audioStream)
    if (!config?.codec) return null
    const support = await AudioDecoder.isConfigSupported(config).catch(() => null)
    if (!support?.supported) return null
    const fallbackRate = config.sampleRate || probe.audioStream.sample_rate || 48000
    const decoded: DecodedAudioChunk[] = []
    let decodeError: Error | null = null
    decoder = new AudioDecoder({
      output: (ad) => {
        try {
          const sampleRate = ad.sampleRate || fallbackRate
          const timestampMs = Number.isFinite(ad.timestamp) ? ad.timestamp / 1000 : Number.NaN
          decoded.push({
            timestampMs,
            sampleRate,
            channels: audioDataToChannels(ad),
            frames: ad.numberOfFrames,
          })
        } finally {
          ad.close()
        }
      },
      error: (error) => {
        decodeError = error instanceof Error ? error : new Error(String(error))
      },
    })
    decoder.configure(config)
    // 不能从 startSec 直接向后 seek 读取：web-demuxer 在 MKV 上会退到更早的关键帧，
    // 且部分 MKV 音轨的包时间戳大量为 0/相对值，若把首包当作 startMs 会把前导音频误当目标区间
    // （实战表现：读取 135s 的音频却转写出 126s 的台词）。这里从文件头顺序读取，
    // 用包时长累加出绝对时间线，只解码目标区间前 500ms 起的包，再按绝对时间戳裁剪。
    const feedFromMs = Math.max(0, startMs - 500)
    const stopAtMs = endMs + 1000
    const endSec = Math.max(1, stopAtMs / 1000)
    const stream =
      media.audioStreamIndex === undefined
        ? (probe.demuxer.read(
            'audio',
            0,
            endSec,
            AVSEEK_FLAG_BACKWARD,
          ) as ReadableStream<EncodedAudioChunk>)
        : (readEncodedChunks(
            probe.demuxer,
            'audio',
            0,
            media.audioStreamIndex,
            AVSEEK_FLAG_BACKWARD,
            endSec,
          ) as ReadableStream<EncodedAudioChunk>)
    reader = stream.getReader()
    const timing = createAudioChunkTimingState()
    const codec = config.codec || ''
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- 顺序读取解复用包并喂给解码器
      const { done, value } = await reader.read()
      if (done || !value) break
      if (decodeError) break
      const chunk = normalizeAudioChunkSequential(value, timing, codec, fallbackRate)
      const chunkStartMs = chunk.timestamp / 1000
      const chunkDurationMs = chunk.duration ? chunk.duration / 1000 : 0
      const chunkEndMs = chunkStartMs + chunkDurationMs
      if (chunkEndMs <= feedFromMs) continue
      if (chunkStartMs >= stopAtMs) break
      decoder.decode(chunk)
      if (chunkEndMs >= stopAtMs) break
    }
    await reader.cancel().catch(() => undefined)
    reader = null
    await decoder.flush().catch(() => undefined)
    decoder.close()
    decoder = null
    if (decodeError) return null
    if (!decoded.length) return null
    return assembleDecodedChunks(decoded, startMs, endMs)
  } catch {
    return null
  } finally {
    if (reader) void reader.cancel().catch(() => undefined)
    if (decoder) {
      try {
        decoder.close()
      } catch {
        // 已关闭
      }
    }
    probe?.demuxer.destroy()
  }
}

async function decodeWithWebAudio(media: MediaSource): Promise<PcmAudio> {
  if (!media.file && !media.url) throw new Error('媒体没有可读取的数据源（无文件/URL）')
  const bytes = media.file
    ? await media.file.arrayBuffer()
    : await (await fetch(media.url)).arrayBuffer()
  const context = new OfflineAudioContext(1, 1, 44100)
  const decoded = await context.decodeAudioData(bytes)
  const channels: Float32Array[] = []
  for (let channel = 0; channel < decoded.numberOfChannels; channel += 1) {
    channels.push(new Float32Array(decoded.getChannelData(channel)))
  }
  return {
    sampleRate: decoded.sampleRate,
    channels,
    durationMs: (decoded.length / decoded.sampleRate) * 1000,
  }
}

export async function extractAudioClip(
  media: MediaSource,
  options: AudioClipOptions,
): Promise<AudioClipResult> {
  const range = clampAudioRange(options.startMs, options.endMs, {
    sampleRate: options.sampleRate,
    channels: options.channels,
    maxDurationMs: options.maxDurationMs,
    maxBytes: options.maxBytes,
    mediaDurationMs: options.mediaDurationMs,
  })
  let pcm: PcmAudio
  if (media.syntheticAudio) {
    pcm = synthesizeSyntheticAudio(
      media.syntheticAudio.kind,
      range.startMs,
      range.endMs,
      range.sampleRate,
      range.channels,
    )
  } else {
    let rangePcm: PcmAudio | null = null
    if (media.file) rangePcm = await decodeRangeWithDemux(media, range.startMs, range.endMs)
    if (!rangePcm) {
      const full = await decodeWithWebAudio(media)
      rangePcm = slicePcm(full, range.startMs, range.endMs)
    }
    pcm = mixAndResample(rangePcm, range.sampleRate, range.channels)
  }
  const stats = computeAudioStats(pcm)
  const bytes = encodeWav(pcm.channels, pcm.sampleRate)
  return {
    bytes,
    startMs: range.startMs,
    endMs: range.endMs,
    durationMs: pcm.durationMs,
    sampleRate: pcm.sampleRate,
    channels: pcm.channels.length,
    truncated: range.truncated,
    ...(range.truncatedReason ? { truncatedReason: range.truncatedReason } : {}),
    stats,
  }
}

export interface VideoClipOptions {
  startMs: number
  endMs: number
  width?: number
  height?: number
  maxEdge?: number
  fps?: number
  format?: 'auto' | 'mp4' | 'webm'
}

export interface VideoClipResult {
  bytes: Uint8Array
  mimeType: string
  format: 'mp4' | 'webm'
  width: number
  height: number
  fps: number
  durationMs: number
}

function evenRound(value: number): number {
  return Math.max(2, Math.round(value / 2) * 2)
}

function computeVideoSize(
  intrinsicWidth: number,
  intrinsicHeight: number,
  options: VideoClipOptions,
): { width: number; height: number } {
  const maxEdge = options.maxEdge ?? 480
  let width = options.width
  let height = options.height
  if (width === undefined && height === undefined) {
    const longest = Math.max(intrinsicWidth, intrinsicHeight)
    const scale = longest > maxEdge ? maxEdge / longest : 1
    width = intrinsicWidth * scale
    height = intrinsicHeight * scale
  } else if (width === undefined && height !== undefined) {
    width = (height * intrinsicWidth) / Math.max(1, intrinsicHeight)
  } else if (height === undefined && width !== undefined) {
    height = (width * intrinsicHeight) / Math.max(1, intrinsicWidth)
  }
  return {
    width: evenRound(Math.min(4096, width ?? intrinsicWidth)),
    height: evenRound(Math.min(4096, height ?? intrinsicHeight)),
  }
}

function pickRecorderMime(format: 'auto' | 'mp4' | 'webm'): string {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return ''
  }
  const mp4 = ['video/mp4;codecs=avc1.42E01E', 'video/mp4;codecs=avc1', 'video/mp4']
  const webm = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
  const candidates = format === 'webm' ? webm : format === 'mp4' ? mp4 : [...mp4, ...webm]
  for (const candidate of candidates) {
    if (MediaRecorder.isTypeSupported(candidate)) return candidate
  }
  return ''
}

function waitForVideoReady(
  video: HTMLVideoElement,
  event: string,
  timeoutMs: number,
  trigger?: () => void,
): Promise<void> {
  if (event === 'loadedmetadata' && video.readyState >= 1) {
    trigger?.()
    return Promise.resolve()
  }
  if (event === 'loadeddata' && video.readyState >= 2) {
    trigger?.()
    return Promise.resolve()
  }
  if (video.error) return Promise.reject(new Error('视频解码失败'))
  return new Promise((resolve, reject) => {
    let settled = false
    const cleanup = () => {
      window.clearTimeout(timer)
      video.removeEventListener(event, onEvent)
      video.removeEventListener('error', onError)
    }
    const onEvent = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }
    const onError = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error('视频解码失败'))
    }
    const timer = window.setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error(`等待视频 ${event} 超时`))
    }, timeoutMs)
    video.addEventListener(event, onEvent, { once: true })
    video.addEventListener('error', onError, { once: true })
    trigger?.()
  })
}

/** 用隐藏 <video> + canvas.captureStream + MediaRecorder 实时录制指定区间（无音轨；音轨单独走 WAV） */
export async function recordVideoClip(
  media: MediaSource,
  options: VideoClipOptions,
): Promise<VideoClipResult> {
  if (
    typeof MediaRecorder === 'undefined' ||
    typeof HTMLCanvasElement === 'undefined' ||
    typeof HTMLCanvasElement.prototype.captureStream !== 'function'
  ) {
    throw new Error('当前浏览器不支持 MediaRecorder/captureStream 视频录制')
  }
  if (!media.url) throw new Error('视频没有可播放的 URL')
  const fps = Math.max(1, Math.min(30, Math.round(options.fps ?? 8)))
  const durationMs = Math.max(1, options.endMs - options.startMs)
  const format = options.format ?? 'auto'
  const mimeType = pickRecorderMime(format)
  if (!mimeType && format !== 'auto') {
    throw new Error(`当前浏览器不支持录制 ${format} 视频`)
  }
  const video = document.createElement('video')
  video.muted = true
  video.playsInline = true
  video.preload = 'auto'
  video.style.cssText =
    'position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;'
  video.src = media.url
  document.body.appendChild(video)
  let timer = 0
  try {
    await waitForVideoReady(video, 'loadedmetadata', 10_000)
    const intrinsicWidth = video.videoWidth || 0
    const intrinsicHeight = video.videoHeight || 0
    if (intrinsicWidth <= 0 || intrinsicHeight <= 0) throw new Error('无法读取视频尺寸')
    const { width, height } = computeVideoSize(intrinsicWidth, intrinsicHeight, options)
    const mediaDurationSec = Number.isFinite(video.duration) ? video.duration : options.endMs / 1000
    const targetSec = Math.max(
      0,
      Math.min(options.startMs / 1000, Math.max(0, mediaDurationSec - 0.001)),
    )
    if (Math.abs(video.currentTime - targetSec) > 0.002) {
      await waitForVideoReady(video, 'seeked', 6000, () => {
        video.currentTime = targetSec
      })
    } else if (video.readyState < 2) {
      await waitForVideoReady(video, 'loadeddata', 6000)
    }
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) throw new Error('无法创建视频录制画布')
    context.drawImage(video, 0, 0, width, height)
    const stream = canvas.captureStream(fps)
    const recorder = new MediaRecorder(stream, {
      ...(mimeType ? { mimeType } : {}),
      videoBitsPerSecond: 900_000,
    })
    const chunks: Blob[] = []
    const stopped = new Promise<void>((resolve, reject) => {
      recorder.onstop = () => resolve()
      recorder.onerror = () => reject(new Error('MediaRecorder 录制失败'))
    })
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) chunks.push(event.data)
    }
    recorder.start(100)
    await video.play()
    const startedAt = performance.now()
    await new Promise<void>((resolve) => {
      let finished = false
      const finish = () => {
        if (finished) return
        finished = true
        window.clearTimeout(timer)
        try {
          recorder.stop()
        } catch {
          // 已停止
        }
        video.pause()
        resolve()
      }
      const tick = () => {
        if (finished) return
        try {
          context.drawImage(video, 0, 0, width, height)
        } catch {
          // 帧尚未就绪
        }
        if (
          video.ended ||
          video.currentTime * 1000 >= options.endMs - 2 ||
          performance.now() - startedAt >= durationMs + 400
        ) {
          finish()
          return
        }
        requestAnimationFrame(tick)
      }
      timer = window.setTimeout(finish, durationMs + 2000)
      requestAnimationFrame(tick)
    })
    await stopped
    for (const track of stream.getTracks()) track.stop()
    const blob = new Blob(chunks, { type: mimeType || 'video/webm' })
    if (!blob.size) throw new Error('录制结果为空')
    const bytes = new Uint8Array(await blob.arrayBuffer())
    const actualMime = blob.type || mimeType || 'video/webm'
    return {
      bytes,
      mimeType: actualMime,
      format: actualMime.includes('mp4') ? 'mp4' : 'webm',
      width,
      height,
      fps,
      durationMs,
    }
  } finally {
    window.clearTimeout(timer)
    video.pause()
    video.removeAttribute('src')
    video.load()
    video.remove()
  }
}

export interface SampledFrame {
  timeMs: number
  image: ImagePart
  width: number
  height: number
}

export interface SampleFramesOptions {
  media: MediaSource | null
  document: SubtitleDocument
  startMs: number
  endMs: number
  count: number
  width?: number
  height?: number
  maxEdge?: number
  colorspace: YcbcrColorspace
  videoSize: { width: number; height: number }
}

/** 在时间范围内均匀采样帧（纯视频画面 raw，不烧录字幕），作为不支持视频直传时的降级 */
export async function sampleVideoFrames(
  options: SampleFramesOptions,
): Promise<{ frames: SampledFrame[]; errors: string[] }> {
  const count = Math.max(1, Math.min(8, Math.round(options.count)))
  const duration = Math.max(1, options.endMs - options.startMs)
  const frames: SampledFrame[] = []
  const errors: string[] = []
  for (let index = 0; index < count; index += 1) {
    const ratio = count === 1 ? 0.5 : index / (count - 1)
    const timeMs = Math.max(0, options.startMs + duration * ratio)
    try {
      // oxlint-disable-next-line no-await-in-loop -- 帧渲染串行排队，避免解码争用
      const result = await renderFrame({
        media: options.media,
        document: options.document,
        timeMs,
        kind: 'raw',
        width: options.width,
        height: options.height,
        format: 'jpeg',
        quality: 0.82,
        colorspace: options.colorspace,
        videoSize: options.videoSize,
        maxEdge: options.maxEdge ?? 480,
      })
      frames.push({
        timeMs,
        image: { mimeType: result.mimeType, data: result.data },
        width: result.width,
        height: result.height,
      })
    } catch (error) {
      errors.push(
        `t=${Math.round(timeMs)}ms: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  return { frames, errors }
}

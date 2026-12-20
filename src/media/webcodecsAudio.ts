/**
 * WebCodecs 分段音频播放器 —— <audio> 元素无法播放的容器（mkv/avi 等）的回退路径。
 *
 * 对应原版 Aegisub 的 audio_provider 链（audio_provider_ffmpegsource.cpp）：
 * 解封装（web-demuxer）→ 编码包缓存 → AudioDecoder 解码 → AudioBuffer 分段排期（WebAudio 时钟驱动）。
 * 播放区间 [startMs, endMs) 在 play() 时给定（音频计时按行播放的语义，
 * audio_player_audio.cpp 的 PlayRange），进度以 AudioContext.currentTime 推算。
 *
 * web-demuxer 的 seek 在 MKV 等容器上会从文件头线性扫描，直接按时间 seek 很慢；
 * 这里维护一个从文件头顺序读取的持久读流和编码包缓存：首次跳到某位置时顺序读并缓存，
 * 之后在该范围内来回 seek 直接命中缓存，只对起播点附近做解码。
 */
import {
  DEFAULT_AUDIO_CHUNK_MS,
  createAudioChunkTimingState,
  normalizeAudioChunk,
  type AudioChunkTimingState,
} from './audioChunkTiming'
import { AVSEEK_FLAG_BACKWARD, openDemuxer, readEncodedChunks, type DemuxProbe } from './demux'
import { audioDataToChannels } from './pcm'

export interface WebCodecsAudioEvents {
  /** 播放进度（ms，播放区间内） */
  onTime(timeMs: number): void
  /** 到达区间末尾或流结束 */
  onEnd(): void
  onError(message: string): void
}

const SCHEDULE_AHEAD_SEC = 1.2 // 排期超前量
const SCHEDULED_SOURCE_HIGH = 60 // 已排期 source 上限（内存背压；20ms 包 ≈ 1.2s）
const DECODE_QUEUE_HIGH = 24
const START_LEAD_SEC = 0.03 // 首个可排期块到达后留给 WebAudio 的启动余量
const MIN_LEAD_SEC = 0.005 // 迟到块裁剪后至少提前 5ms 排期
const DECODE_PREROLL_MS = 500 // 起播前多解码一点预卷，保证解码器状态/前导裁剪准确
const CACHE_MAX_BYTES = 256 * 1024 * 1024 // 编码包缓存上限（防超长文件占用过多内存）

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

interface ScheduledSource {
  source: AudioBufferSourceNode
  startWhen: number // ctx.currentTime
  endWhen: number
}

function chunkEndMs(chunk: EncodedAudioChunk): number {
  const durMs = chunk.duration ? chunk.duration / 1000 : DEFAULT_AUDIO_CHUNK_MS
  return chunk.timestamp / 1000 + durMs
}

export class WebCodecsAudioPlayer {
  private probe: DemuxProbe
  private config: AudioDecoderConfig
  private events: WebCodecsAudioEvents
  private context: AudioContext | null = null
  private gain: GainNode | null = null
  private sources: ScheduledSource[] = []
  private decoder: AudioDecoder | null = null
  /** 顺序读流：跨多次 play 持久存在，用于持续填充编码包缓存 */
  private reader: ReadableStreamDefaultReader<EncodedAudioChunk> | null = null
  private readerDone = false
  private readerStartMs = 0
  private readerToken = 0
  private pumpPromise: Promise<EncodedAudioChunk | null> | null = null
  /** 编码包缓存（按时间顺序；cacheBaseIndex 为 cache[0] 的绝对序号） */
  private cache: EncodedAudioChunk[] = []
  private cacheBaseIndex = 0
  private cacheBytes = 0
  private cacheStartMs = 0
  private cacheEndMs = 0
  private timing: AudioChunkTimingState = createAudioChunkTimingState()
  private playingState = false
  /** 本次播放的锚点：anchorMs 对应 anchorWhen（ctx 时钟）；anchorWhen 在首个可排期块到达时确定 */
  private anchorMs = 0
  private anchorWhen: number | null = null
  /** 已排期内容的时间线末端（ms；用于背压水位与区间结束判断） */
  private nextStartMs = 0
  private endMs = 0
  private rangeDone = false
  private streamDone = false
  /** 视频播放起播延迟时跟随视频当前时间（音频单独播放时不设置，保持停在起点等待） */
  private followClock: (() => number | null) | null = null
  private reportRaf = 0
  private generation = 0
  private volume = 1
  private destroyed = false
  private audioStreamIndex?: number

  private constructor(
    probe: DemuxProbe,
    config: AudioDecoderConfig,
    events: WebCodecsAudioEvents,
    audioStreamIndex?: number,
  ) {
    this.probe = probe
    this.config = config
    this.events = events
    this.audioStreamIndex = audioStreamIndex
  }

  /** 探测并打开：无音频轨 / 编解码不受支持时返回 null；audioStreamIndex 用于多轨选择 */
  static async create(
    file: File,
    events: WebCodecsAudioEvents,
    audioStreamIndex?: number,
  ): Promise<WebCodecsAudioPlayer | null> {
    // Firefox 130+ 才有 AudioDecoder
    if (typeof AudioDecoder === 'undefined') return null
    let probe: DemuxProbe
    try {
      probe = await openDemuxer(file, { audioStreamIndex })
    } catch {
      return null
    }
    try {
      if (!probe.audioStream) {
        probe.demuxer.destroy()
        return null
      }
      const config =
        audioStreamIndex === undefined
          ? await probe.demuxer.getDecoderConfig('audio')
          : probe.demuxer.genDecoderConfig('audio', probe.audioStream)
      if (!config?.codec) {
        probe.demuxer.destroy()
        return null
      }
      const support = await AudioDecoder.isConfigSupported(config).catch(() => null)
      if (!support?.supported) {
        probe.demuxer.destroy()
        return null
      }
      return new WebCodecsAudioPlayer(probe, config, events, audioStreamIndex)
    } catch {
      probe.demuxer.destroy()
      return null
    }
  }

  get playing(): boolean {
    return this.playingState
  }

  /** 当前播放位置（ms；未播放时为上次停止位置） */
  get currentTime(): number {
    if (!this.context || !this.playingState) return this.anchorMs
    return this.positionMs()
  }

  private positionMs(): number {
    if (!this.context || this.anchorWhen === null) return this.anchorMs
    return this.anchorMs + (this.context.currentTime - this.anchorWhen) * 1000
  }

  /** 音量为放大因子（1.0 不变，>1 增益，对应源码 audio_player SetVolume 语义） */
  setVolume(volume: number): void {
    this.volume = Math.max(0, volume)
    if (this.gain) this.gain.gain.value = this.volume
  }

  /**
   * 播放 [startMs, endMs)。可重入：先停掉上一次。
   * followClock：可选实时时钟（视频播放时返回视频当前位置）；首块到达前若已落后于该时钟，
   * 跳过启动期间已播过的内容以保持音画同步；不传则始终从 startMs 起播。
   */
  play(startMs: number, endMs: number, followClock?: () => number | null): void {
    if (this.destroyed) return
    // 先停掉上一次再取新 epoch：stopInternal 会递增 generation，顺序反了会把新 epoch 作废
    this.stopInternal()
    const epoch = ++this.generation
    void this.doPlay(Math.max(0, startMs), Math.max(startMs, endMs), epoch, followClock)
  }

  private async doPlay(
    startMs: number,
    endMs: number,
    epoch: number,
    followClock?: () => number | null,
  ): Promise<void> {
    this.playingState = true
    this.anchorMs = startMs
    this.anchorWhen = null
    this.followClock = followClock ?? null
    this.endMs = endMs
    this.rangeDone = false
    this.streamDone = false
    this.nextStartMs = startMs
    try {
      // AudioContext 需要用户手势；play 均由命令/点击触发
      if (!this.context || this.context.state === 'closed') {
        this.context = new AudioContext()
        this.gain = this.context.createGain()
        this.gain.gain.value = this.volume
        this.gain.connect(this.context.destination)
      }
      if (this.context.state === 'suspended') await this.context.resume()
      if (epoch !== this.generation || this.destroyed) return

      // 缓存被淘汰后往更早位置 seek：丢弃旧缓存，从目标位置重新开流（之后顺序填充缓存）
      if (this.cache.length > 0 && startMs < this.cacheStartMs) {
        this.resetCacheFrom(startMs)
      }

      this.startReporter()

      // seek/起播：先把顺序读流推进到起播点（途中经过的编码包全部缓存；再次 seek 即命中缓存）
      await this.ensureCacheUpTo(startMs + 50, epoch)
      if (epoch !== this.generation || this.destroyed) return

      const decoder = new AudioDecoder({
        output: (ad) => {
          if (epoch !== this.generation) {
            ad.close()
            return
          }
          this.scheduleChunk(ad, epoch)
        },
        error: (error) => {
          if (epoch === this.generation) this.stopWithEnd(error.message)
        },
      })
      decoder.configure(this.config)
      this.decoder = decoder

      // 从缓存中起播点前的预卷开始喂解码器（缓存命中的 seek 在这里只需解码少量数据）
      let cursor = this.findChunkIndexAtOrBefore(
        Math.max(this.cacheStartMs, startMs - DECODE_PREROLL_MS),
      )
      for (;;) {
        if (epoch !== this.generation || this.destroyed) return
        if (this.rangeDone || this.nextStartMs >= endMs) {
          // 区间排期已满：读完排期后即视为结束（reporter 兜底）
          await decoder.flush().catch(() => undefined)
          if (epoch === this.generation) this.streamDone = true
          return
        }
        const taken = await this.takeChunk(cursor, epoch)
        if (epoch !== this.generation || this.destroyed) return
        if (!taken) {
          this.streamDone = true
          await decoder.flush().catch(() => undefined)
          return
        }
        const { chunk, nextCursor } = taken
        cursor = nextCursor
        try {
          decoder.decode(chunk)
        } catch (error) {
          this.stopWithEnd(error instanceof Error ? error.message : 'Audio decode failed')
          return
        }
        // 背压：按时间水位（排期超前 1.2s）+ 已排期 source 数 + 解码队列
        while (
          epoch === this.generation &&
          !this.destroyed &&
          (this.pruneSourcesAndCount(this.context!.currentTime) >= SCHEDULED_SOURCE_HIGH ||
            decoder.decodeQueueSize > DECODE_QUEUE_HIGH ||
            this.nextStartMs - Math.min(this.endMs, this.positionMs()) >= SCHEDULE_AHEAD_SEC * 1000)
        ) {
          await sleep(8)
        }
      }
    } catch (error) {
      if (epoch === this.generation) {
        this.stopWithEnd(error instanceof Error ? error.message : 'Audio playback failed')
      }
    }
  }

  /** 取绝对序号 cursor 的编码包；缓存没有时顺序读流并追加缓存 */
  private async takeChunk(
    cursor: number,
    epoch: number,
  ): Promise<{ chunk: EncodedAudioChunk; nextCursor: number } | null> {
    for (;;) {
      if (epoch !== this.generation || this.destroyed) return null
      // 缓存前端可能因上限被淘汰：游标钳到缓存起点
      const effective = Math.max(cursor, this.cacheBaseIndex)
      const rel = effective - this.cacheBaseIndex
      if (rel < this.cache.length) {
        return { chunk: this.cache[rel], nextCursor: effective + 1 }
      }
      if (this.readerDone) return null
      const chunk = await this.readNextIntoCache()
      if (!chunk && this.readerDone) return null
    }
  }

  /** 顺序读流推进到 targetMs（沿途编码包全部入缓存；不取消持久读流） */
  private async ensureCacheUpTo(targetMs: number, epoch: number): Promise<void> {
    while (!this.readerDone && this.cacheEndMs < targetMs) {
      if (epoch !== this.generation || this.destroyed) return
      const chunk = await this.readNextIntoCache()
      if (!chunk) break
    }
  }

  private openReader(): void {
    if (this.reader || this.readerDone) return
    this.readerToken += 1
    const startSec = Math.max(0, this.readerStartMs / 1000)
    const stream =
      this.audioStreamIndex === undefined
        ? this.probe.demuxer.read('audio', startSec, undefined, AVSEEK_FLAG_BACKWARD)
        : (readEncodedChunks(
            this.probe.demuxer,
            'audio',
            startSec,
            this.audioStreamIndex,
            AVSEEK_FLAG_BACKWARD,
          ) as ReadableStream<EncodedAudioChunk>)
    this.reader = stream.getReader()
  }

  /** 串行读取下一个编码包并写入缓存（多个等待者共享同一次读取） */
  private readNextIntoCache(): Promise<EncodedAudioChunk | null> {
    if (this.readerDone) return Promise.resolve(null)
    if (this.pumpPromise) return this.pumpPromise
    this.openReader()
    const reader = this.reader
    if (!reader) {
      this.readerDone = true
      return Promise.resolve(null)
    }
    const token = this.readerToken
    let promise: Promise<EncodedAudioChunk | null> | undefined
    promise = (async () => {
      try {
        const { done, value } = await reader.read()
        if (this.destroyed || token !== this.readerToken) return null
        if (done || !value) {
          if (this.reader === reader) {
            this.reader = null
            this.readerDone = true
          }
          return null
        }
        this.appendCache(value)
        return value
      } catch {
        if (token === this.readerToken) {
          this.reader = null
          this.readerDone = true
        }
        return null
      } finally {
        if (this.pumpPromise === promise) this.pumpPromise = null
      }
    })()
    this.pumpPromise = promise
    return promise
  }

  /** 写入编码包缓存：归一化时间戳与时长，保证缓存按时间有序、从任意块起播解码时间戳正确 */
  private appendCache(raw: EncodedAudioChunk): void {
    const chunk = normalizeAudioChunk(
      raw,
      this.timing,
      this.config.codec || '',
      this.config.sampleRate || 0,
    )
    const tsMs = chunk.timestamp / 1000
    const durMs = chunk.duration ? chunk.duration / 1000 : DEFAULT_AUDIO_CHUNK_MS
    if (this.cache.length === 0) this.cacheStartMs = tsMs
    this.cacheEndMs = tsMs + durMs
    this.cache.push(chunk)
    this.cacheBytes += chunk.byteLength
    while (this.cacheBytes > CACHE_MAX_BYTES && this.cache.length > 1) {
      const removed = this.cache.shift()!
      this.cacheBaseIndex += 1
      this.cacheBytes -= removed.byteLength
      this.cacheStartMs = this.cache[0] ? this.cache[0].timestamp / 1000 : this.cacheEndMs
    }
  }

  /** 返回第一个结束时间 > ms 的编码包绝对序号（用于从起播点预卷开始解码） */
  private findChunkIndexAtOrBefore(ms: number): number {
    let lo = 0
    let hi = this.cache.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (chunkEndMs(this.cache[mid]) <= ms) lo = mid + 1
      else hi = mid
    }
    return this.cacheBaseIndex + lo
  }

  private cancelReader(): void {
    this.readerToken += 1
    const reader = this.reader
    this.reader = null
    this.readerDone = false
    this.pumpPromise = null
    if (reader) void reader.cancel().catch(() => undefined)
  }

  private resetCacheFrom(startMs: number): void {
    this.cancelReader()
    this.cache = []
    this.cacheBaseIndex = 0
    this.cacheBytes = 0
    this.cacheStartMs = 0
    this.cacheEndMs = 0
    this.timing = createAudioChunkTimingState()
    this.readerStartMs = Math.max(0, startMs)
  }

  /** AudioData → AudioBuffer：按解码时间戳对齐时间线（跳过 seek 前导包、裁掉迟到/越界部分） */
  private scheduleChunk(ad: AudioData, epoch: number): void {
    try {
      const context = this.context
      if (!context || epoch !== this.generation || this.destroyed) return
      const sampleRate = ad.sampleRate || this.config.sampleRate || 48000
      const frames = ad.numberOfFrames
      if (frames <= 0) return
      const tsMs = ad.timestamp / 1000
      const chunkEnd = tsMs + (frames / sampleRate) * 1000
      // 起播前跟随视频时钟（视频播放启动/寻址慢时，跳过期间视频已播过的内容）
      if (this.anchorWhen === null && this.followClock) {
        const live = this.followClock()
        if (live !== null && Number.isFinite(live)) {
          const target = Math.min(this.endMs, Math.max(this.anchorMs, live))
          if (target > this.anchorMs) this.anchorMs = target
        }
      }
      // 解码输出可能早于请求起点（预卷/AVSEEK_FLAG_BACKWARD 前导包）：整块跳过
      if (chunkEnd <= this.anchorMs) return
      if (tsMs >= this.endMs) {
        this.rangeDone = true
        return
      }
      // 首个可排期块到达时才锚定 WebAudio 时钟：启动/寻址耗时不会让排期全部落入过去造成叠音
      if (this.anchorWhen === null) this.anchorWhen = context.currentTime + START_LEAD_SEC
      let clipStartMs = Math.max(tsMs, this.anchorMs)
      const clipEndMs = Math.min(chunkEnd, this.endMs)
      if (clipEndMs <= clipStartMs) return
      let when = this.anchorWhen + (clipStartMs - this.anchorMs) / 1000
      // 迟到补偿：解码落后于时钟时裁掉已过时部分，保持与时间线对齐而不是整块叠播
      const minWhen = context.currentTime + MIN_LEAD_SEC
      if (when < minWhen) {
        const lateMs = (minWhen - when) * 1000
        if (clipStartMs + lateMs >= clipEndMs) return
        clipStartMs += lateMs
        when = minWhen
      }
      const startFrame = Math.max(
        0,
        Math.min(frames, Math.round(((clipStartMs - tsMs) / 1000) * sampleRate)),
      )
      const endFrame = Math.max(
        startFrame,
        Math.min(frames, Math.round(((clipEndMs - tsMs) / 1000) * sampleRate)),
      )
      const outFrames = endFrame - startFrame
      if (outFrames <= 0) return
      const channels = audioDataToChannels(ad)
      const buffer = context.createBuffer(Math.min(channels.length, 8), outFrames, sampleRate)
      for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
        const data = channels[channel] ?? new Float32Array(frames)
        buffer.copyToChannel(data.subarray(startFrame, endFrame), channel)
      }
      const source = context.createBufferSource()
      source.buffer = buffer
      source.connect(this.gain!)
      source.start(when)
      this.sources.push({ source, startWhen: when, endWhen: when + buffer.duration })
      this.nextStartMs = Math.max(this.nextStartMs, clipEndMs)
      if (clipEndMs >= this.endMs - 0.5) this.rangeDone = true
      // 清理已播完的 source
      this.pruneSourcesAndCount(context.currentTime)
    } finally {
      ad.close()
    }
  }

  /** 清理已播完的 source 并返回当前保留数（背压等待循环里也要调用，否则 source 永不释放会死锁） */
  private pruneSourcesAndCount(now: number): number {
    if (this.sources.length > 4) {
      this.sources = this.sources.filter((item) => item.endWhen > now - 0.5)
    }
    return this.sources.length
  }

  /** 进度上报 + 结束检测（rAF 循环，播放期间运行） */
  private startReporter(): void {
    cancelAnimationFrame(this.reportRaf)
    const epoch = this.generation
    const tick = () => {
      if (epoch !== this.generation || this.destroyed || !this.context) return
      const position = Math.min(this.endMs, Math.max(this.anchorMs, this.positionMs()))
      this.events.onTime(position)
      const scheduledEnd = this.sources.length ? this.sources[this.sources.length - 1].endWhen : 0
      const drained =
        this.streamDone && (!scheduledEnd || this.context.currentTime >= scheduledEnd - 0.02)
      if (position >= this.endMs - 20 || drained) {
        const finalPosition = drained ? Math.max(this.anchorMs, position) : this.endMs
        this.stopInternal()
        this.anchorMs = finalPosition
        this.events.onTime(finalPosition)
        this.events.onEnd()
        return
      }
      this.reportRaf = requestAnimationFrame(tick)
    }
    this.reportRaf = requestAnimationFrame(tick)
  }

  /** 停止播放（保留实例、AudioContext 与编码包缓存） */
  stop(): void {
    if (!this.playingState) return
    const position = this.context
      ? Math.min(this.endMs, Math.max(this.anchorMs, this.positionMs()))
      : this.anchorMs
    this.stopInternal()
    this.anchorMs = position
  }

  private stopWithEnd(message: string): void {
    this.stopInternal()
    this.events.onError(message)
    this.events.onEnd()
  }

  /** 停掉本次排期与解码器（playingState=false，进度锚点保留；读流与缓存保留供后续 seek 复用） */
  private stopInternal(): void {
    this.playingState = false
    this.generation += 1
    cancelAnimationFrame(this.reportRaf)
    for (const item of this.sources) {
      try {
        item.source.stop()
      } catch {
        // 未开始的 source stop 会抛错，忽略
      }
      item.source.disconnect()
    }
    this.sources = []
    if (this.decoder) {
      try {
        this.decoder.close()
      } catch {
        // 已关闭
      }
      this.decoder = null
    }
    this.anchorWhen = null
    this.followClock = null
    this.rangeDone = false
    this.streamDone = false
  }

  destroy(): void {
    this.destroyed = true
    this.stopInternal()
    this.cancelReader()
    this.cache = []
    this.cacheBytes = 0
    if (this.gain) {
      this.gain.disconnect()
      this.gain = null
    }
    if (this.context) {
      void this.context.close().catch(() => undefined)
      this.context = null
    }
    this.probe.demuxer.destroy()
  }
}

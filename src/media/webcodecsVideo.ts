/**
 * WebCodecs 视频渲染源 —— <video> 元素无法播放的容器（mkv/avi 等）的回退路径。
 *
 * 对应原版 Aegisub 的 video_provider（async_video_provider.cpp 的异步解码语义）：
 * 解封装（web-demuxer）→ VideoDecoder 解码 → canvas 逐帧上屏；
 * seek 从目标时间前最近的关键帧开始解码到目标帧（与 libav 的 AVSEEK_FLAG_BACKWARD 一致）。
 */
import type { WebAVStream } from 'web-demuxer'

import {
  AVSEEK_FLAG_BACKWARD,
  openDemuxer,
  parseFraction,
  readEncodedChunks,
  type DemuxProbe,
} from './demux'
import { parseContainerColorspace, resolveDecoderColorSpace } from './videoColor'

export interface WebCodecsVideoEvents {
  onDurationChange(durationMs: number): void
  onIntrinsicSize(width: number, height: number): void
  onFrameRate(fps: number): void
  onPlaying(playing: boolean): void
  onTimeUpdate(timeMs: number): void
  onError(message: string): void
  /** 关键帧时间（ms，增量上报全量列表；对应原版视频 provider 的 keyframes） */
  onKeyframes?(timesMs: number[]): void
}

const FRAME_BUFFER_HIGH = 24 // 已解码帧缓冲上限（内存背压）
const DECODE_QUEUE_HIGH = 32 // 解码器排队上限

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** web-demuxer 读流应答超时：worker 在等 ReadNextAVPacket/Stop 时不会回 AVPacketStream，
 *  cancel() 永不 resolve；读包也可能丢应答。超时兜底避免 seek/打开永久卡死 */
const READER_CANCEL_TIMEOUT_MS = 300
const READ_TIMEOUT_MS = 8000

/** 等待 promise 完成；超时或失败返回 false（不取消 promise 本身） */
async function waitWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs)
  })
  try {
    // 失败也视为"已应答"：读流异常由调用方的 await 处理，避免迟到的 rejection 无人接管
    return await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      timeout,
    ])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 给解码配置补上帧色彩空间（VideoDecoderConfig.colorSpace）。
 *
 * Aegisub 的 YUV→RGB 矩阵由 guess_colorspace 决定（未标记时 SD 按 601、其余按 709，
 * 范围缺省 limited），但 Chrome 的 VideoDecoder 对未标记视频一律报 BT.709，回退路径
 * 会与 <video>/Aegisub 差一个矩阵。实测详见 media/videoColor.ts 的 resolveDecoderColorSpace。
 */
function withDecoderColorSpace(
  config: VideoDecoderConfig,
  stream: WebAVStream,
): VideoDecoderConfig {
  const colorSpace = resolveDecoderColorSpace(
    parseContainerColorspace(stream.color_space ?? '', stream.color_range ?? ''),
    stream.width || config.codedWidth || 0,
    stream.height || config.codedHeight || 0,
    stream.color_primaries ?? '',
    stream.color_transfer ?? '',
  )
  return colorSpace ? { ...config, colorSpace } : config
}

export interface WebCodecsVideoOpenResult {
  source: WebCodecsVideoSource | null
  /** source 为 null 时的失败原因（界面提示 + 诊断；如浏览器不支持 WebCodecs / 编解码不支持） */
  reason: string
}

export class WebCodecsVideoSource {
  private probe: DemuxProbe
  private canvas: HTMLCanvasElement
  private context: CanvasRenderingContext2D
  private events: WebCodecsVideoEvents
  private decoder: VideoDecoder
  /** 解码配置：seek 时 reset() 会退回 unconfigured，必须原样重新 configure */
  private decoderConfig: VideoDecoderConfig | null = null
  private reader: ReadableStreamDefaultReader<EncodedVideoChunk> | null = null
  /** 解码输出（呈现顺序），drawUpTo 消费 */
  private frames: VideoFrame[] = []
  private streamDone = false
  private readingAhead = false
  private seekJob: Promise<void> = Promise.resolve()
  /** 寻址代次：被取代的在途 seek 提前退出（见 seek 的版本号弃帧） */
  private seekVersion = 0
  private raf = 0
  private playingState = false
  /** 用户播放意图：seek 期间渲染循环暂停，完成后据此恢复（被取代的 seek 不丢意图） */
  private playIntent = false
  private playStartMs = 0
  private playStartWall = 0
  private currentTimeUs = 0
  private durationMs = 0
  private destroyed = false
  /** 首个解码帧的原始 PTS（µs）。对外时间线以"首帧 = 0"归一化——FFMS2 的
   *  Framerate(TimecodesVector) 会把 timecodes.front() 平移到 0（normalize_timecodes），
   *  桌面版 seek 又按帧号进行；web 按 seek 按时间走，必须与归一化时间码表同一时间线，
   *  否则容器首帧 PTS ≠ 0 时（mkv 时延/MP4 edit list）帧号整体错位。 */
  private baseUs: number | null = null
  /** 已发现关键帧（ms，升序）；读流时从 chunk.type === 'key' 收集 */
  private keyframeMs: number[] = []
  private keyframeReported = 0

  private videoStreamIndex?: number

  private constructor(
    probe: DemuxProbe,
    canvas: HTMLCanvasElement,
    events: WebCodecsVideoEvents,
    videoStreamIndex?: number,
  ) {
    this.probe = probe
    this.canvas = canvas
    this.events = events
    this.videoStreamIndex = videoStreamIndex
    const context = canvas.getContext('2d')
    if (!context) throw new Error('Canvas 2D is unavailable')
    this.context = context
    this.decoder = new VideoDecoder({
      output: (frame) => {
        // VideoFrame 必须手动 close（Encoded*Chunk 才是 GC 回收）；未消费帧见 closeAllFrames
        if (this.destroyed) {
          frame.close()
          return
        }
        if (this.baseUs === null) this.baseUs = frame.timestamp
        this.frames.push(frame)
      },
      error: (error) => this.events.onError(error.message),
    })
  }

  /** 探测并打开：失败时返回 { source: null, reason }（reason 用于界面提示与诊断） */
  static async create(
    file: File,
    canvas: HTMLCanvasElement,
    events: WebCodecsVideoEvents,
    videoStreamIndex?: number,
  ): Promise<WebCodecsVideoOpenResult> {
    if (typeof VideoDecoder === 'undefined' || typeof VideoFrame === 'undefined') {
      return {
        source: null,
        reason: '此浏览器不支持 WebCodecs（Firefox 需要 130+，旧版/移动版不支持）',
      }
    }
    let probe: DemuxProbe
    try {
      probe = await openDemuxer(file, { videoStreamIndex })
    } catch (error) {
      return {
        source: null,
        reason: `解封装失败：${error instanceof Error ? error.message : String(error)}`,
      }
    }
    try {
      if (!probe.videoStream) {
        probe.demuxer.destroy()
        return { source: null, reason: '容器中没有视频轨' }
      }
      const config =
        videoStreamIndex === undefined
          ? await probe.demuxer.getDecoderConfig('video')
          : probe.demuxer.genDecoderConfig('video', probe.videoStream)
      if (!config || !config.codec) {
        probe.demuxer.destroy()
        return { source: null, reason: '无法获取视频解码配置' }
      }
      const decoderConfig = withDecoderColorSpace(config, probe.videoStream)
      const support = await VideoDecoder.isConfigSupported(decoderConfig).catch(() => null)
      if (!support?.supported) {
        probe.demuxer.destroy()
        return {
          source: null,
          reason: `此浏览器不支持解码 ${config.codec}（Firefox 的 WebCodecs 未开放 HEVC，即使原生 <video> 可播；10bit H.264 多数浏览器也不支持）`,
        }
      }
      const source = new WebCodecsVideoSource(probe, canvas, events, videoStreamIndex)
      await source.open(decoderConfig, probe)
      return { source, reason: '' }
    } catch (error) {
      probe.demuxer.destroy()
      return { source: null, reason: error instanceof Error ? error.message : '打开视频解码器失败' }
    }
  }

  private async open(config: VideoDecoderConfig, probe: DemuxProbe): Promise<void> {
    const stream = probe.videoStream!
    const width = stream.width || config.codedWidth || 640
    const height = stream.height || config.codedHeight || 360
    this.canvas.width = width
    this.canvas.height = height
    this.durationMs = Math.round(
      ((probe.info.duration && probe.info.duration > 0 ? probe.info.duration : stream.duration) ||
        0) * 1000,
    )
    this.events.onDurationChange(this.durationMs)
    this.events.onIntrinsicSize(width, height)
    const fps = parseFraction(stream.avg_frame_rate) || parseFraction(stream.r_frame_rate) || 24
    this.events.onFrameRate(fps)
    this.decoderConfig = config
    this.decoder.configure(config)
    // 打开即建读流（reader 仅由 restartReader 创建，doSeek 之外必须显式建立，
    // 否则 showFirstFrame/播放 pumpChunk 拿不到数据 → 永久黑屏卡 0）
    await this.restartReader(0)
    // <video preload="metadata"> 会呈现首帧；回退路径同样解码并绘制首帧，避免打开后是黑画布
    await this.showFirstFrame()
  }

  /** 解码并绘制首帧；10s 无输出视为解码器不可用（错误经 onError 上报） */
  private async showFirstFrame(): Promise<void> {
    const deadline = performance.now() + 10000
    for (;;) {
      if (this.destroyed) return
      if (this.frames.length > 0) break
      if (performance.now() > deadline) {
        this.events.onError('解码首帧超时（解码器无输出，可能被系统/驱动拒绝）')
        return
      }
      const ok = await this.pumpChunk()
      if (!ok) return // 流结束或已由 onError 上报
      if (this.decoder.decodeQueueSize > 0) await sleep(0)
    }
    // 首帧即到即画：不等待解码队列排空（排空依赖输出释放 surface，持帧等待会互相卡死，
    // 表现为打开视频后 source 迟迟注册不上，点击进度条完全无反应）
    if (this.destroyed || !this.frames.length) return
    this.drawUpTo(this.frames[0].timestamp)
    this.flushKeyframes()
    // 首帧 PTS 已知：以归一化时间线重报时长（open 时容器时长含首帧前偏移）
    if (this.baseUs !== null && this.baseUs > 0)
      this.events.onDurationChange(Math.max(0, this.durationMs - this.baseMs))
  }

  get duration(): number {
    return Math.max(0, this.durationMs - this.baseMs)
  }

  get playing(): boolean {
    return this.playingState
  }

  /** 首帧 PTS（ms）；首个解码帧出现前为 0 */
  private get baseMs(): number {
    return (this.baseUs ?? 0) / 1000
  }

  /** 对外当前位置（ms，归一化时间线） */
  private get currentTimeMs(): number {
    return Math.max(0, (this.currentTimeUs - (this.baseUs ?? 0)) / 1000)
  }

  /** 对外只读当前位置（ms，归一化时间线；内部 currentTimeUs 为原始 PTS） */
  get currentTime(): number {
    return this.currentTimeMs
  }

  toggle(): void {
    if (this.playingState) this.pause()
    else this.play()
  }

  play(): void {
    if (this.destroyed) return
    this.playIntent = true
    if (this.playingState) return
    if (this.streamDone && !this.frames.length) {
      // 播放到结尾后再播放：重新 seek 到当前位置起流，随后继续播放
      this.seek(this.currentTimeMs)
      this.seekJob = this.seekJob.then(() => {
        if (!this.destroyed && !this.playingState) this.play()
      })
      return
    }
    this.playStartMs = this.currentTimeUs / 1000
    this.playStartWall = performance.now()
    this.playingState = true
    this.events.onPlaying(true)
    const tick = () => {
      if (!this.playingState || this.destroyed) return
      const nowMs = this.playStartMs + (performance.now() - this.playStartWall)
      void this.pumpAhead()
      this.drawUpTo(Math.round(nowMs * 1000))
      this.events.onTimeUpdate(this.currentTimeMs)
      if (this.streamDone && !this.frames.length) {
        // 流结束且缓冲耗尽：停在结尾
        this.playingState = false
        this.playIntent = false
        this.events.onPlaying(false)
        if (this.durationMs > 0) {
          this.currentTimeUs = this.durationMs * 1000
          this.events.onTimeUpdate(this.duration)
        }
        return
      }
      this.raf = requestAnimationFrame(tick)
    }
    this.raf = requestAnimationFrame(tick)
  }

  pause(): void {
    this.playIntent = false
    if (!this.playingState) return
    this.playingState = false
    cancelAnimationFrame(this.raf)
    this.events.onPlaying(false)
    this.events.onTimeUpdate(this.currentTimeMs)
  }

  /** seek（可重入，串行执行）：从目标前关键帧解码到目标帧。
   *  入参为归一化时间线（首帧 = 0）；内部换回原始 PTS 再驱动解复用器 */
  seek(timeMs: number): void {
    if (this.destroyed) return
    const target = Math.max(0, Math.min(this.duration || timeMs, timeMs))
    // 版本号弃帧（async_video_provider.cpp RequestFrame 语义）：每次寻址递增代次，
    // 被取代的在途 job 在安全点提前退出——拖动产生的目标远快于解复用 + 解码，
    // 逐个执行会把中间位置解码呈现（"图像从 a 慢慢走到 b"），丢弃后仅最新目标生效
    const version = ++this.seekVersion
    this.seekJob = this.seekJob
      .then(() => {
        // 排队期间已有更新目标 → 本次请求被取代，直接丢弃
        if (version !== this.seekVersion) return
        return this.doSeek(target + this.baseMs, version)
      })
      .catch(() => undefined)
  }

  /** 寻址并等待解码/绘制完成（视频栏截图复用当前解码器时使用） */
  async seekAndWait(timeMs: number): Promise<void> {
    if (this.destroyed) return
    this.seek(timeMs)
    await this.seekJob
  }

  private async doSeek(targetMs: number, version: number): Promise<void> {
    const superseded = () => this.destroyed || version !== this.seekVersion
    const abandon = () => {
      this.closeAllFrames()
    }
    // 播放意图（而非瞬时渲染状态）决定是否恢复播放：被取代/中止的 seek 不会丢失意图
    const wasPlaying = this.playIntent
    this.playingState = false
    cancelAnimationFrame(this.raf)
    this.events.onPlaying(false)
    const targetUs = Math.round(targetMs * 1000)
    await this.restartReader(targetMs / 1000)
    if (superseded()) {
      abandon()
      return
    }
    // 解复用器换流只停止"读"，已送入解码器的旧包仍留在解码队列并继续输出：
    // 它们与目标位置的帧混进 this.frames（向后 seek 时旧帧 ≥ 目标还会让
    // 解码循环提前结束），同一目标两次 seek 因此呈现不同帧。reset 丢弃全部
    // 排队/在途解码请求，再重新 configure（reset 后解码器回到 unconfigured）。
    this.resetDecoder()
    this.closeAllFrames()
    // 解码到出现 ≥ 目标时间的帧（起点为关键帧，之间全部可用于绘制）
    for (;;) {
      if (superseded()) {
        abandon()
        return
      }
      if (this.frames.some((frame) => frame.timestamp >= targetUs)) break
      // 帧背压：只需保留目标前最后一帧（drawUpTo 用），其余立即 close 释放硬解 surface；
      // 持帧不放会让解码器耗尽 surface 停止输出，队列永远降不下来
      this.dropFramesBefore(targetUs)
      // 解码队列水位：等输出消化再喂，避免整个文件被泵进队列
      while (this.decoder.decodeQueueSize >= DECODE_QUEUE_HIGH && !superseded()) await sleep(4)
      const ok = await this.pumpChunk()
      if (!ok) break
      if (this.decoder.decodeQueueSize > 0 && !this.frames.length) await sleep(0)
    }
    // VideoDecoder 按呈现序输出（B 帧乱序在解码器内部已重排）：出现 ≥ 目标的帧即说明
    // 目标帧已到达。这里不能等 decodeQueueSize 归零——排空依赖输出 dispose surface，
    // 而帧由我们持有，等待只会互相卡死（表现为点击进度条后时间变、画面不动）。
    if (superseded()) {
      abandon()
      return
    }
    // 目标时间早于首帧时（如 seek 0）也至少显示首帧（<video> seek 语义）
    const firstTs = this.frames[0]?.timestamp
    this.drawUpTo(Math.max(targetUs, firstTs ?? targetUs))
    this.closeAllFrames()
    this.flushKeyframes()
    // 停在请求时间（帧间隙内取不到精确帧；与 <video>.currentTime 语义一致，
    // 也避免暂停同步 effect 因差值 ≥ 帧时长而反复 seek）
    this.currentTimeUs = targetUs
    if (wasPlaying) this.play()
    else this.events.onTimeUpdate(this.currentTimeMs)
  }

  destroy(): void {
    this.destroyed = true
    this.playingState = false
    cancelAnimationFrame(this.raf)
    void this.reader?.cancel().catch(() => undefined)
    this.reader = null
    this.closeAllFrames()
    try {
      this.decoder.close()
    } catch {
      // 已关闭
    }
    this.probe.demuxer.destroy()
  }

  private async restartReader(startSec: number): Promise<void> {
    const previous = this.reader
    this.reader = null
    if (previous) {
      // StopReadAVPacket 已同步发给 worker（按消息顺序处理），因此不必等它回包；
      // 但 worker 空闲等待下一次读请求时收到 Stop 不回包，cancel 永不 resolve，
      // 必须超时兜底，否则 seekJob 链永久卡死、后续 seek 全部排队不执行
      await waitWithTimeout(
        previous.cancel().catch(() => undefined),
        READER_CANCEL_TIMEOUT_MS,
      )
    }
    const stream =
      this.videoStreamIndex === undefined
        ? this.probe.demuxer.read('video', Math.max(0, startSec), undefined, AVSEEK_FLAG_BACKWARD)
        : (readEncodedChunks(
            this.probe.demuxer,
            'video',
            startSec,
            this.videoStreamIndex,
            AVSEEK_FLAG_BACKWARD,
          ) as ReadableStream<EncodedVideoChunk>)
    this.reader = stream.getReader()
    this.streamDone = false
  }

  /** 丢弃解码器内所有排队/在途请求并恢复配置（seek 换流后调用，见 doSeek） */
  private resetDecoder(): void {
    if (this.decoder.state !== 'configured' || !this.decoderConfig) return
    this.decoder.reset()
    this.decoder.configure(this.decoderConfig)
  }

  /** 读一个包并送入解码器；false = 流结束、读应答超时或被取代 */
  private async pumpChunk(): Promise<boolean> {
    const reader = this.reader
    if (!reader || this.destroyed) return false
    // worker 可能丢失读应答（ReadNextAVPacket/AVPacketStream）：超时放弃当前读流
    // （下次 seek 重建），否则 seek/播放会永久挂起
    const pending = reader.read()
    if (!(await waitWithTimeout(pending, READ_TIMEOUT_MS))) {
      if (this.reader === reader) this.reader = null
      this.streamDone = true
      void reader.cancel().catch(() => undefined)
      this.events.onError('解复用器读包超时（已放弃当前读流，请重新定位）')
      return false
    }
    if (this.reader !== reader) {
      void pending.catch(() => undefined)
      return false
    }
    const { done, value } = await pending
    if (done || !value) {
      this.streamDone = true
      return false
    }
    if (value.type === 'key') this.collectKeyframe(value.timestamp / 1000)
    try {
      this.decoder.decode(value)
    } catch (error) {
      // EncodedVideoChunk 由 GC 回收（无 close）
      this.events.onError(error instanceof Error ? error.message : 'Video decode failed')
      return false
    }
    return true
  }

  /** 收集关键帧时间并增量上报（升序去重） */
  private collectKeyframe(timeMs: number): void {
    if (!this.events.onKeyframes) return
    const list = this.keyframeMs
    if (list.length && timeMs <= list[list.length - 1]) return
    list.push(timeMs)
    // 每新增 16 个关键帧上报一次（避免逐帧触发 React setState）
    if (list.length - this.keyframeReported >= 16) {
      this.keyframeReported = list.length
      this.events.onKeyframes(list.slice())
    }
  }

  /** 流尾/寻址结束后把剩余关键帧补报出去 */
  private flushKeyframes(): void {
    if (this.events.onKeyframes && this.keyframeMs.length > this.keyframeReported) {
      this.keyframeReported = this.keyframeMs.length
      this.events.onKeyframes(this.keyframeMs.slice())
    }
  }

  /** 播放期间按水位持续喂数据（背压：帧缓冲 + 解码队列） */
  private async pumpAhead(): Promise<void> {
    if (this.readingAhead) return
    this.readingAhead = true
    try {
      while (this.playingState && !this.streamDone && !this.destroyed) {
        if (
          this.frames.length >= FRAME_BUFFER_HIGH ||
          this.decoder.decodeQueueSize >= DECODE_QUEUE_HIGH
        ) {
          await sleep(8)
          continue
        }
        const ok = await this.pumpChunk()
        if (!ok) break
      }
    } finally {
      this.readingAhead = false
    }
  }

  /** 丢弃 targetUs 之前除最后一帧外的帧（drawUpTo 只需 ≤ 目标的最后一帧）；
   *  close 释放硬解 surface，让被阻塞的解码输出恢复 */
  private dropFramesBefore(targetUs: number): void {
    let keepIndex = -1
    for (let index = 0; index < this.frames.length; index++) {
      if (this.frames[index].timestamp < targetUs) keepIndex = index
      else break
    }
    for (let index = 0; index < keepIndex; index++) this.frames[index].close()
    if (keepIndex > 0) this.frames.splice(0, keepIndex)
  }

  /** 绘制 ≤ displayUs 的最后一帧，丢弃更早的帧（保留之后的供后续绘制） */
  private drawUpTo(displayUs: number): void {
    let drawIndex = -1
    for (let index = 0; index < this.frames.length; index++) {
      if (this.frames[index].timestamp <= displayUs) drawIndex = index
      else break
    }
    if (drawIndex >= 0) {
      const frame = this.frames[drawIndex]
      if (this.canvas.width !== frame.displayWidth || this.canvas.height !== frame.displayHeight) {
        this.canvas.width = frame.displayWidth
        this.canvas.height = frame.displayHeight
      }
      this.context.drawImage(frame, 0, 0)
      this.currentTimeUs = Math.max(this.currentTimeUs, frame.timestamp)
      for (let index = 0; index <= drawIndex; index++) this.frames[index].close()
      this.frames.splice(0, drawIndex + 1)
    }
  }

  private closeAllFrames(): void {
    for (const frame of this.frames) frame.close()
    this.frames = []
  }
}

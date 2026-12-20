import { useCallback, useEffect, useRef, useState } from 'react'

import { getOptionInt, setOption } from '../../config/options'
import type { SubtitleCue } from '../../core/types'
import type { Framerate } from '../../core/vfr'
import { detachElementGain, setElementGain } from '../../media/elementGain'
import { WebCodecsAudioPlayer } from '../../media/webcodecsAudio'
import type { MediaSource } from '../../platform/types'
import { aegisubIconUrl, commandIcon } from '../aegisubIcons'
import { AEGISUB_TOOLBARS } from '../aegisubToolbar'
import type { AudioOptions } from '../commandRegistry'
import { commandTooltip } from '../commands'
import { tPlain } from '../i18n'
import { KaraokeBar, type KaraokeBarHandle } from './KaraokeBar'
import { Waveform } from './Waveform'

interface AudioPaneProps {
  media: MediaSource | null
  durationMs: number
  currentTimeMs: number
  videoTimeMs: number | null
  selectedCue: SubtitleCue | null
  /** 全部选中行（吸附目标包含选中行标记） */
  selectedCues: SubtitleCue[]
  /** 全部行（Audio/Inactive Lines Display Mode 的非活动行绘制） */
  cues: SubtitleCue[]
  /** 关键帧列表（Audio/Display/Draw/Keyframes in * Mode） */
  keyframes: number[]
  /** 视频帧率（关键帧帧号 → 时间换算） */
  fps: number
  /** 精确帧率/时间码（VFR 下用 TimeAtFrame，而不是按 fps 近似） */
  frameRate: Framerate
  /** audio/karaoke 开关（卡拉OK模式关键帧用独立开关控制） */
  karaokeMode: boolean
  view: 'waveform' | 'spectrum'
  options: AudioOptions
  playing: boolean
  onViewChange: (view: 'waveform' | 'spectrum') => void
  onPlayingChange: (playing: boolean) => void
  isCommandEnabled: (id: string) => boolean
  isCommandChecked: (id: string) => boolean
  onSeek: (timeMs: number) => void
  onVideoSeek: (timeMs: number) => void
  mediaAction: {
    sequence: number
    type: string
    startMs?: number
    endMs?: number
    syncVideo?: boolean
  }
  /** 双击网格行 / audio/go_to* 的 ScrollToActiveLine 请求（App nonce，Waveform 无条件滚动） */
  scrollToActiveLine: number
  /** 滚动目标：range=活动行范围，start/end=把起点/终点居中（audio_box.cpp ScrollMode） */
  scrollToActiveLineMode: 'range' | 'start' | 'end'
  /** audio/scroll/left|right：按像素滚动视图（audio_box.cpp ScrollAudioBy） */
  scrollBy: { seq: number; delta: number }
  onDurationChange: (durationMs: number) => void
  onPatchCue: (
    id: string,
    patch: Partial<Omit<SubtitleCue, 'id'>>,
    label: string,
  ) => Promise<unknown> | void
  onCommand: (id: string) => void
  /** 音量增益上报（源码唯一 audio player 同时供视频播放出声，视频侧共用同一增益） */
  onPlaybackGainChange: (gain: number) => void
  /** 音频栏被隐藏时仍保留播放引擎（视频播放需继续通过共享音频播放器出声） */
  hidden?: boolean
  /** 音频后端可用性上报（WebCodecs / 原生 <audio> 均不可用时为 false，视频侧据此回退自带音轨） */
  onBackendChange?: (available: boolean) => void
  /** 一次性动作已消费（App 清空动作类型，避免 Fast Refresh 重挂载时重放） */
  onActionConsumed?: (sequence: number) => void
}

/** 音频播放后端：探测中 / WebCodecs 解复用解码 / 原生 <audio> / 均不可用 */
type AudioBackend = 'probing' | 'webcodecs' | 'native' | 'unavailable'

/**
 * Blink/WebKit 的原生 <audio> 管线可靠且 seek 即时，优先原生；
 * Gecko 原生 MKV laced Opus 会断音，优先 WebCodecs（web-demuxer + AudioDecoder）。
 * 两种路径互为回退：原生报错切到探测好的 WebCodecs，WebCodecs 不可用回退原生。
 */
const NATIVE_FIRST = typeof navigator !== 'undefined' && !/Firefox\//.test(navigator.userAgent)

/** 音频工具栏中的开关型按钮 */
const TOGGLES = new Set([
  'audio/opt/autocommit',
  'audio/opt/autonext',
  'audio/opt/autoscroll',
  'audio/opt/spectrum',
  'audio/opt/vertical_link',
  'audio/karaoke',
  'app/toggle/global_hotkeys',
])

export function AudioPane(props: AudioPaneProps) {
  const {
    currentTimeMs,
    durationMs,
    media,
    mediaAction,
    onPlayingChange,
    onPlaybackGainChange,
    onSeek,
    options,
    playing,
    selectedCue,
    view,
    onViewChange,
    onBackendChange,
    onActionConsumed,
  } = props
  // 滑块初值来自 Options（audio_box.cpp 构造时 OPT_GET），拖动时防抖写回（OPT_SET）
  // 水平缩放滑条位置 = -zoom（audio_box.cpp: HorizontalZoom 初值 -OPT_GET(...)，
  // SetHorizontalZoom(-position)），Options 里存的是 zoom_level 本身，故需取负
  const [hZoom, setHZoom] = useState(() => -getOptionInt('Audio/Zoom/Horizontal')) // 0 → -50..30 滑块
  const [vZoom, setVZoom] = useState(() => getOptionInt('Audio/Zoom/Vertical')) // 0..100
  const [volume, setVolume] = useState(() => getOptionInt('Audio/Volume'))
  const linked = props.options.verticalLink
  const displayedVolume = linked ? vZoom : volume
  // 音量增益（audio_box.cpp OnVolume/OnVerticalZoom/OnAudioOpen：SetVolume(pow(mid(1,pos,100)/50,3))，
  // 1.0 为不变量，>1 允许增益放大）
  const volumeGain = Math.pow(Math.max(1, Math.min(100, displayedVolume)) / 50, 3)
  const audioRef = useRef<HTMLAudioElement>(null)
  // 当前接线的音频元素（后端切换/媒体更换会替换元素，替换时拆掉旧节点的增益路由）
  const gainElRef = useRef<HTMLMediaElement | null>(null)
  const playEndRef = useRef<number | null>(null)
  const syntheticContextRef = useRef<AudioContext | null>(null)
  const syntheticSourceRef = useRef<AudioBufferSourceNode | null>(null)
  const syntheticGainRef = useRef<GainNode | null>(null)
  const syntheticGenerationRef = useRef(0)
  const handledAudioActionRef = useRef(0)
  // 音频后端自动选择：Gecko 探测成功优先 WebCodecs（绕开原生 MKV laced Opus 断音）；
  // 其它浏览器原生优先（seek 即时），原生失败切 WebCodecs；两者皆不可用为 unavailable
  const initialBackend = (m: MediaSource | null): AudioBackend => {
    if (m?.syntheticAudio) return 'native'
    if (!m?.file) return m?.url ? 'native' : 'unavailable'
    return NATIVE_FIRST && m.url ? 'native' : 'probing'
  }
  const [audioBackend, setAudioBackend] = useState<AudioBackend>(() => initialBackend(media))
  // 媒体更换时在渲染期复位后端（render-phase state adjustment）
  const [backendMedia, setBackendMedia] = useState(media)
  if (backendMedia !== media) {
    setBackendMedia(media)
    setAudioBackend(initialBackend(media))
  }
  const wcPlayerRef = useRef<WebCodecsAudioPlayer | null>(null)
  const wcEpochRef = useRef(0)
  const wcPendingRef = useRef<Promise<WebCodecsAudioPlayer | null> | null>(null)
  const playRequestRef = useRef(0)
  const audioElFailedRef = useRef(false)
  const volumeGainRef = useRef(volumeGain)
  // 视频播放驱动共享音频时的实时视频位置（WebCodecs 起播慢时用于追帧，避免音画错位）
  const videoTimeRef = useRef(props.videoTimeMs)
  // 原生 <audio> seek 耗时估计（秒）：视频驱动时按此提前量 seek，抵消 seek 期间视频前进
  const nativeSeekLatencyRef = useRef(0.3)
  // 原生起播 seek 中：暂停态位置同步 effect 不得把 seek 目标改回旧时间
  const nativeStartingRef = useRef(false)
  // 最近一次已按视频位置预定位的 videoTimeMs（避免播放结束/暂停时反复覆盖音频位置）
  const preSeekedVideoRef = useRef<number | null>(null)
  // 最近一次已按选中行预定位的 cue（避免播放结束时把音频拉回行首）
  const preSeekedCueRef = useRef<SubtitleCue | null>(null)
  // 卡拉OK条（audio/karaoke toggle 显示；audio/commit 提交未提交修改）
  const karaokeRef = useRef<KaraokeBarHandle>(null)
  const [karaokePending, setKaraokePending] = useState(false)

  const stopSyntheticAudio = useCallback(() => {
    syntheticGenerationRef.current += 1
    const source = syntheticSourceRef.current
    syntheticSourceRef.current = null
    if (source) {
      try {
        source.stop()
      } catch {
        // The source may already have stopped at a range boundary.
      }
      source.disconnect()
    }
    syntheticGainRef.current?.disconnect()
    syntheticGainRef.current = null
  }, [])

  const startSyntheticAudio = useCallback(
    async (kind: 'blank' | 'noise', gain: number) => {
      stopSyntheticAudio()
      const generation = syntheticGenerationRef.current
      const previousContext = syntheticContextRef.current
      const context =
        !previousContext || previousContext.state === 'closed'
          ? new AudioContext()
          : previousContext
      syntheticContextRef.current = context
      if (context.state === 'suspended') await context.resume()
      if (generation !== syntheticGenerationRef.current) return false
      const sampleRate = context.sampleRate
      const buffer = context.createBuffer(1, sampleRate * 2, sampleRate)
      const samples = buffer.getChannelData(0)
      if (kind === 'noise') {
        // DummyAudioProvider 按需产生白噪声；短循环缓冲避免分配 150 分钟 PCM。
        let state = 0x6d2b79f5
        for (let index = 0; index < samples.length; index++) {
          state ^= state << 13
          state ^= state >>> 17
          state ^= state << 5
          samples[index] = ((state >>> 0) / 0x80000000 - 1) * 0.35
        }
      }
      const source = context.createBufferSource()
      const gainNode = context.createGain()
      syntheticGainRef.current = gainNode
      gainNode.gain.value = gain
      source.buffer = buffer
      source.loop = true
      source.connect(gainNode)
      gainNode.connect(context.destination)
      source.start()
      syntheticSourceRef.current = source
      return true
    },
    [stopSyntheticAudio],
  )

  useEffect(() => {
    stopSyntheticAudio()
    // 播放器随媒体更换重建（epoch 失效异步回调；后端复位在渲染期完成）
    wcEpochRef.current += 1
    const epoch = wcEpochRef.current
    wcPlayerRef.current?.destroy()
    wcPlayerRef.current = null
    wcPendingRef.current = null
    playRequestRef.current += 1
    nativeStartingRef.current = false
    preSeekedVideoRef.current = null
    preSeekedCueRef.current = null
    audioElFailedRef.current = false
    onPlayingChange(false)
    if (!media?.file || media.syntheticAudio) return
    const preferNative = NATIVE_FIRST && !!media.url
    // 载入时探测 WebCodecs 音频后端（Gecko 直接采用；其它浏览器作为原生失败时的回退）
    const pending = WebCodecsAudioPlayer.create(
      media.file,
      {
        onTime: (timeMs) => {
          if (epoch === wcEpochRef.current) onSeek(timeMs)
        },
        onEnd: () => {
          if (epoch === wcEpochRef.current) onPlayingChange(false)
        },
        onError: () => {
          if (epoch === wcEpochRef.current) onPlayingChange(false)
        },
      },
      media.audioStreamIndex,
    )
      .then((player) => {
        if (epoch !== wcEpochRef.current) {
          player?.destroy()
          return null
        }
        if (player) {
          wcPlayerRef.current = player
          player.setVolume(volumeGainRef.current)
          if (!preferNative || audioElFailedRef.current) setAudioBackend('webcodecs')
        } else if (!preferNative) {
          setAudioBackend(audioElFailedRef.current ? 'unavailable' : 'native')
        } else if (audioElFailedRef.current) {
          setAudioBackend('unavailable')
        }
        return player
      })
      .catch(() => {
        if (epoch !== wcEpochRef.current) return null
        if (!preferNative) setAudioBackend(audioElFailedRef.current ? 'unavailable' : 'native')
        else if (audioElFailedRef.current) setAudioBackend('unavailable')
        return null
      })
    wcPendingRef.current = pending
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- media 变化重建后端；回调为稳定 setter
  }, [media, onPlayingChange, onSeek, stopSyntheticAudio])

  useEffect(
    () => () => {
      stopSyntheticAudio()
      const context = syntheticContextRef.current
      syntheticContextRef.current = null
      syntheticGainRef.current = null
      if (context) void context.close()
      wcEpochRef.current += 1
      wcPlayerRef.current?.destroy()
      wcPlayerRef.current = null
      wcPendingRef.current = null
      playRequestRef.current += 1
      onPlayingChange(false)
    },
    [onPlayingChange, stopSyntheticAudio],
  )

  useEffect(() => {
    volumeGainRef.current = volumeGain
  }, [volumeGain])

  useEffect(() => {
    videoTimeRef.current = props.videoTimeMs
  }, [props.videoTimeMs])

  useEffect(() => {
    onBackendChange?.(!!media && audioBackend !== 'unavailable')
  }, [media, audioBackend, onBackendChange])

  useEffect(() => {
    const audio = audioRef.current
    if (!audio || !playing || audioBackend === 'webcodecs') return
    let frame = 0
    const update = () => {
      const next = audio.currentTime * 1000
      if (playEndRef.current !== null && next >= playEndRef.current) {
        audio.pause()
        audio.currentTime = playEndRef.current / 1000
        onSeek(playEndRef.current)
        playEndRef.current = null
        return
      }
      onSeek(next)
      frame = requestAnimationFrame(update)
    }
    frame = requestAnimationFrame(update)
    return () => cancelAnimationFrame(frame)
  }, [audioBackend, onSeek, playing])

  useEffect(() => {
    const audio = audioRef.current
    if (
      audio &&
      !playing &&
      !nativeStartingRef.current &&
      audioBackend !== 'webcodecs' &&
      audioBackend !== 'unavailable' &&
      Math.abs(audio.currentTime * 1000 - currentTimeMs) > 40
    )
      audio.currentTime = currentTimeMs / 1000
  }, [audioBackend, currentTimeMs, playing])

  // 视频暂停时预定位原生 <audio> 到视频当前位置：视频起播时无需现场 seek，
  // 可直接与视频同时开始（消除 seek 耗时造成的起播静音与音画偏移）
  useEffect(() => {
    const audio = audioRef.current
    if (!audio || audioBackend !== 'native' || playing || nativeStartingRef.current) return
    if (!media?.url || props.videoTimeMs === null) return
    if (preSeekedVideoRef.current === props.videoTimeMs) return
    preSeekedVideoRef.current = props.videoTimeMs
    const desired = props.videoTimeMs / 1000
    if (!audio.seeking && Math.abs(audio.currentTime - desired) <= 0.05) return
    audio.currentTime = desired
  }, [audioBackend, media?.url, playing, props.videoTimeMs])

  // 选中行变化时预定位原生 <audio> 到行首：S 回放可直接出声，无需现场 seek 等待
  useEffect(() => {
    if (!selectedCue || preSeekedCueRef.current === selectedCue) return
    const audio = audioRef.current
    if (!audio || audioBackend !== 'native' || !media?.url) return
    preSeekedCueRef.current = selectedCue
    if (playing || nativeStartingRef.current) return
    const desired = selectedCue.startMs / 1000
    if (!audio.seeking && Math.abs(audio.currentTime - desired) <= 0.02) return
    audio.currentTime = desired
  }, [audioBackend, media?.url, playing, selectedCue])

  useEffect(() => {
    if (
      !mediaAction.sequence ||
      !mediaAction.type ||
      handledAudioActionRef.current === mediaAction.sequence
    )
      return
    handledAudioActionRef.current = mediaAction.sequence
    onActionConsumed?.(mediaAction.sequence)
    const wcEndMs = (startMs: number, endMs: number | null) => {
      const target = endMs ?? (durationMs > startMs ? durationMs : startMs + 600000)
      return Math.max(startMs, Math.min(durationMs || target, target))
    }
    const stopPlayback = () => {
      playRequestRef.current += 1
      nativeStartingRef.current = false
      wcPlayerRef.current?.stop()
      const audio = audioRef.current
      if (audio && !audio.paused) audio.pause()
      stopSyntheticAudio()
      playEndRef.current = null
      onPlayingChange(false)
    }
    const startPlayback = (startMs: number, endMs: number | null) => {
      const clamped = Math.max(0, Math.min(durationMs || startMs, startMs))
      const targetEnd =
        endMs === null ? null : Math.max(clamped, Math.min(durationMs || endMs, endMs))
      playEndRef.current = targetEnd
      onSeek(clamped)
      if (media?.syntheticAudio) {
        void startSyntheticAudio(media.syntheticAudio.kind, volumeGainRef.current)
          .then((started) => {
            if (started) onPlayingChange(true)
          })
          .catch(() => onPlayingChange(false))
        return
      }
      const begin = (wc: WebCodecsAudioPlayer | null) => {
        const audio = audioRef.current
        const useNative = audioBackend === 'native' && !!audio && !audioElFailedRef.current
        if (!useNative && wc) {
          wc.setVolume(volumeGainRef.current)
          const followClock = mediaAction.syncVideo ? () => videoTimeRef.current : undefined
          wc.play(clamped, wcEndMs(clamped, targetEnd), followClock)
          onPlayingChange(true)
          return
        }
        if (useNative && audio) {
          const request = ++playRequestRef.current
          setElementGain(audio, volumeGainRef.current)
          if (!audio.paused) audio.pause()
          const sync = mediaAction.syncVideo ? () => (videoTimeRef.current ?? clamped) / 1000 : null
          const waitSeeked = () =>
            new Promise<boolean>((resolve) => {
              const onSeeked = () => {
                cleanup()
                resolve(request === playRequestRef.current)
              }
              const timer = window.setTimeout(() => {
                cleanup()
                resolve(request === playRequestRef.current)
              }, 5000)
              const cleanup = () => {
                window.clearTimeout(timer)
                audio.removeEventListener('seeked', onSeeked)
              }
              audio.addEventListener('seeked', onSeeked)
            })
          const startNative = async () => {
            nativeStartingRef.current = true
            try {
              if (request !== playRequestRef.current) return
              if (audio.readyState < 1) {
                await new Promise<void>((resolve) => {
                  const onMeta = () => {
                    audio.removeEventListener('loadedmetadata', onMeta)
                    resolve()
                  }
                  audio.addEventListener('loadedmetadata', onMeta)
                })
                if (request !== playRequestRef.current) return
              }
              // Chrome 在 seek 未完成时立即 play 会从 seek 前的位置起播（音画/位置偏移），
              // 必须等 seeked 后再 play；视频驱动时按上次 seek 耗时提前量定位，
              // 抵消 seek 期间视频继续前进的时间，必要时再校正一两次
              const seekTo = async (desired: number) => {
                if (!audio.seeking && Math.abs(audio.currentTime - desired) <= 0.02) return 0
                const startedAt = performance.now()
                audio.currentTime = desired
                if (audio.seeking) {
                  const ok = await waitSeeked()
                  if (!ok) return -1
                }
                const elapsed = (performance.now() - startedAt) / 1000
                nativeSeekLatencyRef.current = Math.min(0.25, Math.max(0.18, elapsed))
                return elapsed
              }
              if (sync) {
                // 已预定位到视频位置：直接同时起播
                if (audio.seeking || Math.abs(sync() - audio.currentTime) > 0.05) {
                  if ((await seekTo(sync() + nativeSeekLatencyRef.current)) < 0) return
                  if (Math.abs(sync() - audio.currentTime) > 0.07) {
                    if ((await seekTo(sync() + nativeSeekLatencyRef.current)) < 0) return
                  }
                  if (Math.abs(sync() - audio.currentTime) > 0.07) {
                    if ((await seekTo(sync() + nativeSeekLatencyRef.current)) < 0) return
                  }
                }
              } else if ((await seekTo(clamped / 1000)) < 0) {
                return
              }
              if (request !== playRequestRef.current) return
              if (audio.seeking && !(await waitSeeked())) return
              void audio.play().catch(() => {})
            } finally {
              if (request === playRequestRef.current) nativeStartingRef.current = false
            }
          }
          void startNative()
        }
      }
      const pending = wcPendingRef.current
      if (
        (audioBackend === 'probing' || audioElFailedRef.current) &&
        pending &&
        !wcPlayerRef.current
      ) {
        // 探测未完成：等 WebCodecs 结果再启动，避免探测成功却先走原生 <audio>（Firefox MKV 断音）
        const request = ++playRequestRef.current
        void pending.then((player) => {
          if (request === playRequestRef.current) begin(player)
        })
        return
      }
      begin(wcPlayerRef.current)
    }
    switch (mediaAction.type) {
      case 'toggle':
        if (playing) stopPlayback()
        else startPlayback(currentTimeMs, null)
        break
      case 'play-selection':
      case 'play-line':
        if (selectedCue) startPlayback(selectedCue.startMs, selectedCue.endMs)
        break
      case 'play-before':
        if (selectedCue) startPlayback(Math.max(0, selectedCue.startMs - 500), selectedCue.startMs)
        break
      case 'play-after':
        if (selectedCue) startPlayback(selectedCue.endMs, selectedCue.endMs + 500)
        break
      case 'play-begin':
        if (selectedCue)
          startPlayback(selectedCue.startMs, Math.min(selectedCue.endMs, selectedCue.startMs + 500))
        break
      case 'play-end':
        if (selectedCue)
          startPlayback(Math.max(selectedCue.startMs, selectedCue.endMs - 500), selectedCue.endMs)
        break
      case 'play-to-end':
        startPlayback(mediaAction.startMs ?? currentTimeMs, mediaAction.endMs ?? null)
        break
      // Audio/Plays When Stepping Video：逐帧步进时播放该帧音频范围；视频播放也复用此动作（endMs 缺省=播到末尾）
      case 'play-range':
        if (mediaAction.startMs !== undefined)
          startPlayback(mediaAction.startMs, mediaAction.endMs ?? null)
        break
      case 'stop':
        stopPlayback()
        break
    }
  }, [
    audioBackend,
    currentTimeMs,
    durationMs,
    media,
    mediaAction,
    onActionConsumed,
    onPlayingChange,
    onSeek,
    playing,
    selectedCue,
    startSyntheticAudio,
    stopSyntheticAudio,
  ])

  useEffect(() => {
    if (!playing || !media?.syntheticAudio) return
    let frame = 0
    let previous = performance.now()
    const tick = (now: number) => {
      const next = currentTimeMs + now - previous
      previous = now
      const end = playEndRef.current ?? durationMs
      if (next >= end) {
        stopSyntheticAudio()
        onSeek(end)
        onPlayingChange(false)
        playEndRef.current = null
        return
      }
      onSeek(next)
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [currentTimeMs, durationMs, media, onPlayingChange, onSeek, playing, stopSyntheticAudio])

  const toggleValue = (id: string) => {
    if (id === 'audio/opt/spectrum') return view === 'spectrum'
    return props.isCommandChecked(id)
  }

  const onToggle = (id: string) => {
    if (id === 'audio/opt/spectrum') onViewChange(view === 'spectrum' ? 'waveform' : 'spectrum')
    else if (id === 'audio/opt/vertical_link') {
      if (!props.options.verticalLink) setVolume(vZoom)
      props.onCommand(id)
    } else props.onCommand(id)
  }

  const renderButton = (command: string) => {
    const isToggle = TOGGLES.has(command)
    const label = commandTooltip(command, 'Audio')
    const icon = commandIcon(command)
    const intercepted = command === 'audio/commit' && karaokePending
    return (
      <button
        className={`audio-tool${isToggle && toggleValue(command) ? ' pressed' : ''}`}
        key={command}
        onClick={() => {
          if (intercepted && karaokeRef.current?.commitIfPending()) return
          if (isToggle) onToggle(command)
          else props.onCommand(command)
        }}
        title={label}
        aria-label={label}
        aria-pressed={isToggle ? toggleValue(command) : undefined}
        disabled={!props.isCommandEnabled(command) && !intercepted}
      >
        {icon ? <img src={icon} alt="" width={16} height={16} draggable={false} /> : null}
      </button>
    )
  }

  // AudioBox：SetZoomLevel(-HorizontalZoom->GetValue())；SetAmplitudeScale(pow(mid(1,VerticalZoom,100)/50,3))
  const zoomLevel = -hZoom
  const amplitude = Math.pow(Math.max(1, Math.min(100, vZoom)) / 50, 3)

  // 音量套用：audio_box.cpp OnAudioOpen 在音频打开时按滑条值 SetVolume——
  // <audio> 元素随媒体加载才挂载，必须依赖 media.url 在挂载后补套用，
  // 否则刷新后播放音量一直是元素默认的 1.0（滑条位置本身已恢复）。
  // <audio> 的音量走 WebAudio 增益（element.volume 上限 1.0，三次方曲线 50 以上
  // 全是 >1 的增益区，直接赋值会整段死区——表现为"音量滑条无法控制音量"）
  useEffect(() => {
    // 仅原生 <audio> 后端需要接线 WebAudio 增益；WebCodecs 后端通过 player.setVolume 控制
    const el = media?.url && audioBackend === 'native' ? audioRef.current : null
    if (el !== gainElRef.current) {
      if (gainElRef.current) detachElementGain(gainElRef.current)
      gainElRef.current = el
    }
    if (el) setElementGain(el, volumeGain)
    if (syntheticGainRef.current) syntheticGainRef.current.gain.value = volumeGain
    onPlaybackGainChange(volumeGain)
  }, [audioBackend, media?.url, volumeGain, onPlaybackGainChange])

  // WebCodecs 播放器音量同步
  useEffect(() => {
    if (audioBackend === 'webcodecs') wcPlayerRef.current?.setVolume(volumeGain)
  }, [audioBackend, volumeGain])

  // 滑块值写回 Options（audio_box.cpp OnXXXScroll 的 OPT_SET；防抖避免拖动期高频持久化）
  // 水平缩放写回的是 zoom_level（= -滑条位置），与源码 SetHorizontalZoom 一致
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setOption('Audio/Zoom/Horizontal', -Math.round(hZoom))
      setOption('Audio/Zoom/Vertical', Math.round(vZoom))
      setOption('Audio/Volume', Math.round(displayedVolume))
    }, 250)
    return () => window.clearTimeout(timer)
  }, [hZoom, vZoom, displayedVolume])

  const audioElement = props.media?.url ? (
    <audio
      ref={audioRef}
      src={props.media.url}
      preload="metadata"
      onError={() => {
        audioElFailedRef.current = true
        // 原生失败：已有 WebCodecs 播放器则立即切换；探测中等待结果；webcodecs 激活后忽略容器错误
        if (wcPlayerRef.current) setAudioBackend('webcodecs')
        else if (!wcPendingRef.current) {
          setAudioBackend((current) => (current === 'native' ? 'unavailable' : current))
        }
      }}
      onLoadedMetadata={(event) =>
        props.onDurationChange(
          Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration * 1000 : 0,
        )
      }
      onPlay={() => props.onPlayingChange(true)}
      onPause={() => props.onPlayingChange(false)}
      onEnded={() => props.onPlayingChange(false)}
    />
  ) : null

  if (props.hidden) {
    // 音频栏隐藏时保留播放引擎（视频播放通过共享音频播放器出声）
    return (
      <section className="audio-panel" hidden aria-hidden="true" style={{ display: 'none' }}>
        {audioElement}
      </section>
    )
  }

  return (
    <section
      className="audio-panel"
      aria-label={tPlain('Audio timing')}
      tabIndex={0}
      data-shortcut-context="Audio"
      onPointerDown={(event) => event.currentTarget.focus()}
    >
      {audioElement}
      <div className="audio-main">
        <Waveform
          media={props.media}
          durationMs={props.durationMs}
          currentTimeMs={props.currentTimeMs}
          videoTimeMs={props.videoTimeMs}
          selectedCue={props.selectedCue}
          selectedCues={props.selectedCues}
          cues={props.cues}
          keyframes={props.keyframes}
          fps={props.fps}
          frameRate={props.frameRate}
          karaokeMode={props.karaokeMode}
          playing={props.playing}
          autoScroll={options.autoScroll}
          scrollToActiveLine={props.scrollToActiveLine}
          scrollToActiveLineMode={props.scrollToActiveLineMode}
          scrollBy={props.scrollBy}
          view={view}
          zoomLevel={zoomLevel}
          amplitude={amplitude}
          onWheelZoom={(delta) =>
            // AudioBox::OnMouseWheel 把 zoom_delta 加在 zoom_level 上（滚轮上滚 = 放大），
            // 滑条位置 = -zoom（SetHorizontalZoom），故这里对 hZoom 取负
            setHZoom((current) => Math.max(-50, Math.min(30, current - delta)))
          }
          onVideoSeek={props.onVideoSeek}
          onDurationChange={props.onDurationChange}
          onPatchCue={props.onPatchCue}
        />
        <div className="audio-vert" aria-label={tPlain('Audio zoom and volume')}>
          <input
            type="range"
            className="vert-slider vert-slider-min-top"
            min={-50}
            max={30}
            value={hZoom}
            onChange={(event) => setHZoom(Number(event.target.value))}
            aria-label={tPlain('Audio horizontal zoom')}
            title={tPlain('Horizontal zoom')}
          />
          <div className="audio-vertvol-area">
            <div className="audio-vertvol">
              <input
                type="range"
                className="vert-slider"
                min={0}
                max={100}
                value={vZoom}
                onChange={(event) => setVZoom(Number(event.target.value))}
                aria-label={tPlain('Audio vertical zoom')}
                title={tPlain('Vertical zoom')}
              />
              <input
                type="range"
                className="vert-slider"
                min={0}
                max={100}
                value={displayedVolume}
                disabled={linked}
                onChange={(event) => setVolume(Number(event.target.value))}
                aria-label={tPlain('Audio volume')}
                title={tPlain('Audio volume')}
              />
            </div>
            <button
              className={`audio-tool${linked ? ' pressed' : ''}`}
              onClick={() => onToggle('audio/opt/vertical_link')}
              title={tPlain('Link vertical zoom')}
              aria-label={tPlain('Link vertical zoom')}
              aria-pressed={linked}
            >
              <img
                src={aegisubIconUrl('toggle_audio_link_64')}
                alt=""
                width={16}
                height={16}
                draggable={false}
              />
            </button>
          </div>
        </div>
      </div>
      <div className="audio-toolbar" aria-label={tPlain('Audio tools')}>
        {AEGISUB_TOOLBARS['audio']?.map((group, groupIndex) => (
          <div className="audio-toolbar-group" key={groupIndex}>
            {group.buttons.map((button) => renderButton(button.command))}
          </div>
        ))}
      </div>
      {options.karaoke && props.selectedCue && (
        <KaraokeBar
          key={props.selectedCue.id}
          ref={karaokeRef}
          cue={props.selectedCue}
          currentTimeMs={props.currentTimeMs}
          autoCommit={options.autoCommit}
          onPatchText={(text, label) => {
            if (props.selectedCue) props.onPatchCue(props.selectedCue.id, { text }, label)
          }}
          onPendingChange={setKaraokePending}
        />
      )}
    </section>
  )
}

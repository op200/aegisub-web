/**
 * 音频片段导出（对应 Aegisub audio/save/clip：把选中行的时间段导出为 wav）。
 * 用 WebAudio 解码音频文件后切出区间，按源声道数编码为 16-bit PCM WAV
 * （对应 SaveAudioClip 用 provider.GetChannels() 写 fmt/data）。
 */

export function encodeWav(channels: Float32Array[], sampleRate: number): Uint8Array {
  const channelCount = Math.max(1, channels.length)
  const frames = channels[0]?.length ?? 0
  const dataSize = frames * channelCount * 2
  const buffer = new ArrayBuffer(44 + dataSize)
  const view = new DataView(buffer)
  const writeText = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i))
  }
  writeText(0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  writeText(8, 'WAVE')
  writeText(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, channelCount, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * channelCount * 2, true)
  view.setUint16(32, channelCount * 2, true)
  view.setUint16(34, 16, true)
  writeText(36, 'data')
  view.setUint32(40, dataSize, true)

  let offset = 44
  for (let frame = 0; frame < frames; frame++) {
    for (let channel = 0; channel < channelCount; channel++) {
      const sample = Math.max(-1, Math.min(1, channels[channel][frame]))
      view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true)
      offset += 2
    }
  }
  return new Uint8Array(buffer)
}

export async function exportAudioClip(
  file: File | undefined,
  startMs: number,
  endMs: number,
): Promise<Uint8Array | null> {
  if (!file) return null
  const context = new OfflineAudioContext(1, 1, 44100)
  const decoded = await context.decodeAudioData(await file.arrayBuffer())
  const sampleRate = decoded.sampleRate
  const start = Math.max(0, Math.floor((startMs / 1000) * sampleRate))
  const end = Math.min(decoded.length, Math.ceil((endMs / 1000) * sampleRate))
  if (end <= start) return null

  // Aegisub 不再把音频下混为单声道：按源声道数导出
  const channels: Float32Array[] = []
  for (let channel = 0; channel < decoded.numberOfChannels; channel++)
    channels.push(decoded.getChannelData(channel).subarray(start, end))
  return encodeWav(channels, sampleRate)
}

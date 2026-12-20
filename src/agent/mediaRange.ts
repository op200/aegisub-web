/**
 * 媒体读取时间范围参数清理。
 * 模型经常把未使用的可选数字字段全部填成 0；如果直接交给范围解析，
 * 0 会覆盖 cueId/cueIndex 或帧范围（例如变成第 0 帧的 20ms 片段）。
 * 这里把“占位 0”视为未指定，同时保留明确的范围 0（如 startMs:0, endMs:5000）。
 */
export interface MediaRangeParams {
  startMs?: number
  endMs?: number
  startFrame?: number
  endFrame?: number
  cueId?: string
  cueIndex?: number
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function sanitizeMediaRange(params: MediaRangeParams): MediaRangeParams {
  const rawStartMs = finiteNumber(params.startMs)
  const rawEndMs = finiteNumber(params.endMs)
  const rawStartFrame = finiteNumber(params.startFrame)
  const rawEndFrame = finiteNumber(params.endFrame)
  const cueId = typeof params.cueId === 'string' ? params.cueId.trim() || undefined : undefined
  const cueIndex = finiteNumber(params.cueIndex)
  const hasCue = cueId !== undefined || cueIndex !== undefined

  const endMs = rawEndMs !== undefined && rawEndMs > 0 ? rawEndMs : undefined
  const endFrame = rawEndFrame !== undefined && rawEndFrame > 0 ? rawEndFrame : undefined
  const startMs =
    rawStartMs !== undefined &&
    (rawStartMs > 0 ||
      (rawStartMs === 0 &&
        ((endMs !== undefined && endMs > 0) ||
          (!hasCue &&
            rawEndMs === undefined &&
            rawStartFrame === undefined &&
            rawEndFrame === undefined))))
      ? rawStartMs
      : undefined
  const startFrame =
    rawStartFrame !== undefined &&
    (rawStartFrame > 0 ||
      (rawStartFrame === 0 &&
        ((endFrame !== undefined && endFrame > 0) ||
          (!hasCue &&
            rawStartMs === undefined &&
            rawEndMs === undefined &&
            rawEndFrame === undefined))))
      ? rawStartFrame
      : undefined

  return {
    ...(startMs !== undefined ? { startMs } : {}),
    ...(endMs !== undefined ? { endMs } : {}),
    ...(startFrame !== undefined ? { startFrame } : {}),
    ...(endFrame !== undefined ? { endFrame } : {}),
    ...(cueId !== undefined ? { cueId } : {}),
    ...(cueIndex !== undefined ? { cueIndex } : {}),
  }
}

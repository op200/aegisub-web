import type { SubtitleDocument } from '../core/types'

export interface SelectionSnapshot {
  /** 0 基行号（与 read_subtitles / select_lines 一致），按文档顺序排序 */
  rows: number[]
  /** 1 基显示行号（字幕网格 # 列） */
  lineNumbers: number[]
  activeRow: number | null
  activeLineNumber: number | null
}

export function resolveSelection(
  doc: Pick<SubtitleDocument, 'cues'>,
  selectedIds: string[],
  activeId: string | null,
): SelectionSnapshot {
  const indexById = new Map<string, number>()
  doc.cues.forEach((cue, row) => {
    indexById.set(cue.id, row)
  })
  const seen = new Set<string>()
  const rows: number[] = []
  for (const id of selectedIds) {
    if (seen.has(id)) continue
    seen.add(id)
    const row = indexById.get(id)
    if (row !== undefined) rows.push(row)
  }
  rows.sort((a, b) => a - b)
  const activeRow = activeId !== null ? (indexById.get(activeId) ?? null) : null
  return {
    rows,
    lineNumbers: rows.map((row) => row + 1),
    activeRow,
    activeLineNumber: activeRow === null ? null : activeRow + 1,
  }
}

export function projectSelectedCues(
  doc: Pick<SubtitleDocument, 'cues'>,
  rows: number[],
  fields?: string[],
): Array<Record<string, unknown>> {
  return rows.map((row) => {
    const cue = doc.cues[row]
    if (!fields?.length) return { row, lineNumber: row + 1, ...cue }
    const projected: Record<string, unknown> = { row, lineNumber: row + 1 }
    for (const field of fields) {
      if (field in cue) {
        projected[field] = (cue as unknown as Record<string, unknown>)[field]
      }
    }
    return projected
  })
}

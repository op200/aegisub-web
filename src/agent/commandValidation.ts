import type {
  CoreCommand,
  CoreState,
  SortColumn,
  SubtitleCue,
  SubtitleDocument,
  SubtitleStyle,
} from '../core/types'

const CORE_COMMAND_TYPES = new Set([
  'updateCue',
  'addCue',
  'deleteCues',
  'duplicateCues',
  'moveCues',
  'updateStyle',
  'renameStyleReferences',
  'addStyle',
  'deleteStyle',
  'reorderStyles',
  'updateScriptInfo',
  'addAttachment',
  'deleteAttachment',
  'updateProperties',
  'sortCues',
  'sortCuesBy',
  'replaceDocument',
])

const CUE_PATCH_STRING_FIELDS = new Set(['style', 'actor', 'effect', 'text'])
const CUE_PATCH_NUMBER_FIELDS = new Set([
  'layer',
  'startMs',
  'endMs',
  'marginL',
  'marginR',
  'marginV',
])
const CUE_PATCH_BOOLEAN_FIELDS = new Set(['comment'])

function normalizeCuePatch(
  index: number,
  rawPatch: unknown,
  shorthandText?: unknown,
): Record<string, unknown> {
  let source = rawPatch
  if (source === undefined && typeof shorthandText === 'string') source = { text: shorthandText }
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new Error(
      `commands[${index}] updateCue 缺少 patch 对象（例如 {"type":"updateCue","id":"...","patch":{"text":"新文本"}}）`,
    )
  }
  const patch: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
    if (value === undefined) continue
    if (CUE_PATCH_STRING_FIELDS.has(key)) {
      if (typeof value !== 'string') {
        throw new Error(`commands[${index}].patch.${key} 必须是字符串`)
      }
      patch[key] = value
    } else if (CUE_PATCH_NUMBER_FIELDS.has(key)) {
      const numeric =
        typeof value === 'number'
          ? value
          : typeof value === 'string' && value.trim() !== ''
            ? Number(value)
            : Number.NaN
      if (!Number.isFinite(numeric)) {
        throw new Error(`commands[${index}].patch.${key} 必须是数字`)
      }
      patch[key] = numeric
    } else if (CUE_PATCH_BOOLEAN_FIELDS.has(key)) {
      if (typeof value !== 'boolean') {
        throw new Error(`commands[${index}].patch.${key} 必须是布尔值`)
      }
      patch[key] = value
    } else if (key === 'extra') {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`commands[${index}].patch.extra 必须是对象`)
      }
      patch.extra = value
    }
  }
  if (!Object.keys(patch).length) {
    throw new Error(
      `commands[${index}].patch 为空或没有可识别字段（支持 layer/startMs/endMs/style/actor/marginL/marginR/marginV/effect/text/comment/extra）`,
    )
  }
  // 模型常把 patch 的全部字段都填上，未修改字段用 0/""/false 占位；
  // 若同时存在真实修改字段，丢弃这些占位字段，避免只改文本却把时轴/样式重置为默认值。
  const entries = Object.entries(patch)
  if (entries.length > 1) {
    const isPlaceholder = (key: string, value: unknown): boolean => {
      if (typeof value === 'string') return value === ''
      if (typeof value === 'number') return value === 0
      if (typeof value === 'boolean') return value === false
      if (key === 'extra' && value && typeof value === 'object') {
        return Object.keys(value as Record<string, unknown>).length === 0
      }
      return false
    }
    const hasExplicit = entries.some(([key, value]) => !isPlaceholder(key, value))
    if (hasExplicit) {
      const meaningful = Object.fromEntries(
        entries.filter(([key, value]) => !isPlaceholder(key, value)),
      )
      if (Object.keys(meaningful).length) return meaningful
    }
  }
  return patch
}

function normalizeCueIdList(
  index: number,
  type: string,
  rawIds: unknown,
  cueIds: Set<string>,
): string[] {
  if (!Array.isArray(rawIds) || rawIds.length === 0) {
    throw new Error(`commands[${index}] ${type} 缺少非空 ids 数组`)
  }
  return rawIds.map((value, idIndex) => {
    if (value === undefined || value === null || String(value).trim() === '') {
      throw new Error(`commands[${index}].ids[${idIndex}] 不是有效 id`)
    }
    const id = String(value)
    if (!cueIds.has(id)) {
      throw new Error(`commands[${index}] ${type} 找不到 id=${id} 的字幕行`)
    }
    return id
  })
}

export function normalizeCoreCommands(input: unknown, doc: SubtitleDocument): CoreCommand[] {
  let raw: unknown = input
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw)
    } catch {
      throw new Error('commands 不是合法 JSON')
    }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) raw = [raw]
  if (!Array.isArray(raw)) throw new Error('commands 必须是 CoreCommand 数组')
  if (raw.length === 0) throw new Error('commands 不能为空')
  const cueIds = new Set(doc.cues.map((cue) => cue.id))
  const styleIds = new Set(doc.styles.map((style) => style.id))
  const normalized: CoreCommand[] = []

  raw.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`commands[${index}] 必须是对象`)
    }
    const item = entry as Record<string, unknown>
    let type = typeof item.type === 'string' ? item.type.trim() : ''
    if (
      !type &&
      (item.id !== undefined ||
        item.cueId !== undefined ||
        item.row !== undefined ||
        item.index !== undefined) &&
      (item.patch !== undefined || typeof item.text === 'string')
    ) {
      type = 'updateCue'
    }
    if (!type) {
      throw new Error(
        `commands[${index}].type 缺失；每个命令必须包含 type（例如 {"type":"updateCue","id":"...","patch":{"text":"..."}}）`,
      )
    }
    if (!CORE_COMMAND_TYPES.has(type)) {
      throw new Error(`commands[${index}] 不支持的命令类型: ${type}`)
    }

    if (type === 'updateCue') {
      let id =
        item.id !== undefined && item.id !== null
          ? String(item.id)
          : item.cueId !== undefined && item.cueId !== null
            ? String(item.cueId)
            : ''
      if (!id) {
        const rowValue = item.row ?? item.index
        if (typeof rowValue === 'number' && Number.isInteger(rowValue)) {
          id = doc.cues[rowValue]?.id ?? ''
        }
      }
      if (!id) {
        throw new Error(
          `commands[${index}] updateCue 缺少有效的 id（请使用 read_selection/read_subtitles 返回的行 id）`,
        )
      }
      if (!cueIds.has(id)) {
        throw new Error(
          `commands[${index}] updateCue 找不到 id=${id} 的字幕行（可能文档已变更，请重新 read_selection/read_subtitles）`,
        )
      }
      normalized.push({
        type: 'updateCue',
        id,
        patch: normalizeCuePatch(index, item.patch, item.text) as Partial<Omit<SubtitleCue, 'id'>>,
      })
      return
    }

    if (type === 'deleteCues' || type === 'duplicateCues' || type === 'moveCues') {
      const ids = normalizeCueIdList(index, type, item.ids, cueIds)
      if (type === 'moveCues') {
        const direction = Number(item.direction)
        if (direction !== -1 && direction !== 1) {
          throw new Error(`commands[${index}] moveCues.direction 必须是 -1 或 1`)
        }
        normalized.push({ type: 'moveCues', ids, direction })
      } else {
        normalized.push({ type, ids })
      }
      return
    }

    if (type === 'addCue') {
      const afterId =
        item.afterId !== undefined && item.afterId !== null ? String(item.afterId) : undefined
      const beforeId =
        item.beforeId !== undefined && item.beforeId !== null ? String(item.beforeId) : undefined
      if (afterId && !cueIds.has(afterId)) {
        throw new Error(`commands[${index}] addCue.afterId 找不到 id=${afterId} 的字幕行`)
      }
      if (beforeId && !cueIds.has(beforeId)) {
        throw new Error(`commands[${index}] addCue.beforeId 找不到 id=${beforeId} 的字幕行`)
      }
      if (
        item.cue !== undefined &&
        (!item.cue || typeof item.cue !== 'object' || Array.isArray(item.cue))
      ) {
        throw new Error(`commands[${index}] addCue.cue 必须是对象`)
      }
      normalized.push({
        type: 'addCue',
        ...(afterId ? { afterId } : {}),
        ...(beforeId ? { beforeId } : {}),
        ...(item.cue ? { cue: item.cue as Partial<Omit<SubtitleCue, 'id'>> } : {}),
      })
      return
    }

    if (type === 'updateStyle') {
      const id = item.id !== undefined && item.id !== null ? String(item.id) : ''
      if (!id) throw new Error(`commands[${index}] updateStyle 缺少 id`)
      if (!styleIds.has(id))
        throw new Error(`commands[${index}] updateStyle 找不到 id=${id} 的样式`)
      if (!item.patch || typeof item.patch !== 'object' || Array.isArray(item.patch)) {
        throw new Error(`commands[${index}] updateStyle 缺少 patch 对象`)
      }
      normalized.push({
        type: 'updateStyle',
        id,
        patch: item.patch as Partial<Omit<SubtitleStyle, 'id'>>,
      })
      return
    }

    if (type === 'deleteStyle') {
      const id = item.id !== undefined && item.id !== null ? String(item.id) : ''
      if (!id) throw new Error(`commands[${index}] deleteStyle 缺少 id`)
      if (!styleIds.has(id))
        throw new Error(`commands[${index}] deleteStyle 找不到 id=${id} 的样式`)
      normalized.push({ type: 'deleteStyle', id })
      return
    }

    if (type === 'renameStyleReferences') {
      if (typeof item.from !== 'string' || typeof item.to !== 'string') {
        throw new Error(`commands[${index}] renameStyleReferences 需要字符串 from 与 to`)
      }
      normalized.push({ type: 'renameStyleReferences', from: item.from, to: item.to })
      return
    }

    if (type === 'reorderStyles') {
      if (!Array.isArray(item.ids) || item.ids.length === 0) {
        throw new Error(`commands[${index}] reorderStyles 缺少非空 ids 数组`)
      }
      normalized.push({ type: 'reorderStyles', ids: item.ids.map((value) => String(value)) })
      return
    }

    if (type === 'replaceDocument') {
      if (!Array.isArray(item.cues)) {
        throw new Error(`commands[${index}] replaceDocument 缺少 cues 数组`)
      }
      normalized.push({
        ...(item as Record<string, unknown>),
        type: 'replaceDocument',
        cues: item.cues as Array<Partial<Omit<SubtitleCue, 'id'>>>,
      } as unknown as CoreCommand)
      return
    }

    if (type === 'sortCuesBy') {
      const allowedColumns = new Set(['start', 'end', 'style', 'actor', 'effect', 'layer'])
      if (typeof item.column !== 'string' || !allowedColumns.has(item.column)) {
        throw new Error(
          `commands[${index}] sortCuesBy.column 必须是 start/end/style/actor/effect/layer`,
        )
      }
      normalized.push({ type: 'sortCuesBy', column: item.column as SortColumn })
      return
    }

    normalized.push({ ...(item as Record<string, unknown>), type } as unknown as CoreCommand)
  })

  return normalized
}

export function verifyUpdateCueCommands(commands: CoreCommand[], next: CoreState): string[] {
  if (!commands.length || !commands.every((command) => command.type === 'updateCue')) return []
  const expectedById = new Map<string, Record<string, unknown>>()
  for (const command of commands) {
    if (command.type !== 'updateCue') continue
    const existing = expectedById.get(command.id) ?? {}
    expectedById.set(command.id, { ...existing, ...(command.patch as Record<string, unknown>) })
  }
  const nextById = new Map(next.document.cues.map((cue) => [cue.id, cue]))
  for (const [id, expected] of expectedById) {
    const cue = nextById.get(id)
    if (!cue) throw new Error(`字幕行 id=${id} 修改后不存在`)
    for (const [field, value] of Object.entries(expected)) {
      const actual = (cue as unknown as Record<string, unknown>)[field]
      if (JSON.stringify(actual) !== JSON.stringify(value)) {
        throw new Error(
          `字幕行 id=${id} 的字段 ${field} 未生效（期望 ${JSON.stringify(value)}，实际 ${JSON.stringify(actual)}）`,
        )
      }
    }
  }
  return [...expectedById.keys()]
}

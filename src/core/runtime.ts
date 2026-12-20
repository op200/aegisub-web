import type { SearchMatch, SearchSettings } from '../workers/protocol'
import { blockText, parseBlocks } from './assTags'
import { createCue, createDefaultStyle, makeId } from './defaults'
import { exportSubtitle, parseSubtitle, type ExportOptions, type ParseOptions } from './formats'
import type {
  CoreCommand,
  CoreHistoryEntry,
  CoreHistorySnapshot,
  CoreState,
  SortColumn,
  SubtitleCue,
  SubtitleDocument,
  SubtitleFormat,
} from './types'

interface HistoryEntry {
  label: string
  document: SubtitleDocument
  /** 选中/活动行快照（UndoInfo 语义；cue id 跨快照稳定，可跨版本定位等价行） */
  selected: string[]
  activeId: string | null
  /** 编辑框文本选区快照（UndoInfo pos/sel_start/sel_end）：UI 实时上报修订，Undo/Redo 后恢复 */
  textSelection: { pos: number; start: number; end: number }
}

export class TypeScriptCoreRuntime {
  private document: SubtitleDocument
  // 撤销栈语义对齐 subs_controller.cpp：栈底为初始状态、栈顶为当前状态；
  // Undo 要求栈内 >1 个条目（不可撤销过初始点）
  private undoStack: HistoryEntry[] = []
  private redoStack: HistoryEntry[] = []
  /** Limits/Undo Levels（默认 50；configure 由 worker 按 Preferences 下发） */
  private maxUndoLevels = 50
  /** 相邻提交合并资格（调用方 amend + redo 空 + 保存后失效） */
  private coalescable = false

  constructor(document: SubtitleDocument) {
    this.document = structuredClone(document)
    this.resetHistory()
  }

  /** 栈底压入初始状态（源码加载路径 Commit("", COMMIT_NEW)） */
  private resetHistory(): void {
    this.undoStack = [
      {
        label: '',
        document: structuredClone(this.document),
        selected: [],
        activeId: null,
        textSelection: { pos: 0, start: 0, end: 0 },
      },
    ]
    this.redoStack = []
    this.coalescable = false
  }

  open(bytes: Uint8Array, sourceName: string, options: ParseOptions = {}): CoreState {
    const text = new TextDecoder('utf-8').decode(bytes)
    this.document = parseSubtitle(text, sourceName, options)
    this.resetHistory()
    return this.getState()
  }

  restore(document: SubtitleDocument): CoreState {
    this.document = structuredClone(document)
    this.resetHistory()
    return this.getState()
  }

  exportHistory(limit: number): CoreHistorySnapshot {
    const convert = (entry: HistoryEntry): CoreHistoryEntry => ({
      label: entry.label,
      document: structuredClone(entry.document),
      cueIds: entry.document.cues.map((cue) => cue.id),
      selected: [...entry.selected],
      activeId: entry.activeId,
      textSelection: { ...entry.textSelection },
    })
    const take = (stack: HistoryEntry[]): CoreHistoryEntry[] => {
      const start = limit > 0 ? Math.max(0, stack.length - limit) : 0
      return stack.slice(start).map(convert)
    }
    return { undo: take(this.undoStack), redo: take(this.redoStack) }
  }

  importHistory(
    snapshot: CoreHistorySnapshot,
    meta?: { format: SubtitleFormat; sourceName: string; revision: number },
  ): CoreState | null {
    const styleIds = new Map<string, string>()
    const convert = (entry: CoreHistoryEntry): HistoryEntry | null => {
      let document: SubtitleDocument
      if (entry.document) {
        document = structuredClone(entry.document)
      } else if (entry.ass !== undefined) {
        const parsed = parseSubtitle(entry.ass, meta?.sourceName ?? 'untitled.ass', {
          format: 'ass',
        })
        for (const [index, cue] of parsed.cues.entries()) {
          const id = entry.cueIds?.[index]
          if (id) cue.id = id
        }
        for (const style of parsed.styles) {
          const existing = styleIds.get(style.name)
          if (existing) style.id = existing
          else styleIds.set(style.name, style.id)
        }
        document = parsed
      } else {
        return null
      }
      if (meta) {
        document.format = meta.format
        document.sourceName = meta.sourceName
        document.revision = meta.revision
      }
      return {
        label: entry.label ?? '',
        document,
        selected: [...(entry.selected ?? [])],
        activeId: entry.activeId ?? null,
        textSelection: entry.textSelection
          ? { ...entry.textSelection }
          : { pos: 0, start: 0, end: 0 },
      }
    }
    const undo: HistoryEntry[] = []
    for (const entry of snapshot.undo) {
      const converted = convert(entry)
      if (converted) undo.push(converted)
    }
    if (!undo.length) return null
    const redo: HistoryEntry[] = []
    for (const entry of snapshot.redo) {
      const converted = convert(entry)
      if (converted) redo.push(converted)
    }
    this.undoStack = undo
    this.redoStack = redo
    const depth = Math.max(this.maxUndoLevels, 2)
    if (this.undoStack.length > depth) this.undoStack.splice(0, this.undoStack.length - depth)
    this.document = structuredClone(this.undoStack.at(-1)!.document)
    this.coalescable = false
    return this.getState()
  }

  apply(commands: CoreCommand[], label: string, amend = false): CoreState {
    if (!commands.length) return this.getState()
    // 空描述提交：数据改变但不建立撤销点（subs_controller.cpp:OnCommit 空消息早退）
    if (!label && this.undoStack.length) {
      for (const command of commands) this.applyCommand(command)
      this.document.revision += 1
      return this.getState()
    }
    // 相邻提交合并（subs_controller.cpp:OnCommit：commit_id 邻接 + redo 空 + 未越过保存点）：
    // amend = 调用方显式声明"修订上一次提交"（源码由 SubsEditBox / VisualTool 回传自己的
    // commit_id，命令类提交一律传默认 -1 → 各自成点）。另校验描述相同，避免 replaceAll 等
    // 非 apply 通道产生的栈顶被误并
    const coalesce =
      this.coalescable && amend && !this.redoStack.length && this.undoStack.at(-1)?.label === label
    if (coalesce) this.undoStack.pop()

    for (const command of commands) this.applyCommand(command)
    this.document.revision += 1
    // 新撤销点入栈即清空 redo（subs_controller.cpp:OnCommit 的 redo_stack.clear()）；
    // 缺此步则 redo 栈长期非空，而合并前提恰要求 redo 空 → 撤销过一次后每次提交各成一点
    this.redoStack = []
    // 提交后快照入栈：栈顶始终是当前状态；新条目携带提交时的选中/活动行与文本选区
    // （源码 OnCommit 用当前选中集/文本选区初始化 UndoInfo，此后 notify* 持续修订栈顶）
    const previous = this.undoStack.at(-1)
    this.undoStack.push({
      label,
      document: structuredClone(this.document),
      selected: previous ? [...previous.selected] : [],
      activeId: previous?.activeId ?? null,
      textSelection: previous ? { ...previous.textSelection } : { pos: 0, start: 0, end: 0 },
    })
    this.coalescable = true
    const depth = Math.max(this.maxUndoLevels, 2)
    if (this.undoStack.length > depth) this.undoStack.splice(0, this.undoStack.length - depth)
    return this.getState()
  }

  /** Limits/Undo Levels */
  configure(config: { undoLevels: number }): void {
    this.maxUndoLevels = Math.max(2, Math.floor(config.undoLevels))
    this.undoStack.splice(0, Math.max(0, this.undoStack.length - this.maxUndoLevels))
  }

  /** 保存后下一次提交不再与保存前合并（subs_controller.cpp saved_commit_id 语义） */
  markSaved(): void {
    this.coalescable = false
  }

  /** 选中/活动行变化实时修订栈顶条目（subs_controller.cpp:OnSelectionChanged/OnActiveLineChanged） */
  notifySelection(ids: string[], activeId: string | null): void {
    const top = this.undoStack.at(-1)
    if (!top) return
    top.selected = [...ids]
    top.activeId = activeId
  }

  /** 编辑框文本选区变化实时修订栈顶条目（subs_controller.cpp:OnTextSelectionChanged） */
  notifyTextSelection(pos: number, start: number, end: number): void {
    const top = this.undoStack.at(-1)
    if (!top) return
    top.textSelection = { pos, start, end }
  }

  undo(): CoreState {
    // 栈底为初始状态，不可撤销过初始点
    if (this.undoStack.length <= 1) return this.getState()
    const entry = this.undoStack.pop() as HistoryEntry
    this.redoStack.push(entry)
    this.document = structuredClone(this.undoStack.at(-1)!.document)
    this.coalescable = false
    return this.getState()
  }

  redo(): CoreState {
    const entry = this.redoStack.pop()
    if (!entry) return this.getState()
    this.undoStack.push(entry)
    this.document = structuredClone(entry.document)
    this.coalescable = false
    return this.getState()
  }

  export(format?: SubtitleFormat, options: ExportOptions = {}): Uint8Array {
    const output = exportSubtitle(this.document, format, options)
    return typeof output === 'string' ? new TextEncoder().encode(output) : output
  }

  search(settings: SearchSettings): SearchMatch[] {
    const field = settings.field ?? 'text'
    const needle = settings.matchCase ? settings.find : settings.find.toLowerCase()
    const flags = settings.matchCase ? '' : 'i'
    const re = settings.useRegex ? new RegExp(settings.find, flags) : null
    const matches: SearchMatch[] = []
    for (const cue of this.document.cues) {
      let value: string
      if (field === 'style') value = cue.style
      else if (field === 'actor') value = cue.actor
      else if (field === 'effect') value = cue.effect
      else value = cue.text
      if (settings.skipTags && field === 'text') value = value.replace(/\{[^}]*\}/g, '')
      if (settings.exactMatch) {
        const ok = re
          ? re.test(value)
          : (settings.matchCase ? value : value.toLowerCase()) === needle
        if (ok) matches.push({ id: cue.id, start: 0, end: value.length, field })
        continue
      }
      let from = 0
      while (from <= value.length) {
        const index = re ? value.slice(from).search(re) : value.toLowerCase().indexOf(needle, from)
        if (index < 0) break
        const start = re ? from + index : index
        const len = re ? (value.slice(from).match(re)?.[0].length ?? 0) : needle.length
        if (!len) break
        matches.push({ id: cue.id, start, end: start + len, field })
        from = start + len
      }
    }
    return matches
  }

  replaceAll(settings: SearchSettings): number {
    const matches = this.search(settings)
    if (!matches.length) return 0
    const replacement = settings.replaceWith ?? ''
    for (const match of [...matches].reverse()) {
      const cue = this.document.cues.find((item) => item.id === match.id)
      if (!cue) continue
      const field =
        match.field === 'style'
          ? 'style'
          : match.field === 'actor'
            ? 'actor'
            : match.field === 'effect'
              ? 'effect'
              : 'text'
      const value = cue[field]
      if (typeof value === 'string')
        cue[field] = value.slice(0, match.start) + replacement + value.slice(match.end)
    }
    // 提交后快照入栈（search_replace_engine.cpp:Commit(_("replace"))）
    const previous = this.undoStack.at(-1)
    this.undoStack.push({
      label: 'replace',
      document: structuredClone(this.document),
      selected: previous ? [...previous.selected] : [],
      activeId: previous?.activeId ?? null,
      textSelection: previous ? { ...previous.textSelection } : { pos: 0, start: 0, end: 0 },
    })
    this.coalescable = true
    this.redoStack = []
    const depth = Math.max(this.maxUndoLevels, 2)
    if (this.undoStack.length > depth) this.undoStack.splice(0, this.undoStack.length - depth)
    this.document.revision += 1
    return matches.length
  }

  getState(): CoreState {
    return {
      document: structuredClone(this.document),
      canUndo: this.undoStack.length > 1,
      canRedo: this.redoStack.length > 0,
      undoLabel: this.undoStack.at(-1)?.label ?? '',
      redoLabel: this.redoStack.at(-1)?.label ?? '',
      selected: [...(this.undoStack.at(-1)?.selected ?? [])],
      activeId: this.undoStack.at(-1)?.activeId ?? null,
      textSelection: { ...(this.undoStack.at(-1)?.textSelection ?? { pos: 0, start: 0, end: 0 }) },
      runtime: 'typescript',
    }
  }

  private applyCommand(command: CoreCommand): void {
    switch (command.type) {
      case 'updateCue': {
        const cue = this.document.cues.find((item) => item.id === command.id)
        if (cue) Object.assign(cue, command.patch)
        break
      }
      case 'addCue': {
        const afterIndex = command.beforeId
          ? this.document.cues.findIndex((cue) => cue.id === command.beforeId) - 1
          : command.afterId
            ? this.document.cues.findIndex((cue) => cue.id === command.afterId)
            : this.document.cues.length - 1
        const reference = this.document.cues[Math.max(0, afterIndex)]
        const cue = {
          ...createCue(reference?.endMs ?? 0, (reference?.endMs ?? 0) + 5000),
          ...command.cue,
          id: makeId('cue'),
        }
        this.document.cues.splice(afterIndex + 1, 0, cue)
        break
      }
      case 'replaceDocument': {
        // Automation：以 Lua subtitles 表最终内容整表重放（auto4_lua_assfile.cpp ProcessingComplete）
        // 信息段：仅脚本触碰过（script_info_copied）才携带，整替
        if (command.info !== undefined) this.document.scriptInfo = { ...command.info }
        // 样式段：源码无条件清空后回填；web 端空样式表保留原样（下游 UI 依赖至少一个样式）
        if (command.styles && command.styles.length) {
          this.document.styles = command.styles.map((style) => ({
            ...createDefaultStyle(),
            ...style,
            id: makeId('style'),
          }))
        }
        // 对白段：整表重建（无对白时保留一行占位）
        const rebuilt = command.cues.map((cue) => ({
          ...createCue(0, 5000),
          ...cue,
          id: makeId('cue'),
        }))
        this.document.cues = rebuilt.length ? rebuilt : [createCue()]
        break
      }
      case 'deleteCues': {
        const selected = new Set(command.ids)
        this.document.cues = this.document.cues.filter((cue) => !selected.has(cue.id))
        if (!this.document.cues.length) this.document.cues.push(createCue())
        break
      }
      case 'duplicateCues': {
        const selected = new Set(command.ids)
        const result = []
        for (const cue of this.document.cues) {
          result.push(cue)
          if (selected.has(cue.id)) result.push({ ...structuredClone(cue), id: makeId('cue') })
        }
        this.document.cues = result
        break
      }
      case 'moveCues': {
        const selected = new Set(command.ids)
        if (command.direction < 0) {
          for (let index = 1; index < this.document.cues.length; index += 1) {
            if (
              selected.has(this.document.cues[index].id) &&
              !selected.has(this.document.cues[index - 1].id)
            ) {
              ;[this.document.cues[index - 1], this.document.cues[index]] = [
                this.document.cues[index],
                this.document.cues[index - 1],
              ]
            }
          }
        } else {
          for (let index = this.document.cues.length - 2; index >= 0; index -= 1) {
            if (
              selected.has(this.document.cues[index].id) &&
              !selected.has(this.document.cues[index + 1].id)
            ) {
              ;[this.document.cues[index], this.document.cues[index + 1]] = [
                this.document.cues[index + 1],
                this.document.cues[index],
              ]
            }
          }
        }
        break
      }
      case 'updateStyle': {
        const style = this.document.styles.find((item) => item.id === command.id)
        if (style) Object.assign(style, command.patch)
        break
      }
      // dialog_style_editor.cpp StyleRenamer::Replace：仅显式改名时同步脚本引用
      // （源码重命名询问选“否”则不改；样式管理器覆盖复制也不改，两者都不带 COMMIT_DIAG_FULL）
      case 'renameStyleReferences': {
        const { from, to } = command
        for (const cue of this.document.cues) {
          if (cue.style === from) cue.style = to
          if (!cue.text.includes('\\r')) continue
          const blocks = parseBlocks(cue.text)
          let changed = false
          for (const block of blocks) {
            if (block.type !== 'override') continue
            for (const tag of block.tags) {
              // 源码 ProcessTag：标签名 \r 且参数文本（已去空白）等于原样式名
              if (tag.name === '\\r' && tag.params.trim() === from) {
                tag.params = to
                changed = true
              }
            }
          }
          if (changed) cue.text = blocks.map(blockText).join('')
        }
        break
      }
      case 'addStyle':
        this.document.styles.push({
          ...createDefaultStyle(`Style ${this.document.styles.length + 1}`),
          ...command.style,
          id: makeId('style'),
        })
        break
      case 'deleteStyle': {
        const style = this.document.styles.find((item) => item.id === command.id)
        if (this.document.styles.length > 1)
          this.document.styles = this.document.styles.filter((item) => item.id !== command.id)
        if (style)
          for (const cue of this.document.cues)
            if (cue.style === style.name) cue.style = this.document.styles[0].name
        break
      }
      case 'reorderStyles': {
        const order = new Map(command.ids.map((id, index) => [id, index]))
        this.document.styles.sort(
          (left, right) =>
            (order.get(left.id) ?? Number.MAX_SAFE_INTEGER) -
            (order.get(right.id) ?? Number.MAX_SAFE_INTEGER),
        )
        break
      }
      case 'updateScriptInfo':
        Object.assign(this.document.scriptInfo, command.patch)
        break
      case 'addAttachment': {
        const { attachment } = command
        const existing = this.document.attachments.findIndex(
          (item) =>
            item.group === attachment.group &&
            item.name.toLowerCase() === attachment.name.toLowerCase(),
        )
        if (existing >= 0) this.document.attachments[existing] = { ...attachment }
        else this.document.attachments.push({ ...attachment })
        break
      }
      case 'deleteAttachment':
        this.document.attachments = this.document.attachments.filter(
          (item) =>
            !(
              item.group === command.group && item.name.toLowerCase() === command.name.toLowerCase()
            ),
        )
        break
      case 'updateProperties':
        Object.assign(this.document.properties, command.patch)
        break
      case 'sortCues':
        this.document.cues.sort(
          (left, right) => left.startMs - right.startMs || left.endMs - right.endMs,
        )
        break
      case 'sortCuesBy':
        this.sortBy(command.column)
        break
    }
  }

  private sortBy(column: SortColumn): void {
    const value = (cue: SubtitleCue): number | string => {
      switch (column) {
        case 'start':
          return cue.startMs
        case 'end':
          return cue.endMs
        case 'style':
          return cue.style.toLowerCase()
        case 'actor':
          return cue.actor.toLowerCase()
        case 'effect':
          return cue.effect.toLowerCase()
        case 'layer':
          return cue.layer
      }
    }
    this.document.cues.sort((left, right) => {
      const a = value(left)
      const b = value(right)
      if (typeof a === 'number' && typeof b === 'number') return a - b
      return String(a).localeCompare(String(b))
    })
  }
}

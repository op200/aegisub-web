/// <reference lib="webworker" />
// WASM ABI 函数名（_aegisub_*、_malloc 等）必须以下划线开头
/* eslint-disable no-underscore-dangle */
import { createDocument, createProjectProperties } from '../core/defaults'
import { decodeWithEncoding, detectEncoding, encodeText } from '../core/encoding'
import {
  detectFormat,
  exportSubtitle,
  isAssLike,
  parseSubtitle,
  type ExportOptions,
  type ParseOptions,
} from '../core/formats'
import { TypeScriptCoreRuntime } from '../core/runtime'
import type {
  CoreCommand,
  CoreHistoryEntry,
  CoreHistorySnapshot,
  CoreState,
  SubtitleDocument,
  SubtitleFormat,
} from '../core/types'
import type {
  CoreRequest,
  CoreResponse,
  CoreTextDelta,
  SearchMatch,
  SearchSettings,
} from './protocol'

/**
 * WASM 核心模块接口（Emscripten 导出，见 wasm/aegisub_core_api.h）。
 * 模块文件 build/aegisub_core.js 编译后放入 public/wasm/。
 */
interface AegisubCoreModule {
  _aegisub_core_abi_version(): number
  _aegisub_document_create(): number
  _aegisub_document_destroy(document: number): void
  _aegisub_document_open(document: number, data: number, size: number, sourceName: number): number
  _aegisub_document_state_json(document: number): number
  _aegisub_document_apply_json(
    document: number,
    commandsJson: number,
    label: number,
    amend: number,
  ): number
  _aegisub_document_undo(document: number): number
  _aegisub_document_redo(document: number): number
  _aegisub_document_export(
    document: number,
    format: number,
    clean: number,
    saveUiState: number,
    propertiesJson: number,
    sizePtr: number,
  ): number
  _aegisub_document_search(document: number, settings: number): number
  _aegisub_document_replace_all(document: number, settings: number): number
  _aegisub_document_mark_saved?(document: number): number
  _aegisub_document_configure?(document: number, undoLevels: number): number
  _aegisub_document_notify_selection?(
    document: number,
    selectedJson: number,
    activeId: number,
  ): number
  _aegisub_document_notify_text_selection?(
    document: number,
    pos: number,
    selStart: number,
    selEnd: number,
  ): number
  _aegisub_document_history_json?(document: number, limit: number): number
  _aegisub_document_import_history_json?(document: number, historyJson: number): number
  _aegisub_core_free(memory: number): void
  _aegisub_core_last_error(): number
  _malloc(size: number): number
  _free(ptr: number): void
  allocateUTF8(text: string): number
  UTF8ToString(ptr: number): string
  HEAPU8: Uint8Array
  HEAP32: Int32Array
}

interface CoreRuntime {
  open(bytes: Uint8Array, sourceName: string, options?: ParseOptions): CoreState
  restore(document: SubtitleDocument): CoreState
  apply(commands: CoreCommand[], label: string, amend?: boolean): CoreState
  undo(): CoreState
  redo(): CoreState
  export(format?: SubtitleFormat, options?: ExportOptions): Uint8Array
  search(settings: SearchSettings): SearchMatch[]
  replaceAll(settings: SearchSettings): number
  getState(): CoreState
  configure?(config: { undoLevels: number }): void
  markSaved?(): void
  notifySelection?(ids: string[], activeId: string | null): void
  notifyTextSelection?(pos: number, selStart: number, selEnd: number): void
  exportHistory?(limit: number): CoreHistorySnapshot
  importHistory?(
    snapshot: CoreHistorySnapshot,
    meta?: { format: SubtitleFormat; sourceName: string; revision: number },
  ): CoreState | null
}

interface WasmHistoryEntry {
  label: string
  ass: string
  cueIds: string[]
  selected: string[]
  activeId: string | null
  textSelection: { pos: number; start: number; end: number }
}

/** 通过 C ABI 调用 WASM 里的 Aegisub 文档核心 */
class WasmCoreRuntime implements CoreRuntime {
  private readonly module: AegisubCoreModule
  private document: number

  constructor(module: AegisubCoreModule) {
    this.module = module
    this.document = module._aegisub_document_create()
  }

  private get error(): string {
    return this.module.UTF8ToString(this.module._aegisub_core_last_error())
  }

  private state(): CoreState {
    const ptr = this.module._aegisub_document_state_json(this.document)
    if (!ptr) throw new Error(this.error)
    const json = this.module.UTF8ToString(ptr)
    this.module._aegisub_core_free(ptr)
    return JSON.parse(json) as CoreState
  }

  open(bytes: Uint8Array, sourceName: string, _options?: ParseOptions): CoreState {
    const m = this.module
    const data = m._malloc(bytes.length)
    m.HEAPU8.set(bytes, data)
    const name = m.allocateUTF8(sourceName)
    const result = m._aegisub_document_open(this.document, data, bytes.length, name)
    m._free(data)
    m._free(name)
    if (result !== 0) throw new Error(this.error)
    return this.state()
  }

  restore(document: SubtitleDocument): CoreState {
    // 恢复一律走 ASS 序列化：WASM 核心只需 AssParser 一条读入路径；
    // 附件/Extradata/Project Garbage 由 export_ass 一并写出，不会在恢复时丢失
    const text = new TextEncoder().encode(exportSubtitle(document, 'ass') as string)
    const state = this.open(text, 'restored.ass')
    return {
      ...state,
      document: {
        ...state.document,
        format: document.format ?? 'ass',
        sourceName: document.sourceName || 'untitled.ass',
      },
    }
  }

  apply(commands: CoreCommand[], label: string, amend = false): CoreState {
    if (!commands.length) return this.state()
    const m = this.module
    const cmds = m.allocateUTF8(JSON.stringify(commands))
    const labelPtr = m.allocateUTF8(label)
    const result = m._aegisub_document_apply_json(this.document, cmds, labelPtr, amend ? 1 : 0)
    m._free(cmds)
    m._free(labelPtr)
    if (result !== 0) throw new Error(this.error)
    return this.state()
  }

  undo(): CoreState {
    this.module._aegisub_document_undo(this.document)
    return this.state()
  }

  redo(): CoreState {
    this.module._aegisub_document_redo(this.document)
    return this.state()
  }

  export(format?: SubtitleFormat, options: ExportOptions = {}): Uint8Array {
    const m = this.module
    const sizePtr = m._malloc(4)
    const fmt = m.allocateUTF8(format ?? 'ass')
    const properties = m.allocateUTF8(options.properties ? JSON.stringify(options.properties) : '')
    const dataPtr = m._aegisub_document_export(
      this.document,
      fmt,
      options.clean ? 1 : 0,
      options.saveUiState === false ? 0 : 1,
      properties,
      sizePtr,
    )
    m._free(fmt)
    m._free(properties)
    if (!dataPtr) {
      m._free(sizePtr)
      throw new Error(this.error)
    }
    const size = m.HEAP32[sizePtr >> 2]
    const bytes = new Uint8Array(m.HEAPU8.slice(dataPtr, dataPtr + size))
    m._aegisub_core_free(dataPtr)
    m._free(sizePtr)
    return bytes
  }

  search(settings: SearchSettings): SearchMatch[] {
    const m = this.module
    const settingsPtr = m.allocateUTF8(JSON.stringify(settings))
    const resultPtr = m._aegisub_document_search(this.document, settingsPtr)
    m._free(settingsPtr)
    if (!resultPtr) throw new Error(this.error)
    const json = m.UTF8ToString(resultPtr)
    m._aegisub_core_free(resultPtr)
    return JSON.parse(json) as SearchMatch[]
  }

  replaceAll(settings: SearchSettings): number {
    const m = this.module
    const settingsPtr = m.allocateUTF8(JSON.stringify(settings))
    const count = m._aegisub_document_replace_all(this.document, settingsPtr)
    m._free(settingsPtr)
    if (count < 0) throw new Error(this.error)
    return count
  }

  getState(): CoreState {
    return this.state()
  }

  // Limits/Undo Levels（WASM ABI v2；旧产物无此符号时忽略）
  configure(config: { undoLevels: number }): void {
    if (!this.module._aegisub_document_configure) return
    this.module._aegisub_document_configure(this.document, config.undoLevels)
  }

  // 手动保存后通知核心：下一次提交不再与保存前合并（WASM ABI v2）
  markSaved(): void {
    if (!this.module._aegisub_document_mark_saved) return
    this.module._aegisub_document_mark_saved(this.document)
  }

  // 选中/活动行实时修订撤销栈顶条目（WASM ABI v3；旧产物无此符号时忽略）
  notifySelection(ids: string[], activeId: string | null): void {
    if (!this.module._aegisub_document_notify_selection) return
    const m = this.module
    const selected = m.allocateUTF8(JSON.stringify(ids))
    const active = m.allocateUTF8(activeId ?? '')
    this.module._aegisub_document_notify_selection(this.document, selected, active)
    m._free(selected)
    m._free(active)
  }

  // 编辑框文本选区实时修订撤销栈顶条目（WASM ABI v4；旧产物无此符号时忽略）
  notifyTextSelection(pos: number, selStart: number, selEnd: number): void {
    if (!this.module._aegisub_document_notify_text_selection) return
    this.module._aegisub_document_notify_text_selection(this.document, pos, selStart, selEnd)
  }

  // 导出当前文档与最近 limit 条撤销/重做快照（WASM ABI v8；旧产物无此符号时返回空历史）
  exportHistory(limit: number): CoreHistorySnapshot {
    const fn = this.module._aegisub_document_history_json
    if (!fn) return { undo: [], redo: [] }
    const ptr = fn(this.document, limit)
    if (!ptr) throw new Error(this.error)
    const json = this.module.UTF8ToString(ptr)
    this.module._aegisub_core_free(ptr)
    return JSON.parse(json) as CoreHistorySnapshot
  }

  // 从会话快照恢复文档与撤销/重做栈（WASM ABI v8；旧产物无此符号时由调用方回退 restore）
  importHistory(
    snapshot: CoreHistorySnapshot,
    meta?: { format: SubtitleFormat; sourceName: string; revision: number },
  ): CoreState | null {
    const fn = this.module._aegisub_document_import_history_json
    if (!fn) return null
    const convert = (entry: CoreHistoryEntry): WasmHistoryEntry | null => {
      let ass = entry.ass
      let cueIds = entry.cueIds ?? []
      if (ass === undefined && entry.document) {
        const output = exportSubtitle(entry.document, 'ass')
        ass = typeof output === 'string' ? output : new TextDecoder().decode(output)
        if (!cueIds.length) cueIds = entry.document.cues.map((cue) => cue.id)
      }
      if (ass === undefined) return null
      return {
        label: entry.label ?? '',
        ass,
        cueIds,
        selected: entry.selected ?? [],
        activeId: entry.activeId ?? null,
        textSelection: entry.textSelection ?? { pos: 0, start: 0, end: 0 },
      }
    }
    const undo: WasmHistoryEntry[] = []
    for (const entry of snapshot.undo) {
      const converted = convert(entry)
      if (converted) undo.push(converted)
    }
    if (!undo.length) return null
    const redo: WasmHistoryEntry[] = []
    for (const entry of snapshot.redo) {
      const converted = convert(entry)
      if (converted) redo.push(converted)
    }
    const payload = {
      format: meta?.format ?? 'ass',
      sourceName: meta?.sourceName ?? 'untitled.ass',
      revision: meta?.revision ?? 0,
      undo,
      redo,
    }
    const m = this.module
    const ptr = m.allocateUTF8(JSON.stringify(payload))
    const result = fn(this.document, ptr)
    m._free(ptr)
    if (result !== 0) throw new Error(this.error)
    return this.state()
  }

  close(): void {
    this.module._aegisub_document_destroy(this.document)
  }
}

async function loadWasmRuntime(baseUrl: string): Promise<CoreRuntime | null> {
  try {
    // 模块文件由 native/ 构建产出后放到 public/wasm/aegisub_core.js
    // 用 fetch + Blob URL 加载，绕过 Vite 对 public 资源的 import 转换；
    // baseUrl 由主线程 init 消息传入（BASE_URL 经 document.baseURI 绝对化），
    // 兼容相对 base 与 GitHub Pages 子路径部署——worker 里 location 是脚本
    // URL（/assets/），自行解析 './' 会指错目录
    const wasmUrl = `${baseUrl}wasm/aegisub_core.js`
    // no-cache：每次协商复验，避免核心更新后 HTTP 启发式缓存吃旧产物
    const source = await (await fetch(wasmUrl, { cache: 'no-cache' })).text()
    const blob = new Blob([source], { type: 'text/javascript' })
    const objectUrl = URL.createObjectURL(blob)
    const mod = (await import(/* @vite-ignore */ objectUrl)) as {
      default?: (options?: object) => Promise<AegisubCoreModule>
      createAegisubCore?: (options?: object) => Promise<AegisubCoreModule>
    }
    const createCore = mod.default ?? mod.createAegisubCore
    if (!createCore) return null
    const module = await createCore({ locateFile: (path: string) => `${baseUrl}wasm/${path}` })
    if (module._aegisub_core_abi_version() < 1) return null
    return new WasmCoreRuntime(module)
  } catch (error) {
    console.error('[aegisub-core] WASM load failed, falling back to TS runtime:', error)
    return null // WASM 不可用，回退 TS 运行时
  }
}

let runtime: CoreRuntime | null = null
let tsFallback = new TypeScriptCoreRuntime(createDocument())

// WASM 加载等主线程 init 消息给出绝对 base 后才启动（消除模块顶层自启的竞态）
let resolveBase!: (base: string) => void
const baseReady = new Promise<string>((resolve) => {
  resolveBase = resolve
})
const wasmReady: Promise<CoreRuntime | null> = baseReady.then(loadWasmRuntime)
void wasmReady.then((wasm) => {
  if (wasm) runtime = wasm
})

/** 返回当前运行时；首次调用会等待 WASM 就绪（最多 3 秒），超时回退 TS */
async function getActiveRuntime(): Promise<CoreRuntime> {
  if (runtime) return runtime
  await Promise.race([wasmReady, new Promise<void>((resolve) => setTimeout(resolve, 3000))])
  return runtime ?? tsFallback
}

/**
 * apply 的轻量响应判定：命令全部是 updateCue 且补丁仅有 text 时，文档差异只有
 * 这些 cue 的 text 与 revision，主线程按 id 合并即可（不必跨线程克隆整份文档）。
 * text 直接取命令补丁——runtime.applyCommand 就是 Object.assign(cue, patch)，
 * 补丁值即结果值；目标 id 不存在时两侧同样是无操作。
 */
function textOnlyDelta(commands: CoreCommand[], state: CoreState): CoreTextDelta | null {
  const cueById = new Map(state.document.cues.map((cue) => [cue.id, cue]))
  const changes: { id: string; text: string }[] = []
  for (const command of commands) {
    if (command.type !== 'updateCue') return null
    const patch = command.patch as Record<string, unknown> | undefined
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return null
    const keys = Object.keys(patch)
    if (keys.length !== 1 || keys[0] !== 'text' || typeof patch.text !== 'string') return null
    // 只有核心实际应用成功时才返回增量，避免核心未修改时 UI 假成功
    const cue = cueById.get(command.id)
    if (!cue || cue.text !== patch.text) return null
    changes.push({ id: command.id, text: patch.text })
  }
  if (!changes.length) return null
  return {
    revision: state.document.revision,
    changes,
    canUndo: state.canUndo,
    canRedo: state.canRedo,
    undoLabel: state.undoLabel,
    redoLabel: state.redoLabel,
  }
}

function normalizeDocument(document: SubtitleDocument): SubtitleDocument {
  return {
    ...document,
    passthroughSections: document.passthroughSections ?? [],
    attachments: document.attachments ?? [],
    extradata: document.extradata ?? [],
    properties: { ...createProjectProperties(), ...(document.properties ?? {}) },
  }
}

function prepareSessionHistory(
  request: Extract<CoreRequest, { method: 'importSession' }>,
): CoreHistorySnapshot {
  const normalizeEntry = (entry: CoreHistoryEntry): CoreHistoryEntry => ({
    ...entry,
    selected: [...(entry.selected ?? [])],
    activeId: entry.activeId ?? null,
    textSelection: entry.textSelection ? { ...entry.textSelection } : { pos: 0, start: 0, end: 0 },
  })
  const undo = request.history.undo.map(normalizeEntry)
  const redo = request.history.redo.map(normalizeEntry)
  if (undo.length) {
    const top = undo[undo.length - 1]
    top.selected = [...request.selected]
    top.activeId = request.activeId
    top.textSelection = { ...request.textSelection }
  } else {
    undo.push({
      label: '',
      document: request.document,
      cueIds: request.document.cues.map((cue) => cue.id),
      selected: [...request.selected],
      activeId: request.activeId,
      textSelection: { ...request.textSelection },
    })
  }
  return { undo, redo }
}

function openDocument(
  active: CoreRuntime,
  bytes: Uint8Array,
  sourceName: string,
  encoding: string | undefined,
  options: ParseOptions | undefined,
): CoreState {
  const decoded = encoding ? decodeWithEncoding(bytes, encoding) : detectEncoding(bytes)
  if (decoded.binary)
    throw new Error('File appears to be binary and cannot be loaded as subtitles.')
  const format = options?.format ?? detectFormat(sourceName, decoded.text)
  const parseOptions: ParseOptions = { ...options, format }
  let state: CoreState
  if (format === 'ass' || format === 'ssa' || isAssLike(sourceName)) {
    // ASS/SSA 走核心自带的 AssParser（附件/Extradata/Project Garbage 与源码一致）
    state = active.open(new TextEncoder().encode(decoded.text), sourceName, parseOptions)
  } else {
    const document = normalizeDocument(parseSubtitle(decoded.text, sourceName, parseOptions))
    state = active.restore(document)
  }
  return {
    ...state,
    document: { ...state.document, format, sourceName },
  }
}

function exportDocument(
  active: CoreRuntime,
  format: SubtitleFormat | undefined,
  options: ExportOptions,
  encoding: string,
): Uint8Array {
  const state = active.getState()
  const target = format ?? state.document.format
  // ASS 保存走核心 C++ 写出（保持 Aegisub 的字段/顺序/附件完全一致）；
  // 其余格式在 TS 层转换（WASM 核心不链接 wx 的格式模块）
  if (state.runtime === 'wasm' && target === 'ass') {
    const bytes = active.export('ass', options)
    const text = new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/, '')
    return encodeText(text, encoding)
  }
  const output = exportSubtitle(state.document, target, options)
  if (output instanceof Uint8Array) return output
  return encodeText(output, encoding)
}

self.onmessage = (event: MessageEvent<CoreRequest>) => {
  const request = event.data
  // init：记录绝对 base 并触发 WASM 加载（CoreClient 构造后首条消息，无响应）
  if (request.method === 'init') {
    resolveBase(request.baseUrl)
    return
  }
  // configure 无需等待运行时就绪：先记录，运行时可用后立即下发
  if (request.method === 'configure') {
    const config = request.config
    void getActiveRuntime().then((active) => active.configure?.(config))
    return
  }
  // markSaved 同为 fire-and-forget（手动保存成功后打断合并链）
  if (request.method === 'markSaved') {
    void getActiveRuntime().then((active) => active.markSaved?.())
    return
  }
  // notifySelection 同为 fire-and-forget（选中/活动行实时修订撤销栈顶条目）
  if (request.method === 'notifySelection') {
    const { ids, activeId } = request
    void getActiveRuntime().then((active) => active.notifySelection?.(ids, activeId))
    return
  }
  // notifyTextSelection 同为 fire-and-forget（编辑框文本选区实时修订撤销栈顶条目）
  if (request.method === 'notifyTextSelection') {
    const { pos, selStart, selEnd } = request
    void getActiveRuntime().then((active) => active.notifyTextSelection?.(pos, selStart, selEnd))
    return
  }
  const response: CoreResponse = { id: request.id }
  void (async () => {
    try {
      const active: CoreRuntime = await getActiveRuntime()
      switch (request.method) {
        case 'state':
          response.result = active.getState()
          break
        case 'open':
          response.result = openDocument(
            active,
            request.bytes,
            request.sourceName,
            request.encoding,
            request.options,
          )
          break
        case 'restore':
          response.result = active.restore(normalizeDocument(request.document))
          break
        case 'apply': {
          const state = active.apply(request.commands, request.label, request.amend ?? false)
          const delta = textOnlyDelta(request.commands, state)
          if (delta) response.delta = delta
          else response.result = state
          break
        }
        case 'undo':
          response.result = active.undo()
          break
        case 'redo':
          response.result = active.redo()
          break
        case 'exportSession': {
          const state = active.getState()
          const history = active.exportHistory?.(request.limit) ?? { undo: [], redo: [] }
          response.result = { state, history }
          break
        }
        case 'importSession': {
          const history = prepareSessionHistory(request)
          const meta = {
            format: request.document.format,
            sourceName: request.document.sourceName,
            revision: request.document.revision,
          }
          const imported = active.importHistory?.(history, meta) ?? null
          response.result = imported ?? active.restore(normalizeDocument(request.document))
          break
        }
        case 'export':
          response.result = exportDocument(
            active,
            request.format,
            request.options ?? {},
            request.encoding ?? 'UTF-8',
          )
          break
        case 'search':
          response.result = active.search(request.settings)
          break
        case 'replaceAll':
          response.result = active.replaceAll(request.settings)
          break
      }
    } catch (error) {
      response.error = error instanceof Error ? error.message : String(error)
    }
    self.postMessage(
      response,
      response.result instanceof Uint8Array ? [response.result.buffer] : [],
    )
  })()
}

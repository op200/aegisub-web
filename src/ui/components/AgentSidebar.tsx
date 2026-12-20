import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Circle,
  Copy,
  FileText,
  History,
  Loader2,
  Plus,
  Send,
  Settings,
  Sparkles,
  Square,
  Trash2,
  Wrench,
  X,
} from 'lucide-react'
/** AI Agent 侧栏：模型切换、会话、消息流、工具卡、待办与输入区 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from 'react'

import { setAgentTodoHandler, setAgentUserAskHandler } from '../../agent/appBridge'
import type { AgentBridge } from '../../agent/bridge'
import { runJsInPage } from '../../agent/jsRunner'
import { runAgentLoop } from '../../agent/loop'
import { estimateMessagesTokens } from '../../agent/prompts'
import { findModel, findProvider } from '../../agent/providers'
import { resolveModelMetadata } from '../../agent/providers/modelsList'
import {
  deleteAgentSession,
  listAgentSessions,
  loadAgentConfig,
  loadAgentSession,
  loadAgentUiState,
  loadCurrentAgentSessionId,
  saveAgentConfig,
  saveAgentSession,
  saveCurrentAgentSessionId,
  sortAgentSessionSummaries,
  summarizeAgentSession,
  updateAgentUiState,
  type AgentSession,
  type AgentSessionSummary,
} from '../../agent/store'
import {
  DEFAULT_CONTEXT_WINDOW,
  type AgentConfig,
  type AudioPart,
  type ChatMessage,
  type ContentPart,
  type ImagePart,
  type TodoItem,
} from '../../agent/types'
import {
  formatConversationForCopy,
  formatFullLogForCopy,
  formatMessageContentForCopy,
} from '../agentCopyFormat'
import {
  clipboardImageToPart,
  imageFilesFromClipboard,
  imageToDataUrl,
  MAX_PENDING_IMAGES,
} from '../clipboardImage'
import { tPlain } from '../i18n'
import { logError } from '../log'
import { Markdown } from './Markdown'
import { ModelManagerDialog } from './ModelManagerDialog'

interface AgentSidebarProps {
  bridgeRef: RefObject<AgentBridge | null>
  onClose: () => void
  open?: boolean
}

interface PendingQuestion {
  question: string
  options?: string[]
  resolve: (answer: string) => void
}

function makeId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

function createEmptySession(): AgentSession {
  const now = Date.now()
  return { id: makeId('session'), title: '', createdAt: now, updatedAt: now, messages: [] }
}

function prettyArguments(raw: string): string {
  if (!raw.trim()) return '{}'
  try {
    return JSON.stringify(JSON.parse(raw) as unknown, null, 2)
  } catch {
    return raw
  }
}

function truncateDisplay(text: string, limit: number): string {
  return text.length > limit
    ? `${text.slice(0, limit)}\n…（${text.length - limit} 字符已省略）`
    : text
}

function textOfMessage(message: ChatMessage): string {
  return message.content
    .filter((part): part is Extract<ContentPart, { type: 'text' }> => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
}

function imagesOfMessage(message: ChatMessage): ImagePart[] {
  return message.content
    .filter((part): part is Extract<ContentPart, { type: 'image' }> => part.type === 'image')
    .map((part) => part.image)
}

function sessionTitleFromMessages(messages: ChatMessage[], draft = ''): string {
  const firstUser = messages.find((message) => message.role === 'user')
  if (firstUser) {
    const text = textOfMessage(firstUser).trim()
    if (text) return text.slice(0, 40)
    return imagesOfMessage(firstUser).length > 0 ? tPlain('Image') : tPlain('New chat')
  }
  const draftText = draft.trim()
  return draftText ? draftText.slice(0, 40) : tPlain('New chat')
}

function formatSessionTime(timestamp: number): string {
  const date = new Date(timestamp)
  const now = new Date()
  if (date.toDateString() === now.toDateString()) {
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  }
  return date.toLocaleDateString([], { month: '2-digit', day: '2-digit' })
}

function upsertSessionSummary(
  list: AgentSessionSummary[],
  summary: AgentSessionSummary,
): AgentSessionSummary[] {
  return sortAgentSessionSummaries([summary, ...list.filter((item) => item.id !== summary.id)])
}

async function writeClipboardText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // 剪贴板 API 不可用时回退 execCommand
  }
  try {
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.setAttribute('readonly', '')
    textarea.style.position = 'fixed'
    textarea.style.opacity = '0'
    document.body.appendChild(textarea)
    textarea.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(textarea)
    return ok
  } catch {
    return false
  }
}

const EXAMPLE_PROMPTS = [
  'Summarize the current subtitle: line count, styles, timing range, and any issues.',
  'Shift all selected lines 200ms later and report how many were changed.',
  'Capture the current video frame with subtitles and check whether the subtitle text is readable.',
]

export function AgentSidebar({ bridgeRef, onClose, open = true }: AgentSidebarProps) {
  const [config, setConfig] = useState<AgentConfig>({ providers: [], models: [] })
  const [configLoaded, setConfigLoaded] = useState(false)
  const [modelId, setModelId] = useState(() => loadAgentUiState().modelId)
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [todos, setTodos] = useState<TodoItem[]>([])
  const [usage, setUsage] = useState({ inputTokens: 0, outputTokens: 0 })
  const [error, setError] = useState<string | null>(null)
  const [running, setRunning] = useState(false)
  const [composer, setComposer] = useState('')
  const [attachments, setAttachments] = useState<ImagePart[]>([])
  const [pendingQuestion, setPendingQuestion] = useState<PendingQuestion | null>(null)
  const [answerText, setAnswerText] = useState('')
  const [previewImage, setPreviewImage] = useState<ImagePart | null>(null)
  const [modelsOpen, setModelsOpen] = useState(false)
  const [sessions, setSessions] = useState<AgentSessionSummary[]>([])
  const [currentSessionId, setCurrentSessionId] = useState('')
  const [historyOpen, setHistoryOpen] = useState(false)
  const [messageMenu, setMessageMenu] = useState<{
    x: number
    y: number
    message: ChatMessage
  } | null>(null)
  const [copyNotice, setCopyNotice] = useState<string | null>(null)
  const copyNoticeTimerRef = useRef<number | null>(null)

  const sessionRef = useRef<AgentSession>(createEmptySession())
  const sessionGenRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)

  // 初始加载：配置 + 历史会话列表 + 当前会话
  useEffect(() => {
    let cancelled = false
    void (async () => {
      const [loadedConfig, loadedSessions, loadedCurrentId] = await Promise.all([
        loadAgentConfig(),
        listAgentSessions(),
        loadCurrentAgentSessionId(),
      ])
      if (cancelled) return
      setConfig(loadedConfig)
      setConfigLoaded(true)
      setSessions(loadedSessions)
      const ui = loadAgentUiState()
      const uiModel =
        ui.modelId && loadedConfig.models.some((model) => model.id === ui.modelId)
          ? ui.modelId
          : null
      const targetId =
        loadedCurrentId && loadedSessions.some((session) => session.id === loadedCurrentId)
          ? loadedCurrentId
          : (loadedSessions[0]?.id ?? null)
      const loadedSession = targetId ? await loadAgentSession(targetId) : null
      if (cancelled) return
      if (loadedSession) {
        sessionRef.current = loadedSession
        setCurrentSessionId(loadedSession.id)
        setMessages(loadedSession.messages)
        setComposer(loadedSession.draft ?? '')
        if (loadedSession.usage) setUsage(loadedSession.usage)
        const sessionModel =
          loadedSession.modelId &&
          loadedConfig.models.some((model) => model.id === loadedSession.modelId)
            ? loadedSession.modelId
            : null
        setModelId(sessionModel ?? uiModel ?? loadedConfig.models[0]?.id ?? '')
      } else {
        const empty = createEmptySession()
        sessionRef.current = empty
        setCurrentSessionId(empty.id)
        setModelId(uiModel ?? loadedConfig.models[0]?.id ?? '')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const effectiveModelId = useMemo(() => {
    if (modelId && config.models.some((model) => model.id === modelId)) return modelId
    return config.models[0]?.id ?? ''
  }, [modelId, config.models])

  useEffect(() => {
    if (!configLoaded) return
    updateAgentUiState({ modelId: effectiveModelId })
  }, [effectiveModelId, configLoaded])

  const persistSessionSnapshot = useCallback(
    (
      snapshotMessages: ChatMessage[],
      snapshotUsage: { inputTokens: number; outputTokens: number },
      snapshotModelId: string,
      updateCurrent = true,
      snapshotDraft = '',
    ) => {
      if (!snapshotMessages.length && !snapshotDraft.trim()) {
        // 空会话的草稿被清空：若此前仅因草稿而存在，移除历史记录
        if (sessionRef.current.draft) {
          const emptyId = sessionRef.current.id
          const cleared = { ...sessionRef.current }
          delete cleared.draft
          sessionRef.current = cleared
          setSessions((current) => current.filter((item) => item.id !== emptyId))
          void deleteAgentSession(emptyId).catch(() => undefined)
        }
        return
      }
      const next: AgentSession = {
        ...sessionRef.current,
        messages: snapshotMessages,
        title: sessionTitleFromMessages(snapshotMessages, snapshotDraft),
        updatedAt: Date.now(),
        modelId: snapshotModelId,
        usage: snapshotUsage,
      }
      if (snapshotDraft) next.draft = snapshotDraft
      else delete next.draft
      sessionRef.current = next
      setSessions((current) => upsertSessionSummary(current, summarizeAgentSession(next)))
      void saveAgentSession(next).catch(() => undefined)
      if (updateCurrent) void saveCurrentAgentSessionId(next.id).catch(() => undefined)
    },
    [],
  )

  // 会话自动持久化（防抖）：消息与输入框草稿都绑定到当前会话
  useEffect(() => {
    if (!configLoaded) return
    if (!messages.length && !composer.trim() && !sessionRef.current.draft) return
    const sessionId = currentSessionId
    const timer = window.setTimeout(() => {
      if (sessionRef.current.id !== sessionId) return
      persistSessionSnapshot(messages, usage, effectiveModelId, true, composer)
    }, 400)
    return () => window.clearTimeout(timer)
  }, [
    messages,
    composer,
    effectiveModelId,
    usage,
    configLoaded,
    persistSessionSnapshot,
    currentSessionId,
  ])

  useEffect(() => {
    const element = scrollRef.current
    if (element) element.scrollTop = element.scrollHeight
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- 用消息/审批/待办变化触发滚动到底部
  }, [messages, pendingQuestion, todos])

  useEffect(() => {
    return () => {
      abortRef.current?.abort()
    }
  }, [])

  const currentModel = useMemo(
    () => findModel(config, effectiveModelId),
    [config, effectiveModelId],
  )
  const currentProvider = useMemo(
    () => (currentModel ? findProvider(config, currentModel.providerId) : null),
    [config, currentModel],
  )
  const reasoningOptions = useMemo(() => {
    if (!currentModel) return []
    const meta = currentModel.model.trim() ? resolveModelMetadata(currentModel.model) : undefined
    const explicit = meta?.reasoningEfforts?.filter((value) => value.trim().length > 0)
    const options = explicit?.length
      ? explicit
      : meta?.reasoning
        ? ['minimal', 'low', 'medium', 'high']
        : ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
    const selected = currentModel.reasoningEffort?.trim()
    return selected && !options.includes(selected) ? [...options, selected] : options
  }, [currentModel])
  const estimatedTokens = useMemo(() => estimateMessagesTokens(messages), [messages])
  const contextWindow = currentModel?.contextWindow ?? DEFAULT_CONTEXT_WINDOW
  const contextPercent = Math.min(100, Math.round((estimatedTokens / contextWindow) * 100))

  const toolResults = useMemo(() => {
    const map = new Map<string, Extract<ContentPart, { type: 'tool_result' }>>()
    for (const message of messages) {
      if (message.role !== 'tool') continue
      for (const part of message.content) {
        if (part.type === 'tool_result') map.set(part.toolCallId, part)
      }
    }
    return map
  }, [messages])

  const askUserInteractive = useCallback(
    (question: string, options?: string[], signal?: AbortSignal): Promise<string> => {
      return new Promise<string>((resolve) => {
        const effectiveSignal = signal ?? abortRef.current?.signal
        let settled = false
        const finish = (answer: string) => {
          if (settled) return
          settled = true
          effectiveSignal?.removeEventListener('abort', onAbort)
          setPendingQuestion((current) => (current && current.resolve === finish ? null : current))
          resolve(answer)
        }
        const onAbort = () => finish(tPlain('(Task stopped by user)'))
        if (effectiveSignal?.aborted) {
          resolve(tPlain('(Task stopped by user)'))
          return
        }
        effectiveSignal?.addEventListener('abort', onAbort, { once: true })
        setPendingQuestion({ question, options, resolve: finish })
      })
    },
    [],
  )

  // 供 run_js 的 api.user.ask / api.todo.write 使用
  useEffect(() => {
    setAgentTodoHandler(async ({ items }) => {
      setTodos(items ?? [])
      return { ok: true, items: items ?? [] }
    })
    setAgentUserAskHandler(async ({ question, options }) => ({
      answer: await askUserInteractive(question, options),
    }))
    return () => {
      setAgentTodoHandler(null)
      setAgentUserAskHandler(null)
    }
  }, [askUserInteractive])

  const handleStop = () => {
    abortRef.current?.abort()
  }

  useEffect(() => {
    if (!messageMenu) return
    const close = () => setMessageMenu(null)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close()
    }
    window.addEventListener('click', close)
    window.addEventListener('resize', close)
    window.addEventListener('scroll', close, true)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('resize', close)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [messageMenu])

  useEffect(
    () => () => {
      if (copyNoticeTimerRef.current !== null) {
        window.clearTimeout(copyNoticeTimerRef.current)
      }
    },
    [],
  )

  const openMessageMenu = (event: ReactMouseEvent<HTMLDivElement>, message: ChatMessage) => {
    event.preventDefault()
    event.stopPropagation()
    const menuWidth = 190
    const menuHeight = 78
    const x = Math.min(Math.max(8, event.clientX), Math.max(8, window.innerWidth - menuWidth - 8))
    const y = Math.min(Math.max(8, event.clientY), Math.max(8, window.innerHeight - menuHeight - 8))
    setMessageMenu({ x, y, message })
  }

  const handleCopyText = async (text: string) => {
    const ok = await writeClipboardText(text)
    if (!ok) {
      setError(tPlain('Failed to copy'))
      return
    }
    setCopyNotice(tPlain('Copied'))
    if (copyNoticeTimerRef.current !== null) {
      window.clearTimeout(copyNoticeTimerRef.current)
    }
    copyNoticeTimerRef.current = window.setTimeout(() => {
      setCopyNotice(null)
      copyNoticeTimerRef.current = null
    }, 1600)
  }

  const handlePasteImages = async (files: File[]) => {
    if (!files.length) return
    const parts = (
      await Promise.all(
        files.slice(0, MAX_PENDING_IMAGES).map((file) => clipboardImageToPart(file)),
      )
    ).filter((part): part is ImagePart => part !== null)
    if (!parts.length) return
    setAttachments((current) => [...current, ...parts].slice(0, MAX_PENDING_IMAGES))
  }

  const handleSend = async (overrideText?: string) => {
    const text = (overrideText ?? composer).trim()
    const pendingImages = overrideText === undefined ? attachments : []
    if ((!text && pendingImages.length === 0) || running) return
    const bridge = bridgeRef.current
    if (!bridge) {
      setError(tPlain('Agent bridge is not ready'))
      return
    }
    if (!currentModel || !currentProvider) {
      setError(tPlain('Please configure and select a model first'))
      setModelsOpen(true)
      return
    }
    if (pendingImages.length > 0 && currentModel.supportsVision === false) {
      setError(tPlain('The selected model does not support image input'))
      return
    }
    const content: ContentPart[] = []
    if (text) content.push({ type: 'text', text })
    for (const image of pendingImages) content.push({ type: 'image', image })
    const userMessage: ChatMessage = {
      id: makeId('user'),
      role: 'user',
      content,
      createdAt: Date.now(),
    }
    const nextMessages = [...messages, userMessage]
    const generation = sessionGenRef.current
    setMessages(nextMessages)
    if (overrideText === undefined) {
      setComposer('')
      setAttachments([])
      const cleared = { ...sessionRef.current }
      delete cleared.draft
      sessionRef.current = cleared
    }
    setError(null)
    setRunning(true)
    const controller = new AbortController()
    abortRef.current = controller
    try {
      const result = await runAgentLoop({
        messages: nextMessages,
        config,
        modelId: currentModel.id,
        bridge,
        signal: controller.signal,
        onMessages: (next) => {
          if (generation === sessionGenRef.current) setMessages(next)
        },
        runJs: (code, timeoutMs, signal) => runJsInPage(bridge, code, { timeoutMs, signal }),
        todoWrite: async (items) => {
          const response = await bridge.todo.write({ items })
          if (generation === sessionGenRef.current) setTodos(items)
          return response
        },
        askUser: (question, options) => askUserInteractive(question, options, controller.signal),
        onUsage: (nextUsage) => {
          if (generation === sessionGenRef.current) setUsage(nextUsage)
        },
      })
      if (generation !== sessionGenRef.current) return
      setMessages(result.messages)
      if (result.stopReason === 'error' || result.stopReason === 'max_steps') {
        setError(result.error ?? tPlain('Agent run failed'))
      } else if (result.stopReason === 'cancelled') {
        setError(tPlain('Stopped'))
      }
    } catch (caught) {
      if (generation !== sessionGenRef.current) return
      const message = caught instanceof Error ? caught.message : String(caught)
      setError(message)
      logError('agent', `Agent run failed: ${message}`)
    } finally {
      if (abortRef.current === controller) abortRef.current = null
      if (generation === sessionGenRef.current) {
        setRunning(false)
        setPendingQuestion(null)
      }
    }
  }

  const handleNewSession = () => {
    persistSessionSnapshot(messages, usage, effectiveModelId, false, composer)
    sessionGenRef.current += 1
    abortRef.current?.abort()
    abortRef.current = null
    setRunning(false)
    const empty = createEmptySession()
    sessionRef.current = empty
    setCurrentSessionId(empty.id)
    setMessages([])
    setTodos([])
    setUsage({ inputTokens: 0, outputTokens: 0 })
    setError(null)
    setComposer('')
    setAttachments([])
    setPendingQuestion(null)
    setPreviewImage(null)
    setHistoryOpen(false)
  }

  const handleSwitchSession = async (id: string) => {
    if (id === sessionRef.current.id) {
      setHistoryOpen(false)
      return
    }
    persistSessionSnapshot(messages, usage, effectiveModelId, false, composer)
    const generation = ++sessionGenRef.current
    abortRef.current?.abort()
    abortRef.current = null
    setRunning(false)
    setPendingQuestion(null)
    const target = await loadAgentSession(id)
    if (generation !== sessionGenRef.current) return
    if (!target) {
      setError(tPlain('Conversation not found'))
      return
    }
    sessionRef.current = target
    setCurrentSessionId(target.id)
    setMessages(target.messages)
    setUsage(target.usage ?? { inputTokens: 0, outputTokens: 0 })
    setTodos([])
    setError(null)
    setComposer(target.draft ?? '')
    setAttachments([])
    setPreviewImage(null)
    setHistoryOpen(false)
    if (target.modelId && config.models.some((model) => model.id === target.modelId)) {
      setModelId(target.modelId)
      updateAgentUiState({ modelId: target.modelId })
    }
    void saveCurrentAgentSessionId(target.id).catch(() => undefined)
  }

  const handleDeleteSession = (id: string) => {
    const deletingCurrent = id === sessionRef.current.id
    if (deletingCurrent) {
      sessionGenRef.current += 1
      abortRef.current?.abort()
      abortRef.current = null
      setRunning(false)
      setPendingQuestion(null)
      const empty = createEmptySession()
      sessionRef.current = empty
      setCurrentSessionId(empty.id)
      setMessages([])
      setTodos([])
      setUsage({ inputTokens: 0, outputTokens: 0 })
      setError(null)
      setComposer('')
      setAttachments([])
      setPreviewImage(null)
      void saveCurrentAgentSessionId(null).catch(() => undefined)
    }
    setSessions((current) => current.filter((item) => item.id !== id))
    void deleteAgentSession(id).catch(() => undefined)
  }

  const handleSaveConfig = (nextConfig: AgentConfig, nextModelId: string) => {
    setConfig(nextConfig)
    void saveAgentConfig(nextConfig).catch((caught: unknown) => {
      logError(
        'agent',
        `Failed to save model settings: ${caught instanceof Error ? caught.message : String(caught)}`,
      )
    })
    const resolved =
      nextModelId && nextConfig.models.some((model) => model.id === nextModelId)
        ? nextModelId
        : nextConfig.models.some((model) => model.id === effectiveModelId)
          ? effectiveModelId
          : (nextConfig.models[0]?.id ?? '')
    setModelId(resolved)
    updateAgentUiState({ modelId: resolved })
  }

  const handleModelSelect = (value: string) => {
    if (value === '__manage__') {
      setModelsOpen(true)
      return
    }
    setModelId(value)
    updateAgentUiState({ modelId: value })
  }

  const handleReasoningEffortChange = (value: string) => {
    if (!currentModel) return
    const nextConfig: AgentConfig = {
      ...config,
      models: config.models.map((model) =>
        model.id === currentModel.id ? { ...model, reasoningEffort: value || undefined } : model,
      ),
    }
    handleSaveConfig(nextConfig, effectiveModelId)
  }

  function buildToolResultsMap(list: ChatMessage[]) {
    const map = new Map<string, Extract<ContentPart, { type: 'tool_result' }>>()
    for (const message of list) {
      if (message.role !== 'tool') continue
      for (const part of message.content) {
        if (part.type === 'tool_result') map.set(part.toolCallId, part)
      }
    }
    return map
  }

  function renderToolCall(
    part: Extract<ContentPart, { type: 'tool_call' }>,
    resultsMap: Map<string, Extract<ContentPart, { type: 'tool_result' }>>,
  ) {
    const result = resultsMap.get(part.id)
    const status = result
      ? result.pending
        ? 'running'
        : result.isError
          ? 'error'
          : 'ok'
      : running
        ? 'running'
        : 'pending'
    const statusLabel =
      status === 'running'
        ? tPlain('Running…')
        : status === 'ok'
          ? tPlain('Done')
          : status === 'error'
            ? tPlain('Failed')
            : tPlain('Not executed')
    return (
      <ToolCallCard
        key={part.id}
        name={part.name}
        argumentsText={part.arguments}
        status={status}
        statusLabel={statusLabel}
        result={result}
        onPreviewImage={setPreviewImage}
        renderNested={(nested) => renderMessageList(nested)}
      />
    )
  }

  function renderMessageList(
    list: ChatMessage[],
    resultsMap?: Map<string, Extract<ContentPart, { type: 'tool_result' }>>,
  ): ReactNode {
    const map = resultsMap ?? buildToolResultsMap(list)
    return list.map((message, index) => {
      const key = message.id ?? `msg-${index}`
      if (message.role === 'system') {
        if (message.meta?.kind === 'intro') {
          return (
            <details className="agent-intro-card" key={key}>
              <summary>{tPlain('Agent guide injected (once per task)')}</summary>
              <pre>{textOfMessage(message)}</pre>
            </details>
          )
        }
        if (message.meta?.kind === 'compressed') {
          return (
            <details className="agent-system-note" key={key}>
              <summary>{tPlain('Earlier conversation summary')}</summary>
              <pre>{textOfMessage(message)}</pre>
            </details>
          )
        }
        return null
      }
      if (message.role === 'tool') return null
      if (message.role === 'user') {
        const userText = textOfMessage(message)
        const userImages = imagesOfMessage(message)
        return (
          <div
            className="agent-message user"
            key={key}
            onContextMenu={(event) => openMessageMenu(event, message)}
          >
            {userImages.length > 0 && (
              <div className="agent-message-images">
                {userImages.map((image, imageIndex) => (
                  <button
                    key={`${key}-img${imageIndex}`}
                    className="agent-message-image-button"
                    onClick={() => setPreviewImage(image)}
                    title={tPlain('Click to enlarge')}
                  >
                    <img src={imageToDataUrl(image)} alt={tPlain('Pasted image')} />
                  </button>
                ))}
              </div>
            )}
            {userText && (
              <div className="agent-bubble">
                <Markdown text={userText} />
              </div>
            )}
          </div>
        )
      }
      return (
        <div
          className="agent-message assistant"
          key={key}
          onContextMenu={(event) => openMessageMenu(event, message)}
        >
          {message.content.map((part, partIndex) => {
            if (part.type === 'reasoning') {
              return (
                <details className="agent-reasoning" key={`${key}-r${partIndex}`}>
                  <summary>{tPlain('Thinking')}</summary>
                  <div className="agent-reasoning-body">{part.text}</div>
                </details>
              )
            }
            if (part.type === 'text') {
              return (
                <div className="agent-bubble" key={`${key}-t${partIndex}`}>
                  <Markdown text={part.text} />
                </div>
              )
            }
            if (part.type === 'tool_call') return renderToolCall(part, map)
            return null
          })}
        </div>
      )
    })
  }

  return (
    <aside
      className={`agent-sidebar${open ? '' : ' closed'}`}
      tabIndex={-1}
      aria-label={tPlain('AI Agent')}
      aria-hidden={!open}
    >
      <header className="agent-header">
        <div className="agent-title">
          <Sparkles size={15} />
          <strong>AI Agent</strong>
        </div>
        <button
          className="agent-icon-button"
          onClick={() => setHistoryOpen((value) => !value)}
          title={tPlain('Chat history')}
          aria-label={tPlain('Chat history')}
        >
          <History size={15} />
        </button>
        <button
          className="agent-icon-button"
          onClick={handleNewSession}
          title={tPlain('New chat')}
          aria-label={tPlain('New chat')}
        >
          <Plus size={15} />
        </button>
        <button
          className="agent-icon-button"
          onClick={() => setModelsOpen(true)}
          title={tPlain('Model settings')}
          aria-label={tPlain('Model settings')}
        >
          <Settings size={15} />
        </button>
        <button
          className="agent-icon-button"
          onClick={onClose}
          title={tPlain('Close')}
          aria-label={tPlain('Close')}
        >
          <X size={15} />
        </button>
      </header>

      {historyOpen && (
        <>
          <div className="agent-history-backdrop" onClick={() => setHistoryOpen(false)} />
          <div className="agent-history-panel" role="dialog" aria-label={tPlain('Chat history')}>
            <div className="agent-history-head">
              <strong>{tPlain('Chat history')}</strong>
              <button
                className="agent-icon-button"
                onClick={() => setHistoryOpen(false)}
                title={tPlain('Close')}
                aria-label={tPlain('Close')}
              >
                <X size={13} />
              </button>
            </div>
            <div className="agent-history-list">
              {sessions.length === 0 ? (
                <div className="agent-history-empty">{tPlain('No conversations yet')}</div>
              ) : (
                sessions.map((session) => (
                  <div
                    key={session.id}
                    className={`agent-history-item${session.id === currentSessionId ? ' active' : ''}`}
                  >
                    <button
                      className="agent-history-open"
                      onClick={() => void handleSwitchSession(session.id)}
                      title={session.title || tPlain('New chat')}
                    >
                      <span className="agent-history-title">
                        {session.title || tPlain('New chat')}
                      </span>
                      <span className="agent-history-meta">
                        {formatSessionTime(session.updatedAt)} · {session.messageCount}{' '}
                        {tPlain('messages')}
                      </span>
                    </button>
                    <button
                      className="agent-history-delete"
                      onClick={(event) => {
                        event.stopPropagation()
                        handleDeleteSession(session.id)
                      }}
                      title={tPlain('Delete chat')}
                      aria-label={tPlain('Delete chat')}
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </>
      )}

      <div className="agent-messages" ref={scrollRef}>
        {configLoaded && config.models.length === 0 && (
          <div className="agent-empty">
            <Sparkles size={22} />
            <h3>{tPlain('Configure a model to start')}</h3>
            <p>
              {tPlain(
                'Add a provider and model. Requests go directly from your browser to the provider API; API keys are stored only in this browser.',
              )}
            </p>
            <button className="dialog-button primary" onClick={() => setModelsOpen(true)}>
              {tPlain('Model settings')}
            </button>
          </div>
        )}
        {configLoaded && config.models.length > 0 && messages.length === 0 && (
          <div className="agent-empty">
            <Sparkles size={22} />
            <h3>{tPlain('What should I do in Aegisub?')}</h3>
            <p>
              {tPlain(
                'I can edit subtitles through low-level APIs, control video/audio time, inspect timecodes and keyframes, capture screenshots, manage VFS files, run Lua automation and JS scripts.',
              )}
            </p>
            <div className="agent-examples">
              {EXAMPLE_PROMPTS.map((prompt) => (
                <button
                  key={prompt}
                  className="agent-example"
                  onClick={() => setComposer(tPlain(prompt))}
                >
                  {tPlain(prompt)}
                </button>
              ))}
            </div>
          </div>
        )}

        {todos.length > 0 && (
          <div className="agent-todo-card">
            <strong>{tPlain('Todo')}</strong>
            <ul>
              {todos.map((item, index) => (
                <li key={index} className={item.status ?? 'pending'}>
                  {item.status === 'completed' ? (
                    <CheckCircle2 size={13} />
                  ) : item.status === 'in_progress' ? (
                    <Loader2 size={13} className="spin" />
                  ) : (
                    <Circle size={13} />
                  )}
                  <span>{item.content}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {renderMessageList(messages, toolResults)}

        {running && (
          <div className="agent-running">
            <Loader2 size={14} className="spin" /> {tPlain('Agent is working…')}
          </div>
        )}
      </div>

      {error && (
        <div className="agent-error" role="alert">
          <AlertTriangle size={14} />
          <span>{error}</span>
          <button
            className="agent-icon-button"
            onClick={() => setError(null)}
            aria-label={tPlain('Dismiss')}
            title={tPlain('Dismiss')}
          >
            <X size={12} />
          </button>
        </div>
      )}

      {pendingQuestion && (
        <div className="agent-question-card">
          <div className="agent-card-title">
            <strong>{tPlain('Agent asks')}</strong>
          </div>
          <p>{pendingQuestion.question}</p>
          {pendingQuestion.options && pendingQuestion.options.length > 0 && (
            <div className="agent-question-options">
              {pendingQuestion.options.map((option) => (
                <button
                  key={option}
                  className="dialog-button"
                  onClick={() => {
                    setAnswerText('')
                    pendingQuestion.resolve(option)
                  }}
                >
                  {option}
                </button>
              ))}
            </div>
          )}
          <form
            className="agent-question-form"
            onSubmit={(event) => {
              event.preventDefault()
              const value = answerText.trim()
              if (!value) return
              setAnswerText('')
              pendingQuestion.resolve(value)
            }}
          >
            <input
              value={answerText}
              onChange={(event) => setAnswerText(event.target.value)}
              placeholder={tPlain('Type your answer…')}
              autoFocus
            />
            <button className="dialog-button primary" type="submit">
              {tPlain('Send answer')}
            </button>
          </form>
        </div>
      )}

      <div className="agent-composer">
        {attachments.length > 0 && (
          <div className="agent-composer-attachments">
            {attachments.map((image, index) => (
              <div className="agent-composer-attachment" key={`${image.mimeType}-${index}`}>
                <img
                  src={imageToDataUrl(image)}
                  alt={tPlain('Pasted image')}
                  onClick={() => setPreviewImage(image)}
                />
                <button
                  className="agent-composer-attachment-remove"
                  onClick={() =>
                    setAttachments((current) =>
                      current.filter((_, itemIndex) => itemIndex !== index),
                    )
                  }
                  title={tPlain('Remove image')}
                  aria-label={tPlain('Remove image')}
                >
                  <X size={10} />
                </button>
              </div>
            ))}
          </div>
        )}
        <textarea
          className="agent-input"
          value={composer}
          rows={2}
          placeholder={tPlain('Give the Agent a task… (Enter to send, Shift+Enter for newline)')}
          onChange={(event) => setComposer(event.target.value)}
          onPaste={(event) => {
            const files = imageFilesFromClipboard(event.clipboardData)
            if (!files.length) return
            event.preventDefault()
            void handlePasteImages(files)
          }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault()
              void handleSend()
            }
          }}
          disabled={running}
        />
        <div className="agent-composer-row">
          <select
            className="agent-model-select"
            value={effectiveModelId}
            onChange={(event) => handleModelSelect(event.target.value)}
            aria-label={tPlain('Model')}
            disabled={running}
            title={
              currentProvider ? `${currentProvider.name} · ${currentModel?.model ?? ''}` : undefined
            }
          >
            {config.models.length === 0 && (
              <option value="">{tPlain('No model configured')}</option>
            )}
            {config.providers.map((provider) => {
              const models = config.models.filter((model) => model.providerId === provider.id)
              if (!models.length) return null
              return (
                <optgroup key={provider.id} label={provider.name || tPlain('Unnamed provider')}>
                  {models.map((model) => (
                    <option key={model.id} value={model.id}>
                      {model.label || model.model}
                    </option>
                  ))}
                </optgroup>
              )
            })}
            {config.models.length > 0 &&
              !config.models.some((model) => model.id === effectiveModelId) && (
                <option value="">{tPlain('Select model')}</option>
              )}
            <option value="__manage__">{tPlain('Manage models…')}</option>
          </select>
          <select
            className="agent-reasoning-select"
            value={currentModel?.reasoningEffort ?? ''}
            onChange={(event) => handleReasoningEffortChange(event.target.value)}
            aria-label={tPlain('Reasoning effort')}
            title={tPlain('Reasoning effort')}
            disabled={running || !currentModel}
          >
            <option value="">{tPlain('Provider default')}</option>
            {reasoningOptions.map((effort) => (
              <option key={effort} value={effort}>
                {effort}
              </option>
            ))}
          </select>
          <span
            className="agent-context-info"
            title={tPlain('Estimated context usage and accumulated token usage')}
          >
            ~{Math.round(estimatedTokens / 1000)}k/{Math.round(contextWindow / 1000)}k (
            {contextPercent}%) · ↑{usage.inputTokens} ↓{usage.outputTokens}
          </span>
          {running ? (
            <button
              className="agent-send-button stop"
              onClick={handleStop}
              title={tPlain('Stop')}
              aria-label={tPlain('Stop')}
            >
              <Square size={14} />
            </button>
          ) : (
            <button
              className="agent-send-button"
              onClick={() => void handleSend()}
              disabled={(!composer.trim() && attachments.length === 0) || !currentModel}
              title={tPlain('Send')}
              aria-label={tPlain('Send')}
            >
              <Send size={14} />
            </button>
          )}
        </div>
      </div>

      {copyNotice && (
        <div className="agent-copy-toast" role="status">
          {copyNotice}
        </div>
      )}

      {messageMenu && (
        <div
          className="agent-message-menu"
          style={{ left: messageMenu.x, top: messageMenu.y }}
          role="menu"
          onContextMenu={(event) => event.preventDefault()}
        >
          <button
            className="agent-message-menu-item"
            role="menuitem"
            onClick={() => {
              const text = formatConversationForCopy(messages)
              setMessageMenu(null)
              void handleCopyText(text)
            }}
          >
            <Copy size={13} /> {tPlain('Copy full conversation')}
          </button>
          <button
            className="agent-message-menu-item"
            role="menuitem"
            onClick={() => {
              const text = formatFullLogForCopy(messages, error)
              setMessageMenu(null)
              void handleCopyText(text)
            }}
          >
            <FileText size={13} /> {tPlain('Copy full log')}
          </button>
          <button
            className="agent-message-menu-item"
            role="menuitem"
            onClick={() => {
              const text = formatMessageContentForCopy(messageMenu.message)
              setMessageMenu(null)
              void handleCopyText(text)
            }}
          >
            <Copy size={13} /> {tPlain('Copy this message')}
          </button>
        </div>
      )}

      {previewImage && (
        <div
          className="agent-image-lightbox"
          role="dialog"
          aria-label={tPlain('Screenshot preview')}
          onClick={() => setPreviewImage(null)}
        >
          <img
            src={`data:${previewImage.mimeType};base64,${previewImage.data}`}
            alt={tPlain('Screenshot preview')}
          />
          <button
            className="dialog-button"
            onClick={(event) => {
              event.stopPropagation()
              setPreviewImage(null)
            }}
          >
            {tPlain('Close')}
          </button>
        </div>
      )}

      {modelsOpen && (
        <ModelManagerDialog
          config={config}
          currentModelId={effectiveModelId}
          onClose={() => setModelsOpen(false)}
          onSave={handleSaveConfig}
        />
      )}
    </aside>
  )
}

function audioToDataUrl(audio: AudioPart): string {
  return `data:${audio.mimeType};base64,${audio.data}`
}

function formatAudioInfo(audio: AudioPart): string {
  const parts: string[] = []
  if (audio.durationMs !== undefined) parts.push(`${(audio.durationMs / 1000).toFixed(2)}s`)
  if (audio.sampleRate) {
    const khz = audio.sampleRate / 1000
    parts.push(`${Number.isInteger(khz) ? khz : khz.toFixed(1)}kHz`)
  }
  if (audio.channels) parts.push(audio.channels === 1 ? 'mono' : `${audio.channels}ch`)
  return parts.join(' · ')
}

interface ToolCallCardProps {
  name: string
  argumentsText: string
  status: 'running' | 'ok' | 'error' | 'pending'
  statusLabel: string
  result?: Extract<ContentPart, { type: 'tool_result' }>
  onPreviewImage: (image: ImagePart) => void
  renderNested?: (messages: ChatMessage[]) => ReactNode
}

function ToolCallCard({
  name,
  argumentsText,
  status,
  statusLabel,
  result,
  onPreviewImage,
  renderNested,
}: ToolCallCardProps) {
  const hasNested = Boolean(result?.subagentMessages?.length)
  const [openOverride, setOpenOverride] = useState<boolean | null>(null)
  const open = openOverride ?? (status === 'error' || hasNested)
  const audios = result?.audios?.length ? result.audios : (result?.preservedAudios ?? [])
  return (
    <div className={`agent-tool-card ${status}`}>
      <button
        className="agent-tool-head"
        onClick={() => setOpenOverride(!open)}
        aria-expanded={open}
      >
        <ChevronRight size={14} className={open ? 'agent-chevron open' : 'agent-chevron'} />
        {status === 'running' ? (
          <Loader2 size={14} className="spin" />
        ) : status === 'ok' ? (
          <CheckCircle2 size={14} />
        ) : status === 'error' ? (
          <AlertTriangle size={14} />
        ) : (
          <Wrench size={14} />
        )}
        <span className="agent-tool-name">{name}</span>
        <span className="agent-tool-status">{statusLabel}</span>
      </button>
      {audios.length > 0 && (
        <div className="agent-tool-audios">
          {audios.map((audio, index) => {
            const info = formatAudioInfo(audio)
            return (
              <div
                className="agent-tool-audio"
                key={`${index}-${audio.mimeType}-${audio.durationMs ?? 0}-${audio.data.length}`}
              >
                <div className="agent-tool-audio-head">
                  <span>
                    {tPlain('Extracted audio clip')}
                    {audios.length > 1 ? ` ${index + 1}` : ''}
                  </span>
                  {info && <span className="agent-tool-audio-meta">{info}</span>}
                </div>
                <audio controls preload="metadata" src={audioToDataUrl(audio)} />
              </div>
            )
          })}
        </div>
      )}
      {open && (
        <div className="agent-tool-body">
          <div className="agent-tool-label">{tPlain('Arguments')}</div>
          <pre>{truncateDisplay(prettyArguments(argumentsText), 6000)}</pre>
          {hasNested && result?.subagentMessages && renderNested && (
            <>
              <div className="agent-tool-label">{tPlain('Subagent steps')}</div>
              <div className="agent-subagent-transcript">
                {renderNested(result.subagentMessages)}
              </div>
            </>
          )}
          {result && !result.pending && (
            <>
              <div className="agent-tool-label">{tPlain('Result')}</div>
              <pre>{truncateDisplay(result.content, 12000)}</pre>
              {result.images && result.images.length > 0 && (
                <div className="agent-tool-images">
                  {result.images.map((image, index) => (
                    <button
                      key={index}
                      className="agent-tool-image-button"
                      onClick={() => onPreviewImage(image)}
                      title={tPlain('Click to enlarge')}
                    >
                      <img
                        src={`data:${image.mimeType};base64,${image.data}`}
                        alt={tPlain('Screenshot')}
                      />
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
}

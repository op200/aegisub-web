/**
 * Agent 持久化：
 * - IndexedDB 主库 v6 `agent` store：供应商/模型配置（key 'config'）、历史会话列表
 *   （key 'session:index'）、每个会话（key 'session:<id>'，含输入框草稿 draft）与当前会话 id（key 'session:currentId'）。
 *   旧版单会话 key 'session:current' 会在首次读取时自动迁移到历史记录。
 *   API Key 只存本机 IndexedDB，不进 VFS / config.json。
 * - localStorage：侧栏开关、宽度、当前模型选择等 UI 偏好（同步读，避免首帧闪烁）。
 */
import { openMainDatabase } from '../storage/db'
import {
  DEFAULT_AGENT_UI_STATE,
  type AgentConfig,
  type AgentUiState,
  type ChatMessage,
} from './types'

const STORE_NAME = 'agent'
const CONFIG_KEY = 'config'
const SESSION_PREFIX = 'session:'
const SESSION_INDEX_KEY = 'session:index'
const CURRENT_SESSION_KEY = 'session:currentId'
/** 旧版单会话持久化 key（仅用于迁移） */
const LEGACY_SESSION_KEY = 'session:current'
const UI_STATE_KEY = 'aegisub.agent.ui'

export interface AgentSession {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  messages: ChatMessage[]
  modelId?: string
  usage?: { inputTokens: number; outputTokens: number }
  /** 输入框中尚未发送的草稿文本（按会话持久化与恢复） */
  draft?: string
}

export interface AgentSessionSummary {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  modelId?: string
  messageCount: number
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function withAgentStore<T>(
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const database = await openMainDatabase()
  try {
    const transaction = database.transaction(STORE_NAME, mode)
    const completed = new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
    const result = await requestToPromise(action(transaction.objectStore(STORE_NAME)))
    await completed
    return result
  } finally {
    database.close()
  }
}

async function withAgentStoreAction<T>(
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => Promise<T>,
): Promise<T> {
  const database = await openMainDatabase()
  try {
    const transaction = database.transaction(STORE_NAME, mode)
    const completed = new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
    const result = await action(transaction.objectStore(STORE_NAME))
    await completed
    return result
  } finally {
    database.close()
  }
}

function isAgentSession(value: unknown): value is AgentSession {
  if (!value || typeof value !== 'object') return false
  const session = value as Partial<AgentSession>
  return typeof session.id === 'string' && Array.isArray(session.messages)
}

export function normalizeAgentSession(raw: AgentSession): AgentSession {
  const now = Date.now()
  return {
    id: raw.id,
    title: typeof raw.title === 'string' ? raw.title : '',
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : now,
    messages: raw.messages,
    ...(raw.modelId ? { modelId: raw.modelId } : {}),
    ...(raw.usage ? { usage: raw.usage } : {}),
    ...(typeof raw.draft === 'string' && raw.draft.length ? { draft: raw.draft } : {}),
  }
}

function isSessionSummary(value: unknown): value is AgentSessionSummary {
  if (!value || typeof value !== 'object') return false
  const summary = value as Partial<AgentSessionSummary>
  return typeof summary.id === 'string' && typeof summary.updatedAt === 'number'
}

function normalizeSessionSummary(raw: AgentSessionSummary): AgentSessionSummary {
  return {
    id: raw.id,
    title: typeof raw.title === 'string' ? raw.title : '',
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : raw.updatedAt,
    updatedAt: raw.updatedAt,
    messageCount: typeof raw.messageCount === 'number' ? raw.messageCount : 0,
    ...(raw.modelId ? { modelId: raw.modelId } : {}),
  }
}

function sessionKey(id: string): string {
  return `${SESSION_PREFIX}${id}`
}

export function summarizeAgentSession(session: AgentSession): AgentSessionSummary {
  return {
    id: session.id,
    title: session.title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messageCount: session.messages.length,
    ...(session.modelId ? { modelId: session.modelId } : {}),
  }
}

export function sortAgentSessionSummaries(sessions: AgentSessionSummary[]): AgentSessionSummary[] {
  return [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)
}

export function emptyAgentConfig(): AgentConfig {
  return { providers: [], models: [] }
}

export async function loadAgentConfig(): Promise<AgentConfig> {
  try {
    const stored = await withAgentStore<AgentConfig | undefined>('readonly', (store) =>
      store.get(CONFIG_KEY),
    )
    if (!stored || !Array.isArray(stored.providers) || !Array.isArray(stored.models)) {
      return emptyAgentConfig()
    }
    return stored
  } catch {
    return emptyAgentConfig()
  }
}

export async function saveAgentConfig(config: AgentConfig): Promise<void> {
  await withAgentStore('readwrite', (store) => store.put(config, CONFIG_KEY))
}

export async function listAgentSessions(): Promise<AgentSessionSummary[]> {
  try {
    return await withAgentStoreAction('readwrite', async (store) => {
      const storedIndex = await requestToPromise(store.get(SESSION_INDEX_KEY))
      if (Array.isArray(storedIndex)) {
        return sortAgentSessionSummaries(
          storedIndex.filter(isSessionSummary).map(normalizeSessionSummary),
        )
      }
      const legacy = await requestToPromise(store.get(LEGACY_SESSION_KEY))
      if (!isAgentSession(legacy)) {
        await requestToPromise(store.put([], SESSION_INDEX_KEY))
        return []
      }
      const session = normalizeAgentSession(legacy)
      const summary = summarizeAgentSession(session)
      await requestToPromise(store.put(session, sessionKey(session.id)))
      await requestToPromise(store.put([summary], SESSION_INDEX_KEY))
      await requestToPromise(store.put(session.id, CURRENT_SESSION_KEY))
      await requestToPromise(store.delete(LEGACY_SESSION_KEY))
      return [summary]
    })
  } catch {
    return []
  }
}

export async function loadAgentSession(id: string): Promise<AgentSession | null> {
  try {
    const stored = await withAgentStore<AgentSession | undefined>('readonly', (store) =>
      store.get(sessionKey(id)),
    )
    return isAgentSession(stored) ? normalizeAgentSession(stored) : null
  } catch {
    return null
  }
}

export async function saveAgentSession(session: AgentSession): Promise<void> {
  const normalized = normalizeAgentSession(session)
  await withAgentStoreAction('readwrite', async (store) => {
    const storedIndex = await requestToPromise(store.get(SESSION_INDEX_KEY))
    const index = Array.isArray(storedIndex)
      ? storedIndex.filter(isSessionSummary).map(normalizeSessionSummary)
      : []
    const summary = summarizeAgentSession(normalized)
    const nextIndex = sortAgentSessionSummaries([
      summary,
      ...index.filter((item) => item.id !== summary.id),
    ])
    await requestToPromise(store.put(normalized, sessionKey(normalized.id)))
    await requestToPromise(store.put(nextIndex, SESSION_INDEX_KEY))
  })
}

export async function deleteAgentSession(id: string): Promise<void> {
  await withAgentStoreAction('readwrite', async (store) => {
    const storedIndex = await requestToPromise(store.get(SESSION_INDEX_KEY))
    const index = Array.isArray(storedIndex)
      ? storedIndex.filter(isSessionSummary).map(normalizeSessionSummary)
      : []
    await requestToPromise(store.delete(sessionKey(id)))
    await requestToPromise(
      store.put(
        index.filter((item) => item.id !== id),
        SESSION_INDEX_KEY,
      ),
    )
    const current = await requestToPromise(store.get(CURRENT_SESSION_KEY))
    if (current === id) await requestToPromise(store.delete(CURRENT_SESSION_KEY))
  })
}

export async function loadCurrentAgentSessionId(): Promise<string | null> {
  try {
    const value = await withAgentStore<string | undefined>('readonly', (store) =>
      store.get(CURRENT_SESSION_KEY),
    )
    return typeof value === 'string' ? value : null
  } catch {
    return null
  }
}

export async function saveCurrentAgentSessionId(id: string | null): Promise<void> {
  await withAgentStoreAction('readwrite', async (store) => {
    if (id) await requestToPromise(store.put(id, CURRENT_SESSION_KEY))
    else await requestToPromise(store.delete(CURRENT_SESSION_KEY))
  })
}

/** 兼容旧调用：清空旧版单会话 key（历史会话请使用 deleteAgentSession） */
export async function clearAgentSession(): Promise<void> {
  await withAgentStore('readwrite', (store) => store.delete(LEGACY_SESSION_KEY))
}

export function loadAgentUiState(): AgentUiState {
  try {
    const raw = localStorage.getItem(UI_STATE_KEY)
    if (!raw) return { ...DEFAULT_AGENT_UI_STATE }
    const parsed = JSON.parse(raw) as Partial<AgentUiState>
    return {
      open: typeof parsed.open === 'boolean' ? parsed.open : DEFAULT_AGENT_UI_STATE.open,
      width: typeof parsed.width === 'number' ? parsed.width : DEFAULT_AGENT_UI_STATE.width,
      modelId: typeof parsed.modelId === 'string' ? parsed.modelId : DEFAULT_AGENT_UI_STATE.modelId,
    }
  } catch {
    return { ...DEFAULT_AGENT_UI_STATE }
  }
}

export function saveAgentUiState(state: AgentUiState): void {
  try {
    localStorage.setItem(UI_STATE_KEY, JSON.stringify(state))
  } catch {
    // localStorage 不可用时仅保留内存状态
  }
}

export function updateAgentUiState(patch: Partial<AgentUiState>): AgentUiState {
  const next = { ...loadAgentUiState(), ...patch }
  saveAgentUiState(next)
  return next
}

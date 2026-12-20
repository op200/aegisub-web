/**
 * 当前字幕会话的自动持久化（独立于定时自动保存 AUTOSAVE 文件）。
 *
 * 每次文档/选区变化后防抖写入 IndexedDB `session` store，刷新或重新打开页面时
 * 自动恢复当前文档、未保存标记、选区以及少量撤销/重做快照（默认最多 6 条，
 * 即 5 步可撤回），避免会话恢复只重开 MRU 中的原始文件导致修改丢失。
 */
import type { CoreHistorySnapshot, SubtitleDocument } from '../core/types'
import { openMainDatabase } from './db'

/** 每栈最多持久化的快照条数（含当前状态，故可跨启动撤回 5 步） */
export const SESSION_HISTORY_LIMIT = 6

export interface StoredSession {
  version: 1
  updatedAt: number
  document: SubtitleDocument
  history: CoreHistorySnapshot
  dirty: boolean
  selected: string[]
  activeId: string | null
  textSelection: { pos: number; start: number; end: number }
  autosavedRevision?: number
}

const STORE = 'session'
const KEY = 'current'

export async function loadSession(): Promise<StoredSession | null> {
  try {
    const database = await openMainDatabase()
    try {
      const session = await new Promise<StoredSession | undefined>((resolve, reject) => {
        const request = database.transaction(STORE).objectStore(STORE).get(KEY)
        request.onsuccess = () => resolve(request.result as StoredSession | undefined)
        request.onerror = () => reject(request.error)
      })
      if (!session || session.version !== 1 || !session.document) return null
      return session
    } finally {
      database.close()
    }
  } catch {
    return null
  }
}

export async function saveSession(session: StoredSession): Promise<void> {
  const database = await openMainDatabase()
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(STORE, 'readwrite')
      transaction.objectStore(STORE).put(session, KEY)
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error)
      transaction.onabort = () => reject(transaction.error)
    })
  } finally {
    database.close()
  }
}

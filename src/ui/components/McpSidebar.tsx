import { AlertTriangle, Check, Copy, Plug, Unplug, X } from 'lucide-react'
import { useEffect, useRef, useState, type RefObject } from 'react'

import type { AgentBridge } from '../../agent/bridge'
import {
  connectRelay,
  MCP_TOOLS,
  parseRelayConnection,
  type McpFailure,
  type McpStatus,
} from '../../agent/mcpClient'
import { executeMcpTool } from '../../agent/mcpExecutor'
import type { TodoItem } from '../../agent/types'
import type { AssistantActivityStatus } from '../assistantActivity'
import { tPlain } from '../i18n'
import { AgentQuestion, AgentTodo, useAgentQuestion } from './AgentInteraction'

const ADDRESS_KEY = 'aegisub.mcp.address'
const failures: Record<McpFailure, string> = {
  busy: 'Another editor is connected. Disconnect it first.',
  unauthorized: 'Pairing failed. Paste the line from the running relay again.',
  forbidden: 'This page or host is not allowed. Paste the line from the local relay.',
  timeout: 'The relay did not respond in time.',
  protocol: 'Unexpected relay response. Check the address and server version.',
  closed: 'Connection lost. Check the editor before retrying a change.',
  unreachable: 'Cannot connect. Check the address and start subtitle-edit-mcp relay.',
}
const statusLabels = {
  disconnected: 'Disconnected',
  connecting: 'Connecting…',
  connected: 'Connected',
}

interface McpSidebarProps {
  bridgeRef: RefObject<AgentBridge | null>
  open: boolean
  status: McpStatus
  onStatus: (value: McpStatus) => void
  onActivityStatus: (value: AssistantActivityStatus) => void
  onOpen: () => void
  onClose: () => void
}

function loadAddress() {
  try {
    return localStorage.getItem(ADDRESS_KEY) ?? ''
  } catch {
    return ''
  }
}

export function McpSidebar({
  bridgeRef,
  open,
  status,
  onStatus,
  onActivityStatus,
  onOpen,
  onClose,
}: McpSidebarProps) {
  const [address, setAddress] = useState(loadAddress)
  const [mcpUrl, setMcpUrl] = useState('')
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)
  const [lastCall, setLastCall] = useState<{ name: string; state: string } | null>(null)
  const [todos, setTodos] = useState<TodoItem[]>([])
  const { pendingQuestion, askUserInteractive } = useAgentQuestion()
  const disconnect = useRef<(() => void) | null>(null)
  const active = status !== 'disconnected'

  // Closing the panel keeps the explicit connection alive. Navigation must end it.
  useEffect(() => {
    const stop = () => disconnect.current?.()
    window.addEventListener('pagehide', stop)
    return () => {
      window.removeEventListener('pagehide', stop)
      stop()
    }
  }, [])

  function connect(connection: ReturnType<typeof parseRelayConnection>) {
    if (disconnect.current) return
    if (!connection) {
      setError('Paste the entire aegisub-mcp line or enter a valid relay address.')
      return
    }
    const { ws, mcp, token } = connection
    setAddress(ws)
    setCopied(false)
    setError('')
    setLastCall(null)
    onActivityStatus('idle')
    onStatus('connecting')
    try {
      disconnect.current = connectRelay({
        url: ws,
        token,
        onReady() {
          setMcpUrl(mcp)
          onStatus('connected')
          try {
            localStorage.setItem(ADDRESS_KEY, ws)
          } catch {
            /* Storage may be disabled. */
          }
        },
        onClose(reason) {
          disconnect.current = null
          setMcpUrl('')
          onStatus('disconnected')
          setTodos([])
          setLastCall(null)
          onActivityStatus(reason ? 'error' : 'idle')
          if (reason) setError(failures[reason])
        },
        async execute(name, args, signal) {
          const bridge = bridgeRef.current
          if (!bridge) {
            setLastCall({ name, state: 'Failed' })
            onActivityStatus('error')
            throw new Error(tPlain('Agent bridge is not ready'))
          }
          setLastCall({ name, state: 'Running…' })
          onActivityStatus('running')
          const stopped = () => {
            setLastCall({ name, state: 'Stopped' })
            onActivityStatus('interrupted')
          }
          signal.addEventListener('abort', stopped, { once: true })
          try {
            // Keep interactive answers and todos local to the caller, including api.* inside run_js.
            const result = await executeMcpTool(
              name,
              args,
              {
                ...bridge,
                todo: {
                  write: async ({ items }) => {
                    signal.throwIfAborted()
                    setTodos(items)
                    return { ok: true, items }
                  },
                },
                user: {
                  ask: async ({ question, options }) => {
                    signal.throwIfAborted()
                    onOpen()
                    return { answer: await askUserInteractive(question, options, signal) }
                  },
                },
              },
              signal,
            )
            if (!signal.aborted) {
              const activityStatus = result.isError ? 'error' : 'completed'
              setLastCall({ name, state: result.isError ? 'Failed' : 'Done' })
              onActivityStatus(activityStatus)
            }
            return result
          } catch (caught) {
            if (!signal.aborted) {
              setLastCall({ name, state: 'Failed' })
              onActivityStatus('error')
            }
            throw caught
          } finally {
            signal.removeEventListener('abort', stopped)
          }
        },
      })
    } catch {
      onStatus('disconnected')
      onActivityStatus('error')
      setError(failures.unreachable)
    }
  }

  if (!open) return null
  return (
    <aside className="mcp-sidebar" tabIndex={-1} aria-label={tPlain('MCP relay')}>
      <header className="agent-header">
        <div className="agent-title">
          <Plug size={15} />
          <strong>{tPlain('MCP relay')}</strong>
        </div>
        <span className="mcp-state" role="status" data-status={status}>
          {tPlain(statusLabels[status])}
        </span>
        <button
          className="agent-icon-button"
          onClick={onClose}
          title={tPlain('Close')}
          aria-label={tPlain('Close')}
        >
          <X size={15} />
        </button>
      </header>
      <div className="mcp-body">
        {!active && (
          <div className="mcp-setup">
            {tPlain('Run this command, then paste the line starting with aegisub-mcp below.')}
            <code>subtitle-edit-mcp relay</code>
          </div>
        )}
        <form
          className="agent-form-grid"
          onSubmit={(event) => {
            event.preventDefault()
            if (disconnect.current) disconnect.current()
            else connect(parseRelayConnection(address))
          }}
        >
          <label className="wide">
            {tPlain(active ? 'Relay server address' : 'One-line connection')}
            <input
              name="address"
              autoFocus={!active}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              placeholder={tPlain('Paste to connect or enter 127.0.0.1:7801')}
              value={address}
              disabled={active}
              onFocus={(event) => event.currentTarget.select()}
              onPaste={(event) => {
                // 仅完整的配对行触发自动连接，普通网址需用户主动提交。
                event.preventDefault()
                const line = event.clipboardData.getData('text/plain').trim()
                if (!line) return
                const parsed = parseRelayConnection(line)
                if (!parsed || parsed.token) {
                  if (!parsed) setAddress('')
                  return connect(parsed)
                }
                setAddress(line)
                setError('')
              }}
              onChange={(event) => {
                const value = event.target.value
                // 部分输入法会把剪贴板内容作为一次文本输入提交。
                const parsed = parseRelayConnection(value)
                if (parsed?.token) return connect(parsed)
                setAddress(value)
                setError('')
              }}
            />
          </label>
          <div className="mcp-actions wide">
            <button
              type="submit"
              disabled={!active && !address.trim()}
              className={'mcp-connect dialog-button' + (active ? '' : ' primary')}
            >
              {active ? <Unplug size={14} /> : <Plug size={14} />}
              {tPlain(status === 'connected' ? 'Disconnect' : active ? 'Cancel' : 'Connect')}
            </button>
            {status === 'connected' && (
              <span>{tPlain('Closing this panel keeps the connection open.')}</span>
            )}
          </div>
          {error && (
            <div className="wide agent-error" role="alert">
              <AlertTriangle size={14} />
              <span>{tPlain(error)}</span>
            </div>
          )}
        </form>
        {pendingQuestion && <AgentQuestion pendingQuestion={pendingQuestion} />}
        <AgentTodo todos={todos} />
        {lastCall && (
          <div className="mcp-call" role="status">
            <code>{lastCall.name}</code> · {tPlain(lastCall.state)}
          </div>
        )}
        {mcpUrl && (
          <div className="mcp-endpoint">
            <strong>{tPlain('MCP URL for the external agent')}</strong>
            <div>
              <code>{mcpUrl}</code>
              <button
                className="agent-icon-button"
                aria-label={tPlain('Copy MCP URL')}
                title={tPlain(copied ? 'Copied' : 'Copy MCP URL')}
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(mcpUrl)
                    setCopied(true)
                  } catch {
                    setError('Failed to copy')
                  }
                }}
              >
                {copied ? <Check size={14} /> : <Copy size={14} />}
              </button>
            </div>
          </div>
        )}
        <p className="mcp-trust">
          <AlertTriangle size={14} />
          {tPlain(
            'Only connect to a trusted relay. External agents can edit subtitles, access files and run JavaScript in this page.',
          )}
        </p>
        <details className="mcp-tools">
          <summary>
            {tPlain('Agent tools')} ({MCP_TOOLS.length})
          </summary>
          <ul>
            {MCP_TOOLS.map((tool) => (
              <li key={tool.name}>
                <code title={tool.description}>{tool.name}</code>
              </li>
            ))}
          </ul>
        </details>
      </div>
    </aside>
  )
}

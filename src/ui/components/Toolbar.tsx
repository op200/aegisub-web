import { Plug, Sparkles } from 'lucide-react'

import type { McpStatus } from '../../agent/mcpClient'
import { MAIN_TOOLBAR } from '../aegisubToolbar'
import type { AssistantActivityStatus } from '../assistantActivity'
import { commandTooltip } from '../commands'
import { tPlain } from '../i18n'

interface ToolbarProps {
  onCommand: (id: string) => void
  isCommandEnabled: (id: string) => boolean
  isCommandChecked: (id: string) => boolean
  /** AI Agent 侧栏开关（web 专属，不写入 default_toolbar.json / COMMAND_REGISTRY） */
  agentOpen?: boolean
  onToggleAgent?: () => void
  mcpOpen?: boolean
  mcpStatus?: McpStatus
  mcpActivityStatus?: AssistantActivityStatus
  onToggleMcp?: () => void
  agentActivityStatus?: AssistantActivityStatus
}

export function Toolbar({
  onCommand,
  isCommandEnabled,
  isCommandChecked,
  agentOpen = false,
  onToggleAgent,
  mcpOpen = false,
  mcpStatus = 'disconnected',
  mcpActivityStatus = 'idle',
  onToggleMcp,
  agentActivityStatus = 'idle',
}: ToolbarProps) {
  const agentStatusText =
    agentActivityStatus === 'running'
      ? tPlain('Running…')
      : agentActivityStatus === 'completed'
        ? tPlain('Done')
        : agentActivityStatus === 'error'
          ? tPlain('Failed')
          : agentActivityStatus === 'interrupted'
            ? tPlain('Stopped')
            : ''
  const agentTitle = agentStatusText
    ? `${tPlain('AI Agent')} · ${agentStatusText}`
    : tPlain('AI Agent')
  const mcpStatusText =
    mcpActivityStatus === 'running'
      ? tPlain('Running…')
      : mcpActivityStatus === 'completed'
        ? tPlain('Done')
        : mcpActivityStatus === 'error'
          ? tPlain('Failed')
          : mcpActivityStatus === 'interrupted'
            ? tPlain('Stopped')
            : ''
  const mcpTitle = mcpStatusText
    ? `${tPlain('MCP relay')} · ${mcpStatusText}`
    : mcpStatus === 'connected'
      ? tPlain('MCP connected')
      : tPlain('MCP relay')
  return (
    <nav className="toolbar" aria-label={tPlain('Main toolbar')}>
      {MAIN_TOOLBAR.map((group, groupIndex) => (
        <div className="toolbar-cluster" key={groupIndex}>
          {group.buttons.map(({ command, icon }) => (
            <button
              className={`tool-button${isCommandChecked(command) ? ' pressed' : ''}`}
              key={command}
              // wx 工具栏不抢键盘焦点：点击后焦点留在原窗口（音频/网格热键不失效）
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onCommand(command)}
              disabled={!isCommandEnabled(command)}
              aria-pressed={isCommandChecked(command)}
              title={commandTooltip(command, 'Default')}
              aria-label={commandTooltip(command, 'Default')}
            >
              {icon ? (
                <img src={icon} alt="" width={16} height={16} draggable={false} />
              ) : (
                <span className="tool-button-label">{command[0]}</span>
              )}
            </button>
          ))}
        </div>
      ))}
      {onToggleAgent && (
        <div className="toolbar-cluster toolbar-agent-cluster">
          {onToggleMcp && (
            <button
              className={'tool-button mcp-toggle' + (mcpOpen ? ' pressed' : '')}
              data-status={mcpStatus}
              data-activity-status={mcpActivityStatus}
              onMouseDown={(event) => event.preventDefault()}
              onClick={onToggleMcp}
              aria-pressed={mcpOpen}
              title={mcpTitle}
              aria-label={mcpTitle}
            >
              <Plug size={16} />
            </button>
          )}
          <button
            className={`tool-button agent-toggle${agentOpen ? ' pressed' : ''}`}
            data-status={agentActivityStatus}
            onMouseDown={(event) => event.preventDefault()}
            onClick={onToggleAgent}
            aria-pressed={agentOpen}
            title={agentTitle}
            aria-label={agentTitle}
          >
            <Sparkles size={16} />
          </button>
        </div>
      )}
    </nav>
  )
}

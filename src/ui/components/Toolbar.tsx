import { Sparkles } from 'lucide-react'

import { MAIN_TOOLBAR } from '../aegisubToolbar'
import { commandTooltip } from '../commands'
import { tPlain } from '../i18n'

interface ToolbarProps {
  onCommand: (id: string) => void
  isCommandEnabled: (id: string) => boolean
  isCommandChecked: (id: string) => boolean
  /** AI Agent 侧栏开关（web 专属，不写入 default_toolbar.json / COMMAND_REGISTRY） */
  agentOpen?: boolean
  onToggleAgent?: () => void
}

export function Toolbar({
  onCommand,
  isCommandEnabled,
  isCommandChecked,
  agentOpen = false,
  onToggleAgent,
}: ToolbarProps) {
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
          <button
            className={`tool-button agent-toggle${agentOpen ? ' pressed' : ''}`}
            onMouseDown={(event) => event.preventDefault()}
            onClick={onToggleAgent}
            aria-pressed={agentOpen}
            title={tPlain('AI Agent')}
            aria-label={tPlain('AI Agent')}
          >
            <Sparkles size={16} />
          </button>
        </div>
      )}
    </nav>
  )
}

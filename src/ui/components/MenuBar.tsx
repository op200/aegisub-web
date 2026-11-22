import { Check, ChevronRight } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import type { RecentLists } from '../../storage/recentStore'
import { commandIcon } from '../aegisubIcons'
import { getAegisubMenus, groupMacroMenuItems } from '../aegisubMenus'
import { COMMAND_REGISTRY } from '../commandRegistry'
import { COMMANDS, primaryShortcut, type MenuItemDefinition } from '../commands'
import { t, tFmt, tPlain, useLocaleVersion } from '../i18n'

interface MenuBarProps {
  projectName: string
  /** 最近文件列表（menu.cpp AddRecent：MRU 子菜单） */
  recentLists: RecentLists
  /** 已加载的 Automation 宏（automation/lua/... 命令） */
  automationMacros: { id: string; name: string }[]
  /** 撤销/重做动态菜单名（edit.cpp COMMAND_DYNAMIC_NAME："Undo <描述>"） */
  undoLabel: string
  redoLabel: string
  onCommand: (id: string) => void
  isCommandEnabled: (id: string) => boolean
  isCommandChecked?: (id: string) => boolean
  /** 菜单打开时通知（menu.cpp CommandManager：wxEVT_MENU_OPEN 刷新 dynamic 项，如 Automation 宏 validate/isactive） */
  onMenuOpen?: (menuId: string) => void
}

export function MenuBar({
  projectName,
  recentLists,
  automationMacros,
  undoLabel,
  redoLabel,
  onCommand,
  isCommandEnabled,
  isCommandChecked,
  onMenuOpen,
}: MenuBarProps) {
  // 语言版本号订阅：切换语言时触发重渲染，render 中 getAegisubMenus() 拿到新结构
  useLocaleVersion()
  const menus = getAegisubMenus()
  const [openMenu, setOpenMenu] = useState<string | null>(null)
  const [openSubmenu, setOpenSubmenu] = useState<string | null>(null)
  const rootRef = useRef<HTMLElement>(null)

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!event.altKey || event.ctrlKey || event.shiftKey) return
      const menu = getAegisubMenus().find((item) => item.accessKey === event.key.toLowerCase())
      if (menu) {
        event.preventDefault()
        setOpenMenu((current) => (current === menu.id ? null : menu.id))
        setOpenSubmenu(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const closeAll = () => {
    setOpenMenu(null)
    setOpenSubmenu(null)
  }

  // 菜单左侧共用槽位（menu.cpp：仅 wxITEM_NORMAL 项 SetBitmap(co->Icon())）：
  // 选中→勾选标记（toggle/radio 在源码只有勾选标记）；可勾选但未选中→留空；
  // 其余→命令图标。图标与勾选标记占同一列，图标左侧没有额外的勾选列宽
  const renderGutter = (command?: string, checked = false) => {
    if (checked)
      return (
        <span className="menu-gutter">
          <Check size={13} />
        </span>
      )
    const checkable = Boolean(command && COMMAND_REGISTRY[command]?.checked)
    const icon = command && !checkable ? commandIcon(command) : undefined
    return <span className="menu-gutter">{icon ? <img src={icon} alt="" /> : null}</span>
  }

  const renderItem = (item: MenuItemDefinition, key: string) => {
    if (item.separator) return <div className="menu-separator" role="separator" key={key} />

    // MRU 子菜单（menu.cpp AddRecent：条目 "&{序号} {文件名}"，超过 9 项无加速符；空显示禁用 "Empty"）
    if (item.recent) {
      const list = recentLists[item.recent.toLowerCase() as keyof RecentLists] ?? []
      const submenuId = `recent-${item.recent}`
      const isOpen = openSubmenu === submenuId
      const entries: MenuItemDefinition[] = list.length
        ? list.map((entry, index) => ({
            command: `recent/${item.recent!.toLowerCase()}/${index}`,
            label: `${index < 9 ? '&' : ''}${index + 1} ${entry.name}`,
          }))
        : [{ label: t('Empty'), disabled: true }]
      return (
        <div
          className={`menu-item menu-submenu${isOpen ? ' open' : ''}`}
          role="menuitem"
          aria-haspopup="menu"
          aria-expanded={isOpen}
          key={key}
          onPointerEnter={() => setOpenSubmenu(submenuId)}
        >
          {renderGutter()}
          <span className="menu-label">{item.label ?? 'Recent'}</span>
          <span />
          <ChevronRight size={13} />
          {isOpen && (
            <div
              className="menu-popup menu-popup-sub"
              role="menu"
              aria-label={item.label ?? 'Recent'}
            >
              {entries.map((entry, index) => renderItem(entry, entry.command ?? `recent-${index}`))}
            </div>
          )}
        </div>
      )
    }

    if (item.submenu) {
      const isOpen = openSubmenu === item.submenu.id
      return (
        <div
          className={`menu-item menu-submenu${isOpen ? ' open' : ''}`}
          role="menuitem"
          aria-haspopup="menu"
          aria-expanded={isOpen}
          key={key}
          onPointerEnter={() => setOpenSubmenu(item.submenu!.id)}
        >
          {renderGutter()}
          <span className="menu-label">{item.submenu.label}</span>
          <span />
          <ChevronRight size={13} />
          {isOpen && (
            <div className="menu-popup menu-popup-sub" role="menu" aria-label={item.submenu.label}>
              {item.submenu.items.map((sub, index) =>
                renderItem(sub, sub.command ?? sub.submenu?.id ?? `sub-${index}`),
              )}
            </div>
          )}
        </div>
      )
    }

    if (!item.command)
      return (
        <button className="menu-item" role="menuitem" disabled key={key}>
          {renderGutter()}
          <span className="menu-label">{item.label}</span>
        </button>
      )

    const enabled = !item.disabled && isCommandEnabled(item.command)
    const checked = isCommandChecked?.(item.command) ?? false
    // app/toggle/toolbar 是 COMMAND_DYNAMIC_NAME：菜单文本随状态变化；
    // edit/undo、edit/redo 同为动态名："Undo <上次操作描述>"（edit.cpp GetUndoDescription）
    const label =
      item.command === 'app/toggle/toolbar'
        ? tPlain(checked ? 'Hide Toolbar' : 'Show Toolbar')
        : item.command === 'edit/undo'
          ? undoLabel
            ? tFmt('Undo %s', tPlain(undoLabel))
            : (item.label ?? t(COMMANDS[item.command]?.label ?? item.command))
          : item.command === 'edit/redo'
            ? redoLabel
              ? tFmt('Redo %s', tPlain(redoLabel))
              : (item.label ?? t(COMMANDS[item.command]?.label ?? item.command))
            : (item.label ?? t(COMMANDS[item.command]?.label ?? item.command))
    return (
      <button
        className="menu-item"
        role="menuitem"
        disabled={!enabled}
        key={key}
        onClick={() => {
          closeAll()
          onCommand(item.command!)
        }}
      >
        {renderGutter(item.command, checked)}
        <span className="menu-label">{label}</span>
        <span className="menu-shortcut">{primaryShortcut(item.command)}</span>
        <span />
      </button>
    )
  }

  return (
    <nav className="menu-bar" aria-label="Application menu" ref={rootRef}>
      <div className="menu-list" role="menubar">
        {menus.map((menu) => {
          // Automation 菜单动态重建（menu.cpp AutomationMenu::Regenerate）
          const items =
            menu.id === 'automation'
              ? [
                  { command: 'am/meta', label: t(COMMANDS['am/meta'].label) },
                  { separator: true },
                  ...(automationMacros.length
                    ? groupMacroMenuItems(automationMacros)
                    : [{ label: t('No Automation macros loaded'), disabled: true }]),
                ]
              : menu.items
          return (
            <div className="menu-root" key={menu.id}>
              <button
                className={`menu-trigger${openMenu === menu.id ? ' open' : ''}`}
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={openMenu === menu.id}
                // wx 菜单栏不抢键盘焦点：点击后焦点留在原窗口（各上下文热键不失效）
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  const next = openMenu === menu.id ? null : menu.id
                  setOpenMenu(next)
                  setOpenSubmenu(null)
                  if (next) onMenuOpen?.(menu.id)
                }}
                onPointerEnter={() => {
                  if (openMenu) {
                    setOpenMenu(menu.id)
                    setOpenSubmenu(null)
                    onMenuOpen?.(menu.id)
                  }
                }}
              >
                {menu.label}
              </button>
              {openMenu === menu.id && (
                <div
                  ref={(node) => {
                    // popover 挂载即显示；light dismiss / Esc 由浏览器处理，关闭后回写 React 状态
                    if (node && !node.matches(':popover-open')) node.showPopover()
                  }}
                  className="menu-popup"
                  role="menu"
                  aria-label={menu.label}
                  popover="auto"
                  onToggle={(event) => {
                    if (event.newState !== 'closed') return
                    // 用函数式更新：light dismiss 的 toggle 可能晚于切换到另一个菜单的点击
                    setOpenMenu((current) => (current === menu.id ? null : current))
                  }}
                >
                  {items.map((item, index) =>
                    renderItem(item, item.command ?? item.submenu?.id ?? `item-${index}`),
                  )}
                </div>
              )}
            </div>
          )
        })}
      </div>
      <div className="menu-project" title={projectName}>
        {projectName} - Aegisub Web
      </div>
    </nav>
  )
}

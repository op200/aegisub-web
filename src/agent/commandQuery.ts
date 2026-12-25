import { COMMAND_REGISTRY } from '../ui/commandRegistry'
import { COMMANDS } from '../ui/commands'
import type { AppBridgeDeps } from './appBridge'
import type { CommandListParams } from './bridge'

type CommandDeps = Pick<
  AppBridgeDeps,
  'getAutomationScripts' | 'isCommandEnabled' | 'isCommandChecked'
>

interface CommandInfo {
  label: string
  help: string
  loaded: boolean
}

// 工具执行器默认返回 20,000 字符。为分页字段、转义后的 query 和 JS 调用摘要留出空间。
const PAGE_CHARS = 18_000

function registeredCommands(deps: CommandDeps) {
  const commands = new Map<string, CommandInfo>()
  for (const id of Object.keys(COMMAND_REGISTRY)) {
    const label = COMMANDS[id]?.label ?? id
    commands.set(id, { label, help: COMMANDS[id]?.help ?? label, loaded: true })
  }
  for (const script of deps.getAutomationScripts()) {
    for (const macro of script.macros) {
      // 与 App.runAutomationMacroById 一致，重名时运行最先匹配的宏。
      if (commands.has(macro.id)) continue
      commands.set(macro.id, {
        label: script.name + ': ' + macro.name,
        help: macro.help || macro.description || macro.name,
        loaded: script.stateId >= 0,
      })
    }
  }
  return commands
}

export function isRunnableCommand(deps: CommandDeps, id: string): boolean {
  return Boolean(registeredCommands(deps).get(id)?.loaded && deps.isCommandEnabled(id))
}

function brief(text: string, length: number) {
  if (text.length <= length) return text
  const end = text.codePointAt(length - 1)! > 0xffff ? length - 1 : length
  return text.slice(0, end) + '…'
}

function describeCommand(deps: CommandDeps, id: string, info: CommandInfo) {
  return {
    label: brief(info.label, 160),
    help: brief(info.help, 320),
    enabled: info.loaded && deps.isCommandEnabled(id),
    checked: info.loaded && deps.isCommandChecked(id),
  }
}

export function getCommandHelp(deps: CommandDeps, topic: string) {
  const commands = registeredCommands(deps)
  const raw = topic.trimStart().replace(/^command:/, '')
  const id = commands.has(raw) ? raw : raw.trim()
  const info = commands.get(id)
  if (!info) return undefined
  const result = { kind: 'command', id, ...describeCommand(deps, id, info) }
  if (JSON.stringify(result).length > PAGE_CHARS) return { error: '命令 ID 过长，无法完整显示' }
  return result
}

export function listCommands(deps: CommandDeps, params: CommandListParams = {}) {
  const query = params.query?.trim().toLowerCase()
  const offset = Math.max(0, Math.floor(params.offset ?? 0))
  const limit = Math.max(1, Math.min(100, Math.floor(params.limit ?? 50)))
  const matches = [...registeredCommands(deps)].filter(
    ([id, info]) =>
      !query || [id, info.label, info.help].some((s) => s.toLowerCase().includes(query)),
  )
  const commands: Record<string, ReturnType<typeof describeCommand>> = {}
  let returned = 0
  let omitted = 0
  let remaining = PAGE_CHARS
  for (const [id, info] of matches.slice(offset, offset + limit)) {
    const entry = describeCommand(deps, id, info)
    const size = JSON.stringify({ [id]: entry }).length
    // 不能截断可执行的命令 ID。若连空页也放不下，显式计入 omitted，避免一直翻到同一条。
    if (size > PAGE_CHARS) {
      omitted += 1
      continue
    }
    if (size > remaining) break
    commands[id] = entry
    remaining -= size
    returned += 1
  }
  const nextOffset = offset + returned + omitted
  return {
    count: matches.length,
    ...(query && { query: brief(query, 200) }),
    offset,
    returned,
    ...(omitted > 0 && { omitted }),
    ...(nextOffset < matches.length && { nextOffset }),
    commands,
  }
}

import type { AgentBridge } from './bridge'
import { runJsInPage } from './jsRunner'
import { createSubagentRunner } from './loop'
import { loadAgentConfig, loadAgentUiState } from './store'
import { executeTool, type ToolExecutionResult } from './tools/executor'

/** MCP 直接使用主代理的工具执行器，只有显式委派子代理才需要本地模型。 */
export async function executeMcpTool(
  name: string,
  args: unknown,
  bridge: AgentBridge,
  signal: AbortSignal,
): Promise<ToolExecutionResult> {
  const {
    subagentMessages: _messages,
    usage: _usage,
    ...result
  } = await executeTool(name, args, {
    bridge,
    signal,
    supportsVision: true,
    supportsAudio: true,
    supportsVideo: true,
    videoTransport: 'direct',
    runJs: (code, timeoutMs) => runJsInPage(bridge, code, { timeoutMs, signal }),
    runSubagent: async (request) => {
      const config = await loadAgentConfig()
      const selected = loadAgentUiState().modelId
      const modelId =
        config.models.find((model) => model.id === selected)?.id ?? config.models[0]?.id
      if (!modelId) return { ok: false, text: '', error: '请先在 Agent 侧栏配置子代理使用的模型' }
      return createSubagentRunner({ config, modelId, bridge, signal })(request)
    },
  })
  return result
}

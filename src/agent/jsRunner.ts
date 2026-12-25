/**
 * run_js 执行器：直接在当前页面主上下文运行 async JS（不做 Worker/网络沙箱隔离），
 * 脚本可访问 window/document/fetch/XMLHttpRequest/WebSocket/EventSource/localStorage 等全部浏览器能力，
 * 可直接发送任意网络请求（支持浏览器支持的协议，受 CORS/混合内容/页面权限限制），
 * 任务结束后拒绝新的 api.* 调用，但无法中止页面代码或回滚已发起的操作。
 */
import { callBridgeMethod, type AgentBridge } from './bridge'
import type { JsRunResult } from './types'

export interface RunJsOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

const DEFAULT_TIMEOUT_MS = 60_000
const MAX_TIMEOUT_MS = 300_000
const MIN_TIMEOUT_MS = 1_000
const MAX_LOG_CHARS = 100_000

function summarizeRpcArgs(args: unknown[]): string {
  try {
    const text = JSON.stringify(args, (key, value) => {
      if (typeof value === 'string' && value.length > 120)
        return `${value.slice(0, 120)}…(${value.length})`
      if (key === 'data' && typeof value === 'string') return '[base64 omitted]'
      return value
    })
    if (!text) return ''
    return text.length > 240 ? `${text.slice(0, 240)}…` : text
  } catch {
    return '[unserializable args]'
  }
}

function formatArg(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'undefined') return 'undefined'
  if (typeof value === 'bigint') return `${value.toString()}n`
  if (typeof value === 'function') return `[Function ${value.name || 'anonymous'}]`
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function serializeResult(value: unknown): unknown {
  if (value === undefined) return null
  try {
    return JSON.parse(JSON.stringify(value)) as unknown
  } catch {
    try {
      return String(value)
    } catch {
      return null
    }
  }
}

export function runJsInPage(
  bridge: AgentBridge,
  code: string,
  options: RunJsOptions = {},
): Promise<JsRunResult> {
  const timeoutMs = Math.max(
    MIN_TIMEOUT_MS,
    Math.min(MAX_TIMEOUT_MS, options.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  )
  return new Promise<JsRunResult>((resolve, reject) => {
    const rpcCalls: JsRunResult['rpcCalls'] = []
    const logs: string[] = []
    let logChars = 0
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const pushLog = (prefix: string, args: unknown[]) => {
      const line = `${prefix}${args.map(formatArg).join(' ')}`
      const clipped = line.length > 4000 ? `${line.slice(0, 4000)}…[log truncated]` : line
      if (logChars + clipped.length > MAX_LOG_CHARS) return
      logChars += clipped.length
      logs.push(clipped)
    }
    const sandboxConsole = {
      log: (...args: unknown[]) => pushLog('', args),
      info: (...args: unknown[]) => pushLog('[info] ', args),
      warn: (...args: unknown[]) => pushLog('[warn] ', args),
      error: (...args: unknown[]) => pushLog('[error] ', args),
      debug: (...args: unknown[]) => pushLog('[debug] ', args),
    }

    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
    }
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const succeed = (value: JsRunResult) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }
    const onAbort = () => {
      const error = new Error('run_js 已取消')
      error.name = 'AbortError'
      fail(error)
    }
    if (options.signal?.aborted) {
      onAbort()
      return
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => {
      fail(new Error(`run_js 超时（${timeoutMs}ms）`))
    }, timeoutMs)

    const callRpc = (namespace: string, method: string, args: unknown[]): Promise<unknown> => {
      if (settled) return Promise.reject(new Error('run_js 已结束，无法继续调用 api'))
      rpcCalls.push({ ns: namespace, method, argsSummary: summarizeRpcArgs(args) })
      return callBridgeMethod(bridge, namespace, method, args)
    }
    const makeNamespace = (namespace: string): unknown => {
      const target = function namespaceCallable() {}
      return new Proxy(target, {
        get(_target, property) {
          if (typeof property !== 'string') return undefined
          return (...args: unknown[]) => callRpc(namespace, property, args)
        },
        apply(_target, _thisArg, args: unknown[]) {
          if (namespace === 'help') {
            const first = args[0]
            const query = typeof first === 'string' ? { topic: first } : (first ?? {})
            return callRpc('help', 'get', [query])
          }
          throw new Error(`Namespace "${namespace}" is not callable`)
        },
      })
    }
    const api = new Proxy(
      {},
      {
        get(_target, property) {
          if (typeof property !== 'string') return undefined
          return makeNamespace(property)
        },
      },
    )

    const startedAt = performance.now()
    try {
      const AsyncFunction = Object.getPrototypeOf(async function () {}) as {
        constructor: new (...args: string[]) => (...fnArgs: unknown[]) => Promise<unknown>
      }
      const fn = new AsyncFunction.constructor('api', 'console', code)
      void Promise.resolve(fn(api, sandboxConsole))
        .then((value) => {
          if (settled) return
          succeed({
            result: serializeResult(value),
            logs,
            durationMs: Math.round(performance.now() - startedAt),
            rpcCalls,
          })
        })
        .catch((error: unknown) => {
          if (settled) return
          const detail = logs.length ? `\n--- console 输出 ---\n${logs.join('\n')}` : ''
          const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
          fail(new Error(`${message}${detail}`))
        })
    } catch (error) {
      const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
      fail(new Error(message))
    }
  })
}

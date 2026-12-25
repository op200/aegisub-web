/**
 * 页面源码读取：构建时以 ?raw 懒加载打包项目源码与方案文档，供 Agent 在用户询问
 * 功能实现/使用方式时直接检索与阅读（不依赖网络或开发服务器）。
 */
import { SOURCE_MODULES } from './sourceGlob'
import sourceGlobRaw from './sourceGlob.ts?raw'

const loaders = new Map<string, () => Promise<string>>()
for (const [key, loader] of Object.entries(SOURCE_MODULES)) {
  loaders.set(normalizeSourcePath(key), loader)
}
// import.meta.glob 不包含定义它的模块自身，手动补回 sourceGlob.ts
loaders.set('src/agent/sourceGlob.ts', async () => sourceGlobRaw)

const fileCache = new Map<string, string>()
// 先按 JSON 转义后的长度分页，给行号、计数、游标等元数据预留空间。
const PAGE_CHARS = 19_500

export function normalizeSourcePath(path: string): string {
  return path
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '')
}

function allSourcePaths(): string[] {
  return [...loaders.keys()].sort((left, right) => left.localeCompare(right))
}

function globToRegExp(glob: string): RegExp {
  const escaped = normalizeSourcePath(glob)
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\/|\*\*|\*|\?/g, (token, offset: number, path: string) => {
      // A whole **/ segment also matches files in the current directory.
      if (token === '**/') return offset === 0 || path[offset - 1] === '/' ? '(?:[^/]+/)*' : '.*/'
      if (token === '**') return '.*'
      return token === '*' ? '[^/]*' : '[^/]'
    })
  return new RegExp(`^${escaped}$`)
}

export interface SourceListParams {
  prefix?: string
  query?: string
  limit?: number
  offset?: number
}

export function listSource(params: SourceListParams = {}): Record<string, unknown> {
  const prefix = params.prefix ? normalizeSourcePath(params.prefix) : ''
  const query = params.query?.trim().toLowerCase() ?? ''
  const limit = Math.max(1, Math.min(1000, Math.floor(params.limit ?? 300)))
  const offset = Math.max(0, Math.floor(params.offset ?? 0))
  const paths = allSourcePaths()
  const filtered = paths.filter((path) => {
    if (prefix && !path.startsWith(prefix)) return false
    if (query && !path.toLowerCase().includes(query)) return false
    return true
  })
  const files: string[] = []
  let remaining = PAGE_CHARS
  for (const path of filtered.slice(offset, offset + limit)) {
    remaining -= JSON.stringify(path).length + 1
    if (remaining < 0) break
    files.push(path)
  }
  const truncated = offset + files.length < filtered.length
  return {
    root: 'aegisub-web',
    total: paths.length,
    offset,
    returned: files.length,
    truncated,
    nextOffset: truncated ? offset + files.length : null,
    files,
  }
}

export interface SourceSearchParams {
  query: string
  path?: string
  glob?: string
  regex?: boolean
  caseSensitive?: boolean
  maxResults?: number
  offset?: number
}

export async function searchSource(params: SourceSearchParams): Promise<Record<string, unknown>> {
  const query = params.query ?? ''
  if (!query.trim()) throw new Error('source.search 需要 query')
  const pathPrefix = params.path ? normalizeSourcePath(params.path) : ''
  const globRegExp = params.glob ? globToRegExp(params.glob) : null
  const caseSensitive = params.caseSensitive === true
  const maxResults = Math.max(1, Math.min(200, Math.floor(params.maxResults ?? 40)))
  const offset = Math.max(0, Math.floor(params.offset ?? 0))
  let remaining = PAGE_CHARS - JSON.stringify(query).length
  if (remaining <= 0) throw new Error('source.search 查询过长，请缩短 query')
  let matcher: (line: string) => boolean
  if (params.regex) {
    let regExp: RegExp
    try {
      regExp = new RegExp(query, caseSensitive ? '' : 'i')
    } catch (error) {
      throw new Error(
        `source.search 正则无效: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      )
    }
    matcher = (line) => regExp.test(line)
  } else {
    const needle = caseSensitive ? query : query.toLowerCase()
    matcher = (line) => (caseSensitive ? line : line.toLowerCase()).includes(needle)
  }
  const candidates = allSourcePaths().filter((path) => {
    if (pathPrefix && !path.startsWith(pathPrefix)) return false
    if (globRegExp && !globRegExp.test(path)) return false
    return true
  })
  const matches: Array<{ path: string; line: number; text: string }> = []
  let skipped = 0
  let filesSearched = 0
  let truncated = false
  for (const path of candidates) {
    // oxlint-disable-next-line no-await-in-loop -- 按需逐个加载源码块，避免一次性加载全部源码
    const text = await loadSourceText(path)
    filesSearched += 1
    const lines = text.split(/\r?\n/)
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]
      if (!matcher(line)) continue
      if (skipped < offset) {
        skipped += 1
        continue
      }
      const match = {
        path,
        line: index + 1,
        text: line.length > 320 ? `${line.slice(0, 320)}…` : line,
      }
      remaining -= JSON.stringify(match).length + 1
      if (matches.length >= maxResults || remaining < 0) {
        if (!matches.length) throw new Error('source.search 查询过长，请缩短 query')
        truncated = true
        break
      }
      matches.push(match)
    }
    if (truncated) break
  }
  return {
    query,
    filesSearched,
    offset,
    matchCount: matches.length,
    truncated,
    nextOffset: truncated ? offset + matches.length : null,
    matches,
  }
}

export interface SourceReadParams {
  path: string
  startLine?: number
  endLine?: number
  maxLines?: number
}

export async function readSource(params: SourceReadParams): Promise<Record<string, unknown>> {
  const path = normalizeSourcePath(params.path ?? '')
  if (!path) throw new Error('source.read 需要 path')
  if (!loaders.has(path)) {
    throw new Error(`源码文件不存在: ${path}；可先用 source.list 或 source.search 查找路径`)
  }
  const text = await loadSourceText(path)
  const lines = text.split(/\r?\n/)
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  const totalLines = lines.length
  if (totalLines === 0) {
    return {
      path,
      totalLines: 0,
      startLine: 0,
      endLine: 0,
      content: '',
      truncated: false,
      nextLine: null,
    }
  }
  const maxLines = Math.max(1, Math.min(2000, Math.floor(params.maxLines ?? 400)))
  const startLine = Math.max(1, Math.min(totalLines, Math.floor(params.startLine ?? 1)))
  const requestedEnd =
    params.endLine !== undefined
      ? Math.floor(params.endLine)
      : Math.min(totalLines, startLine + maxLines - 1)
  const last = Math.max(startLine, Math.min(totalLines, requestedEnd, startLine + maxLines - 1))
  let endLine = startLine - 1
  let remaining = PAGE_CHARS - JSON.stringify(path).length
  while (endLine < last) {
    // 每行 JSON 引号的两个字符恰好抵消行间的转义换行符。
    remaining -= JSON.stringify(lines[endLine]).length
    if (remaining < 0) break
    endLine += 1
  }
  if (endLine < startLine)
    throw new Error(`source.read 第 ${startLine} 行过长，无法在一页中完整返回`)
  return {
    path,
    totalLines,
    startLine,
    endLine,
    content: lines.slice(startLine - 1, endLine).join('\n'),
    truncated: endLine < totalLines,
    nextLine: endLine < totalLines ? endLine + 1 : null,
  }
}

async function loadSourceText(path: string): Promise<string> {
  const cached = fileCache.get(path)
  if (cached !== undefined) return cached
  const loader = loaders.get(path)
  if (!loader) throw new Error(`源码文件不存在: ${path}`)
  const text = await loader()
  fileCache.set(path, text)
  return text
}

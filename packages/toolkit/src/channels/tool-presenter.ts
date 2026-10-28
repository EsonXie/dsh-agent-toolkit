export type ToolVisualStatus = 'running' | 'success' | 'error' | 'cancelled'

export interface ToolCallView {
  name: string
  arguments: unknown
}

export interface ToolResultView {
  status: Exclude<ToolVisualStatus, 'running'>
  text?: string
  reason?: string
  showDetail: boolean
  maxChars: number
}

type ToolKind = 'file-read' | 'file-write' | 'search' | 'command' | 'web-search' | 'web-fetch' | 'delegate' | 'todo' | 'jobs' | 'skill'

interface ToolMeta {
  kind: ToolKind
  icon: string
  action: string
  completion: string
  failure: string
}

const INTERACTIVE_TOOLS = new Set(['ask_user_question', 'exit_plan_mode'])

const SHELL_TOOLS = new Set(['bash', 'pwsh', 'shell'])

const EXIT_CODE_MARKER = /^\[exit code:\s*(null|-?\d+)\]$/i
const TIMEOUT_MARKER = /^\[timed out(?:\s+after\s+[^\]]+)?\]$/i
const SIGNAL_MARKER = /^\[(?:shell killed by signal|killed by signal):\s*([^\]]+)\]$/i
const SHELL_EXIT_MARKER = /^\[shell exited(?::\s*code\s*(-?\d+))?\]$/i


const STATUS_SYMBOL: Record<ToolVisualStatus, string> = {
  running: '⏳',
  success: '✅',
  error: '❌',
  cancelled: '—',
}

const TOOL_META = new Map<string, ToolMeta>([
  ['read', meta('file-read', '📄', '读取文件', '读取完成', '读取失败')],
  ['read_file', meta('file-read', '📄', '读取文件', '读取完成', '读取失败')],
  ['fs_read', meta('file-read', '📄', '读取文件', '读取完成', '读取失败')],
  ['read_image', meta('file-read', '🖼️', '读取图片', '读取完成', '读取失败')],
  ['write', meta('file-write', '✏️', '写入文件', '写入完成', '写入失败')],
  ['fs_write', meta('file-write', '✏️', '写入文件', '写入完成', '写入失败')],
  ['edit', meta('file-write', '✏️', '编辑文件', '编辑完成', '编辑失败')],
  ['fs_edit', meta('file-write', '✏️', '编辑文件', '编辑完成', '编辑失败')],
  ['glob', meta('search', '🔍', '查找文件', '查找完成', '查找失败')],
  ['grep', meta('search', '🔍', '搜索代码', '搜索完成', '搜索失败')],
  ['fs_search', meta('search', '🔍', '搜索代码', '搜索完成', '搜索失败')],
  ['bash', meta('command', '💻', '执行命令', '执行完成', '执行失败')],
  ['pwsh', meta('command', '💻', '执行命令', '执行完成', '执行失败')],
  ['shell', meta('command', '💻', '执行命令', '执行完成', '执行失败')],
  ['run_code', meta('command', '💻', '执行代码', '执行完成', '执行失败')],
  ['web_search', meta('web-search', '🌐', '网页搜索', '搜索完成', '搜索失败')],
  ['web_fetch', meta('web-fetch', '🌐', '抓取网页', '抓取完成', '抓取失败')],
  ['team_delegate', meta('delegate', '🤖', '委派任务', '委派完成', '委派失败')],
  ['todo_write', meta('todo', '📋', '更新清单', '更新完成', '更新失败')],
  ['job_list', meta('jobs', '📋', '查询任务', '查询完成', '查询失败')],
  ['job_output', meta('jobs', '📋', '查询任务', '查询完成', '查询失败')],
  ['skill', meta('skill', '🧩', '加载技能', '技能加载完成', '技能加载失败')],
])

function meta(kind: ToolKind, icon: string, action: string, completion: string, failure: string): ToolMeta {
  return { kind, icon, action, completion, failure }
}

const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/g

export function isInteractiveTool(name: string): boolean {
  return INTERACTIVE_TOOLS.has(name)
}

export function formatToolCall(call: ToolCallView): string {
  const tool = TOOL_META.get(call.name)
  const first = headLine(call, tool, 'running')
  const secondary = callSecondary(call, tool)
  return secondary === undefined ? first : `${first}\n　${secondary}`
}

export function formatToolResult(call: ToolCallView, result: ToolResultView): string {
  const tool = TOOL_META.get(call.name)
  const status = resolveToolResultStatus(call, result)
  return `${headLine(call, tool, status)}\n　${summaryOf(call, tool, result, status)}`
}

export function formatToolResultNotice(call: ToolCallView, result: ToolResultView): string {
  const tool = TOOL_META.get(call.name)
  const status = resolveToolResultStatus(call, result)
  const symbol = STATUS_SYMBOL[status]
  const detail = result.showDetail && status === 'error' ? errorNoticeDetail(call, result) : ''
  if (tool === undefined) {
    const phrase = status === 'success' ? '执行完成' : status === 'error' ? '执行失败' : '已取消'
    const parts = [safeName(call.name), phrase]
    if (detail !== '') parts.push(detail)
    return `${symbol} ${parts.join(' · ')}`
  }
  const phrase = status === 'success' ? tool.completion : status === 'error' ? tool.failure : '已取消'
  const object = keyObject(tool, argumentsOf(call.arguments))
  const parts = [phrase]
  if (object !== '') parts.push(object)
  if (detail !== '') parts.push(detail)
  return `${symbol} ${parts.join(' · ')}`
}

export function resolveToolResultStatus(
  call: ToolCallView,
  result: ToolResultView,
): Exclude<ToolVisualStatus, 'running'> {
  if (result.status !== 'success' || !SHELL_TOOLS.has(call.name)) return result.status
  return shellOutcome(call.name, result.text)?.status === 'error' ? 'error' : 'success'
}

function errorNoticeDetail(call: ToolCallView, result: ToolResultView): string {
  const max = Math.min(result.maxChars, 60)
  const reason = safeSummary(result.reason, max)
  if (reason !== '') return reason
  const outcome = shellOutcome(call.name, result.text)
  if (outcome?.status === 'error' && outcome.detail !== undefined) return outcome.detail
  return safeSummary(result.text, max)
}

function headLine(call: ToolCallView, tool: ToolMeta | undefined, status: ToolVisualStatus): string {
  const symbol = STATUS_SYMBOL[status]
  if (tool === undefined) return `${symbol} 🔧 **${safeName(call.name)}**`
  const object = keyObject(tool, argumentsOf(call.arguments))
  return object === '' ? `${symbol} ${tool.icon} **${tool.action}**` : `${symbol} ${tool.icon} **${tool.action}** — ${object}`
}

function callSecondary(call: ToolCallView, tool: ToolMeta | undefined): string | undefined {
  if (tool?.kind !== 'command') return undefined
  const cwd = stringField(argumentsOf(call.arguments), ['cwd', 'workdir', 'working_directory', 'workingDirectory'])
  return cwd === undefined ? undefined : `工作目录：${compressPath(cwd)}`
}

function summaryOf(
  call: ToolCallView,
  tool: ToolMeta | undefined,
  result: ToolResultView,
  status: Exclude<ToolVisualStatus, 'running'>,
): string {
  if (status === 'cancelled') return '已取消'
  if (!result.showDetail) {
    if (status === 'error') return tool?.failure ?? '执行失败'
    return tool?.completion ?? '执行完成'
  }
  if (status === 'error') {
    const reason = safeSummary(result.reason, result.maxChars)
    if (reason !== '') return reason
    const outcome = shellOutcome(call.name, result.text)
    if (outcome?.status === 'error' && outcome.detail !== undefined) return outcome.detail
    const text = safeSummary(result.text, result.maxChars)
    return text === '' ? (tool?.failure ?? '执行失败') : text
  }
  const outcome = shellOutcome(call.name, result.text)
  if (outcome?.status === 'success' && outcome.detail !== undefined) return outcome.detail
  if (tool === undefined) {
    const text = safeSummary(result.text, result.maxChars)
    return text === '' ? '执行完成' : text
  }
  return tool.completion
}

interface ShellOutcome {
  status: 'success' | 'error'
  detail?: string
}

function shellOutcome(name: string, text: string | undefined): ShellOutcome | undefined {
  if (!SHELL_TOOLS.has(name) || typeof text !== 'string' || text.trim() === '') return undefined
  const tail = text.trimEnd().split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '').slice(-3)
  let timeout = false
  let signal: string | undefined
  let shellExit: RegExpExecArray | null = null
  let exit: RegExpExecArray | null = null
  for (const line of tail) {
    if (TIMEOUT_MARKER.test(line)) timeout = true
    signal = SIGNAL_MARKER.exec(line)?.[1] ?? signal
    shellExit = SHELL_EXIT_MARKER.exec(line) ?? shellExit
    exit = EXIT_CODE_MARKER.exec(line) ?? exit
  }
  if (timeout) return { status: 'error', detail: '执行超时' }
  if (signal !== undefined) return { status: 'error', detail: `被信号 ${signal} 终止` }
  if (shellExit !== null) {
    const code = shellExit[1]
    return { status: 'error', detail: code === undefined ? 'shell 已退出' : `shell 已退出（代码 ${code}）` }
  }
  if (exit !== null) {
    const code = exit[1]!
    if (code === 'null') return { status: 'error', detail: '退出码未知' }
    const value = Number(code)
    return { status: value === 0 ? 'success' : 'error', detail: `退出码 ${value}` }
  }
  return undefined
}

function keyObject(tool: ToolMeta, args: Record<string, unknown>): string {
  switch (tool.kind) {
    case 'file-read':
    case 'file-write': {
      const path = stringField(args, ['path', 'file_path', 'filePath', 'file'])
      return path === undefined ? '' : code(compressPath(path))
    }
    case 'search': {
      const query = stringField(args, ['pattern', 'query', 'regex', 'glob', 'needle'])
      const scope = stringField(args, ['path', 'directory', 'dir', 'cwd', 'root'])
      const parts: string[] = []
      if (query !== undefined) parts.push(code(truncateText(keyText(query), 60)))
      if (scope !== undefined) parts.push(code(compressPath(scope, 40)))
      return parts.join(' · ')
    }
    case 'command': {
      const command = stringField(args, ['command', 'cmd', 'code'])
      return command === undefined ? '' : code(truncateText(keyText(command), 100))
    }
    case 'web-search': {
      const queries = stringArrayField(args, ['queries', 'query']).join('、')
      return queries === '' ? '' : code(truncateText(keyText(queries), 60))
    }
    case 'web-fetch': {
      const url = stringField(args, ['url', 'href'])
      return url === undefined ? '' : code(truncateText(keyText(shortUrl(url)), 60))
    }
    case 'delegate': {
      const role = stringField(args, ['role', 'agent', 'name'])
      const task = stringField(args, ['description', 'task', 'title', 'prompt', 'instruction'])
      const parts = [role, task].filter((part): part is string => part !== undefined)
      return parts.length === 0 ? '' : code(truncateText(keyText(parts.join(' · ')), 60))
    }
    case 'todo': {
      const todos = args['todos'] ?? args['items'] ?? args['tasks']
      if (Array.isArray(todos)) return code(`${todos.length} 项待办`)
      const summary = stringField(args, ['summary', 'title', 'text'])
      return summary === undefined ? '' : code(truncateText(keyText(summary), 60))
    }
    case 'jobs': {
      const id = stringField(args, ['job_id', 'jobId', 'id', 'name'])
      return id === undefined ? '' : code(truncateText(keyText(id), 40))
    }
    case 'skill': {
      const name = stringField(args, ['name', 'skill', 'skill_name', 'skillName'])
      return name === undefined ? '' : code(truncateText(keyText(name), 40))
    }
  }
}

function argumentsOf(value: unknown): Record<string, unknown> {
  const parsed = typeof value === 'string' ? parseJson(value) : value
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  return parsed as Record<string, unknown>
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function stringField(args: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return undefined
}

function stringArrayField(args: Record<string, unknown>, keys: readonly string[]): string[] {
  for (const key of keys) {
    const value = args[key]
    if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    if (typeof value === 'string' && value.trim() !== '') return [value]
  }
  return []
}

function safeSummary(value: string | undefined, maxChars: number): string {
  if (typeof value !== 'string') return ''
  const text = neutralize(value)
  return text === '' ? '' : truncateText(text, maxChars)
}

function truncateText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function compressPath(value: string, max = 60): string {
  const text = keyText(value)
  if (text.length <= max) return text
  const parts = text.split(/[\\/]/)
  const name = parts[parts.length - 1] || text
  if (name.length >= max) return truncateText(name, max)
  const headBudget = Math.max(0, max - name.length - 2)
  return `${text.slice(0, headBudget)}…/${name}`
}

function shortUrl(value: string): string {
  const text = cleanText(value)
  try {
    const url = new URL(text)
    return `${url.host}${url.pathname === '/' ? '' : url.pathname}`
  } catch {
    return text
  }
}

function code(value: string): string {
  return `\`${value}\``
}

function safeName(name: string): string {
  return neutralize(name) || '工具'
}

function cleanText(value: string): string {
  return value.replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim()
}

function keyText(value: string): string {
  return cleanText(value)
    .replace(/`/g, "'")
    .replace(/!\[/g, '！［')
    .replace(/\]\(/g, '］（')
}

function neutralize(value: string): string {
  return cleanText(value)
    .replace(/`/g, "'")
    .replace(/!/g, '！')
    .replace(/\[/g, '［')
    .replace(/\]/g, '］')
    .replace(/\(/g, '（')
    .replace(/\)/g, '）')
    .replace(/</g, '＜')
    .replace(/>/g, '＞')
}

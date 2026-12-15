/**
 * Agent 团队 preset 自动生成：readDocument 读取宿主 registry 的源 preset composition，
 * 文本级禁用 subagent 工具族 4 个行，经 Entry YAML 兼容解析回 entry list 后
 * agentPresets.register 声明式注册（dsh 0.1.7 删除文件根扫描协议，preset 全走 registry 注册）。
 * 兼容两种宿主 include 导出：旧宿主 `entryListSchema`（优先）与 0.3.0 `parseEntryYaml`。
 * 设计：docs/superpowers/specs/archive/2026-09-02-agent-team-preset-design.md
 */
import yaml from 'js-yaml'
import type { Context } from '@deepseek-ai/cordis'
import * as includeModule from '@deepseek-ai/cordis-plugin-include'

/**
 * 宿主 include 的两套 Entry YAML 能力（均为可选，避免对任一版本类型的硬依赖）：
 * - 旧宿主导出 `entryListSchema`（js-yaml Schema，`!!js` → JsExpr）；
 * - 0.3.0 起改为 `parseEntryYaml(content)`（yaml 库，`!!js` → JsExpr）。
 * 命名空间导入保证缺席的导出不会在模块链接期失败。
 */
export interface EntryYamlCompat {
  readonly entryListSchema?: yaml.Schema
  readonly parseEntryYaml?: (content: string) => unknown
}

/**
 * 以宿主实际提供的 Entry YAML 能力解析文本：旧 `entryListSchema` 优先（旧宿主行为不变），
 * 仅当它缺席时才走 `parseEntryYaml`（0.3.0）。两者都缺席说明宿主方言未知，
 * 抛出明确错误交由调用方 fail-soft warn + 跳过。
 */
export function parseAgentTeamYaml(source: string, include: EntryYamlCompat = includeModule): unknown {
  if (include.entryListSchema !== undefined) {
    return yaml.load(source, { schema: include.entryListSchema })
  }
  if (include.parseEntryYaml !== undefined) {
    return include.parseEntryYaml(source)
  }
  throw new Error('@deepseek-ai/cordis-plugin-include 未提供 entryListSchema 或 parseEntryYaml')
}

/** 本功能的可调配置（Config schema 在 ../index.ts）。 */
export interface AgentTeamPresetConfig {
  /** 总开关：false 时启动不注册 preset。 */
  enabled: boolean
  /** 注册的 preset id。 */
  id: string
  /** 源 preset id，读其 composition 做派生。 */
  source: string
  /** 注册 definition 的显示名。 */
  name: string
  /** 注册 definition 的描述。 */
  description: string
}

/** 禁用目标行：覆盖与 team_delegate 竞争/配套的 5 个模型可见工具所属的 4 个行。 */
export const TEAM_PRESET_DISABLED_ROWS = [
  'tool-subagent',
  'tool-subagent-fork',
  'tool-subagent-control',
  'tool-subagent-list-agents',
] as const

/**
 * 允许缺席的目标行：新版宿主把 list-agents 工具拆到独立包/改名后该行可能不再出现，
 * 缺席不视为异常（其余三个必需锚点缺席仍 warn）。存在时照常插入 `disabled: true`。
 */
export const TEAM_PRESET_OPTIONAL_ROWS: readonly string[] = ['tool-subagent-list-agents']

/**
 * 文本级锚点改写：对 4 个目标行各插入一行 `disabled: true`（缩进 = 锚点缩进 + 2 空格）。
 * 锚点是整行精确匹配 `- id: <行id>`（忽略首尾空白），防 tool-subagent 误中
 * tool-subagent-fork / tool-subagent-control 前缀；锚点所属块内（锚点行之后、
 * 首个缩进 <= 锚点缩进的非空行之前）已有 `disabled:` 键则跳过——既幂等，也避免
 * 与宿主已有的 `disabled: !!js ...` 撞出 YAML 重复键。必需锚点缺失 warn 并跳过该锚点，
 * `TEAM_PRESET_OPTIONAL_ROWS` 中的行缺席静默跳过，其余照常。除插入行外文本逐字节不变。
 */
export function disableSubagentRows(source: string, warn: (msg: string) => void): string {
  const lines = source.split('\n')
  for (const row of TEAM_PRESET_DISABLED_ROWS) {
    const anchor = `- id: ${row}`
    const index = lines.findIndex((line) => line.trim() === anchor)
    if (index === -1) {
      if (!TEAM_PRESET_OPTIONAL_ROWS.includes(row)) {
        warn(`dsh-agent-toolkit: agent-team preset 锚点行 "${anchor}" 在源 composition 中缺失，已跳过`)
      }
      continue
    }
    const indent = lines[index].length - lines[index].trimStart().length
    let hasDisabled = false
    for (let i = index + 1; i < lines.length; i += 1) {
      const line = lines[i]
      if (line.trim() === '') continue
      if (line.length - line.trimStart().length <= indent) break
      if (/^\s*disabled\s*:/.test(line)) {
        hasDisabled = true
        break
      }
    }
    if (hasDisabled) continue
    lines.splice(index + 1, 0, `${' '.repeat(indent + 2)}disabled: true`)
  }
  return lines.join('\n')
}

/** 镜像宿主 PRESET_ID 的 id 白名单：合法 id 才注册（文件协议时代兼任路径逃逸 containment 边界）。 */
const PRESET_ID = /^[a-z0-9][a-z0-9-]*$/

/**
 * agentPresets 服务的结构类型。可选服务经 ctx.get 读取（宿主约定：可选服务用
 * ctx.get，不进 inject），结构类型避免对 @deepseek-ai/dsh-agent-preset-registry 的依赖
 *（bots/index.ts 的 WorkspaceRegistryLike 先例）。
 */
interface AgentPresetsLike {
  readDocument(id: string): Promise<{ content: string }>
  register(definition: {
    id: string
    name?: string
    description?: string
    plugins: readonly unknown[]
  }): Promise<() => Promise<void>>
}

/**
 * 启动时派生并声明式注册 agent-team preset：readDocument 读源 composition →
 * disableSubagentRows 文本改写 → Entry YAML 兼容解析 → agentPresets.register。
 * 读取/解析失败 warn 降级跳过；register 失败经宿主 effect 记 error 并丢弃本次注册，
 * 插件不中断。不设为默认 preset；卸载/HMR 重组时 ctx.effect 自动注销注册，无文件残留。
 */
export async function setupAgentTeamPreset(ctx: Context, config: AgentTeamPresetConfig): Promise<void> {
  if (!config.enabled) return
  const warn = (msg: string): void => { ctx.logger.warn(msg) }
  // 无 agentPresets 服务的宿主：静默跳过（无 subagent/team_delegate 工具竞争问题）。
  const agentPresets = ctx.get('agentPresets', false) as AgentPresetsLike | undefined
  if (agentPresets === undefined) return
  if (!PRESET_ID.test(config.id)) {
    warn(`dsh-agent-toolkit: agentTeamPreset.id "${config.id}" 不是合法 preset id，跳过 agent-team 生成`)
    return
  }
  let source: string
  try {
    source = (await agentPresets.readDocument(config.source)).content
  } catch (error) {
    warn(`dsh-agent-toolkit: 读取源 preset "${config.source}" 失败，跳过 agent-team 生成：${error instanceof Error ? error.message : String(error)}`)
    return
  }
  let plugins: unknown
  try {
    plugins = parseAgentTeamYaml(disableSubagentRows(source, warn))
  } catch (error) {
    warn(`dsh-agent-toolkit: 解析派生 composition 失败，跳过 agent-team 生成：${error instanceof Error ? error.message : String(error)}`)
    return
  }
  // 注册生命周期交给 ctx.effect：插件卸载（含 HMR 重组）时宿主自动注销 preset，
  // 替代 0.1.5 时代的标记目录与自愈重写。
  ctx.effect(
    () => agentPresets.register({ id: config.id, name: config.name, description: config.description, plugins: plugins as readonly unknown[] }),
    'dsh-agent-toolkit: agent-team preset',
  )
}

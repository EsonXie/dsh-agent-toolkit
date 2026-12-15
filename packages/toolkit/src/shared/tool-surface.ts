/** 工具面共享适配：0.2.x 的 schemas() 与 0.3.0 的 getAll() 二选一读取。
 * 旧接口优先（同时存在时绝不切换路径）；两者都缺席是能力缺失，必须响亮失败，
 * 不做空表或内置常量兜底。不捕获工具根/组合错误，交给调用方的错误策略。 */
import type { Context } from '@deepseek-ai/cordis'
import { scopeOf, type ScopeKey } from '@deepseek-ai/dsh-scope'
// type-only 激活 dsh-tools 对 cordis Context 的声明合并（ctx.tools）。
import type {} from '@deepseek-ai/dsh-tools'

/** 局部结构类型：两代 ToolsService 的可见面读取接口（可选，避免按宿主版本分支）。 */
interface ToolSurface {
  schemas?(scope?: ScopeKey): readonly { name: string }[]
  getAll?(scope?: ScopeKey): readonly { name: string }[]
}

/** 读取调用方 scope（省略即 global/顶层）可见的工具名，保持宿主返回顺序。 */
export function listVisibleToolNames(ctx: Context, scope?: ScopeKey): string[] {
  const tools = ctx.tools as unknown as ToolSurface
  if (typeof tools.schemas === 'function') return tools.schemas(scope).map((tool) => tool.name)
  if (typeof tools.getAll === 'function') return tools.getAll(scope).map((tool) => tool.name)
  throw Object.assign(
    new Error('dsh-agent-toolkit: 宿主工具注册表既没有 schemas() 也没有 getAll()，无法枚举工具面'),
    { code: 'TOOL_SURFACE_UNAVAILABLE' },
  )
}

/** 解析 Agent 的工具面 scope：插件侧 scopeOf 可读时用宿主 tag，链接开发双模块实例读不到时回退 Agent 身份。 */
export function agentScopeOf(ctx: Context, agent?: ScopeKey): ScopeKey | undefined {
  return scopeOf(ctx) ?? agent
}

/** 仅判断旧版 schemas() 能力是否存在；不触发任何工具枚举。 */
export function hasLegacyToolSchemas(ctx: Context): boolean {
  return typeof (ctx.tools as unknown as ToolSurface).schemas === 'function'
}

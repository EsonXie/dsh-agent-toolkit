/** 动态工具名册：团队 preset 面经宿主 standing scope 枚举，agentPresets 缺席/普通失败
 *  回退 NATIVE_TOOL_NAMES 常量。每次调用现算，不缓存——standing mount 由宿主按
 *  composition 文件代际缓存，view 遍历是纯内存操作。
 *  能力优先级：standingKeyFor（0.2.x）→ !schemas && acquireScope（0.3.0 租约）→
 *  常量 fallback；旧 schemas 存在时绝不切到 getAll。
 *  设计：docs/superpowers/specs/archive/2026-09-07-dynamic-tool-catalog-design.md */
import type { Context } from '@deepseek-ai/cordis'
import { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
// type-only 激活 dsh-tools 对 cordis Context 的声明合并（ctx.tools）。
import type {} from '@deepseek-ai/dsh-tools'
import { NATIVE_TOOL_NAMES } from '../channels/basic-tools.ts'
import { hasLegacyToolSchemas, listVisibleToolNames } from '../shared/tool-surface.ts'

/** agentPresets 服务的结构类型（可选服务经 ctx.get 读取，team-preset.ts AgentPresetsLike 先例）。*/
export interface PresetStandingLike {
  standingKeyFor?(id?: string): Promise<ScopeKey>
  acquireScope?(id?: string): Promise<{ key: ScopeKey } & AsyncDisposable>
}

/** 工具根/组合错误是硬错误：preset 枚举不得用常量 fallback 掩盖。 */
function isFatalToolSurfaceError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const { code, name } = error as { code?: unknown; name?: unknown }
  return code === 'TOOL_REGISTRY_UNAVAILABLE'
    || code === 'INVALID_TOOL_COMPOSITION'
    || code === 'TOOL_SURFACE_UNAVAILABLE'
    || name === 'ToolCompositionError'
}

/** 枚举 preset 面：standing 视图 = global 层 + preset 层，减去 global 名与 run_code。 */
function presetNamesFrom(ctx: Context, key: ScopeKey): string[] {
  const global = new Set(listVisibleToolNames(ctx))
  return listVisibleToolNames(ctx, key)
    .filter((name) => !global.has(name) && name !== RUN_CODE_NAME)
    .sort()
}

function fallback(ctx: Context, presetId: string, error: unknown): string[] {
  ctx.logger.warn(
    `dsh-agent-toolkit: 枚举 preset "${presetId}" 工具面失败，回退内置常量：${error instanceof Error ? error.message : String(error)}`,
  )
  return [...NATIVE_TOOL_NAMES]
}

/** Agents 面板/迁移/创建命令共用的工具名册。*/
export interface ToolCatalog {
  /** 团队 preset 工具面（不含 global 名与 run_code 保留名，字典序）。*/
  listPresetTools(): Promise<string[]>
  /** 顶层注册表全局工具名（不含 run_code 保留名）。*/
  listGlobalTools(): string[]
}

export function createToolCatalog(ctx: Context, presetId: string): ToolCatalog {
  return {
    async listPresetTools() {
      // 惰性解析（attachments 教训：apply 期一次性捕获会吃到未注册的 undefined）。
      const presets = ctx.get('agentPresets', false) as PresetStandingLike | undefined
      if (presets === undefined) return [...NATIVE_TOOL_NAMES]

      if (presets.standingKeyFor !== undefined) {
        try {
          return presetNamesFrom(ctx, await presets.standingKeyFor(presetId))
        } catch (error) {
          if (isFatalToolSurfaceError(error)) throw error
          return fallback(ctx, presetId, error)
        }
      }

      // 0.3.0：acquireScope 是代际租约，成功/普通失败都必须恰好释放一次；
      // finally 的释放错误自然越过 return/catch 向外传播。
      if (!hasLegacyToolSchemas(ctx) && presets.acquireScope !== undefined) {
        let lease: ({ key: ScopeKey } & AsyncDisposable) | undefined
        try {
          lease = await presets.acquireScope(presetId)
          return presetNamesFrom(ctx, lease.key)
        } catch (error) {
          if (isFatalToolSurfaceError(error)) throw error
          return fallback(ctx, presetId, error)
        } finally {
          if (lease !== undefined) await lease[Symbol.asyncDispose]()
        }
      }

      return fallback(ctx, presetId, new Error('宿主未提供 standingKeyFor，且不满足 acquireScope 分支（旧 schemas 存在或 acquireScope 缺席）'))
    },
    listGlobalTools() {
      return listVisibleToolNames(ctx).filter((name) => name !== RUN_CODE_NAME)
    },
  }
}

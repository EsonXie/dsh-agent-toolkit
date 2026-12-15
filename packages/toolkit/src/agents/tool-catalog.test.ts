/** 动态名册：standing 面枚举（去 global、减 run_code、排序）；旧 schemas 优先，
 *  0.3.0 走 acquireScope 租约 + getAll；agentPresets 缺席/普通失败回退常量。*/
import { describe, expect, test, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createToolCatalog } from './tool-catalog.ts'
import { NATIVE_TOOL_NAMES } from '../channels/basic-tools.ts'

interface FakePresets {
  standingKeyFor?: (id?: string) => Promise<unknown>
  acquireScope?: (id?: string) => Promise<{ key: unknown } & AsyncDisposable>
}

/** 旧版工具面：globalNames/presetNames 由 schemas(scope) 返回。 */
function fakeCtx(options: {
  presets?: FakePresets | undefined
  globalNames?: string[]
  presetNames?: string[]
}) {
  const warns: string[] = []
  const ctx = {
    get: (name: string) => (name === 'agentPresets' ? options.presets : undefined),
    tools: {
      schemas: (scope?: unknown) =>
        (scope === undefined ? (options.globalNames ?? []) : (options.presetNames ?? []))
          .map((name) => ({ name, description: '', parameters: {} })),
    },
    logger: { warn: (msg: string) => { warns.push(msg) } },
  } as unknown as Context
  return { ctx, warns }
}

/** 0.3.0 形状：只有 getAll(scope)，每项直接暴露 name。 */
function fakeModernCtx(options: {
  presets: FakePresets
  globalNames?: string[]
  presetNames?: string[]
  getAllError?: unknown
  presetError?: unknown
}) {
  const warns: string[] = []
  const getAll = vi.fn((scope?: unknown) => {
    if (options.getAllError !== undefined) throw options.getAllError
    if (scope === undefined) return (options.globalNames ?? []).map((name) => ({ name }))
    if (options.presetError !== undefined) throw options.presetError
    return (options.presetNames ?? []).map((name) => ({ name }))
  })
  const ctx = {
    get: (name: string) => (name === 'agentPresets' ? options.presets : undefined),
    tools: { getAll },
    logger: { warn: (msg: string) => { warns.push(msg) } },
  } as unknown as Context
  return { ctx, warns, getAll }
}

function leaseFor(key: unknown, dispose: () => Promise<void>) {
  return { key, [Symbol.asyncDispose]: dispose }
}

describe('createToolCatalog', () => {
  test('preset 集 = standing 面减 global 名集、减 run_code，字典序排序', async () => {
    const { ctx } = fakeCtx({
      presets: { standingKeyFor: async () => ({ agentPreset: 'agent-team' }) },
      globalNames: ['team_delegate', 'run_code'],
      // standing 视图 = global 层 + preset 层（宿主 view() 语义）。
      presetNames: ['web_search', 'team_delegate', 'pwsh', 'todo_write', 'run_code', 'read'],
    })
    const catalog = createToolCatalog(ctx, 'agent-team')
    expect(await catalog.listPresetTools()).toEqual(['pwsh', 'read', 'todo_write', 'web_search'])
  })

  test('agentPresets 缺席（旧宿主）→ 回退 NATIVE_TOOL_NAMES 常量，不 warn', async () => {
    const { ctx, warns } = fakeCtx({ presets: undefined })
    const catalog = createToolCatalog(ctx, 'agent-team')
    expect(await catalog.listPresetTools()).toEqual([...NATIVE_TOOL_NAMES])
    expect(warns).toEqual([])
  })

  test('standingKeyFor 抛错（preset 缺失/broken）→ warn + 回退常量', async () => {
    const { ctx, warns } = fakeCtx({
      presets: { standingKeyFor: async () => { throw new Error('preset "agent-team" not found') } },
    })
    const catalog = createToolCatalog(ctx, 'agent-team')
    expect(await catalog.listPresetTools()).toEqual([...NATIVE_TOOL_NAMES])
    expect(warns).toHaveLength(1)
    expect(warns[0]).toContain('agent-team')
  })

  test('global 集 = 顶层视图减 run_code', () => {
    const { ctx } = fakeCtx({ globalNames: ['team_delegate', 'run_code'] })
    const catalog = createToolCatalog(ctx, 'agent-team')
    expect(catalog.listGlobalTools()).toEqual(['team_delegate'])
  })

  test('schemas + acquireScope 且无 standingKeyFor：仍走旧 fallback，不调用 acquireScope', async () => {
    const acquireScope = vi.fn()
    const { ctx, warns } = fakeCtx({
      presets: { acquireScope },
      globalNames: ['team_delegate'],
      presetNames: ['read'],
    })
    const catalog = createToolCatalog(ctx, 'agent-team')
    expect(await catalog.listPresetTools()).toEqual([...NATIVE_TOOL_NAMES])
    expect(acquireScope).not.toHaveBeenCalled()
    expect(warns).toHaveLength(1)
    expect(warns[0]).toContain('agent-team')
  })

  test('getAll + acquireScope：减 global/run_code、排序，并成功释放租约一次', async () => {
    const dispose = vi.fn(async () => undefined)
    const acquireScope = vi.fn(async () => leaseFor({ agentPreset: 'agent-team' }, dispose))
    const { ctx } = fakeModernCtx({
      presets: { acquireScope },
      globalNames: ['team_delegate', 'run_code'],
      presetNames: ['web_search', 'team_delegate', 'pwsh', 'todo_write', 'run_code', 'read'],
    })
    const catalog = createToolCatalog(ctx, 'agent-team')
    expect(await catalog.listPresetTools()).toEqual(['pwsh', 'read', 'todo_write', 'web_search'])
    expect(acquireScope).toHaveBeenCalledWith('agent-team')
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  test('preset 枚举抛普通错误：warn + fallback，租约仍释放一次', async () => {
    const dispose = vi.fn(async () => undefined)
    const { ctx, warns } = fakeModernCtx({
      presets: { acquireScope: async () => leaseFor({}, dispose) },
      globalNames: ['team_delegate'],
      presetError: new Error('preset "agent-team" broken'),
    })
    const catalog = createToolCatalog(ctx, 'agent-team')
    expect(await catalog.listPresetTools()).toEqual([...NATIVE_TOOL_NAMES])
    expect(warns).toHaveLength(1)
    expect(warns[0]).toContain('agent-team')
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  test('租约释放抛错：错误原样抛出，即使枚举失败也不被 fallback 吞掉', async () => {
    const disposeError = new Error('lease dispose failed')
    const successPath = fakeModernCtx({
      presets: { acquireScope: async () => leaseFor({}, async () => { throw disposeError }) },
      globalNames: [],
      presetNames: ['read'],
    })
    await expect(createToolCatalog(successPath.ctx, 'agent-team').listPresetTools())
      .rejects.toBe(disposeError)

    const fallbackPath = fakeModernCtx({
      presets: { acquireScope: async () => leaseFor({}, async () => { throw disposeError }) },
      globalNames: [],
      presetError: new Error('preset read failed'),
    })
    await expect(createToolCatalog(fallbackPath.ctx, 'agent-team').listPresetTools())
      .rejects.toBe(disposeError)
  })

  test('getAll 抛 ToolRegistryUnavailableError：原样抛出，不返回 NATIVE_TOOL_NAMES，租约释放一次', async () => {
    const unavailable = Object.assign(new Error('selected tool registry is unavailable'), {
      name: 'ToolRegistryUnavailableError',
      code: 'TOOL_REGISTRY_UNAVAILABLE',
    })
    const dispose = vi.fn(async () => undefined)
    const { ctx, warns } = fakeModernCtx({
      presets: { acquireScope: async () => leaseFor({}, dispose) },
      getAllError: unavailable,
    })
    const catalog = createToolCatalog(ctx, 'agent-team')
    await expect(catalog.listPresetTools()).rejects.toBe(unavailable)
    expect(warns).toEqual([])
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  test('getAll 抛 ToolCompositionError：原样抛出，不 fallback', async () => {
    const composition = Object.assign(new Error('tool "read" has several definitions'), {
      name: 'ToolCompositionError',
      code: 'INVALID_TOOL_COMPOSITION',
    })
    const dispose = vi.fn(async () => undefined)
    const { ctx, warns } = fakeModernCtx({
      presets: { acquireScope: async () => leaseFor({}, dispose) },
      getAllError: composition,
    })
    const catalog = createToolCatalog(ctx, 'agent-team')
    await expect(catalog.listPresetTools()).rejects.toBe(composition)
    expect(warns).toEqual([])
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  test('acquireScope 抛普通错误：warn + fallback（尚未取得租约）', async () => {
    const { ctx, warns } = fakeModernCtx({
      presets: { acquireScope: async () => { throw new Error('Unknown preset "agent-team"') } },
    })
    const catalog = createToolCatalog(ctx, 'agent-team')
    expect(await catalog.listPresetTools()).toEqual([...NATIVE_TOOL_NAMES])
    expect(warns).toHaveLength(1)
    expect(warns[0]).toContain('agent-team')
  })

  test('工具注册表两代接口都缺席：能力缺失错误原样抛出，不降级为常量，租约仍释放', async () => {
    const dispose = vi.fn(async () => undefined)
    const warns: string[] = []
    const ctx = {
      get: () => ({ acquireScope: async () => leaseFor({}, dispose) }),
      tools: {},
      logger: { warn: (msg: string) => { warns.push(msg) } },
    } as unknown as Context
    const catalog = createToolCatalog(ctx, 'agent-team')
    await expect(catalog.listPresetTools()).rejects.toThrow(/schemas/)
    expect(warns).toEqual([])
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  test('顶层 listGlobalTools 在 getAll 下同样过滤 run_code', () => {
    const { ctx } = fakeModernCtx({
      presets: {},
      globalNames: ['team_delegate', 'run_code', 'read'],
    })
    const catalog = createToolCatalog(ctx, 'agent-team')
    expect(catalog.listGlobalTools()).toEqual(['team_delegate', 'read'])
  })
})

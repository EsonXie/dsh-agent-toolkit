/** 工具面共享适配：旧 schemas() 优先，新 getAll() 兜底；两者缺席才响亮失败。 */
import { describe, expect, test, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createScope, type ScopeKey } from '@deepseek-ai/dsh-scope'
import { agentScopeOf, hasLegacyToolSchemas, listVisibleToolNames } from './tool-surface.ts'

const SCOPE = { agentPreset: 'agent-team' } as unknown as ScopeKey

/** fake ctx：按需注入 schemas/getAll 两种工具注册表视图。 */
function fakeCtx(tools: {
  schemas?: (scope?: ScopeKey) => readonly { name: string }[]
  getAll?: (scope?: ScopeKey) => readonly { name: string }[]
}) {
  return { tools } as unknown as Context
}

describe('listVisibleToolNames', () => {
  test('只有 schemas 时按 scope 返回名字', () => {
    const schemas = vi.fn((scope?: ScopeKey) =>
      (scope === SCOPE ? ['web_search', 'run_code'] : ['team_delegate']).map((name) => ({ name })))
    const ctx = fakeCtx({ schemas })
    expect(listVisibleToolNames(ctx)).toEqual(['team_delegate'])
    expect(listVisibleToolNames(ctx, SCOPE)).toEqual(['web_search', 'run_code'])
    expect(schemas).toHaveBeenNthCalledWith(1, undefined)
    expect(schemas).toHaveBeenNthCalledWith(2, SCOPE)
  })

  test('schemas/getAll 同时存在时只调用 schemas', () => {
    const schemas = vi.fn(() => [{ name: 'legacy_face' }])
    const getAll = vi.fn(() => [{ name: 'new_face' }])
    const ctx = fakeCtx({ schemas, getAll })
    expect(listVisibleToolNames(ctx)).toEqual(['legacy_face'])
    expect(getAll).not.toHaveBeenCalled()
  })

  test('schemas 缺席时从 getAll() 每项的 tool.name 读取', () => {
    const getAll = vi.fn((scope?: ScopeKey) =>
      (scope === SCOPE ? ['read', 'write'] : ['global_tool']).map((name) => ({ name })))
    const ctx = fakeCtx({ getAll })
    expect(listVisibleToolNames(ctx)).toEqual(['global_tool'])
    expect(listVisibleToolNames(ctx, SCOPE)).toEqual(['read', 'write'])
    expect(getAll).toHaveBeenNthCalledWith(2, SCOPE)
  })

  test('schemas/getAll 都缺席：抛出明确的能力缺失错误', () => {
    const ctx = fakeCtx({})
    let caught: unknown
    try {
      listVisibleToolNames(ctx)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).toMatch(/schemas/)
    expect((caught as Error).message).toMatch(/getAll/)
    expect(caught).toMatchObject({ code: 'TOOL_SURFACE_UNAVAILABLE' })
  })

  test('getAll 抛出 ToolRegistryUnavailableError：原样透传，不返回空表或内置常量', () => {
    const unavailable = Object.assign(new Error('selected tool registry is unavailable'), {
      name: 'ToolRegistryUnavailableError',
      code: 'TOOL_REGISTRY_UNAVAILABLE',
    })
    const ctx = fakeCtx({ getAll: () => { throw unavailable } })
    let caught: unknown
    try {
      listVisibleToolNames(ctx)
    } catch (error) {
      caught = error
    }
    expect(caught).toBe(unavailable)
  })
})

describe('hasLegacyToolSchemas', () => {
  test('仅按 schemas 是否为函数判断，不触发枚举', () => {
    const schemas = vi.fn(() => [{ name: 'read' }])
    expect(hasLegacyToolSchemas(fakeCtx({ schemas }))).toBe(true)
    expect(schemas).not.toHaveBeenCalled()

    const getAll = vi.fn(() => [{ name: 'read' }])
    expect(hasLegacyToolSchemas(fakeCtx({ getAll }))).toBe(false)
    expect(getAll).not.toHaveBeenCalled()

    expect(hasLegacyToolSchemas(fakeCtx({}))).toBe(false)
  })

describe('agentScopeOf', () => {
  test('插件 scopeOf 可读时沿用宿主 tag', () => {
    const bare = new Context()
    const key: ScopeKey = { agent: 'scoped' }
    const scope = createScope(bare, key)
    const fallback: ScopeKey = { agent: 'fallback' }
    expect(agentScopeOf(scope.ctx, fallback)).toBe(key)
    void bare.fiber.dispose()
  })

  test('插件 scopeOf 读不到宿主 tag 时回退 Agent 身份', () => {
    const fallback: ScopeKey = { agent: 'fallback' }
    expect(agentScopeOf(new Context(), fallback)).toBe(fallback)
  })

  test('既无 tag 又无 Agent 时返回 undefined', () => {
    expect(agentScopeOf(new Context())).toBeUndefined()
  })
})

})

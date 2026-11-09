import { describe, expect, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt, { type AssembleContext, type PromptAssembly } from '@deepseek-ai/dsh-system-prompt'
import { createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import type { Scope, ScopeKey } from '@deepseek-ai/dsh-scope'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { setupPrompt, type LayerView } from './index.ts'
import { BASE_TEXT } from './defaults.ts'

/** 构造最小 agent 替身：options（创建期模型）+ 可变 session（钉住缓存按 session.id 失效）。 */
function fakeAgent(options: { provider?: string; model?: string }, session: { id: string } = { id: 's1' }): Agent {
  return { options, session } as unknown as Agent
}

const CONFIG = {
  layers: [{ name: 'persona', order: 10, text: 'P' }],
  rules: [
    { match: { modelPattern: 'claude*' }, overrides: { base: 'CLAUDE-BASE' } },
    { match: { modelPattern: 'deepseek*' }, append: 'DS-NOTES' },
  ],
}

function fakeSource(layers: typeof CONFIG.layers): LayerView {
  return { get: () => layers, getIdentity: () => '', subscribe: () => () => {} }
}

/** 挂 SystemPrompt + 宿主变量（照 agent-loop）+ prompt-stack。 */
async function boot(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt, { personaPrefix: '' })
  ctx.systemPrompt.variable('model', context => context.agent?.options?.model)
  ctx.systemPrompt.variable('provider', context => context.agent?.options?.provider)
  setupPrompt(ctx, { source: fakeSource(CONFIG.layers), rules: CONFIG.rules })
  return ctx
}

/** 照 system-prompt scoped.spec.ts 的方式铸造一个 agent 级 scope。 */
async function mintScope(ctx: Context, name: string): Promise<Scope> {
  let scope!: Scope
  await ctx.plugin(Object.assign((inner: Context) => { scope = createScope(inner, { name }) },
    { inject: ['systemPrompt'] }))
  return scope
}

function scopeKeyOf(scope: Scope): ScopeKey {
  return scopeOf(scope.ctx)!
}

/** 可变运行时选择（照 dsh ModelSelectionRef：current 随后续选择改变）。 */
interface MutableSelection { current: { provider: string; model: string } | undefined }

/**
 * 0.2.1 旧宿主链路：模拟 dsh model-selection（packages/core/agent/src/model-selection.ts）：
 * agent 创建期在 agent scope 注册 waterfall 监听器，next() 之后把
 * variables.provider/model 覆盖为当前运行时选择。
 */
function installLegacyRuntimeSelection(scope: Scope, selection: MutableSelection): void {
  scope.ctx.on('system-prompt/assemble', async (_assembly: PromptAssembly, _context: AssembleContext, next: () => Promise<PromptAssembly>) => {
    const assembled = await next()
    const selected = selection.current
    if (selected === undefined) return assembled
    return {
      ...assembled,
      variables: { ...assembled.variables, provider: selected.provider, model: selected.model },
    }
  })
}

function sectionTexts(sections: Array<{ name: string; text: string }>): Record<string, string> {
  return Object.fromEntries(sections.map(section => [section.name, section.text]))
}

/**
 * 0.2.2 宿主在 AssembleContext 上携带的模型选择。本地交叉类型让测试不依赖
 * 旧宿主声明该字段，同时保持源码在 0.2.1 类型下的可编译性。
 */
type ModelSelectionContext = AssembleContext & {
  modelSelection?: Readonly<{ provider: string; model: string }>
}

/** 以 0.2.2 的 context.modelSelection 方式组装（仅测试侧注入该字段）。 */
function assembleWithSelection(
  ctx: Context,
  scope: Scope,
  agent: Agent,
  selection: { provider: string; model: string } | undefined,
): Promise<PromptAssembly> {
  const context: ModelSelectionContext = { scope: scopeKeyOf(scope), agent }
  if (selection !== undefined) context.modelSelection = selection
  return ctx.systemPrompt.assemble(context)
}

describe('运行时模型匹配（web 会话选模型场景）', () => {
  test('首条消息按当次选择的模型解析（覆盖创建期 options）', async () => {
    const ctx = await boot()
    const scope = await mintScope(ctx, 'agent')
    const selection: MutableSelection = { current: { provider: 'anthropic', model: 'claude-sonnet-4' } }
    installLegacyRuntimeSelection(scope, selection)
    // 创建期 deepseek（全局默认），发首条消息前选了 claude —— 复刻用户场景
    const assembly = await ctx.systemPrompt.assemble({
      scope: scopeKeyOf(scope),
      agent: fakeAgent({ provider: 'deepseek', model: 'deepseek-v4' }),
    })
    const texts = sectionTexts(assembly.sections)
    expect(texts['prompt-stack:base']).toBe('CLAUDE-BASE')
    expect(texts['prompt-stack:persona']).toBe('P')
    // claude 规则无 append；创建期的 deepseek 规则不生效
    expect(texts['prompt-stack:model-notes']).toBe('')
  })

  test('首条消息后钉住：会话中途切模型不再改系统提示词', async () => {
    const ctx = await boot()
    const scope = await mintScope(ctx, 'agent')
    const selection: MutableSelection = { current: { provider: 'anthropic', model: 'claude-sonnet-4' } }
    installLegacyRuntimeSelection(scope, selection)
    const agent = fakeAgent({ provider: 'deepseek', model: 'deepseek-v4' })
    const first = sectionTexts((await ctx.systemPrompt.assemble({ scope: scopeKeyOf(scope), agent })).sections)
    expect(first['prompt-stack:base']).toBe('CLAUDE-BASE')
    // 会话中途切到 deepseek —— 系统提示词保持首条消息时的解析结果
    selection.current = { provider: 'deepseek', model: 'deepseek-v4' }
    const second = sectionTexts((await ctx.systemPrompt.assemble({ scope: scopeKeyOf(scope), agent })).sections)
    expect(second['prompt-stack:base']).toBe('CLAUDE-BASE')
    expect(second['prompt-stack:model-notes']).toBe('')
  })

  test('新会话（session id 变化）重新解析', async () => {
    const ctx = await boot()
    const scope = await mintScope(ctx, 'agent')
    const selection: MutableSelection = { current: { provider: 'anthropic', model: 'claude-sonnet-4' } }
    installLegacyRuntimeSelection(scope, selection)
    const key = scopeKeyOf(scope)
    // 同一 agent（blank 会话复用），session id 变化代表 clear/新会话
    const session = { id: 's1' }
    const agent = fakeAgent({ provider: 'deepseek', model: 'deepseek-v4' }, session)
    const first = sectionTexts((await ctx.systemPrompt.assemble({ scope: key, agent })).sections)
    expect(first['prompt-stack:base']).toBe('CLAUDE-BASE')
    // clear/新会话：session id 变了，按新的当前选择重新解析
    selection.current = { provider: 'deepseek', model: 'deepseek-v4' }
    session.id = 's2'
    const second = sectionTexts((await ctx.systemPrompt.assemble({ scope: key, agent })).sections)
    expect(second['prompt-stack:base']).toBe(BASE_TEXT)
    expect(second['prompt-stack:model-notes']).toBe('DS-NOTES')
  })

  test('无运行时选择时回退创建期 options（不回归）', async () => {
    const ctx = await boot()
    const scope = await mintScope(ctx, 'agent')
    const selection: MutableSelection = { current: undefined }
    installLegacyRuntimeSelection(scope, selection)
    const assembly = await ctx.systemPrompt.assemble({
      scope: scopeKeyOf(scope),
      agent: fakeAgent({ provider: 'deepseek', model: 'deepseek-v4' }),
    })
    const texts = sectionTexts(assembly.sections)
    expect(texts['prompt-stack:base']).toBe(BASE_TEXT)
    expect(texts['prompt-stack:model-notes']).toBe('DS-NOTES')
  })
})

describe('运行时模型匹配（0.2.2 modelSelection 链路）', () => {
  test('modelSelection 覆盖创建期 options', async () => {
    const ctx = await boot()
    const scope = await mintScope(ctx, 'agent')
    // 0.2.2 运行时选择只经 context.modelSelection 传入，不再写 variables。
    const assembly = await assembleWithSelection(
      ctx,
      scope,
      fakeAgent({ provider: 'deepseek', model: 'deepseek-v4' }),
      { provider: 'anthropic', model: 'claude-sonnet-4' },
    )
    const texts = sectionTexts(assembly.sections)
    expect(texts['prompt-stack:base']).toBe('CLAUDE-BASE')
    expect(texts['prompt-stack:model-notes']).toBe('')
  })

  test('首条钉住与新 session 重解', async () => {
    const ctx = await boot()
    const scope = await mintScope(ctx, 'agent')
    const session = { id: 's1' }
    const agent = fakeAgent({ provider: 'deepseek', model: 'deepseek-v4' }, session)
    const first = sectionTexts((await assembleWithSelection(
      ctx, scope, agent, { provider: 'anthropic', model: 'claude-sonnet-4' },
    )).sections)
    expect(first['prompt-stack:base']).toBe('CLAUDE-BASE')
    expect(first['prompt-stack:model-notes']).toBe('')
    // 会话中途切到 deepseek —— 钉住首次解析的 claude。
    const second = sectionTexts((await assembleWithSelection(
      ctx, scope, agent, { provider: 'deepseek', model: 'deepseek-v4' },
    )).sections)
    expect(second['prompt-stack:base']).toBe('CLAUDE-BASE')
    expect(second['prompt-stack:model-notes']).toBe('')
    // clear/新会话：session id 变化后按新的选择重新解析。
    session.id = 's2'
    const third = sectionTexts((await assembleWithSelection(
      ctx, scope, agent, { provider: 'deepseek', model: 'deepseek-v4' },
    )).sections)
    expect(third['prompt-stack:base']).toBe(BASE_TEXT)
    expect(third['prompt-stack:model-notes']).toBe('DS-NOTES')
  })
})

import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { KvTable } from '@deepseek-ai/dsh-storage-domain'
import { setupBots, type BotsModuleConfig, type BotsDeps } from './index.ts'
import type { AgentRegistry } from '../agents/registry.ts'
import type { Binding, BotRecord } from './store.ts'
import type { ApprovalOutcome, ApprovalRequestLike } from '../channels/approval/center.ts'
import type { QuestionAnswerLike, QuestionRequestLike } from '../channels/questions/center.ts'
import { createAgentsPort } from '../channels/agents-port.ts'
import { BotRuntime } from '../channels/runtime.ts'
import type { SessionRuntime } from '../channels/ports.ts'

vi.mock('../channels/agents-port.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../channels/agents-port.ts')>()
  return { ...original, createAgentsPort: vi.fn(original.createAgentsPort) }
})

beforeEach(() => vi.mocked(createAgentsPort).mockClear())

function makeConfig(approval: boolean, questions = true): BotsModuleConfig {
  return {
    cardUpdateThrottleMs: 500,
    cardMaxBytes: 28000,
    cardPrintStep: 5,
    processMaxBytes: 8000,
    registerAppTimeoutMs: 600000,
    processingReactionEmoji: 'OneSecond',
    errorDetailMaxChars: 500,
    injectSender: true,
    approval,
    questions,
    questionTimeoutMs: 300000,
    approvalTimeoutMs: 300000,
    docMaxBytes: 0,
    sessionsPageSize: 0,
    debugLog: false,
    debugLogDir: '',
    debugLogRetentionDays: 7,
    imageUpload: true,
    processPanelMode: 'mixed',
    toolResults: true,
    toolResultMaxChars: 200,
    titleMaxAttempts: 2,
  }
}

function makeRegistry(): AgentRegistry {
  return {
    list: () => [],
    get: () => undefined,
    upsert: async () => undefined,
    remove: async () => undefined,
    subscribe: () => () => undefined,
  }
}

/** 内存 KvTable（够 setupBots 启动链消费：get/keys/put/delete）。 */
// deleteMany 在 0.2.1 的 KvTable 上不存在、0.2.2 起必填，故在交集里声明以兼容两版。
function makeTable<V>(): KvTable<string, V> & { deleteMany(keys: readonly string[]): Promise<number> } {
  const records = new Map<string, V>()
  return {
    get: (key) => records.get(key),
    entries: () => records.entries(),
    keys: () => records.keys(),
    get size() { return records.size },
    put: async (key, value) => { records.set(key, value) },
    delete: async (key) => records.delete(key),
    deleteMany: async (keys: readonly string[]) => {
      let deleted = 0
      for (const key of new Set(keys)) if (records.delete(key)) deleted += 1
      return deleted
    },
    update: async (key, fn) => {
      const current = records.get(key)
      if (current === undefined) throw new Error(`missing-key: ${key}`)
      const next = fn(current)
      records.set(key, next)
      return next
    },
  }
}

/** setupBots 依赖：registry + 由插件入口打开的 project_bot 表句柄。 */
function makeDeps(overrides: Partial<BotsDeps> = {}): BotsDeps {
  return {
    registry: makeRegistry(),
    bots: makeTable<BotRecord>(),
    bindings: makeTable<Binding>(),
    ...overrides,
  }
}

function makeCtx(permissionPresets?: unknown, sessionTitle?: unknown): { ctx: Context; on: ReturnType<typeof vi.fn> } {
  const on = vi.fn(() => () => {})
  const ctx = {
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
    effect: () => {},
    on,
    credentials: { set: vi.fn(async () => {}), resolve: vi.fn(async () => undefined), unset: vi.fn(async () => {}) },
    agents: { create: vi.fn(), resume: vi.fn(), get: vi.fn(() => undefined) },
    agentDefaultModel: { currentSelection: () => ({ provider: 'spawn', model: 'deepseek-chat' }) },
    get: vi.fn((name: string) => {
      if (name === 'permissionPresets') return permissionPresets
      if (name === 'sessionTitle') return sessionTitle
      return undefined
    }),
    inject: () => {},
  } as unknown as Context
  return { ctx, on }
}

function registrationsOf(on: ReturnType<typeof vi.fn>, event: string): { handler: unknown; options: unknown }[] {
  return on.mock.calls
    .filter(([name]) => name === event)
    .map(([, handler, options]) => ({ handler, options }))
}

function approvalRegistrations(on: ReturnType<typeof vi.fn>): { handler: unknown; options: unknown }[] {
  return registrationsOf(on, 'approval/request')
}

describe('setupBots 审批 answerer 注册门控', () => {
  test('approval=true：注册 approval/request answerer（prepend 抢在 web api-proxy 前）', () => {
    const { ctx, on } = makeCtx()
    setupBots(ctx, makeConfig(true), makeDeps())
    const regs = approvalRegistrations(on)
    expect(regs).toHaveLength(1)
    expect(regs[0]!.options).toEqual({ prepend: true })
    expect(typeof regs[0]!.handler).toBe('function')
  })

  test('approval=false：不注册 approval/request answerer（回到 web api-proxy 弹窗）', () => {
    const { ctx, on } = makeCtx()
    setupBots(ctx, makeConfig(false), makeDeps())
    expect(approvalRegistrations(on)).toHaveLength(0)
  })

  test('runtime 未启动（undefined）：注册的 answerer 透传 next', async () => {
    const { ctx, on } = makeCtx()
    setupBots(ctx, makeConfig(true), makeDeps())
    const handler = approvalRegistrations(on)[0]!.handler as (
      req: ApprovalRequestLike,
      next: () => Promise<ApprovalOutcome>,
    ) => Promise<ApprovalOutcome>
    const req: ApprovalRequestLike = { agent: { session: { id: 's1' } }, toolName: 'write' }
    const next = vi.fn(async () => 'unavailable' as const)
    expect(await handler(req, next)).toBe('unavailable')
    expect(next).toHaveBeenCalledTimes(1)
  })
})

describe('setupBots 问答 answerer 注册门控', () => {
  test('questions=true：注册 user-questions/request answerer（prepend 抢在 web api-proxy 前）', () => {
    const { ctx, on } = makeCtx()
    setupBots(ctx, makeConfig(true, true), makeDeps())
    const regs = registrationsOf(on, 'user-questions/request')
    expect(regs).toHaveLength(1)
    expect(regs[0]!.options).toEqual({ prepend: true })
    expect(typeof regs[0]!.handler).toBe('function')
  })

  test('questions=false：不注册 user-questions/request answerer（回到 web 浏览器应答）', () => {
    const { ctx, on } = makeCtx()
    setupBots(ctx, makeConfig(true, false), makeDeps())
    expect(registrationsOf(on, 'user-questions/request')).toHaveLength(0)
  })

  test('runtime 未启动（undefined）：注册的 answerer 透传 next', async () => {
    const { ctx, on } = makeCtx()
    setupBots(ctx, makeConfig(true, true), makeDeps())
    const handler = registrationsOf(on, 'user-questions/request')[0]!.handler as (
      req: QuestionRequestLike,
      next: () => Promise<QuestionAnswerLike>,
    ) => Promise<QuestionAnswerLike>
    const req: QuestionRequestLike = { questions: [{ id: 'q1', question: '继续吗？' }] }
    const answer = { answers: [{ id: 'q1', selected: [] }] }
    const next = vi.fn(async () => answer)
    expect(await handler(req, next)).toBe(answer)
    expect(next).toHaveBeenCalledTimes(1)
  })
})

describe('setupBots permissionPreset 接线', () => {
  test('配置 permissionPreset：createAgentsPort 第 4 参为应用器，调用后落到 svc.set(session, name)', () => {
    const set = vi.fn()
    const svc = { names: ['workspace-write', 'danger-full-access'], set }
    const { ctx } = makeCtx(svc)
    setupBots(ctx, { ...makeConfig(true), permissionPreset: 'danger-full-access' }, makeDeps())
    const applyPreset = vi.mocked(createAgentsPort).mock.calls[0]![3]
    expect(typeof applyPreset).toBe('function')
    const session = {} as Parameters<NonNullable<typeof applyPreset>>[0]
    applyPreset!(session)
    expect(set).toHaveBeenCalledWith(session, 'danger-full-access')
  })

  test('未配置 permissionPreset：createAgentsPort 第 4 参为 undefined', () => {
    const { ctx } = makeCtx()
    setupBots(ctx, makeConfig(true), makeDeps())
    expect(vi.mocked(createAgentsPort).mock.calls[0]![3]).toBeUndefined()
  })
})

describe('setupBots 过程区展示接线', () => {
  async function bootedRuntime(config: BotsModuleConfig, ctx: Context): Promise<BotRuntime> {
    const instances: BotRuntime[] = []
    const spy = vi.spyOn(BotRuntime.prototype, 'startAll').mockImplementation(async function (this: BotRuntime) {
      instances.push(this)
    })
    try {
      await setupBots(ctx, config, makeDeps())()
    } finally {
      spy.mockRestore()
    }
    expect(instances).toHaveLength(1)
    return instances[0]!
  }

  test('配置透传：processPanelMode/toolResults/toolResultMaxChars 落到 Outbound', async () => {
    const { ctx } = makeCtx()
    const runtime = await bootedRuntime({ ...makeConfig(true), processPanelMode: 'split', toolResults: false, toolResultMaxChars: 50 }, ctx)
    expect(runtime.outbound.display()).toEqual({ mode: 'split', toolResults: false, toolResultMaxChars: 50, maxSegmentBytes: 8000 })
  })

  test('非法 processPanelMode：归一化为 mixed 并告警一次', async () => {
    const { ctx } = makeCtx()
    const runtime = await bootedRuntime({ ...makeConfig(true), processPanelMode: 'weird' } as unknown as BotsModuleConfig, ctx)
    expect(runtime.outbound.display().mode).toBe('mixed')
    const warned = vi.mocked(ctx.logger.warn).mock.calls.filter(([message]) => message.includes('processPanelMode'))
    expect(warned).toHaveLength(1)
  })
})

describe('setupBots cron 排除集接线', () => {
  test('bot 聊天会话不登记排除集：createAgentsPort 第 3 参恒为 undefined', () => {
    const { ctx } = makeCtx()
    setupBots(ctx, makeConfig(true), makeDeps())
    expect(vi.mocked(createAgentsPort).mock.calls[0]![2]).toBeUndefined()
  })
})

interface FakeSession {
  header: { id: string }
}

interface FakeSessionEvent {
  type: string
  data: Record<string, unknown>
}

function fakeSessionRuntime(sessionId: string): SessionRuntime {
  return {
    botId: 'b1',
    chatId: 'c1',
    sessionId,
    initiatorOpenId: 'u1',
    agent: {
      sessionId,
      followup: () => {},
      cancel: () => {},
      whenIdle: async () => {},
      dispose: async () => {},
    },
    reply: undefined,
    inflight: undefined,
    tail: Promise.resolve(),
    turn: undefined,
    retiring: false,
  }
}

describe('setupBots 标题恢复接线', () => {
  /** 启动真实 runtime（spy startAll 只捕获实例），返回实例与插件清理句柄。 */
  async function boot(config: BotsModuleConfig, ctx: Context): Promise<{ runtime: BotRuntime; cleanup: () => Promise<void> }> {
    const instances: BotRuntime[] = []
    const spy = vi.spyOn(BotRuntime.prototype, 'startAll').mockImplementation(async function (this: BotRuntime) {
      instances.push(this)
    })
    try {
      const cleanup = setupBots(ctx, config, makeDeps())
      await vi.waitFor(() => { expect(instances).toHaveLength(1) })
      return { runtime: instances[0]!, cleanup }
    } finally {
      spy.mockRestore()
    }
  }

  function sessionEventHandler(on: ReturnType<typeof vi.fn>): (session: FakeSession, event: FakeSessionEvent) => void {
    return registrationsOf(on, 'session/event')[0]!.handler as (session: FakeSession, event: FakeSessionEvent) => void
  }

  test('自有 session 的 request/header：先交出站真实事件流，再交标题恢复器 refresh；非自有 session 不调用', async () => {
    const refresh = vi.fn(async (_session: FakeSession, _signal?: AbortSignal) => ({ source: { kind: 'provider' } }))
    const service = { get: vi.fn(() => undefined), refresh }
    const { ctx, on } = makeCtx(undefined, service)
    const { runtime, cleanup } = await boot(makeConfig(true), ctx)
    runtime.sessions.set('own', fakeSessionRuntime('own'))
    const outbound = vi.spyOn(runtime.outbound, 'handleSessionEvent')
    const handler = sessionEventHandler(on)
    const session: FakeSession = { header: { id: 'own' } }
    const event: FakeSessionEvent = { type: 'request/header', data: {} }

    handler(session, event)

    expect(outbound).toHaveBeenCalledWith('own', event)
    await vi.waitFor(() => { expect(refresh).toHaveBeenCalledTimes(1) })
    expect(refresh.mock.calls[0]![0]).toBe(session)
    expect(service.get).toHaveBeenCalledWith(session)

    handler({ header: { id: 'foreign' } }, event)
    await Promise.resolve()
    expect(refresh).toHaveBeenCalledTimes(1)
    await cleanup()
  })

  test('session/disposed：该会话 pending refresh 收到 abort，被取消的轮次不再重试', async () => {
    let captured: AbortSignal | undefined
    const refresh = vi.fn((_session: FakeSession, signal?: AbortSignal) => new Promise<never>((_resolve, reject) => {
      captured = signal
      signal?.addEventListener('abort', () => reject(new Error('aborted')))
    }))
    const service = { get: vi.fn(() => undefined), refresh }
    const { ctx, on } = makeCtx(undefined, service)
    const { runtime, cleanup } = await boot(makeConfig(true), ctx)
    runtime.sessions.set('own', fakeSessionRuntime('own'))
    const handler = sessionEventHandler(on)
    const disposed = registrationsOf(on, 'session/disposed')[0]!.handler as (session: FakeSession) => void

    handler({ header: { id: 'own' } }, { type: 'request/header', data: {} })
    await vi.waitFor(() => { expect(refresh).toHaveBeenCalledTimes(1) })
    expect(captured?.aborted).toBe(false)

    disposed({ header: { id: 'own' } })
    expect(captured?.aborted).toBe(true)
    // 被取消的轮次在 refresh 因 abort 拒绝后不得再发起第二次尝试。
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(refresh).toHaveBeenCalledTimes(1)
    await cleanup()
  })

  test('卸载取消标题恢复：pending refresh 收到 abort，清理函数等待其结算后才完成', async () => {
    let captured: AbortSignal | undefined
    let aborted!: () => void
    const sawAbort = new Promise<void>((resolve) => { aborted = resolve })
    const refresh = vi.fn((_session: FakeSession, signal?: AbortSignal) => new Promise<never>((_resolve, reject) => {
      captured = signal
      signal?.addEventListener('abort', () => {
        aborted()
        reject(new Error('aborted'))
      })
    }))
    const service = { get: vi.fn(() => undefined), refresh }
    const { ctx, on } = makeCtx(undefined, service)
    const { runtime, cleanup } = await boot(makeConfig(true), ctx)
    runtime.sessions.set('own', fakeSessionRuntime('own'))
    const handler = sessionEventHandler(on)

    handler({ header: { id: 'own' } }, { type: 'request/header', data: {} })
    await vi.waitFor(() => { expect(refresh).toHaveBeenCalledTimes(1) })
    expect(captured?.aborted).toBe(false)

    let settled = false
    const done = cleanup().then(() => { settled = true })
    await sawAbort
    expect(captured?.aborted).toBe(true)
    await done
    expect(settled).toBe(true)
  })
})

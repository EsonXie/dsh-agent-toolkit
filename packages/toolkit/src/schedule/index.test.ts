/** setupSchedule permissionPreset 接线守护：配置后任务会话建账统一应用宿主权限预设
 *  （镜像 bots/index.test.ts 的 setupBots permissionPreset 接线）。 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { listWorkspaceProjects, setupSchedule, type ScheduleModuleConfig } from './index.ts'
import type { AgentRegistry } from '../agents/registry.ts'
import { createAgentsPort } from '../channels/agents-port.ts'

vi.mock('../channels/agents-port.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../channels/agents-port.ts')>()
  return { ...original, createAgentsPort: vi.fn(original.createAgentsPort) }
})

beforeEach(() => vi.mocked(createAgentsPort).mockClear())

function makeConfig(): ScheduleModuleConfig {
  return { runTimeoutMinutes: 60, runHistoryLimit: 20 }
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

function makeCtx(permissionPresets?: unknown): Context {
  return {
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
    storageDomain: {
      open: () => Promise.resolve({
        table: () => ({ keys: () => [], entries: () => [] }),
        close: async () => {},
      }),
    },
    effect: () => {},
    on: vi.fn(() => () => {}),
    agents: { create: vi.fn(), resume: vi.fn(), get: vi.fn(() => undefined), list: () => [] },
    agentDefaultModel: { currentSelection: () => ({ provider: 'spawn', model: 'deepseek-chat' }) },
    get: vi.fn((name: string) => (name === 'permissionPresets' ? permissionPresets : undefined)),
  } as unknown as Context
}

describe('setupSchedule permissionPreset 接线', () => {
  test('配置 permissionPreset：createAgentsPort 第 4 参为应用器，调用后落到 svc.set(session, name)', () => {
    const set = vi.fn()
    const svc = { names: ['workspace-write', 'danger-full-access'], set }
    const ctx = makeCtx(svc)
    setupSchedule(ctx, { ...makeConfig(), permissionPreset: 'danger-full-access' }, { registry: makeRegistry(), cronExcludedSessions: new Set() })
    const applyPreset = vi.mocked(createAgentsPort).mock.calls[0]![3]
    expect(typeof applyPreset).toBe('function')
    const session = {} as Parameters<NonNullable<typeof applyPreset>>[0]
    applyPreset!(session)
    expect(set).toHaveBeenCalledWith(session, 'danger-full-access')
  })

  test('未配置 permissionPreset：createAgentsPort 第 4 参为 undefined', () => {
    const ctx = makeCtx()
    setupSchedule(ctx, makeConfig(), { registry: makeRegistry(), cronExcludedSessions: new Set() })
    expect(vi.mocked(createAgentsPort).mock.calls[0]![3]).toBeUndefined()
  })
})

describe('schedule listProjects 工作区主目录兼容', () => {
  test('workspaceRegistry 缺席时返回空数组', () => {
    expect(listWorkspaceProjects(undefined)).toEqual([])
  })

  test('旧 path 优先：条目带 path 时不调用 environments.mainDirectory', () => {
    const mainDirectory = vi.fn(() => 'D:\\env-should-not-win')
    const registry = {
      list: () => [{ path: 'D:\\legacy-ws', defaultEnvironmentId: 'env-1' }],
      environments: { mainDirectory },
    }
    expect(listWorkspaceProjects(registry)).toEqual(['D:\\legacy-ws'])
    expect(mainDirectory).not.toHaveBeenCalled()
  })

  test('0.4 形状：无 path 时用 defaultEnvironmentId 调 mainDirectory', () => {
    const mainDirectory = vi.fn((id: string) => (id === 'env-a' ? 'D:\\ws-a' : 'D:\\ws-b'))
    const registry = {
      list: () => [{ defaultEnvironmentId: 'env-a' }, { defaultEnvironmentId: 'env-b' }],
      environments: { mainDirectory },
    }
    expect(listWorkspaceProjects(registry)).toEqual(['D:\\ws-a', 'D:\\ws-b'])
    expect(mainDirectory.mock.calls).toEqual([['env-a'], ['env-b']])
  })

  test('缺标识或缺 environments 的条目被跳过，JSON 往返无 null', () => {
    const mixed = {
      list: () => [
        { path: 'D:\\ok-legacy' },
        { defaultEnvironmentId: 'env-ok' },
        {},
        { path: '' },
      ],
      environments: { mainDirectory: (id: string) => (id === 'env-ok' ? 'D:\\ok-env' : '') },
    }
    expect(listWorkspaceProjects(mixed)).toEqual(['D:\\ok-legacy', 'D:\\ok-env'])
    const noEnvService = { list: () => [{ defaultEnvironmentId: 'env-a' }, { path: 'D:\\still-ok' }] }
    const out = listWorkspaceProjects(noEnvService)
    expect(out).toEqual(['D:\\still-ok'])
    expect(JSON.parse(JSON.stringify(out))).toEqual(out)
    expect(listWorkspaceProjects({ list: () => [{}] })).toEqual([])
  })

  test('HTTP GET /projects 接线：0.4 形状 registry 返回非 null 的真实目录数组', async () => {
    type RouteHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>
    let captured: RouteHandler | undefined
    const mainDirectory = vi.fn((id: string) => (id === 'env-1' ? 'D:\\ws-alpha' : 'D:\\ws-beta'))
    const registry = {
      list: () => [{ defaultEnvironmentId: 'env-1' }, { defaultEnvironmentId: 'env-2' }],
      environments: { mainDirectory },
    }
    const ctx = makeCtx() as unknown as Record<string, unknown>
    ctx.get = (name: string) => (name === 'workspaceRegistry' ? registry : undefined)
    ctx.inject = (_deps: string[], cb: (webCtx: unknown) => void) => {
      cb({
        effect: (fn: () => unknown) => { fn() },
        webServer: {
          register: (route: { handler: RouteHandler }) => {
            captured = route.handler
            return () => {}
          },
        },
      })
    }
    setupSchedule(ctx as unknown as Context, makeConfig(), { registry: makeRegistry(), cronExcludedSessions: new Set() })
    await vi.waitFor(() => { expect(captured).toBeDefined() })

    let code = 0
    let body: unknown
    const res = {
      writeHead(c: number) { code = c; return this },
      end(text?: string) { body = text === undefined ? undefined : JSON.parse(text) },
    } as unknown as ServerResponse
    const req = Readable.from([]) as unknown as IncomingMessage
    req.method = 'GET'
    req.url = '/dsh-agent-toolkit/api/cron/projects'
    await captured!(req, res)
    expect(code).toBe(200)
    expect(body).toEqual({ projects: ['D:\\ws-alpha', 'D:\\ws-beta'] })
  })
})

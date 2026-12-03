/** 真实组合守护测试：恢复器必须与宿主 SessionTitleService 的自动调度/supersession 语义协作，
 *  首次 provider 失败后由恢复器显式 refresh 得到第二次 provider 标题，且自动任务不重复执行。
 *  harness 镜像宿主 session-title/tests/provider.spec.ts 的最小真实服务集。 */
import { describe, expect, onTestFinished, test, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionTitleService, {
  SessionTitleProviderId,
  type SessionTitleProviderRequest,
} from '@deepseek-ai/dsh-session-title'
import { createSessionTitleRecovery } from './session-title-recovery.ts'

describe('SessionTitleRecovery 真实 SessionTitleService 组合守护', () => {
  test('首次自动 provider 失败经恢复器 refresh 重试后采用第二次 provider 标题，总调用数严格为 2', async () => {
    const ctx = new Context()
    let disposed = false
    onTestFinished(async () => {
      if (!disposed) await ctx.fiber.dispose()
    })

    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    // 0.2.2-rc.5 起 SessionTitleService.inject 含 agents，须与宿主 provider.spec 一样先装 AgentRegistry；
    // 0.2.1 的 inject 不含它，多装一个无副作用。
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(SessionTitleService, {
      fallbackMaxWords: 5,
      fallbackMaxBytes: 40,
      maxTitleBytes: 80,
    })

    const calls: SessionTitleProviderRequest[] = []
    ctx.sessionTitle.register({
      id: SessionTitleProviderId('recovering-provider'),
      automatic: 'first-prompt',
      async generate(request) {
        calls.push(request)
        if (calls.length === 1) throw new Error('title backend failed')
        return {
          title: '修复后的会话标题',
          messageSeqs: [request.messages[0]!.seq],
        }
      },
    })

    const debug: Array<{ event: string; [key: string]: unknown }> = []
    const warn = vi.fn()
    const recovery = createSessionTitleRecovery({
      ownsSession: () => true,
      sessionTitle: () => ctx.sessionTitle,
      maxAttempts: 2,
      debugLog: (event) => { debug.push(event) },
      warn,
    })
    ctx.effect(() => () => recovery.dispose())
    ctx.on('session/event', (session, event) => recovery.handleSessionEvent(session, event))

    const session = ctx.sessions.create(SessionId('title-recovery-composition'))
    const first = session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '请分析飞书标题恢复问题' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('request/header', {
      header: { config: { provider: 'main-route', model: 'chat-model' } },
      reason: 'initial',
    })

    await vi.waitFor(() => {
      expect(ctx.sessionTitle.get(session)).toMatchObject({
        title: '修复后的会话标题',
        source: { kind: 'provider', provider: SessionTitleProviderId('recovering-provider') },
      })
    })

    const snapshot = ctx.sessionTitle.get(session)
    expect(snapshot?.source.kind).toBe('provider')
    expect(snapshot?.messageSeqs).toEqual([first.seq])
    expect(calls).toHaveLength(2)
    expect(calls.map(call => call.messages[0]?.seq)).toEqual([first.seq, first.seq])
    expect(calls.map(call => call.messages[0]?.text)).toEqual([
      '请分析飞书标题恢复问题',
      '请分析飞书标题恢复问题',
    ])
    expect(debug.map(event => event.result)).toEqual(['start', 'retry', 'success'])
    expect(warn).not.toHaveBeenCalled()

    await ctx.fiber.dispose()
    disposed = true
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(calls).toHaveLength(2)
    expect(debug.filter(event => event.result === 'start')).toHaveLength(1)
  })
})

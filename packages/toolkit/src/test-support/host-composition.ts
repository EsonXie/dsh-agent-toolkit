/** 测试专用宿主组合助手：只供测试夹具复用宿主 testkit，不进入生产入口。
 *  - 前置服务由两版共有的 mountAgentLoopTestDependencies 按宿主实际依赖挂载；
 *  - executor 选择由宿主 testkit 负责：0.2.2 的 testkit 已挂载 Native/PTC executor，
 *    0.2.1/0.3.0 不提供 tools.setExecutor；这里绝不再注册第二个 executor；
 *  - 会话创建旧能力优先（ctx.sessions.create），仅旧方法缺席时经 testkit 命名空间
 *    动态导入 createLiveSession，避免旧宿主缺少该导出时在链接期失败。*/
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'

interface LegacySessionStore {
  create?: (id: SessionId) => Session
}

interface LiveSessionTestkit {
  createLiveSession?: (ctx: Context, options: { id: SessionId }) => Promise<Session>
}

/** 挂载真实组合测试所需的共有前置服务；executor 由宿主 testkit 自行选择。*/
export async function mountToolkitTestHost(ctx: Context): Promise<void> {
  await mountAgentLoopTestDependencies(ctx, { systemPrompt: { personaPrefix: '' } })
}

/** 旧宿主走 ctx.sessions.create；旧方法删除后用宿主 testkit 的 createLiveSession。*/
export async function createToolkitTestSession(ctx: Context, id: SessionId): Promise<Session> {
  const sessions = (ctx as unknown as { sessions?: LegacySessionStore }).sessions
  if (typeof sessions?.create === 'function') return sessions.create(id)
  const testkit = await import('@deepseek-ai/dsh-agent-loop-testkit') as unknown as LiveSessionTestkit
  if (typeof testkit.createLiveSession !== 'function') {
    throw new Error('createToolkitTestSession: ctx.sessions.create 与 testkit.createLiveSession 均不可用')
  }
  return await testkit.createLiveSession(ctx, { id })
}

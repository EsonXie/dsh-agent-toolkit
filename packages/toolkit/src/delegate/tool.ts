/** team_delegate 工具：查角色 → startActivation 前台委派 → 规范 JSON 返回。
 *  不选独立 agentPreset：子级继承父 preset 的完整工具面；角色 persona 与工具白名单由
 *  role-composition 在 agent/created 时叠加到子 scope。 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {
  SubagentActivation, SubagentActivationSpec, SubagentResult, SubagentStartRequest,
} from '@deepseek-ai/dsh-subagent'
import { isTeamVisible, type AgentRecord } from '../agents/store.ts'
import type { ActiveRoutes, DelegateRoute } from './active.ts'

/** 委派请求字段：与激活元字段（provider/label/signal/delivery/childId）正交。 */
type DelegateStartRequest = Omit<SubagentStartRequest, 'label' | 'signal'>

/** 三版本兼容的 activation 参数：rc.5 读平铺顶层字段，旧宿主读非枚举 request。 */
export type CompatibleSubagentActivationSpec =
  & SubagentActivationSpec
  & DelegateStartRequest
  & { readonly request: DelegateStartRequest }

/**
 * 构造三版本兼容的 activation 参数。
 * 请求字段平铺为 spec 自有可枚举顶层属性（rc.5 读取）；旧宿主消费的 request
 * 以非枚举属性挂载，避免 rc.5 外部 provider 的 rest/spread 将其泄漏给后端。
 */
function compatibleActivationSpec(input: {
  provider: string
  label: string
  request: DelegateStartRequest
  signal: AbortSignal
  delivery: 'caller'
}): CompatibleSubagentActivationSpec {
  const { provider, label, request, signal, delivery } = input
  const spec = { ...request, provider, label, signal, delivery } as CompatibleSubagentActivationSpec
  Object.defineProperty(spec, 'request', { value: request, enumerable: false })
  return spec
}

/** createDelegateTool 的外部依赖。 */
export interface DelegateToolDeps {
  /** 当前生效名册（闭包返回同一数组；查找与错误清单均排除 main）。 */
  readonly roster: () => readonly AgentRecord[]
  /** ctx.subagents 的 provider 名（默认 'spawn'）。 */
  readonly provider: string
  /** 0.2.1：persona/白名单由 role-composition 在 agent/created 时叠加到子 scope。 */
  readonly startActivation: (spec: CompatibleSubagentActivationSpec) => Promise<SubagentActivation>
  /** 在途表：运行中委派卡 chip 的数据源。 */
  readonly active: ActiveRoutes
  /** 持久路由写入（子会话头部 chip 数据源）；实现方保证不抛错语义由调用处 catch 兜底。 */
  readonly recordRoute: (childSessionId: string, route: DelegateRoute) => Promise<void>
}

/** 非 completed 的 stopReason 意味着成员未干净完成。 */
function stopReasonError(result: SubagentResult): string | undefined {
  switch (result.stopReason) {
    case 'completed': return undefined
    case 'aborted': return '成员运行被取消'
    case 'error': return '成员运行失败'
    case 'max-tokens': return '成员在结束前触及 token 上限'
    case 'refusal': return '成员拒绝了该任务'
    default: return `成员运行异常结束（${String(result.stopReason)}）`
  }
}

/** 报错时附上成员已产出的部分文本，让截断/取消的真实产出仍回到主 Agent。 */
function withPartialText(error: string, output: readonly ContentBlock[]): string {
  const text = output
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('')
  return text.length === 0 ? error : `${error}\n成员中断前的部分产出：\n${text}`
}

/** 收集并释放一次前台 activation；dispose 失败不掩盖独立的结果失败。 */
async function settleForeground(activation: SubagentActivation, roleId: string, route?: DelegateRoute) {
  const childSessionId = String(activation.childId)
  const [execution] = await Promise.allSettled([
    activation.result.then((result) => {
      const error = stopReasonError(result)
      if (error !== undefined) throw new Error(withPartialText(error, result.output))
      return {
        kind: 'foreground' as const,
        role: roleId,
        runId: childSessionId,
        childSessionId,
        output: result.output as unknown as JsonValue[],
        ...route !== undefined ? { provider: route.provider, model: route.model } : {},
      }
    }),
  ])
  const [disposal] = await Promise.allSettled([Promise.resolve().then(() => activation.dispose())])
  if (execution.status === 'rejected') {
    if (disposal.status === 'rejected') {
      throw new AggregateError([execution.reason, disposal.reason],
        `成员运行失败：${String(execution.reason)}；dispose 失败：${String(disposal.reason)}`)
    }
    throw execution.reason
  }
  if (disposal.status === 'rejected') throw disposal.reason
  return execution.value
}

/**
 * 创建 team_delegate 工具。
 * @param toolName - 模型可见工具名（Config.toolName，默认 team_delegate）。
 * @param deps - 名册、provider 与委派入口。
 * @returns defineTool 产物，交给 ctx.tools.register。
 *
 * 工具注册是 standing scope 的单次注册，description 无法内嵌名册；名册对模型的
 * 可见性走系统提示团队段（index.ts）。
 */
export function createDelegateTool(toolName: string, deps: DelegateToolDeps) {
  const tool = defineTool({
    name: toolName,
    description:
      'Delegate a self-contained task to a team member (a separate agent with its own persona and '
      + 'optional model override). The member does NOT see this conversation — give it a complete, '
      + 'standalone prompt. Available members and their descriptions are listed in the team section '
      + 'of the system prompt. This call waits for the member and returns its result.',
    parameters: {
      role: { type: 'string', required: true, description: 'The member to delegate to. Must be one of the listed names.' },
      description: { type: 'string', required: true, description: 'A short (3-5 word) description of the delegated task, for display.' },
      prompt: { type: 'string', required: true, description: 'The complete, self-contained task for the member. It does not share this conversation\'s context, so include everything it needs.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', required: true, const: 'foreground' },
          role: { type: 'string', required: true },
          runId: { type: 'string', required: true },
          childSessionId: { type: 'string', required: true },
          output: { type: 'array', required: true, items: { type: 'json' } },
          provider: { type: 'string' },
          model: { type: 'string' },
        },
      },
      render: (_args, value) => [{
        type: 'text' as const,
        text: (value.output as { type: string; text?: string }[])
          .filter(block => block.type === 'text' && typeof block.text === 'string')
          .map(block => block.text).join(''),
      }],
      // 浏览器半委派卡经 tool/result 的持久化 meta 读子会话坐标（回放可重建）。
      presentationMeta: (_args, value) => ({
        role: value.role as string,
        runId: value.runId as string,
        childSessionId: value.childSessionId as string,
        ...typeof value.provider === 'string' && typeof value.model === 'string'
          ? { provider: value.provider, model: value.model }
          : {},
      }),
    },
    // 成员不改父会话；父方无写操作。与内置 subagent 工具同款。
    isConcurrencySafe: () => true,
    // generic 兜底（浏览器半缺席/回放旧事件时降级；generic title 在 Web 不渲染，
    // 供 headless 与日志使用）。
    presentCall: (args) => ({
      card: 'generic' as const,
      title: `委派 · ${args.role}: ${args.description}`,
      rawInput: args.prompt,
    }),
    presentResult: (_args, result) => (result.isError ? undefined : { card: 'generic' as const }),
    async execute(args, exec) {
      const parent: Agent | undefined = exec.agent
      if (!parent) throw new Error('team_delegate 需要调用方 agent（exec.agent 为空）')
      // 主 Agent 与团队不可见角色不可委派：查找与错误清单都排除。
      const roster = deps.roster().filter(r => r.id !== 'main' && isTeamVisible(r))
      const role = roster.find(r => r.id === args.role)
      if (!role) {
        throw new Error(`未知角色 "${args.role}"。可用角色：${roster.map(r => r.id).join(', ')}`)
      }
      const spec = compatibleActivationSpec({
        provider: deps.provider,
        label: `role:${role.id}: ${args.description}`,
        request: {
          prompt: [{ type: 'text', text: args.prompt } as ContentBlock],
          parent,
          // 不选独立 preset：子级继承父 preset 的完整工具面；角色 persona/白名单由
          // role-composition 在 agent/created 时叠加到子 scope。
          maxDepth: 1, // 禁止套娃：成员（深度 1）再委派时 childDepth 2 > 1，provider 响亮拒绝
          ...role.model !== undefined
            ? { agentOptions: { provider: role.model.provider, model: role.model.model } }
            : {},
        },
        signal: exec.signal,
        delivery: 'caller', // 前台等待：result 作为工具返回，父会话不收委派消息
      })
      // 路由解析与 spawn driver resolveChildAgentOptions 同源：角色覆盖 ?? 父 options。
      // 字段为空串视为未配置；任一缺失整体省略（不猜部署默认——显示错值比不显示更糟）。
      const route: DelegateRoute | undefined =
        (role.model !== undefined && role.model.provider !== '' && role.model.model !== ''
          ? role.model
          : undefined)
        ?? (typeof parent.options.provider === 'string' && parent.options.provider !== ''
            && typeof parent.options.model === 'string' && parent.options.model !== ''
          ? { provider: parent.options.provider, model: parent.options.model }
          : undefined)
      const parentSessionId = String(parent.session.id)
      if (route !== undefined) deps.active.set(parentSessionId, role.id, route)
      try {
        const activation = await deps.startActivation(spec)
        if (route !== undefined) {
          // 展示向写入失败不阻断委派（域关闭等异常吞掉）。
          await deps.recordRoute(String(activation.childId), route).catch(() => undefined)
        }
        return await settleForeground(activation, role.id, route)
      } finally {
        if (route !== undefined) deps.active.delete(parentSessionId, role.id)
      }
    },
  })
  return tool
}

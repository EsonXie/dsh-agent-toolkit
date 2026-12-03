# 飞书会话标题恢复设计

## 背景与根因

飞书入站消息已经使用 `source: { kind: 'user' }`，能够通过宿主 `sessionTitle` 的消息过滤；2026-08-25 的旧修复没有回退。当前症状来自宿主标题生成的另一组约束：

1. `session-title-first-prompt-llm` 只在第一条合格用户消息后自动尝试一次。
2. 标题服务会先写入原文截断的 fallback，再异步调用 LLM。
3. 自动调用因超时、输入超限、输出 token 耗尽、取消或模型输出异常而失败时，只记录 warn 并保留 fallback。
4. 后续用户消息不会自动重试 first-prompt 标题；只有显式 `ctx.sessionTitle.refresh()` 才能重试。
5. toolkit 当前只用 fake agent 断言飞书消息的 `source.kind`，没有真实 `sessionTitle` 服务组合测试，因此无法发现上述失败。

所以“有标题”不代表“LLM 标题生成成功”；一次瞬时失败会让该会话永久停留在 fallback。

## 目标

- 飞书自有 bot 会话在首个主请求路由落日志后，显式执行一次标题刷新，并对调用异常做一次有界重试。
- 成功时最终持久标题必须是 `source.kind === 'provider'`。
- 原生自动标题任务与显式刷新不得造成重复提交或并发写标题。
- 主对话、飞书卡片状态机、消息排队和审批/问答流程不被标题调用阻塞。
- 标题恢复失败仍可诊断，且聊天功能继续可用。

## 非目标与反目标

- 不修改 `deepseek-harness/` 宿主源码。
- 不切换 all-prompts provider，不改变 Web、定时任务或委派子会话的标题策略。
- 不在后续每条消息上无限重试，不引入标题生成后台常驻队列。
- 不覆盖 `source.kind === 'user'` 的显式重命名，也不重复刷新已有 provider 标题。
- 不向飞书聊天发送标题失败通知，不增加新的浏览器 UI。
- 不把“调大 token 上限”当作完整修复；它只能消除一类直接诱因。

## 方案比较

### 方案 A：仅调整标题 LLM 配置

把 `maxOutputTokens` 调大，可以避免思考内容耗尽输出预算，但无法处理超时、启动时序、输入超限和无效模型输出，也没有解决 first-prompt 失败后不重试的问题。否决为单独修复方案。

### 方案 B：启用 all-prompts provider

后续消息可以触发新标题，但会增加所有会话的辅助 LLM 调用，改变 Web 会话标题随对话演化的语义，而且首次失败仍不会立即恢复。否决。

### 方案 C：飞书会话内显式刷新并有限重试（采用）

保留宿主原生标题服务和 provider。在 toolkit 已激活、provider 已按 profile 顺序完成注册之后，对飞书自有会话的首个 `request/header` 调用 `sessionTitle.refresh()`。该公开 API 会通过 revision/supersession 取代旧的自动工作；默认最多两次显式调用，第一次用于接管生成，第二次仅在上一次抛错时执行。

此方案把恢复范围限制在出问题的渠道，不改变其他入口的 token 消耗和标题语义。

## 组件与接口

新增 `packages/toolkit/src/channels/session-title-recovery.ts`，导出：

```ts
export interface SessionTitleRecovery {
  handleSessionEvent(session: Session, event: SessionEvent): void
  cancel(sessionId: string): void
  dispose(): Promise<void>
}

export function createSessionTitleRecovery(deps: {
  ownsSession(sessionId: string): boolean
  sessionTitle(): SessionTitleRecoveryService | undefined
  maxAttempts: number
  debugLog?: DebugSink
  warn(message: string): void
}): SessionTitleRecovery
```

`SessionTitleRecoveryService` 是宿主服务的窄接口，只包含：

```ts
get(session: Session): { source: { kind: string } } | undefined
refresh(session: Session, signal?: AbortSignal): Promise<{ source: { kind: string } } | undefined>
```

不把宿主标题包加入 toolkit 运行时 dependencies；生产代码继续使用结构化窄接口。真实服务组合测试可以把 `@deepseek-ai/dsh-session-title` 加为 devDependency。

## 调度与并成语义

1. `setupBots` 创建恢复器，`ownsSession` 只接受 `runtime.sessions.has(sessionId)`。
2. 现有 `ctx.on('session/event')` 同时把事件交给出站状态机和恢复器；恢复器只处理 `request/header`，其余事件立即忽略。
3. 每个 live session 只启动一轮恢复。后续 initial/change/series/resume header 不重复启动。
4. `titleMaxAttempts = 0` 时完全关闭主动恢复，宿主原生行为保持不变。
5. 开始前读取当前标题：`provider` 或 `user` 直接完成，不调用 `refresh`。
6. `refresh()` 在 `request/header` 之后执行，因此共享标题 LLM 执行器可以从日志取得精确 provider/model 路由。
7. 宿主 `refresh()` 会 supersede 同 session 的旧自动 revision。恢复器不再自行实现标题锁或第二套 provider 注册。
8. 返回 provider 标题即成功；返回 `undefined` 或 fallback 表示没有合格输入或没有可用 provider，不做立即重试。
9. 只有 `refresh()` reject 才消耗下一次尝试。第二次仍失败则保留 fallback、记录最终 warn，并结束该会话的恢复轮次。
10. 恢复 Promise 不进入 `SessionRuntime.tail`，不被入站 `followup` await，也不阻塞 `onTurnIdle` 排水。

## 生命周期

- 每轮恢复持有独立 `AbortController`，并跟踪自己的 Promise。
- `cancel(sessionId)` 在宿主 `session/disposed` 时标记不可重试、中止当前调用并移除会话状态；迟到的结果不得再启动下一次尝试。
- `dispose()` 中止全部恢复任务、等待 Promise 结算并清空状态。
- 插件卸载的既有返回清理函数先等待启动链，再 `dispose()` 恢复器，最后执行 `runtime.stopAll()`。
- 用户在恢复期间显式重命名时，宿主 rename 会 supersede 自动工作；恢复器在每次重试前重新检查当前标题和取消状态，避免覆盖 user 标题。

## 配置

在 `feishu` Config 增加：

```yaml
titleMaxAttempts: 2
```

- 类型：非负整数。
- 默认值：`2`，表示一轮最多两次显式 `refresh`。
- `0`：关闭主动恢复。
- 配置写入 `BotsModuleConfig`、Schemastery 字段和对象级默认值三处，保持现有 Config 模式。

删除仓库根 `cordis.yml` 的 `session-title-llm` 2048 覆盖，让受支持的 0.2.1/0.2.2 宿主继承其 base bundle 的 4096 上限。toolkit 包自身的 `cordis.patch.yml` 不新增全局标题 provider 配置，避免改变其他插件和用户 profile 的策略。

## 可观测性

复用 `feishu.debugLog`，写入 `event: 'title-recovery'`：

- `result`: `start | retry | success | failed | skipped`
- `sessionId`
- `attempt`
- 可得时的 `titleSource`
- 失败时的稳定 `errorName`（只记错误类型名，不记原始 `error.message`）

不记录用户消息、模型输入或完整标题请求。最终失败额外调用宿主 logger warn（同样只带 `errorName`）；正常成功不发 warn，不向飞书聊天发 notice。

## 测试策略

### 单元测试

`session-title-recovery.test.ts` 使用可控的窄服务替身覆盖：

- 非自有会话和非 header 事件不调用服务。
- 首个 header 启动，重复 header 不重入。
- 首次 reject、第二次 provider 成功，调用次数为 2。
- 第一次 provider 成功，调用次数为 1。
- 已有 provider/user 标题时跳过。
- 返回 fallback/undefined 时不做无意义重试。
- 连续失败严格受 `maxAttempts` 限制，最终保留 fallback 并记录日志。
- `titleMaxAttempts = 0` 完全停用。
- cancel/dispose 中止且不在 reject 后重试。

### 真实宿主服务组合测试

`session-title-recovery.composition.test.ts` 挂载真实 `SessionStore`、`SessionProjectionRegistry`、`SessionTitleService`，注册 first-prompt provider：

1. 第一次 `generate` 抛错，第二次返回标题。
2. 写入真实 `user/message`，来源为 `kind: 'user'`。
3. 写入真实 `request/header`，触发宿主监听与恢复器。
4. 等待最终 `session/title.source.kind === 'provider'`。
5. 断言 provider 总共只调用两次，证明恢复器接管了原生待执行任务，没有产生第三次重复调用。
6. 断言最终标题归因于首条用户消息 seq，fallback 事件仍可存在但不是最终标题。

该测试必须显式声明宿主标题包 devDependency，不能依赖 tsx/CWD 的未声明包解析兜底。

### 真实环境验收

- 在 0.2.1-rc.2 与 0.2.2-rc.5 各执行兼容门禁。
- 开发宿主通过飞书 `/new` 创建新会话并发送首条消息，确认标题变成语义摘要而非原文截断。
- 使用可控失败场景确认首次失败后第二次成功，主回答和飞书卡片全程正常。
- 检查 `title-recovery` 日志和最终 durable title 来源。
- 验证已有用户重命名不被覆盖、普通 Web 新会话没有恢复器日志。

## 完成标准

- 新增单元与真实服务组合测试通过。
- toolkit 全量 test/typecheck/bundle 通过。
- 双宿主 compat-check 退出码均为 0。
- 飞书真实首消息可得到 provider 标题；故障场景有界恢复且主对话不受影响。
- `docs/domains/feishu.md` 与 `docs/usage/config-reference.md` 描述新行为、配置和日志。

# 飞书会话标题恢复实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为飞书自有 bot 会话增加首标题显式刷新与默认两次的有界恢复，使一次自动 LLM 标题失败不再永久停留在 fallback。

**Architecture:** 新增渠道无关的 `SessionTitleRecovery`，只在自有会话首个 `request/header` 后调用宿主公开的 `sessionTitle.refresh()`，由宿主 revision/supersession 机制接管原生自动工作。`setupBots` 负责飞书会话过滤、配置、日志和卸载排空；真实宿主标题服务组合测试钉住“首次失败、第二次成功且无重复调用”。

**Tech Stack:** TypeScript、Cordis、Schemastery、Vitest、pnpm、宿主 `SessionTitleService` 公共 API。

**Spec:** `docs/superpowers/specs/2026-12-02-feishu-session-title-recovery-design.md`

## Global Constraints

- 仓库根为 `D:\work\github\dsh\dsh-agent-toolkit`；不得修改 `deepseek-harness/`。
- 只处理 `runtime.sessions` 中的飞书自有会话；不得改变 Web、schedule 或 delegate 标题行为。
- 不注册第二个 title provider，不启用 all-prompts，不新增运行时依赖。
- `feishu.titleMaxAttempts` 默认 `2`，必须是非负整数，`0` 表示关闭主动恢复。
- 不覆盖 `source.kind === 'user'` 或已有 `provider` 标题；无 provider/无合格输入时不做无效重试。
- 标题 Promise 不进入 `SessionRuntime.tail`，不 await 入站 `followup`，不阻塞主对话或队列排水。
- 生产日志不得包含用户消息、模型输入或完整标题请求。
- 未经用户明确要求，不提交 git commit，不发布 npm 包。

## Review Focus

- **重复 header/原生自动任务并发：**同一 live session 只能启动一轮；真实组合测试必须证明两次尝试总调用数为 2 而非 3（Task 1、Task 3）。
- **用户重命名与迟到完成：**user 标题不得被覆盖，cancel/dispose 后不得重试（Task 1、Task 2）。
- **provider 缺席或空输入：**`refresh` 返回 fallback/undefined 时立即停止，不按异常重试（Task 1）。
- **生命周期与悬垂 Promise：**session disposed 和插件卸载都要 abort 并排空，卡片/队列不受标题调用影响（Task 1、Task 2）。
- **fake 测试掩盖宿主语义：**必须挂载真实 SessionStore/SessionProjectionRegistry/SessionTitleService，并在 0.2.1 与 0.2.2 门禁中运行（Task 3、Task 4）。

---

### Task 1: SessionTitleRecovery 核心

**Files:**
- Create: `packages/toolkit/src/channels/session-title-recovery.ts`
- Test: `packages/toolkit/src/channels/session-title-recovery.test.ts`

**Interfaces:**
- Consumes: `Session`/`SessionEvent`（`@deepseek-ai/dsh-session`）、`DebugSink`（`channels/channel.ts`）。
- Produces:

```ts
export interface SessionTitleRecoverySnapshot {
  source: { kind: string }
}

export interface SessionTitleRecoveryService {
  get(session: Session): SessionTitleRecoverySnapshot | undefined
  refresh(session: Session, signal?: AbortSignal): Promise<SessionTitleRecoverySnapshot | undefined>
}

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

- [x] **Step 1: 写核心失败测试**

在 `session-title-recovery.test.ts` 建立可控 `refresh` 替身和 fake Session，覆盖以下具名用例及精确断言：

1. `非自有会话与非 request/header 事件忽略`：`get/refresh` 均为 0 次。
2. `首个 header 启动且重复 header 不重入`：连续 initial/change/series header 后仅一轮调用。
3. `首次异常第二次 provider 成功`：`refresh` 第一次 reject、第二次 resolve `{source:{kind:'provider'}}`；最终调用 2 次，debug 依次含 `start/retry/success`。
4. `第一次 provider 成功不重试`：调用 1 次。
5. `provider 或 user 标题跳过`：两种初始来源均不调用 `refresh`。
6. `fallback 或 undefined 返回不做无效重试`：两种结果各只调用 1 次，不写最终失败 warn。
7. `永久异常严格受 maxAttempts 限制`：`maxAttempts: 2` 时恰好 2 次，最终 warn 1 次，debug `failed` 含 attempt 2。
8. `titleMaxAttempts 为 0 完全停用`：服务解析和 `refresh` 均不执行。
9. `cancel 与 dispose 中止且不在 reject 后重试`：捕获传入的 AbortSignal，abort 后模拟 reject；调用次数不增长，`dispose()` 等待任务结算。
10. `重试前发现 user 标题立即停止`：第一次 reject 后让 `get` 返回 user，第二次不得执行。

- [x] **Step 2: 运行测试确认失败**

Run:

```powershell
pnpm --filter dsh-agent-toolkit exec vitest run src/channels/session-title-recovery.test.ts
```

Expected: FAIL，原因是 `session-title-recovery.ts` 尚不存在。

- [x] **Step 3: 实现恢复器**

在 `session-title-recovery.ts` 实现上述接口：

- 按 `String(session.header.id)` 保存每会话状态和独立 AbortController。
- 只在 `ownsSession`、`maxAttempts > 0`、事件为 `request/header` 且该会话尚未启动时创建任务。
- `refresh` 前重新检查 disposed/cancelled 和当前标题来源。
- 仅 reject 触发下一次尝试；provider 成功即结束，fallback/undefined/user 返回均结束且不重试。
- 最终 reject 才调用 `warn`；所有路径写结构化 `title-recovery` debug，不记录正文。
- `cancel` 阻止后续重试并 abort；`dispose` abort 全部、等待 `Promise.allSettled`、清空状态。
- 任务 settled 后保留“本轮已结束”标记直到 session disposed，防止后续 header 重入。

- [x] **Step 4: 运行核心测试确认通过**

Run: 同 Step 2。

Expected: 上述 10 个用例全部 PASS。

### Task 2: Config、飞书事件接线与卸载

**Files:**
- Modify: `packages/toolkit/src/bots/index.ts`
- Modify: `packages/toolkit/src/index.ts`
- Test: `packages/toolkit/src/bots/index.test.ts`
- Test: `packages/toolkit/src/bots/smoke.test.ts`
- Test: `packages/toolkit/src/index.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `createSessionTitleRecovery`、`SessionTitleRecoveryService`。
- Produces: `BotsModuleConfig.titleMaxAttempts: number`；宿主事件接线与插件清理流程。

- [x] **Step 1: 写配置与接线失败测试**

1. `src/index.test.ts`：默认配置断言 `feishu.titleMaxAttempts === 2`；`0` 和 `3` 可接受；`-1`、`1.5` 必须抛错。
2. `src/bots/smoke.test.ts`：配置字段总数由 22 改为 23，并补 `titleMaxAttempts`。
3. `src/bots/index.test.ts`：利用现有 `on` 注册捕获，增加 `自有 session 的 request/header 交给标题恢复器`：
   - `ctx.get('sessionTitle', false)` 返回可控窄服务。
   - spy `BotRuntime.startAll`，把 fake runtime 放进 `runtime.sessions`。
   - 手动调用已注册的 `session/event` handler，断言 `refresh` 被调用且路由 header 已传入真实事件流。
   - 非自有 session id 不调用。
4. 增加 `卸载取消标题恢复`：pending refresh 收到 abort，返回清理函数等待其结算后才完成。

同步给现有 `BotsModuleConfig` 测试 fixture 补 `titleMaxAttempts`，不得用可选字段逃避配置完整性检查。

- [x] **Step 2: 运行测试确认失败**

Run:

```powershell
pnpm --filter dsh-agent-toolkit exec vitest run src/index.test.ts src/bots/index.test.ts src/bots/smoke.test.ts
```

Expected: FAIL，缺少 `titleMaxAttempts` 和恢复接线。

- [x] **Step 3: 实现配置与 setupBots 接线**

在 `src/index.ts` 的 feishu schema 和对象级默认值同时增加：

```ts
titleMaxAttempts: z.number().step(1).min(0).default(2)
```

并把相关“22 个字段”注释改为“23 个字段”。在 `BotsModuleConfig` 增加必填 `titleMaxAttempts: number`。

在 `setupBots`：

- 创建恢复器；`ownsSession` 使用 `runtime?.sessions.has(sessionId) === true`。
- `sessionTitle()` 每次通过 `ctx.get('sessionTitle', false)` 惰性读取并窄化为 Task 1 接口。
- 传入 `config.titleMaxAttempts`、现有 `debugLog` 和 `log.warn`。
- 现有 `session/event` listener 先调用 outbound，再调用 `titleRecovery.handleSessionEvent(session, event)`。
- 注册 `session/disposed`，按 session id 调用 `cancel`。
- 返回的清理函数依次：等待 `started.catch(() => undefined)`、`await titleRecovery.dispose()`、`await runtime?.stopAll()`。

- [x] **Step 4: 运行配置与接线测试确认通过**

Run: 同 Step 2。

Expected: 全部 PASS；Task 1 测试保持 PASS。

### Task 3: 真实 SessionTitleService 组合回归

**Files:**
- Create: `packages/toolkit/src/channels/session-title-recovery.composition.test.ts`
- Modify: `packages/toolkit/package.json`
- Modify: `pnpm-lock.yaml`（仅经 pnpm 安装生成）

**Interfaces:**
- Consumes: Task 1 恢复器；真实 `@deepseek-ai/dsh-session-title`。
- Produces: 防止 fake 单测掩盖宿主调度语义的持久回归门禁。

- [x] **Step 1: 写真实服务失败测试**

新增组合测试，镜像宿主 `session-title/tests/provider.spec.ts` 的最小真实服务集：

```ts
await ctx.plugin(SessionStore)
await ctx.plugin(SessionProjectionRegistry)
await ctx.plugin(SessionTitleService, {
  fallbackMaxWords: 5,
  fallbackMaxBytes: 40,
  maxTitleBytes: 80,
})
```

注册 `automatic: 'first-prompt'` 的真实 provider：`generate` 第一次抛 `title backend failed`，第二次返回 `{ title: '修复后的会话标题', messageSeqs: [request.messages[0]!.seq] }`。

创建真实 session，追加：

```ts
session.append('user/message', createUserMessage({
  content: [{ type: 'text', text: '请分析飞书标题恢复问题' }],
  source: { kind: 'user' },
}), { surfaceOp: 'append' })
session.append('request/header', {
  header: { config: { provider: 'main-route', model: 'chat-model' } },
  reason: 'initial',
})
```

用 `vi.waitFor` 断言：

- `ctx.sessionTitle.get(session)` 最终 `title === '修复后的会话标题'`。
- `source.kind === 'provider'`。
- `messageSeqs` 等于首条用户消息 seq。
- provider `generate` 总调用次数严格为 `2`；若出现 3 次，说明原生任务与恢复器重复执行。
- `ctx.fiber.dispose()` 后无悬垂任务。

- [x] **Step 2: 声明测试依赖并运行组合测试**

在 `packages/toolkit/package.json` 的 devDependencies 增加：

```json
"@deepseek-ai/dsh-session-title": "link:../../deepseek-harness/packages/session/session-title"
```

Run:

```powershell
pnpm install
pnpm --filter dsh-agent-toolkit exec vitest run src/channels/session-title-recovery.composition.test.ts
```

Expected: 测试正常运行。若核心调度已满足宿主语义，可以直接 PASS；若 FAIL，按 Step 3 修正。不得通过删除调用次数断言来取得通过。

- [x] **Step 3: 必要时修正组合语义并复跑**

只调整 Task 1/Task 2 的恢复调度，使其遵守宿主 supersession 语义；不得 fork 或修改宿主服务，不得注册替代 provider。

Run: 同 Step 2 的 vitest 命令。

Expected: PASS，provider 总调用数为 2，最终标题来源为 provider。

### Task 4: 配置清理、文档与交付门禁

**Files:**
- Modify: `cordis.yml`
- Modify: `docs/domains/feishu.md`
- Modify: `docs/usage/config-reference.md`
- Modify: `docs/superpowers/specs/2026-12-02-feishu-session-title-recovery-design.md`（仅实际实现与已定设计有偏差时同步）
- Modify: `docs/superpowers/plans/2026-12-02-feishu-session-title-recovery.md`（勾选已完成步骤）

- [x] **Step 1: 删除过时覆盖并同步文档**

删除根 `cordis.yml` 第 23–33 行的整个 `session-title-llm` 覆盖块，不再把宿主 4096 上限降回 2048；保留 `dsh-agent-toolkit` 自己的 patch。

在 feishu 域文档补现行事实：首个 request/header 后飞书自有会话显式刷新、默认最多两次、provider/user 跳过、失败保留 fallback、debug 事件和卸载语义。在配置手册增加 `feishu.titleMaxAttempts` 行，注明默认 2、非负整数、0 关闭。

- [x] **Step 2: 运行聚焦与全量静态门禁**

Run:

```powershell
pnpm --filter dsh-agent-toolkit exec vitest run src/channels/session-title-recovery.test.ts src/channels/session-title-recovery.composition.test.ts src/bots/index.test.ts src/index.test.ts
pnpm --filter dsh-agent-toolkit test
pnpm --filter dsh-agent-toolkit typecheck
pnpm --filter dsh-agent-toolkit bundle
```

Expected: 四条命令退出码均为 0；记录最新测试 passed/skipped 数，不沿用旧发布数字。

Actual: 聚焦测试经 `pnpm --filter dsh-agent-toolkit exec vitest` 得到绿色摘要（4 files / 48 tests passed）后，Windows/nvm wrapper 报 `Command "vitest" not found`，进程退出码为 1（已文档化的 wrapper 异常，非测试失败）；在包目录用 `pnpm exec vitest`（package-local）复跑同四文件为 4 files / 48 tests passed、退出码 0。其余三条命令：`test`（toolkit 1078 passed / 2 skipped，usage 93 passed）退出码 0、`typecheck` 退出码 0、`bundle` 退出码 0。

- [x] **Step 3: 运行双宿主兼容门禁**

Run:

```powershell
powershell -File scripts/compat-check.ps1 -HarnessRoot D:\work\github\dsh\dsh-agent-toolkit\deepseek-harness
powershell -File scripts/compat-check.ps1 -HarnessRoot <0.2.2-rc.5 已构建宿主绝对路径>
```

Expected: 两条命令退出码均为 0。第二条若缺已构建 rc.5 宿主，先明确报告阻塞，不得声称双宿主通过。

- [ ] **Step 4: 真实飞书验收**

在 `deepseek-harness` 工作目录启动：

```powershell
pnpm dsh web --patch D:\work\github\dsh\dsh-agent-toolkit\cordis.yml
```

验收：

1. 飞书 `/new` 后发送一条有明确主题的短消息。
2. 主回答与卡片正常完成，标题随后变成语义摘要而非原文截断。
3. durable `session/title` 最终来源为 provider；组合测试已覆盖第一次失败、第二次成功。
4. `title-recovery` debug 只包含元数据，没有用户正文。
5. Web 手动重命名后的 bot 会话继续对话，标题不被恢复器覆盖。
6. 普通 Web 新会话不出现飞书恢复器日志。

Expected: 全部满足后才可声明修复完成；任何一项未执行都要在结果中明确区分“自动测试通过”和“真实验收未执行”。

- [x] **Step 5: 最终差异审查**

Run:

```powershell
git status --short
git diff --check
git diff --stat
```

核对只包含本计划文件、实现、测试、配置、lockfile 与文档；不提交、不发布，向用户报告实际执行的命令和结果。

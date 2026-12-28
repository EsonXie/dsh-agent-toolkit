# 非 Agent 团队模块开关与思考强度实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在设置面板中持久化控制提示词、委派和定时任务是否注入非 Agent 团队 preset，并为委派、定时任务和飞书提供按真实模型能力校验、可降级的思考强度配置。

**Architecture:** 用现有 `meta` 表保存模块设置，以共享 preset 判定器和 scoped Agent 生命周期协调器立即更新存量会话。委派工具保持全局注册，非 Agent 团队关闭时用可撤销的 scope `deny` 隐藏，避免破坏 Bot 建账时的白名单求交；cron 继续按 scope 注册。统一思考强度解析器调用 `resolveModelInfo()`，委派/定时任务读取 Agent 配置，飞书读取独立 Bot 配置；对默认结果安装会话级最终请求覆盖，清除父会话或持久请求头中的旧档位。

**Tech Stack:** TypeScript ESM、Cordis、Zod、React 18、Testing Library、Vitest、tsdown、pnpm workspace、PowerShell 5.1。

**Spec:** `docs/superpowers/specs/2026-12-24-preset-modules-and-reasoning-effort-design.md`

## Global Constraints

- 支持宿主固定为 0.2.1-rc.2、0.2.2-rc.1、0.2.2-rc.5、0.3.0-rc.1；生产代码按能力检测，不按宿主版本号分支。
- 不修改 `deepseek-harness/` 只读快照，不新增运行时依赖，不改变 usage 的源码与公共产物契约。
- 三个模块开关默认全 `true`；只门控非 `agentTeamPreset.id` 会话的模型可见能力，不停用后台、API、设置页或历史数据。
- 委派工具必须保持全局可枚举，Bot/定时任务建账时的角色工具白名单求交不得因门控实现而丢失 `team_delegate`。
- 关闭委派不移除既有或冷恢复子 Agent 的 role persona/工具白名单，避免权限扩大。
- 思考强度不写固定枚举；已知不支持档位按 spec 降级，模型信息查询或完整路由解析失败必须响亮报错。
- 委派不得继承父会话思考强度；create/resume 的默认结果不得恢复持久旧显式档位。
- 不执行 git commit、push 或发布；每个任务以所列测试与检查通过为完成标准。
- 遵守构建顺序：若 usage src 有变化先 `pnpm --filter @dsh-agent-toolkit/token-usage bundle`，再运行 toolkit 测试；本计划原则上不改 usage src。
- 最终四宿主门禁使用各宿主 `engines.node` 要求的 Node；0.3.0 使用临时 Node 24.22.3 PATH，不执行 `nvm use`、不改全局 Node。

## Review Focus

- 损坏或部分存在的设置 JSON：应安全回退全 `true` 并告警，不能让插件启动失败；由 Task 1 的持久化解析测试覆盖。
- preset 服务缺席、无 preset、存量 Agent 与 provider/HMR 同时变化：应正确分类且不得重复或残留注册；由 Task 2 的分类和生命周期测试覆盖。
- 委派全局工具在 Bot 建账白名单求交前必须可见，而关闭后对非 Agent 团队的后续模型请求必须不可见；由 Task 4 的真实顺序与 deny 测试覆盖。
- 跟随默认、路由不完整、已保存值不受支持、模型目录查询失败是四种不同输入：不得误查默认路由、伪造固定档位或静默清除配置；由 Task 7、10、12 的 API/UI 测试覆盖。
- seeded/fork 子会话与飞书冷恢复可能在同路由恢复旧显式档位：默认结果必须在最终请求中移除它，显式新值则覆盖它；由 Task 8、9、11 的请求级测试覆盖。

---

### Task 1: 持久化其他 preset 模块设置与 API

**Files:**
- Create: `packages/toolkit/src/shared/other-preset-settings.ts`
- Create: `packages/toolkit/src/shared/other-preset-settings.test.ts`
- Create: `packages/toolkit/src/shared/other-preset-settings-api.ts`
- Create: `packages/toolkit/src/shared/other-preset-settings-api.test.ts`
- Modify: `packages/toolkit/src/index.ts`

**Interfaces:**
- Consumes: 现有 `dsh_agent_toolkit` 域的 `meta` 表 `{ value: string }`，不改变 domain version 或表布局。
- Produces:
  - `OtherPresetModule = 'prompt' | 'delegate' | 'schedule'`
  - `OtherPresetModuleSettings = Record<OtherPresetModule, boolean>`
  - `DEFAULT_OTHER_PRESET_SETTINGS = { prompt: true, delegate: true, schedule: true }`
  - `OtherPresetSettingsView { get(): OtherPresetModuleSettings; set(next): Promise<void>; subscribe(listener): () => void }`
  - `openOtherPresetSettings(meta, warn): OtherPresetSettingsView`
  - `setupOtherPresetSettingsApi(ctx, view): void`，exact `/dsh-agent-toolkit/api/module-settings`。

- [ ] **Step 1: 写设置源的失败测试**

覆盖：无记录返回全 `true`；部分合法字段归一化缺失项为 `true`；损坏 JSON/错误字段类型回退全 `true` 且 warn 一次；`set()` 先写 `meta` 键 `other_preset_module_settings` 再更新缓存并通知；重复 `get()` 返回防御性快照。

- [ ] **Step 2: 写 API 失败测试**

覆盖 GET 返回完整对象；PUT 接受完整三布尔字段并返回保存结果；缺字段、非布尔、非 JSON 返回 400；未注册的可选 webServer 不抛错。

- [ ] **Step 3: 运行测试确认失败**

Run: `pnpm --filter dsh-agent-toolkit test -- src/shared/other-preset-settings.test.ts src/shared/other-preset-settings-api.test.ts`
Expected: FAIL，目标模块不存在。

- [ ] **Step 4: 实现设置源与 exact API**

用 Zod 在持久化边界解析 JSON；存储始终写完整规范化对象。API 使用现有 `json/readJsonBody/registerOptionalRoutes`，在 `apply()` 中于 Agents API 的 `/api` 兜底之外注册 exact 路由，并让设置视图供后续任务共享。

- [ ] **Step 5: 验证设置源、API 与入口类型**

Run: `pnpm --filter dsh-agent-toolkit test -- src/shared/other-preset-settings.test.ts src/shared/other-preset-settings-api.test.ts src/index.test.ts`
Expected: PASS；domain 表布局仍只有 `agents/meta/prompt_layers`。

Run: `pnpm --filter dsh-agent-toolkit typecheck`
Expected: PASS。

---

### Task 2: 共享 preset 判定与 scoped Agent 生命周期协调器

**Files:**
- Create: `packages/toolkit/src/shared/preset-gate.ts`
- Create: `packages/toolkit/src/shared/preset-gate.test.ts`
- Create: `packages/toolkit/src/shared/scoped-agent-effects.ts`
- Create: `packages/toolkit/src/shared/scoped-agent-effects.test.ts`
- Modify: `packages/toolkit/src/index.ts`

**Interfaces:**
- Consumes: Task 1 `OtherPresetSettingsView`、`OtherPresetModule`。
- Produces:
  - `PresetGate { enabled(agent: Agent | undefined, module: OtherPresetModule): boolean }`
  - `createPresetGate(ctx, teamPresetId, settings): PresetGate`
  - `ScopedAgentEffects { refresh(): void }`
  - `setupScopedAgentEffects(ctx, { shouldAttach(agent), attach(agent), subscribe }): ScopedAgentEffects`，其中 `attach` 返回一个 cleanup。

- [ ] **Step 1: 写 preset 分类失败测试**

断言 `composedPreset(agent.ctx) === teamPresetId` 时三个模块恒启用；其他 id、无 preset、服务缺席和 `agent === undefined` 时严格读开关；开关即时变化不缓存旧值。

- [ ] **Step 2: 写 scoped 生命周期失败测试**

覆盖 `agents.list()` 初始 reconcile、`agent/created`、设置通知、`refresh()`、重复事件不重复 attach、条件变 false 时恰好 cleanup 一次、全部 cleanup 后 HMR 重挂、异步 cleanup 聚合以及单个 cleanup 失败不阻塞其他项。

- [ ] **Step 3: 运行测试确认失败**

Run: `pnpm --filter dsh-agent-toolkit test -- src/shared/preset-gate.test.ts src/shared/scoped-agent-effects.test.ts`
Expected: FAIL，目标模块不存在。

- [ ] **Step 4: 实现共享判定与协调器**

`agentPresets` 继续用可选 `ctx.get()` 和结构类型读取。协调器以 Agent 身份为 key，attach/cleanup 幂等；插件卸载停止监听并 `Promise.allSettled` 清理，沿用 cron 当前 HMR 语义。

- [ ] **Step 5: 验证共享件**

Run: `pnpm --filter dsh-agent-toolkit test -- src/shared/preset-gate.test.ts src/shared/scoped-agent-effects.test.ts`
Expected: PASS。

Run: `pnpm --filter dsh-agent-toolkit typecheck`
Expected: PASS。

---

### Task 3: 提示词按 preset 开关组装

**Files:**
- Modify: `packages/toolkit/src/prompt/index.ts`
- Modify: `packages/toolkit/src/prompt/assemble.test.ts`
- Modify: `packages/toolkit/src/prompt/runtime-model.test.ts`
- Modify: `packages/toolkit/src/index.ts`

**Interfaces:**
- Consumes: Task 2 `PresetGate`。
- Produces: `setupPrompt(ctx, config, gate: PresetGate)`；非 Agent 团队且 `prompt=false` 时本插件所有提示段、identity 覆盖和 waterfall 改写均不生效。

- [ ] **Step 1: 添加提示词门控失败测试**

用真实 `setupPrompt` 组装：关闭后 base/可编辑层/model-notes 为空、identity 保持宿主原文、waterfall 不钉住或改写；Agent 团队不受开关影响；Agent 团队子 Agent 保留现有 base/persona 隔离与 model-notes 行为；运行中切换开关后下一次组装立即变化。

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm --filter dsh-agent-toolkit test -- src/prompt/assemble.test.ts src/prompt/runtime-model.test.ts`
Expected: 新增门控用例 FAIL，旧用例保持通过。

- [ ] **Step 3: 在段函数和 waterfall 入口接入 gate**

先判定 `gate.enabled(context.agent, 'prompt')`，关闭时段文本返回空且 waterfall 直接返回 `next()` 结果；不得改变规则评分、shadow 判定或既有子 Agent 隔离。`apply()` 将同一个 gate 传给 `setupPrompt`。

- [ ] **Step 4: 验证提示词全部回归**

Run: `pnpm --filter dsh-agent-toolkit test -- src/prompt`
Expected: PASS。

Run: `pnpm --filter dsh-agent-toolkit typecheck`
Expected: PASS。

---

### Task 4: 委派工具以可撤销 scope deny 门控

**Files:**
- Modify: `packages/toolkit/src/delegate/index.ts`
- Modify: `packages/toolkit/src/delegate/index.test.ts`
- Create: `packages/toolkit/src/delegate/preset-gate.composition.test.ts`
- Modify: `packages/toolkit/src/delegate/role-composition.test.ts`
- Modify: `packages/toolkit/src/index.ts`

**Interfaces:**
- Consumes: Task 2 `PresetGate`、`setupScopedAgentEffects`。
- Produces: `setupDelegate(..., gate: PresetGate)`；`team_delegate` 仍由 `ctx.tools.register` 全局注册，关闭时仅对目标 Agent scope 增加 `tools.restrict({ deny: [toolName] })`。

- [ ] **Step 1: 添加委派可见性与生命周期失败测试**

覆盖：非 Agent 团队关闭时 scope deny 生效且团队段为空；重新开启后 deny cleanup、工具与团队段恢复；Agent 团队不加 deny；存量 Agent 和 `agent/created` 一致；provider removed/added 与设置切换、HMR 不重复注册或残留 deny。新增 `preset-gate.composition.test.ts`，通过真实 Loader/AgentPresets/ToolRuntime 组合验证 standard 与 agent-team 的模型可见工具面，而不只检查 fake 调用次数。

- [ ] **Step 2: 添加建账顺序与既有子 Agent 安全测试**

断言全局工具先于 Bot `setupAgentScope` 白名单求交可见；关闭只影响新委派入口，不调用或拆除既有/冷恢复子 Agent 的 role persona 与 `tools.restrict`，避免权限扩大。

- [ ] **Step 3: 运行测试确认失败**

Run: `pnpm --filter dsh-agent-toolkit test -- src/delegate/index.test.ts src/delegate/preset-gate.composition.test.ts src/delegate/role-composition.test.ts src/channels/agent-setup.test.ts`
Expected: 新门控与顺序用例 FAIL。

- [ ] **Step 4: 用共享协调器实现 deny 门控**

保留现有 provider 能力守卫和全局工具注册；provider added 先完成全局注册再 `refresh()`，provider removed 先 `refresh()` 摘除 deny 再注销全局工具，避免在工具缺席时新建 deny。仅当全局工具存在且 `gate.enabled(agent, 'delegate') === false` 时 attach deny。不要修改 `createToolCatalog`，不要改 scope 注册团队工具，不给 role composition 增加会扩大权限的开关。

- [ ] **Step 5: 验证委派与工具名册**

Run: `pnpm --filter dsh-agent-toolkit test -- src/delegate src/agents/tool-catalog.test.ts src/channels/agent-setup.test.ts`
Expected: PASS，`team_delegate` 仍在全局工具名册。

Run: `pnpm --filter dsh-agent-toolkit typecheck`
Expected: PASS。

---

### Task 5: cron 工具接入共享设置门控

**Files:**
- Modify: `packages/toolkit/src/schedule/tools.ts`
- Modify: `packages/toolkit/src/schedule/tools.test.ts`
- Modify: `packages/toolkit/src/schedule/index.ts`
- Modify: `packages/toolkit/src/schedule/composition.test.ts`
- Modify: `packages/toolkit/src/schedule/tools.composition.test.ts`
- Modify: `packages/toolkit/src/index.ts`

**Interfaces:**
- Consumes: Task 2 `PresetGate`、`setupScopedAgentEffects`。
- Produces: `setupCronTools(ctx, tools, cronExcludedSessions, gate)`；只改变 cron 工具可见性，不改变 scheduler/service/API。

- [ ] **Step 1: 添加 cron 开关失败测试**

在现有 fakeWorld 中注入可变的 fake gate：非 Agent 团队关闭后五个工具全摘除；开启后恢复；Agent 团队豁免；subagent/cronExcludedSessions 无论开关均不注册；设置变化与 HMR 不重复注册。`tools.composition.test.ts` 用真实组合断言关闭后工具从模型 schema 面消失，而不是仅 execute 拒绝。

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm --filter dsh-agent-toolkit test -- src/schedule/tools.test.ts src/schedule/composition.test.ts src/schedule/tools.composition.test.ts`
Expected: 新门控用例 FAIL。

- [ ] **Step 3: 用共享协调器替换私有 attached 实现**

`shouldAttach` 合并原有 subagent/执行会话排除与 `gate.enabled(agent, 'schedule')`；`attach` 保留 schedule_create 互斥探测和五工具注册。`setupSchedule` 只新增 gate 透传，调度器 rearm/tick 与执行器启动不变。

- [ ] **Step 4: 验证 schedule 全回归**

Run: `pnpm --filter dsh-agent-toolkit test -- src/schedule`
Expected: PASS，既有调度与任务执行测试不受影响。

Run: `pnpm --filter dsh-agent-toolkit typecheck`
Expected: PASS。

---

### Task 6: 设置面板新增“通用”页

**Files:**
- Create: `packages/toolkit/src/client/settings/api.ts`
- Create: `packages/toolkit/src/client/settings/GeneralPage.tsx`
- Create: `packages/toolkit/src/client/settings/general-page.client.spec.tsx`
- Modify: `packages/toolkit/src/client/settings/ToolkitSection.tsx`
- Modify: `packages/toolkit/src/client/settings/settings-section.client.spec.tsx`
- Modify: `packages/toolkit/src/client/settings/locales.ts`
- Modify: `packages/toolkit/src/client/settings/settings.module.css`

**Interfaces:**
- Consumes: Task 1 GET/PUT `/dsh-agent-toolkit/api/module-settings`。
- Produces: `GeneralPage { t }`；`fetchModuleSettings()`、`saveModuleSettings(next)`；第四个 tab `general`，默认 tab 仍为 `agents`。

- [ ] **Step 1: 写通用页失败测试**

覆盖加载三开关；切换只改本地 dirty；保存发送完整 PUT 并显示反馈；服务端错误保留用户编辑；取消恢复已保存值；zh/en 新键一致且不含飞书、usage 或 Agents 开关。

- [ ] **Step 2: 运行测试确认失败**

Run: `pnpm --filter dsh-agent-toolkit test -- src/client/settings/general-page.client.spec.tsx src/client/settings/settings-section.client.spec.tsx`
Expected: FAIL，GeneralPage 与 tab 不存在。

- [ ] **Step 3: 实现 GeneralPage 与四 tab 壳**

使用现有 `useLoadState` 和 `SaveBar`；三项标签明确为“在其他 preset 中启用提示词/委派/定时任务”，辅助文案说明 Agent 团队与后台任务不受影响。样式沿用现有设置区，不引入新组件库。

- [ ] **Step 4: 验证设置页与浏览器类型**

Run: `pnpm --filter dsh-agent-toolkit test -- src/client/settings`
Expected: PASS，原三 tab 回归通过。

Run: `pnpm --filter dsh-agent-toolkit typecheck`
Expected: PASS。

---

### Task 7: 统一思考强度解析器、最终默认覆盖与查询 API

**Files:**
- Create: `packages/toolkit/src/shared/reasoning-effort.ts`
- Create: `packages/toolkit/src/shared/reasoning-effort.test.ts`
- Create: `packages/toolkit/src/shared/reasoning-effort-api.ts`
- Create: `packages/toolkit/src/shared/reasoning-effort-api.test.ts`
- Modify: `packages/toolkit/src/index.ts`

**Interfaces:**
- Produces:
  - `ModelRoute { provider: string; model: string }`
  - `EffortCandidate { source: 'tool' | 'agent' | 'bot'; value?: string }`
  - `ResolvedEffort { reasoningEffort?: ReasoningEffortId; source: 'tool' | 'agent' | 'bot' | 'default'; rejected: Array<{ source: 'tool' | 'agent' | 'bot'; value: string }> }`
  - `ResolveReasoningEffort = (route: ModelRoute, candidates: readonly EffortCandidate[]) => Promise<ResolvedEffort>`
  - `createReasoningEffortResolver(llm): ResolveReasoningEffort`
  - `suppressInheritedReasoningEffort(agentCtx): void`
  - GET exact `/dsh-agent-toolkit/api/default-model` 与 `/dsh-agent-toolkit/api/reasoning-efforts?provider&model`。

- [ ] **Step 1: 写解析器失败测试**

覆盖首个有效候选；tool 无效回退 agent；agent 无效回退默认；所有候选缺省；无 reasoning/空 efforts；`rejected` 保留全部无效来源和值；默认不写 `defaultEffort`；`resolveModelInfo` 抛错原样传播。

- [ ] **Step 2: 写最终覆盖与 API 失败测试**

最终 `agent/request` 覆盖在 `next()` 返回含 `reasoningEffort` 的配置后移除该字段，保留 provider/model/maxTokens；已是默认时原样返回。API 覆盖默认路由、真实 efforts/defaultEffort、缺参数 400、模型解析失败 500。

- [ ] **Step 3: 运行测试确认失败**

Run: `pnpm --filter dsh-agent-toolkit test -- src/shared/reasoning-effort.test.ts src/shared/reasoning-effort-api.test.ts`
Expected: FAIL，目标模块不存在。

- [ ] **Step 4: 实现共享解析与 API**

使用宿主 `ReasoningEffortId` 构造有效值；不要捕获模型目录错误并降级。`suppressInheritedReasoningEffort` 只注册传入 Agent/会话 scope 的监听，不注册全局监听。`apply()` 创建同一 resolver 并注册 exact API。

- [ ] **Step 5: 验证共享件**

Run: `pnpm --filter dsh-agent-toolkit test -- src/shared/reasoning-effort.test.ts src/shared/reasoning-effort-api.test.ts src/index.test.ts`
Expected: PASS。

Run: `pnpm --filter dsh-agent-toolkit typecheck`
Expected: PASS。

---

### Task 8: Agent 思考强度字段与定时任务运行时装配

**Files:**
- Modify: `packages/toolkit/src/agents/store.ts`
- Modify: `packages/toolkit/src/agents/store.test.ts`
- Modify: `packages/toolkit/src/agents/api.test.ts`
- Modify: `packages/toolkit/src/channels/ports.ts`
- Modify: `packages/toolkit/src/channels/agents-port.ts`
- Create: `packages/toolkit/src/channels/agents-port.composition.test.ts`
- Modify: `packages/toolkit/src/channels/agents-port.test.ts`
- Modify: `packages/toolkit/src/schedule/executor.ts`
- Modify: `packages/toolkit/src/schedule/executor.test.ts`
- Modify: `packages/toolkit/src/schedule/index.ts`

**Interfaces:**
- Consumes: Task 7 `ResolveReasoningEffort`、`suppressInheritedReasoningEffort`。
- Produces:
  - `AgentRecord.reasoningEffort?: string`（非空，独立于 `model`）。
  - `AgentsPort.create/resume` 的 `agentOptions` 使用宿主 `AgentOptions`，输入增加 `suppressInheritedReasoningEffort?: boolean`。
  - `ExecutorDeps.resolveEffort: ResolveReasoningEffort`；角色/main 任务按实际路由传入对应 Agent 候选。

- [ ] **Step 1: 写 schema 与执行器失败测试**

schema 接受非空字段、拒绝空字符串、旧记录保持不变。执行器覆盖：角色有效档位写入 `agentOptions`；无效 Agent 档位回退默认；角色未配模型使用宿主默认路由；main 使用 `main.reasoningEffort`；缺失角色降级 main 后也使用 main 档位；模型信息错误进入 run `error` 而不是默认执行。

- [ ] **Step 2: 写 AgentsPort 默认覆盖失败测试**

create/resume 在 `suppressInheritedReasoningEffort=true` 时把 Task 7 scoped 覆盖安装进 setup，false/缺省不安装；有效 `agentOptions.reasoningEffort` 原样传递，setup 顺序仍为 join/persona/tools 后注册覆盖。新增 `agents-port.composition.test.ts`，用真实 Agent/Session 请求链证明同路由冷恢复时默认结果移除持久旧值、显式新值覆盖旧值。

- [ ] **Step 3: 运行测试确认失败**

Run: `pnpm --filter dsh-agent-toolkit test -- src/agents/store.test.ts src/agents/api.test.ts src/channels/agents-port.test.ts src/channels/agents-port.composition.test.ts src/schedule/executor.test.ts`
Expected: 新字段与档位用例 FAIL。

- [ ] **Step 4: 实现 Agent 字段与任务装配**

保持 domain version 和表布局不变。`roleAgentOptions` 继续只解析路由；在 `createExecutor.trigger()` 中异步解析档位后构造 `agentOptions`。main/缺失角色统一取 `registry.get('main')?.reasoningEffort`，角色取自身字段；新 cron 会话无持久历史，不传默认抑制标记。

- [ ] **Step 5: 验证 Agent 与 schedule 回归**

Run: `pnpm --filter dsh-agent-toolkit test -- src/agents src/channels/agents-port.test.ts src/channels/agents-port.composition.test.ts src/schedule`
Expected: PASS。

Run: `pnpm --filter dsh-agent-toolkit typecheck`
Expected: PASS。

---

### Task 9: team_delegate 可选档位、回退结果与子会话默认覆盖

**Files:**
- Create: `packages/toolkit/src/delegate/effort-composition.ts`
- Create: `packages/toolkit/src/delegate/effort-composition.test.ts`
- Create: `packages/toolkit/src/delegate/effort-composition.composition.test.ts`
- Modify: `packages/toolkit/src/delegate/tool.ts`
- Modify: `packages/toolkit/src/delegate/tool.test.ts`
- Modify: `packages/toolkit/src/delegate/index.ts`
- Modify: `packages/toolkit/src/delegate/index.test.ts`
- Modify: `packages/toolkit/src/index.ts`

**Interfaces:**
- Consumes: Task 7 resolver/suppressor、宿主 `parentAgentOptionsForDelegation`、`SessionId`。
- Produces:
  - 工具可选参数 `reasoningEffort?: string`。
  - `DelegateToolDeps.resolveEffort`、`newChildId(): SessionId`、`prepareDefaultEffortChild(childId): () => void`。
  - `setupDelegateEffortComposition(ctx): { prepareDefaultEffortChild(childId: SessionId): () => void }` 创建 pending childId 表，在匹配本地 `agent/created` 时安装 Task 7 suppressor。
  - 结果/presentationMeta 增加 `reasoningEffortSource`、`reasoningEffortRejected` 和可选 `reasoningEffort`。

- [ ] **Step 1: 写工具参数与回退链失败测试**

覆盖：有效 tool 值优先；无效 tool 回退有效 Agent；两者无效/缺省回退默认；无 reasoning 模型；完整 rejected 与 source 输出；无效值不进入 `startActivation`；模型目录错误阻止 start 并原样抛错。

- [ ] **Step 2: 写真实父路由与默认子会话失败测试**

parent 创建 options 为模型 A、最新 requestHeader 为模型 B，角色无覆盖时必须按 B 校验并传完整 B 路由；角色覆盖时按角色路由。路由不完整响亮失败。默认结果向 spec 传预留 `childId` 并注册 pending；start 失败和外部 provider 路径清理 pending，不泄漏监听器。新增 `effort-composition.composition.test.ts`，以真实 spawn 与 seeded/fork 子 Agent 请求链断言最终请求不含父档位，且监听器随子 Agent 销毁。

- [ ] **Step 3: 运行测试确认失败**

Run: `pnpm --filter dsh-agent-toolkit test -- src/delegate/tool.test.ts src/delegate/effort-composition.test.ts src/delegate/effort-composition.composition.test.ts src/delegate/index.test.ts`
Expected: 新参数、路由、回退和 pending 用例 FAIL。

- [ ] **Step 4: 实现委派档位装配**

每次执行调用 `parentAgentOptionsForDelegation(parent)`，角色路由优先；始终向子 Agent 传完整 Provider/模型，显式有效时才带 `reasoningEffort`。生产以 `SessionId(randomUUID())` 注入 `newChildId`。默认结果一律预留 `childId` 并在 start 前注册 pending，start 结束后取消未消费注册；外部 provider 无本地 Agent 可创建，完整路由加无显式档位自然使用其默认。保持旧 `request` 非枚举兼容载荷。

- [ ] **Step 5: 扩展输出与 presentationMeta**

`reasoningEffortSource` 为 `tool/agent/default`，`reasoningEffortRejected` 始终为数组；默认时省略 `reasoningEffort`。render 文本附降级说明，ActiveRoutes 与持久 routes 的 provider/model 契约不变。

- [ ] **Step 6: 验证委派全回归**

Run: `pnpm --filter dsh-agent-toolkit test -- src/delegate`
Expected: PASS，包括旧 rc.5 平铺兼容和 role composition 测试。

Run: `pnpm --filter dsh-agent-toolkit typecheck`
Expected: PASS。

---

### Task 10: Agent 编辑器动态思考强度字段

**Files:**
- Create: `packages/toolkit/src/client/shared/reasoning-effort-api.ts`
- Create: `packages/toolkit/src/client/shared/ReasoningEffortField.tsx`
- Create: `packages/toolkit/src/client/shared/reasoning-effort-field.client.spec.tsx`
- Modify: `packages/toolkit/src/client/agents/AgentEditor.tsx`
- Modify: `packages/toolkit/src/client/agents/agents-page.client.spec.tsx`
- Modify: `packages/toolkit/src/client/settings/locales.ts`

**Interfaces:**
- Consumes: Task 7 两个 exact GET API、Task 8 `AgentRecord.reasoningEffort`。
- Produces: `ReasoningEffortField { route: ModelRoute | null | undefined; value: string; onChange(value: string): void; disabled?: boolean }`；`undefined` 表示跟随宿主默认，`null` 表示路由不完整，完整对象表示显式路由。

- [ ] **Step 1: 写共享字段失败测试**

覆盖 undefined 查询 default-model 后查询 efforts；完整 route 不查询 default-model；null 不发送任何请求且提示先选完整模型；动态渲染 id/name/description；已保存值不在清单时保留并显示降级提示；查询失败保留值并显示错误；选择“默认”回调空串。

- [ ] **Step 2: 写 AgentEditor 失败测试**

跟随默认的 Agent 可设置 effort 且保存记录仍无 `model`；显式路由使用所选模型；主动切换 Provider/模型将 effort 清空；初始快照/dirty 包含 effort；保存空串省略字段；不支持旧值不会被编辑器静默删除。

- [ ] **Step 3: 运行测试确认失败**

Run: `pnpm --filter dsh-agent-toolkit test -- src/client/shared/reasoning-effort-field.client.spec.tsx src/client/agents/agents-page.client.spec.tsx`
Expected: 新字段与路由用例 FAIL。

- [ ] **Step 4: 实现共享字段并接入 AgentEditor**

请求使用 encodeURIComponent；处理异步 stale，避免旧路由响应覆盖新路由。AgentEditor 仅在 Provider/模型都为空时传 undefined、都非空时传完整 route、其余传 null；保存时独立写入可选 `reasoningEffort`。

- [ ] **Step 5: 验证 Agents UI 与类型**

Run: `pnpm --filter dsh-agent-toolkit test -- src/client/shared/reasoning-effort-field.client.spec.tsx src/client/agents`
Expected: PASS。

Run: `pnpm --filter dsh-agent-toolkit typecheck`
Expected: PASS。

---

### Task 11: Bot 独立思考强度字段与飞书运行时

**Files:**
- Modify: `packages/toolkit/src/bots/store.ts`
- Modify: `packages/toolkit/src/bots/store.test.ts`
- Modify: `packages/toolkit/src/bots/api.ts`
- Modify: `packages/toolkit/src/bots/api.test.ts`
- Modify: `packages/toolkit/src/channels/runtime.ts`
- Modify: `packages/toolkit/src/channels/router.ts`
- Modify: `packages/toolkit/src/channels/router.test.ts`
- Modify: `packages/toolkit/src/bots/index.ts`
- Modify: `packages/toolkit/src/bots/index.test.ts`

**Interfaces:**
- Consumes: Task 7 resolver、Task 8 AgentsPort 默认抑制输入。
- Produces:
  - `BotRecord.reasoningEffort?: string`；CreateBody 接受可选非空字符串，UpdateBody 额外接受 `null` 清除。
  - `RuntimeDeps.resolveEffort: ResolveReasoningEffort`；Router 只以 Bot 字段为候选，角色/main 均不读取 Agent 档位。

- [ ] **Step 1: 写 Bot schema/API 失败测试**

覆盖旧记录零迁移、非空字段接受、空字符串拒绝；POST 持久化；PUT 更新、缺省保留、null 删除；角色 Bot 可携带 effort 且仍禁止 `agentOptions`；切角色只清 `agentOptions`，不得清 Bot effort。

- [ ] **Step 2: 写 Router 运行时失败测试**

主 Agent Bot 按自身 agentOptions 校验；角色 Bot 按 `role.model ?? defaultModel` 校验；两条路径候选都只有 `bot.reasoningEffort`，Agent 配不同值也不得混入。无效值回退默认；create/resume 在默认时传 `suppressInheritedReasoningEffort=true`，有效值传该档位且不必抑制；活跃 `agents.get` 路径不改写现有会话。

- [ ] **Step 3: 运行测试确认失败**

Run: `pnpm --filter dsh-agent-toolkit test -- src/bots/store.test.ts src/bots/api.test.ts src/channels/router.test.ts src/bots/index.test.ts`
Expected: 新字段、独立候选和冷恢复用例 FAIL。

- [ ] **Step 4: 实现 Bot 字段与异步会话解析**

将 `Router.resolveSession` 改为 async，并在 create/resume 前 await；route 仍复用 `roleAgentOptions`/bot.agentOptions。把 resolver 经 `RuntimeDeps` 传到 Router。create/resume 共用同一解析结果；`agents.get` 活跃接管保持原路径，不新增请求覆盖。

- [ ] **Step 5: 验证飞书与 channels 回归**

Run: `pnpm --filter dsh-agent-toolkit test -- src/bots src/channels`
Expected: PASS。

Run: `pnpm --filter dsh-agent-toolkit typecheck`
Expected: PASS。

---

### Task 12: 两类 Bot 表单接入动态档位

**Files:**
- Modify: `packages/toolkit/src/client/bots/api.ts`
- Modify: `packages/toolkit/src/client/bots/BotForm.tsx`
- Modify: `packages/toolkit/src/client/bots/bot-form.client.spec.tsx`
- Modify: `packages/toolkit/src/client/agents/AgentsPage.tsx`
- Modify: `packages/toolkit/src/client/agents/agents-page.client.spec.tsx`
- Modify: `packages/toolkit/src/client/settings/locales.ts`

**Interfaces:**
- Consumes: Task 10 `ReasoningEffortField`、Task 11 `BotInput.reasoningEffort?: string | null`。
- Produces: `BotFormProps.agentModel?: { provider: string; model: string }`；AgentsPage 从当前 Agent 记录传入，角色未配模型时省略以触发宿主默认查询。

- [ ] **Step 1: 写主 Agent Bot 表单失败测试**

覆盖动态档位加载与保存；换 Provider/模型清空 effort；路由不完整不查询默认模型；创建省略空字段，编辑选择默认提交 `reasoningEffort: null`；旧值不受支持时保留并提示。

- [ ] **Step 2: 写角色 Bot 表单失败测试**

角色卡仍不显示 Provider/模型，但显示思考强度；`agentModel` 存在时按它查询，缺席时查询宿主默认；保存只携带 Bot effort 与 agentRef，不把角色模型复制进 agentOptions，也不读取 Agent 的 effort 作为 Bot 默认值。

- [ ] **Step 3: 运行测试确认失败**

Run: `pnpm --filter dsh-agent-toolkit test -- src/client/bots/bot-form.client.spec.tsx src/client/agents/agents-page.client.spec.tsx`
Expected: 两类 Bot 新字段用例 FAIL。

- [ ] **Step 4: 实现两类 Bot 表单接线**

主 Agent Bot 在 Provider/模型完整时传 route，否则传 null；角色 Bot 传 `agentModel ?? undefined`。保存逻辑与现有 agentOptions 规则分离，角色切换只清 agentOptions。AgentsPage 的 `renderBotForm` 从当前记录传 `agent.model`。

- [ ] **Step 5: 验证 Bots/Agents UI 与类型**

Run: `pnpm --filter dsh-agent-toolkit test -- src/client/bots src/client/agents src/client/shared/reasoning-effort-field.client.spec.tsx`
Expected: PASS。

Run: `pnpm --filter dsh-agent-toolkit typecheck`
Expected: PASS。

---

### Task 13: 文档、完整门禁与四宿主验收

**Files:**
- Modify: `docs/domains/agents.md`
- Modify: `docs/domains/delegation.md`
- Modify: `docs/domains/schedule.md`
- Modify: `docs/domains/feishu.md`
- Modify: `docs/domains/prompt-layers.md`
- Modify: `docs/usage/config-reference.md`
- Modify: `docs/usage/agents.md`
- Modify: `docs/usage/delegation.md`
- Modify: `docs/usage/cron-tasks.md`
- Modify: `docs/usage/feishu-bots.md`
- Modify: `docs/usage/prompt-layers.md`

**Interfaces:**
- Consumes: Tasks 1–12 的实际最终实现与测试证据。
- Produces: 现行域文档和中文使用手册；完整测试、类型、构建和四宿主兼容结果。

- [ ] **Step 1: 先运行 toolkit 全量回归并修复遗漏**

Run: `pnpm --filter dsh-agent-toolkit test`
Expected: 全部通过；新增真实组合测试覆盖 preset 可见性、seeded/fork 默认清除与飞书冷恢复，不只 fake 单测。

Run: `pnpm --filter dsh-agent-toolkit typecheck`
Expected: PASS。

- [ ] **Step 2: 同步现行文档与手册**

记录三开关的精确范围、默认值和即时生效；委派 tool → Agent → 默认及结果字段；定时任务 Agent → 默认；飞书 Bot → 默认及主/角色 Bot 路由；不支持和模型目录错误的区别；冷恢复与活跃复用语义。不要提前写发布历史或归档 spec/plan。

- [ ] **Step 3: 运行两包完整本地门禁**

Run: `pnpm --filter @dsh-agent-toolkit/token-usage test`
Run: `pnpm --filter @dsh-agent-toolkit/token-usage typecheck`
Run: `pnpm --filter @dsh-agent-toolkit/token-usage bundle`
Run: `pnpm --filter dsh-agent-toolkit test`
Run: `pnpm --filter dsh-agent-toolkit typecheck`
Run: `pnpm --filter dsh-agent-toolkit bundle`
Expected: 两包测试、类型和构建全部通过；toolkit 浏览器半包含新设置与档位 UI。

- [ ] **Step 4: 对每个已构建宿主运行兼容门禁**

对 0.2.1-rc.2、0.2.2-rc.1、0.2.2-rc.5、0.3.0-rc.1 分别运行：

```powershell
powershell -File scripts/compat-check.ps1 -HarnessRoot <该宿主绝对路径>
```

按各宿主 engines 选择 Node；0.3.0 仅本次命令前置 Node 24.22.3 bin。Expected: 四次退出码均为 0，原工作区与宿主不变。

- [ ] **Step 5: 执行开发回路手工验收**

用安装版 dsh + `link:` 插件验证：standard 关闭/开启三项时提示词与工具真实变化；Agent 团队和子 Agent 豁免；cron 后台继续触发；委派有效/无效档位及结果降级说明；跟随默认 Agent、定时任务、主/角色飞书 Bot 的独立档位与冷恢复。记录实际命令和结果，未完成的真实宿主验证不得声称通过。

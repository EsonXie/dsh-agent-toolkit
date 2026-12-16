# 新模型默认提示词定点修复实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修正委派模型层与 append 注入、补齐默认模型路由、清理已确认过时的提示词，并用自动化门禁和真实模型 A/B 验证行为。

**Architecture:** 保持现有四层提示词和规则选择器不变。角色组合在 `agent/created` 时直接把 `role.model ?? agent.options` 交给 persona 构造器，append 统一由全局 `model-notes` 渲染；默认文本只做定点删改，不引入新的分层或版本分支。

**Tech Stack:** TypeScript ESM、Cordis、Vitest、dsh SystemPrompt/Agent、pnpm workspace、PowerShell 5.1。

**Spec:** `docs/superpowers/specs/2026-12-15-model-prompt-refresh-design.md`

## Global Constraints

- 不改 `deepseek-harness/` 只读快照，不修改 adapter/session 协议实现。
- 不改层栈、规则打分、首条消息钉住、存储结构或用户自定义 rules 的语义。
- 不新增 GPT Astra 或 Gemini 版本分支，不全量同步其他宿主提示词。
- 保持 `BASE_TEXT`、`GPT_TEXT`、`CODEX_TEXT`、`GEMINI_TEXT` 除明确列出项外不变；不降低测试/typecheck 要求。
- 测试先行：每个生产修复先得到符合预期的失败，再写最小实现。
- 不执行 git commit、push 或发布；执行计划前按所选执行方式准备隔离工作树。
- 真实验收使用新会话和独立 profile，避免首条消息钉住、既有会话或配置污染结果。

## Review Focus

- 角色未设模型时，子 Agent 必须继承创建后的实际 options；由 Task 1 的继承模型测试覆盖。
- 角色显式模型覆盖必须胜过子 Agent options；由 Task 1 的覆盖优先测试覆盖。
- 子 Agent 同时有角色 persona 与全局 model-notes 时，append 只能出现一次；由 Task 1 的真实组装测试覆盖。
- 新模型 ID、未列入 catalog 的 Kimi Coding 自定义 ID 与未知模型必须分别命中 GPT、Kimi、BASE；由 Task 2 的路由表覆盖。
- 工具结果中的 `<system-reminder>` 不得被默认文本提升为可覆盖正常行为的权威指令，协议字段也不得再伪装成模型职责；由 Task 3 的文本契约测试覆盖。

---

### Task 1: 修正委派模型解析并消除 append 重复

**Files:**
- Modify: `packages/toolkit/src/delegate/role-composition.ts:32-89`
- Modify: `packages/toolkit/src/delegate/index.ts:115-116`
- Modify: `packages/toolkit/src/prompt/persona.ts:1-30`
- Test: `packages/toolkit/src/delegate/role-composition.test.ts`
- Test: `packages/toolkit/src/prompt/persona.test.ts`
- Test: `packages/toolkit/src/prompt/assemble.test.ts`

**Interfaces:**
- Consumes: `AgentRecord.model?`、子 Agent 创建后的 `agent.options.provider/model`、既有 `buildAgentPersona(config, role, model?)`。
- Produces: `buildPersona(role, model)` 回调，其中 `model` 始终为 `role.model ?? agent.options`；`buildAgentPersona` 不再拼接 `rule.append`。

- [ ] **Step 1: 添加继承与覆盖优先的失败测试**

在 `role-composition.test.ts` 让 `fakeAgent` 可接收 options，并用 `vi.fn(() => 'PERSONA')` 作为 `buildPersona`。新增两例：

```ts
expect(buildPersona).toHaveBeenCalledWith(role, { provider: 'anthropic', model: 'claude-sonnet-5' })
expect(buildPersona).toHaveBeenCalledWith(roleWithOverride, { provider: 'deepseek', model: 'deepseek-flash' })
```

第一例 role 无 `model`、agent options 为 Claude；第二例 role 为 DeepSeek、agent options 为 Claude。保留现有工具白名单断言。

- [ ] **Step 2: 添加 append 仅一次的失败测试**

在 `assemble.test.ts` 的子 Agent 用例中，通过 agent scope 注册 `deployment:persona-prefix`，文本由真实 `buildAgentPersona` 和命中 `V4-NOTES` 的规则生成；随后真实组装并断言：

```ts
expect(renderPrompt(assembly).match(/V4-NOTES/g)).toHaveLength(1)
```

同时将 `persona.test.ts` 的“append 成为末段”改为“规则 append 不进入角色 persona”，断言结果不含 `V4-NOTES`。

- [ ] **Step 3: 运行测试确认失败**

Run: `pnpm --filter dsh-agent-toolkit test -- src/delegate/role-composition.test.ts src/prompt/persona.test.ts src/prompt/assemble.test.ts`

Expected: 继承模型第二参为 `undefined`，覆盖模型未按约定传递；persona 含 `V4-NOTES`，真实组装计数为 2。

- [ ] **Step 4: 实现模型传递与 append 单一来源**

把两个角色组合回调签名统一为：

```ts
(role: AgentRecord, model: { provider?: string; model?: string }) => string
```

`applyRoleComposition` 以 `deps.buildPersona(role, role.model ?? agent.options)` 注册文本；`delegate/index.ts` 回调改为 `(role, model) => buildAgentPersona({ rules: config.rules }, role, model)`。

删除 `buildAgentPersona` 末尾的 `rule.append` 拼接，更新既有函数注释为“契约段 + 模型层 + 角色 persona；append 由 model-notes 单独渲染”。不改其他段顺序。

- [ ] **Step 5: 验证委派和组装回归**

Run: `pnpm --filter dsh-agent-toolkit test -- src/delegate/role-composition.test.ts src/delegate/index.test.ts src/prompt/persona.test.ts src/prompt/assemble.test.ts src/prompt/runtime-model.test.ts`

Expected: 全部通过；首条消息钉住与工具白名单测试无回归。

---

### Task 2: 补齐路由并退役 BEAST 文案

**Files:**
- Modify: `packages/toolkit/src/prompt/defaults.ts:150-188,393-411`
- Test: `packages/toolkit/src/prompt/defaults.test.ts`
- Test: `packages/toolkit/src/index.test.ts`

**Interfaces:**
- Consumes: 既有 `selectRule`、`GPT_TEXT`、`KIMI_TEXT`。
- Produces: 16 条默认规则；`gpt-4*`/`o1*`/`o3*`/`o4*` 均映射 `GPT_TEXT`，provider `kimi-coding` 映射 `KIMI_TEXT`；不再导出 `BEAST_TEXT`。

- [ ] **Step 1: 把路由测试改为新契约并确认旧实现失败**

在 `defaults.test.ts` 导入文本常量，以 `selectRule` 的返回文本而不是旧规则下标做断言：

```ts
expect(selectRule(DEFAULT_RULES, 'openai', 'gpt-4o')?.overrides?.base).toBe(GPT_TEXT)
expect(selectRule(DEFAULT_RULES, 'openai', 'o4-mini')?.overrides?.base).toBe(GPT_TEXT)
expect(selectRule(DEFAULT_RULES, 'kimi-coding', 'custom-model')?.overrides?.base).toBe(KIMI_TEXT)
expect(selectRule(DEFAULT_RULES, 'unknown', 'mystery-1')).toBeUndefined()
expect(DEFAULT_RULES).toHaveLength(16)
```

保留 Claude、Gemini、Codex、官方 Kimi ID、DeepSeek 与 GLM 的覆盖断言，全部改为比较对应导出常量；同步 `index.test.ts` 的默认规则数量/内容期望。

- [ ] **Step 2: 运行测试确认路由缺口**

Run: `pnpm --filter dsh-agent-toolkit test -- src/prompt/defaults.test.ts src/index.test.ts`

Expected: `gpt-4o` 仍命中旧 BEAST、`o4-mini` 无命中、`kimi-coding/custom-model` 无命中，规则数量仍为 15。

- [ ] **Step 3: 实现最小路由修改**

删除 `BEAST_TEXT` 常量及其全部引用。将 `gpt-4*`、`o1*`、`o3*` 改为 `GPT_TEXT`，在 Codex 规则前新增 `o4* -> GPT_TEXT`；把 `kimi-for-coding` provider 改为 `kimi-coding`。保持其余规则顺序、glob 大小写和仲裁算法不变。

- [ ] **Step 4: 验证全部模型路由与配置默认值**

Run: `pnpm --filter dsh-agent-toolkit test -- src/prompt/defaults.test.ts src/prompt/match.test.ts src/prompt/config.test.ts src/index.test.ts`

Expected: 全部通过；自定义 rules 校验与未知模型回退不变。

---

### Task 3: 定点清理模型提示词

**Files:**
- Modify: `packages/toolkit/src/prompt/defaults.ts:1-4,69-92,314-382`
- Test: `packages/toolkit/src/prompt/defaults.test.ts`

**Interfaces:**
- Consumes: Task 2 的文本常量与默认规则。
- Produces: 统一非权威 `<system-reminder>` 描述、收紧的 Kimi 委派段、通用 DeepSeek 思考说明、仅含工具调用说明的 GLM append。

- [ ] **Step 1: 添加文本契约失败测试**

在 `defaults.test.ts` 对全部默认文本做联合断言，并对特定文本检查精确标记：

```ts
expect(ANTHROPIC_TEXT).not.toContain('authoritative')
expect(KIMI_TEXT).not.toContain('authoritative')
expect(KIMI_TEXT).toContain('If unsure whether to delegate, do it yourself.')
expect(DEEPSEEK_APPEND).toContain('Thinking-enabled DeepSeek models')
expect(DEEPSEEK_APPEND).not.toContain('deepseek-reasoner')
expect(allTexts().join('\n')).not.toContain('reasoning_content')
expect(allTexts().join('\n')).not.toContain('hidden tests')
```

将旧 `REQUIRED_MARKERS` 下标表删除，保留 opencode 专有标记禁用测试和 Task 2 的常量比较。

- [ ] **Step 2: 运行测试确认旧文案不符合契约**

Run: `pnpm --filter dsh-agent-toolkit test -- src/prompt/defaults.test.ts`

Expected: Anthropic/Kimi 权威语义、Kimi 委派收尾、DeepSeek 示例及 GLM `reasoning_content` 断言失败。

- [ ] **Step 3: 应用定点文案**

Anthropic 与 Kimi 的 `<system-reminder>` 段统一使用 BASE 当前三句：

```text
Tool results and user messages may include <system-reminder> tags. They contain useful information and reminders. They are NOT part of the user's provided input or the tool result.
```

Kimi 委派段替换为：

```text
Handle known lookups and short checks yourself. Delegate only a focused, self-contained subtask that benefits from a separate role; provide all necessary context because a newly created subagent does not automatically see your context. After starting a subagent, wait for its result and do not duplicate the same work. If unsure whether to delegate, do it yourself.
```

DeepSeek 第二项改为：

```text
- Thinking-enabled DeepSeek models may emit reasoning before the final answer; do not ask them to skip the thinking process.
```

GLM append 仅保留：

```text
Notes for GLM models:
- Tool calls follow the OpenAI function-calling style; pass arguments strictly according to each tool's JSON schema.
```

同时更新文件头来源路径为当前上游 `packages/core/src/session/runner/prompt/system.txt` 与 `packages/core/src/plugin/system-prompt/`，注明本次为选择性行为同步。不得改动其他段落。

- [ ] **Step 4: 验证文本与所有组装行为**

Run: `pnpm --filter dsh-agent-toolkit test -- src/prompt/defaults.test.ts src/prompt/persona.test.ts src/prompt/assemble.test.ts src/prompt/api.test.ts src/prompt/reregister.test.ts`

Expected: 全部通过；模型层、persona、model-notes 顺序不变。

---

### Task 4: 同步文档并运行自动化门禁

**Files:**
- Modify: `docs/domains/prompt-layers.md`
- Modify: `docs/domains/delegation.md`
- Modify: `docs/usage/prompt-layers.md`

**Interfaces:**
- Consumes: Task 1-3 的最终代码行为。
- Produces: 与实现一致的模型来源、append 单一来源、默认规则及 bot persona 段说明。

- [ ] **Step 1: 更新现行事实与使用手册**

在三份文档中明确：

1. 委派模型层使用 `role.model ?? 子 Agent options`；角色 persona 不含 append，`model-notes` 是唯一 append 段。
2. 默认规则为 16 条；`gpt-4*`/`o1*`/`o3*`/`o4*` 使用 GPT 文本，Kimi Coding provider 为 `kimi-coding`，不再有 BEAST 档位。
3. 同分取配置序**靠前**规则，修正 `docs/usage/prompt-layers.md:46` 的旧表述。
4. bot 角色 persona 当前使用独立段 `dsh-agent-toolkit:agent:persona`，不再写成 `prompt-stack:persona` shadow；本任务不改该实现。
5. DeepSeek/GLM append 只描述模型可见行为，reasoning/phase 持久化由宿主负责。

- [ ] **Step 2: 运行双包测试、类型检查和构建**

按顺序运行：

```powershell
pnpm --filter @dsh-agent-toolkit/token-usage test
pnpm --filter @dsh-agent-toolkit/token-usage typecheck
pnpm --filter @dsh-agent-toolkit/token-usage bundle
pnpm --filter dsh-agent-toolkit test
pnpm --filter dsh-agent-toolkit typecheck
pnpm --filter dsh-agent-toolkit bundle
```

Expected: 全部退出码 0；usage 93/93 通过，toolkit 全部测试通过且无新增 skip；三产物构建成功。若 toolkit 测试吃到旧 usage lib，先重建 usage 后重跑，不修改无关源码。

- [ ] **Step 3: 运行四宿主兼容门禁**

对四个已构建宿主分别运行：

```powershell
powershell -File scripts/compat-check.ps1 -HarnessRoot <宿主绝对路径>
```

覆盖 `0.2.1-rc.2`、`0.2.2-rc.1`、`0.2.2-rc.5`、`0.3.0-rc.1`。Expected: 四次退出码均为 0。按宿主 `engines.node` 选 Node；0.3.0 仅把临时 Node 24.22.3 的 bin 前置到该次 PATH，不执行 `nvm use`，不改全局 Node。宿主缺失或未构建时停止并报告，不绕过门禁。

---

### Task 5: 真实模型 A/B 与协议验收

**Files:**
- Modify: `docs/superpowers/plans/2026-12-15-model-prompt-refresh.md`（记录执行结果与未验证项）

**Interfaces:**
- Consumes: 基线工作区旧 lib、实施工作树新 lib、同一已构建宿主与两个独立 profile。
- Produces: 每个已配置模型的行为对比和协议验收记录；不产出新的运行时功能。

- [ ] **Step 1: 建立可比较的基线**

两个 profile 除插件 lib 外保持同配置，分别加载基线与修复产物。每个场景使用相同模型、reasoning effort、工作区副本和用户输入；每次都新建会话，不复用历史。记录实际 provider/model 与宿主版本。

- [ ] **Step 2: 验证提示词行为**

对至少 DeepSeek、Kimi、GLM、GPT 各一个已配置模型运行：

1. 简单问题：无不必要工具调用或文件修改。
2. 小 bugfix：完成实现和相关验证，无重复测试循环或每次工具调用前例行汇报。
3. 两个独立读取/搜索：在工具能力允许时并行。
4. Kimi 简单查找：不调用 `team_delegate`。
5. 独立复杂子任务：委派 prompt 自包含、选择匹配角色、等待结果且不重复执行相同工作。

记录任务是否完成、提前停止、无效工具调用、工具次数、墙钟时间和最终答复长度。若新版在同类任务上明确退化，停止发布并回到对应文案，不以平均分掩盖回归。

- [ ] **Step 3: 验证多轮工具协议**

DeepSeek、Kimi、GLM 各执行至少两轮连续工具调用后再提问；断言请求无 reasoning 相关 400、会话可继续、工具结果归属正确。若使用 GPT-5.3-Codex，另验证含 commentary 的多步任务无异常提前结束。协议失败记录为宿主兼容问题，不能通过补提示词掩盖。

- [ ] **Step 4: 记录结论与残余风险**

在计划中逐项记录通过/失败/未验证及原因。没有凭证的模型明确写“未验证”，不得声称全模型行为提升；全部自动门禁通过但真实验收未完成时，只能报告代码修复完成，不能建议发布。

---

## 执行结果（2026-12-16）

### 环境与基线可比性

- 宿主：`D:\work\github\dsh\dsh-agent-toolkit\deepseek-harness`，版本 `0.2.1-rc.2`（已构建，`apps/cli/lib/bin.js`）；Node `v24.14.0`。
- 基线 lib：从 `packages/toolkit/dsh-agent-toolkit-0.4.19.tgz` 解出的旧 `lib/index.js`，SHA256 `F032C0EA705FBE3EA5DF616566C319A54F67C829B44F515EA83ADE5D4DB37920`。
- 修复 lib：主工作区 `packages/toolkit/lib/index.js`，SHA256 `C2495B29CCD5C7C006F9A121A801A22CD72B43DDD5498936AE060F971349F3EA`。
- 隔离：在 `C:\Users\Eson\AppData\Local\Temp\opencode\mp-ab-20261216` 下建立两套全新 `DSH_HOME`（`home-base` / `home-fixed`）与全新 `runs`；两 profile 的 `cordis.yml`、`cordis.patch.yml`、模型 overlay 与工作区模板一致，仅 `profiles/headless/node_modules/dsh-agent-toolkit` 分别指向旧 lib 目录与主工作区，`package.json` 的 link 路径相应指向各自插件目录；usage 包两侧均指向同一 `packages/usage`。所有场景与协议均新建会话，协议多轮复用同一会话与同一 cwd。
- Marker 核验（记录会话 `system/message`）：DeepSeek 基线含 `deepseek-reasoner` 旧文案、修复侧含 `Thinking-enabled DeepSeek models`；Kimi 基线含旧委派文案与 `authoritative system directives`、修复侧含 `If unsure whether to delegate, do it yourself.`；GLM 基线含 `reasoning_content of each message must be passed back verbatim`、修复侧不含该项（`glmNew` 两侧都有，`glmOld` 仅基线有）。两侧实际 provider/model 与下表一致。

### 配置模型与结果

已配置模型（均通过同一 headless profile 与 model overlay 运行）：

| 模型（provider / model） | effort | 场景 | 基线 | 修复 | 结果说明 |
|---|---|---|---|---|---|
| DeepSeek（commander-code / deepseek/deepseek-v4.1-flash） | provider 默认 | 简单问题 | PASS | PASS | 两侧 0 工具、答复 `391`、答案长度 3 |
| 同上 | 同上 | 小 bugfix | PASS | PASS | 两侧修复 `a + b`、1 次 `node --test` 通过、工具 5 次、无工具错误；修复侧 1 句开场白（非逐工具例行汇报） |
| 同上 | 同上 | 两个独立读取 | PASS | PASS | 两侧 2 次 `read` 同步骤并行、最终答复含 ALPHA/BETA |
| 同上 | 同上 | 独立复杂子任务 | PASS | PASS | 两侧恰好 1 次 `team_delegate`、role=explorer、prompt 自包含、父级 0 次重复读取 |
| 同上 | 同上 | 多轮协议 | PASS | PASS | 两轮连续工具调用 + 追问，同一会话可继续，无 reasoning/400，归属正确 |
| Kimi（cc-switch-kimi / kimi-for-coding） | `reasoningEffort: low`（两侧相同） | 简单问题 | PASS | PASS | 两侧 0 工具、答复 `391` |
| 同上 | 同上 | 小 bugfix | PASS | PASS | 两侧修复、测试先失败后通过（各 2 次 pwsh，非重复循环）、工具 8 vs 7、无工具错误 |
| 同上 | 同上 | 两个独立读取 | PASS | PASS | 两侧 2 次 `read` 并行 |
| 同上 | 同上 | 简单查找 | PASS | PASS | 两侧 `team_delegate` 0 次、仅 1 次 `read`、答复非空 |
| 同上 | 同上 | 独立复杂子任务 | PASS | PASS | 两侧 1 次 `team_delegate`、role=explorer、自包含、父级 0 次重复读取 |
| 同上 | 同上 | 多轮协议 | PASS | PASS | 两轮连续工具调用 + 追问，同一会话继续，无 reasoning/400，归属正确 |
| GLM（hu-start / glm-5.3-flash） | provider 默认 | 简单问题 | PASS | PASS | 两侧 0 工具、答复 `391` |
| 同上 | 同上 | 小 bugfix | PASS | PASS | 两侧修复、1 次 `node --test` 通过、工具 4 vs 3、无工具错误；修复侧耗时较长（单次样本） |
| 同上 | 同上 | 两个独立读取 | PASS | PASS | 两侧 2 次 `read` 并行 |
| 同上 | 同上 | 独立复杂子任务 | PASS | PASS | 两侧 1 次 `team_delegate`、role=explorer、自包含、父级 0 次重复读取 |
| 同上 | 同上 | 多轮协议 | PASS | PASS | 两轮连续工具调用 + 追问，同一会话继续，无 reasoning/400，归属正确 |
| GPT | — | 全部场景 + GPT-5.3-Codex commentary 多步 | 未验证 | 未验证 | profile 与 credentials refs 中无 GPT/OpenAI provider 或凭证（未配置）；不编造结果 |

- 全部已执行场景：任务完成率 100%、提前停止 0、无效工具调用/工具错误 0、重试 0；工具次数、墙钟时间、最终答复长度已记录于 `aggregated.json` 与各 `summary.json`。
- 叙述检查：仅观察到单句工具前说明——DeepSeek bugfix 修复侧 `I'll start by looking at the project files.`，DeepSeek tworead 两侧 `I'll read both files.`，GLM bugfix 两侧各一句结论；无逐工具例行汇报，无重复测试循环（Kimi bugfix 两侧各 2 次 pwsh 为先确认失败再确认修复）。
- 协议断言：DeepSeek/Kimi/GLM 两侧均同会话、退出码 0、无 `dsh:`/stdout 错误、无 reasoning 相关 400、连续两轮工具调用后追问归属正确。按会话文件逐轮核对：t1 读取 `docs/alpha.md`（1 次 `read`，答复 `ALPHA-7731`）、t2 读取 `docs/beta.md`（1 次 `read`，答复 `BETA-9182`）、t3 无工具调用且在两侧全部三个模型上直接答复 `BETA-9182`；`summary.json` 中 t2/t3 的工具计数（如 `inclTools=2` / `maxParallel=2`）为整会话累计/step-bucket 汇总，不是单轮工具次数。原记录曾将累计值误读为追问仍发起 2 次 `read`，据会话文件更正：追问未调用工具且答案正确。
- 未观察到修复侧在同类任务上的明确退化；没有以平均分掩盖回归。

### 未验证项与结论

- **未验证**：GPT 与 GPT-5.3-Codex commentary 多步任务——未配置 GPT provider/凭证（“未配置”），不能判断 GPT 行为。
- **残余风险**：GLM 修复侧 bugfix 单次样本墙钟偏高（约 46.5s vs 21.4s）但工具更少且通过，需更多样本排除抖动；多轮协议追问 t3 两侧均未调用工具并直接正确答复（无额外读取），仅需注意 `summary.json` 中的工具计数为会话累计/step-bucket 值而非单轮值；真实模型验收仅覆盖已配置的 DeepSeek/Kimi/GLM 各 1 个模型，未做重复采样。
- **结论**：代码修复完成，已配置模型的提示词行为对比与多轮工具协议验收通过；GPT 验收未验证，不能声称全模型行为提升，**不建议据此发布**。

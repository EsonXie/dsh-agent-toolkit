# 飞书流式卡展示优化实施计划（工具调用可视化 + 提问打断修复）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 飞书流式卡过程区按 step 分组折叠面板（mixed/split 两套实现供实测对比）、消费 tool/result 展示结果摘要、breakCard 前移到问答/审批卡 present 前修复提问打断时消息展示不全。

**Architecture:** 段模型扩展 `tools` kind + 可选 `title`（字符串内容不变，对账/拆卡/重放逻辑零侵入）；outbound 按 step 切段并新增 tool/result 消费；cards.ts 面板标题参数化；问答/审批中心在 present 前 `await breakCard(statusLine)`。

**Tech Stack:** TypeScript ESM、vitest、schemastery Config、飞书卡片 JSON 2.0（collapsible_panel）。

**Spec:** docs/superpowers/specs/2026-10-23-feishu-stream-display-design.md

## Global Constraints

- 只改 `packages/toolkit`；`deepseek-harness/` 只读。
- 可调参数进 Config schema（不硬编码）：`feishu.processPanelMode`（默认 `'mixed'`）、`feishu.toolResultMaxChars`（默认 200）、`feishu.toolResults`（默认 true）。
- 段模型保持字符串内容：新增 `kind: 'tools'` 与可选 `title`/`step` 记账字段；不引入结构化工具记录。
- 工具行格式：`🔧 **name** — args摘要(120字)`（`TOOL_ARGS_MAX_CHARS` 不变）；结果行：`　└ ✅ **name** — 结果摘要` / `　└ ❌ **name** — 结果摘要`（截断 `toolResultMaxChars`）。
- 门禁：`pnpm --filter dsh-agent-toolkit test` + `pnpm --filter dsh-agent-toolkit typecheck` + `pnpm --filter dsh-agent-toolkit bundle` 全绿。
- commit message 风格照仓库历史（`feat:` / `fix:` / `docs:` 前缀，中文描述）。

## Review Focus

- 并行工具调用：同 step 多个 tool/call 后结果按到达顺序 append，结果行必须带工具名（callId→name 映射）——Task 3 测试。
- tool/result 无 text 块且 `error.reason` 缺席：兜底文案「执行完成」/「执行失败」——Task 3 测试。
- tool/result 的 turn 与当前 turn 不匹配（迟到事件）：静默忽略，不得污染新 turn 的段——Task 3 测试。
- `processPanelMode` 配了非法值：回落 `'mixed'` 并 warn 一次——Task 1 测试。
- 作答/审批后新流式帧与 present 前 breakCard 的竞态：breakCard 内部 enqueue 串行 + carry 续写，后续输出必须完整落新卡——Task 5 集成测试。

---

### Task 1: Config schema 与装配接线

**Files:**
- Modify: `packages/toolkit/src/index.ts:92-141`（feishu schema + 默认字面量）
- Modify: `packages/toolkit/src/bots/index.ts:48-52,110-112`（BotsModuleConfig + RuntimeDeps 装配）
- Modify: `packages/toolkit/src/channels/runtime.ts:15-48,75`（RuntimeDeps 新字段 + Outbound 构造）
- Modify: `packages/toolkit/src/channels/outbound.ts:163-173`（Outbound 构造新参数）
- Test: `packages/toolkit/src/bots/index.test.ts`（若已有 config 断言则扩展；无则新建 `packages/toolkit/src/channels/runtime.test.ts` 已有，加装配断言）

**Interfaces:**
- Produces（后续任务消费）:
  - `Outbound` 构造第 6 参：`processDisplay?: ProcessDisplayOptions`
  - `interface ProcessDisplayOptions { mode: 'mixed' | 'split'; toolResults: boolean; toolResultMaxChars: number }`（outbound.ts 导出）
  - 缺省值常量：`DEFAULT_PROCESS_DISPLAY: ProcessDisplayOptions = { mode: 'mixed', toolResults: true, toolResultMaxChars: 200 }`
  - `RuntimeDeps.processPanelMode?: 'mixed' | 'split'`、`RuntimeDeps.toolResults?: boolean`、`RuntimeDeps.toolResultMaxChars?: number`

- [ ] **Step 1: 写失败测试**

在 `runtime.test.ts` 加：`new BotRuntime({ ...deps, processPanelMode: 'split', toolResults: false, toolResultMaxChars: 50 })` 后，`runtime.outbound` 的 display 配置生效（经行为断言：驱动一个 tool/result 事件不产出结果行，或导出只读 getter 供断言——选 getter：`Outbound.display(): ProcessDisplayOptions`）。另在 bots/index.test.ts（或合适现有测试文件）加：非法 `processPanelMode: 'weird'` 经 bots 装配归一化为 `'mixed'`。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter dsh-agent-toolkit test -- runtime`
Expected: FAIL（ProcessDisplayOptions / display 不存在）

- [ ] **Step 3: 实现**

- outbound.ts：导出 `ProcessDisplayOptions`/`DEFAULT_PROCESS_DISPLAY`，构造第 6 参（缺省 `DEFAULT_PROCESS_DISPLAY`），存私有字段并加 `display()` getter。
- runtime.ts：RuntimeDeps 加三可选字段；构造 Outbound 时传入（缺省回落 DEFAULT）。
- index.ts：feishu schema 加 `processPanelMode: z.string().default('mixed')`、`toolResults: z.boolean().default(true)`、`toolResultMaxChars: z.number().default(200)`，默认字面量同步补三键。
- bots/index.ts：BotsModuleConfig 加 `processPanelMode: 'mixed' | 'split'`、`toolResults: boolean`、`toolResultMaxChars: number`；装配 RuntimeDeps 时归一化（非 `'split'` 即 `'mixed'`，其他非法值 warn 一次）。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm --filter dsh-agent-toolkit test -- runtime`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add packages/toolkit/src
git commit -m "feat: 过程区展示 Config 三键与 Outbound 装配接线"
```

### Task 2: 段模型 `tools` kind + 面板渲染（cards.ts / channel.ts / reply.ts）

**Files:**
- Modify: `packages/toolkit/src/channels/channel.ts:11,25-26`（TurnSegment kind/title；breakCard 签名，本任务只改 kind/title，breakCard 参数在 Task 4）
- Modify: `packages/toolkit/src/channels/feishu/cards.ts`（buildSegmentJson 标题参数化 + isPanelKind + planSync/buildClosedCardJson 的 kind 分支）
- Modify: `packages/toolkit/src/channels/feishu/reply.ts:382`（abandon 的 kind 判断）
- Test: `packages/toolkit/src/channels/feishu/feishu-cards.test.ts`

**Interfaces:**
- Consumes: 无（纯渲染层）
- Produces:
  - `TurnSegment = { kind: 'text' | 'process' | 'tools'; content: string; title?: string }`（Task 3 写入 title）
  - `buildSegmentJson(kind: 'text' | 'process' | 'tools', elementId: string, content: string, title?: string): string`——process/tools 均渲染 collapsible_panel，header = `title ?? '思考与工具调用过程'`
  - `isPanelKind(kind: TurnSegment['kind']): kind is 'process' | 'tools'`（cards.ts 导出）
  - CardSeg.kind 联合类型含 `'tools'`（台账结构不变）

- [ ] **Step 1: 写失败测试**

feishu-cards.test.ts 加：
- `buildSegmentJson('tools', 'seg_1', 'x', '步骤 1 · 工具调用')` 产物为 collapsible_panel、header 含该标题、expanded false。
- planSync：tools 段与 process 段同款治理——insert 计 2 组件、超 `processMaxBytes` 截尾（content 以 `…（已省略前文）` 开头）、超卡预算 closeCard 续卡。
- buildClosedCardJson：cardSegs 含 tools 项时重放元素为面板且标题取自 `segments[segIndex].title`。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter dsh-agent-toolkit test -- feishu-cards`
Expected: FAIL（'tools' 不在联合类型 / buildSegmentJson 不接受第 4 参）

- [ ] **Step 3: 实现**

channel.ts `TurnSegment` 扩展；cards.ts 所有 `seg.kind === 'process'` 判断改 `isPanelKind(seg.kind)`（含 planSync 的截尾/拆卡/insert 分支、buildClosedCardJson 的内容口径、CardSeg.kind）；buildSegmentJson 加第 4 参 title；reply.ts:382 的 `kind === 'process'` 改 `isPanelKind`（从 cards.ts 导入）。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm --filter dsh-agent-toolkit test -- feishu`
Expected: PASS（含既有 feishu-reply / feishu-stream-integrity 不回归）

- [ ] **Step 5: Commit**

```bash
git add packages/toolkit/src
git commit -m "feat: 段模型新增 tools kind，过程/工具段统一折叠面板渲染（标题参数化）"
```

### Task 3: Outbound 按 step 切段 + 工具行美化 + tool/result 消费

**Files:**
- Modify: `packages/toolkit/src/channels/outbound.ts`（段构建逻辑全在本文件）
- Modify: `packages/toolkit/src/channels/ports.ts:96-102`（turn 状态加 `processStep?: number; toolsStep?: number; toolNames?: Map<string, string>`）
- Test: `packages/toolkit/src/channels/outbound.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `ProcessDisplayOptions`；Task 2 的 `TurnSegment`（kind/title）。
- Produces: 无新导出（行为经 `handleSessionEvent`/`handleAssistantFrame` 断言）。
- turn 状态新字段（ports.ts）：`processStep`/`toolsStep` = 当前尾 process/tools 段的归属 step；`toolNames` = 本 turn callId→工具名映射（tool/call 写入，tool/result 读取，turn/end 随 turn 销毁）。

**切段规则（实现要点）：** 向 kind K（process/tools）追加内容时，仅当 `尾段.kind === K && 对应 kindStep === step` 才合并，否则 push 新段并按模式写 title：split 模式 process → `步骤 ${step} · 思考`、tools → `步骤 ${step} · 工具调用`；mixed 模式不写 title（渲染层默认标题）。text 段维持现状（不按 step 切、无 title）。reasoning-delta 与 block-end(reasoning) 永远进 process 段（step 取 `turn.attemptStep`）；tool/call 与 tool/result 行进 tools 段（split）或 process 段（mixed），step 取 `event.data.step`。切段/基线顺序：start 帧先更新 attemptStep，后续追加自然开新段——`attemptProcessBase` 在 start 帧建立、记录的是「下一追加位置」，语义不变。

- [ ] **Step 1: 写失败测试（切段）**

outbound.test.ts 加（split 模式构造 Outbound）：
- start(step1) + reasoning-delta 'r1' → tool/call(step1) → start(step2) + reasoning-delta 'r2'：segments = [process('r1', step1), tools(🔧行, step1, title '步骤 1 · 工具调用'), process('r2', step2, title '步骤 2 · 思考')]。
- mixed 模式同输入：segments = [process('r1\n\n🔧…\n\n'), process('r2')]，均无 title。

- [ ] **Step 2: 写失败测试（tool/result）**

- tool/call(name 'shell', callId 'c1') 后 tool/result（message.content=[text 'ok 1.2KB'], isError 缺席）→ tools 段追加 `　└ ✅ **shell** — ok 1.2KB`。
- isError true + 200 字以上结果 → `　└ ❌ **shell** — ` + 截断到 toolResultMaxChars + `…`。
- 无 text 块且无 error.reason → `　└ ✅ **shell** — 执行完成`；isError 同情形 → `　└ ❌ **shell** — 执行失败`。
- 并行：c1(shell)、c2(read_file) 两个 call 后 result(c2) 先达 → 结果行带 `**read_file**`。
- turn 不匹配的 tool/result → segments 不变。
- `toolResults: false` → tool/result 事件不产出任何行。
- 既有 tool/call 断言更新：新格式 `🔧 **n** — …`。

- [ ] **Step 3: 跑测试确认失败**

Run: `pnpm --filter dsh-agent-toolkit test -- outbound`
Expected: FAIL

- [ ] **Step 4: 实现**

ports.ts turn 状态加三字段；outbound.ts 新增私有 `appendKind(turn, kind: 'process' | 'tools', step, text)`（合并规则 + title 写入）替代 process 分支对 `appendToSegments` 的直用；`applyStreamChunk` 改为方法内联（保留导出函数签名不动供既有测试，内部 reasoning 分支转调 appendKind——若签名承载不了 step/mode，改为 outbound 私有实现并同步更新其单测）；`tool/call` 处理器改用新格式并写 `toolNames`；新增 `tool/result` 处理器（turn 校验、toolResults 开关、文本提取/兜底/截断、appendKind）。结果文本提取：`message.content` 过滤 text 块 join('')，空则取 `error?.reason`，再空按 isError 兜底文案。

- [ ] **Step 5: 跑测试确认通过**

Run: `pnpm --filter dsh-agent-toolkit test -- outbound`
Expected: PASS（含 reconcile/对账既有用例不回归）

- [ ] **Step 6: Commit**

```bash
git add packages/toolkit/src
git commit -m "feat: 过程区按 step 切段分组面板 + 工具调用格式化 + tool/result 结果摘要"
```

### Task 4: breakCard 前移到问答/审批 present 前

**Files:**
- Modify: `packages/toolkit/src/channels/channel.ts:25-26`（breakCard 签名 + 新状态行常量）
- Modify: `packages/toolkit/src/channels/feishu/reply.ts:111-140`（statusLine 参数）
- Modify: `packages/toolkit/src/channels/questions/center.ts:142-153,199-200`（settle 删 breakCard；present 前 await breakCard）
- Modify: `packages/toolkit/src/channels/approval/center.ts:96-102`（present 前 await breakCard）
- Test: `packages/toolkit/src/channels/questions/center.test.ts`、`packages/toolkit/src/channels/approval/center.test.ts`

**Interfaces:**
- Consumes: Task 2 的 channel.ts。
- Produces:
  - `ReplyHandle.breakCard?(statusLine?: string): Promise<void>`（缺省 `STATUS_BREAK`，向后兼容）
  - channel.ts 导出常量：`STATUS_WAIT_ANSWER = '⏸ 等待回答，后续输出见下方新卡片'`、`STATUS_WAIT_APPROVAL = '⏸ 等待审批，后续输出见下方新卡片'`

- [ ] **Step 1: 写失败测试**

- questions/center.test.ts：fake reply（记录调用序）+ fake presenter——断言 `breakCard(STATUS_WAIT_ANSWER)` 在 `present` 之前且被 await（present 被调用时 breakCard 已 resolve）；断言 settle（作答/跳过/超时）不再调 breakCard。
- approval/center.test.ts：断言 `breakCard(STATUS_WAIT_APPROVAL)` 在 present 前。
- feishu-reply.test.ts：`breakCard('自定义状态行')` 定格卡重放的状态行为该文案；无参调用仍 `STATUS_BREAK`。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm --filter dsh-agent-toolkit test -- center`
Expected: FAIL

- [ ] **Step 3: 实现**

channel.ts 签名 + 常量；reply.ts `breakCard(statusLine: string = STATUS_BREAK)`（STATUS_BREAK 从 cards.ts 导入现状不变，重放用 statusLine）；questions/center.ts `handleRequest` 在 `channel.presenter.present(prompt)` 前 `await rt.reply?.breakCard?.(STATUS_WAIT_ANSWER)`，`settle` 删除 reply/breakCard 两行（含注释更新）；approval/center.ts 同样插入 `await rt.reply?.breakCard?.(STATUS_WAIT_APPROVAL)`。

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm --filter dsh-agent-toolkit test`
Expected: PASS（全量，含 feishu-reply-wiring）

- [ ] **Step 5: Commit**

```bash
git add packages/toolkit/src
git commit -m "fix: breakCard 前移到问答/审批卡 present 前，修复打断时流式卡展示不全"
```

### Task 5: 提问打断集成复现测试 + 门禁 + 文档同步

**Files:**
- Test: `packages/toolkit/src/channels/questions/center.test.ts`（或新 `feishu-question-break.test.ts`）
- Modify: `docs/domains/feishu.md`

**Interfaces:**
- Consumes: Task 1-4 全部产物。

- [ ] **Step 1: 写集成复现测试**

场景：turn 进行中（已有正文段 + 过程段、打字机存量未走完——以 update 已调但 flush 节流窗口未到来模拟）→ `QuestionCenter.handleRequest` 进入 → 断言顺序：`breakCard`（含 flush + 关流 + 全量重放，旧卡内容与 segments 全量逐字节一致）先于问答卡 present；随后 settleAnswered → 继续 text-delta → 断言续写内容完整落在 breakCard 之后的新卡（carry 续写基准正确、无重播已显示段、无丢段）。本测试同时覆盖 Review Focus 第 5 条竞态。

- [ ] **Step 2: 跑测试确认通过（若失败即诊断「缺段」独立 bug 并在本任务内修复）**

Run: `pnpm --filter dsh-agent-toolkit test`
Expected: PASS

- [ ] **Step 3: 门禁**

Run: `pnpm --filter dsh-agent-toolkit typecheck; pnpm --filter dsh-agent-toolkit bundle`
Expected: 全绿

- [ ] **Step 4: 文档同步**

docs/domains/feishu.md 更新：过程区按 step 分组面板（mixed/split 双模式 + Config 三键）、tool/result 结果摘要、breakCard 前移（问答 + 审批）与新状态行文案。

- [ ] **Step 5: Commit**

```bash
git add packages/toolkit docs/domains/feishu.md
git commit -m "test+docs: 提问打断集成复现测试与 feishu 域文档同步"
```

---

## 自审记录

- Spec 覆盖：段模型/切段/渲染（Task 2、3）、Config 三键（Task 1）、tool/result（Task 3）、breakCard 前移问答+审批（Task 4）、状态行两文案（Task 4）、诊断复现测试（Task 5）、域文档同步（Task 5）。Spec 非目标（Spec B、二级折叠、text 段变更）无任务，符合。
- 类型一致性：ProcessDisplayOptions / TurnSegment.title / breakCard(statusLine?) / STATUS_WAIT_* 在 Task 1-4 间命名一致。
- 后续：用户实测 mixed/split 对比后定案（败者删除或保留开关），不在本计划。

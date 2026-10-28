# 飞书工具调用视觉与状态改造实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将飞书过程区工具调用改为分类语义条目，并按 callId 原位呈现调用中、成功、失败和取消状态。

**Architecture:** 新增无渠道依赖的纯工具展示模块，负责分类、参数白名单提取、摘要和 Markdown 条目。Outbound 继续沿用 TurnSegment 字符串段模型，以 callId 记录条目区间并原位替换；不修改飞书折叠面板和卡片同步协议。

**Tech Stack:** TypeScript、Vitest、现有 dsh channel/turn 段模型、飞书 Card 2.0 Markdown。

**Spec:** `docs/superpowers/specs/2026-10-28-feishu-tool-visual-status-design.md`

## Global Constraints

- 默认 `mixed`，过程面板保持 `expanded: false`，标题保持「思考与工具调用过程」；不做动态计数。
- 思考与工具按时间线相邻混合，不跨中途 `text` 段重排；split 仅保持既有分面行为。
- 一次正常调用只保留一个条目；不直接展示参数 JSON，不伪造行数、数量、耗时或 diff。
- 命令最多 100 字符、搜索词最多 60 字符、结果与错误摘要使用 `toolResultMaxChars`。
- `toolResults=false` 只隐藏结果详情，不停止成功/失败状态更新。
- `ask_user_question` 与 `exit_plan_mode` 不生成过程工具条目。
- 不修改 `deepseek-harness/`，不新增运行时依赖，不自动提交 git commit。

## Review Focus

- 损坏 JSON、数组/空参数、Markdown 图片或链接注入：必须安全降级且不回落原始 JSON；由 Task 1 测试锁定。
- 同段多个工具依次变长/变短、并行乱序和重复结果：只能更新对应区间且后续文本不损坏；由 Task 2 测试锁定。
- 结果落在已被正文封闭的历史段：保留原条目并在新过程尾段追加短终态提示；由 Task 3 测试锁定。
- abort/interrupted 与 `toolResults=false`：不得永久显示调用中或泄露结果详情；由 Task 3 测试锁定。
- 卡片拆卡、关流重放和默认收起：新条目不得改变现有协议；由 Task 4 回归测试锁定。

---

### Task 1: 纯工具语义展示模块

**Files:**
- Create: `packages/toolkit/src/channels/tool-presenter.ts`
- Create: `packages/toolkit/src/channels/tool-presenter.test.ts`

**Interfaces:**
- Consumes: 仅 `outbound.ts` 已有 `truncateDetail(text, max)` 的同等截断语义；为避免循环依赖，在本模块内部实现，不导入 Outbound。
- Produces:

```ts
export type ToolVisualStatus = 'running' | 'success' | 'error' | 'cancelled'
export interface ToolCallView { name: string; arguments: unknown }
export interface ToolResultView {
  status: Exclude<ToolVisualStatus, 'running'>
  text?: string
  reason?: string
  showDetail: boolean
  maxChars: number
}
export function isInteractiveTool(name: string): boolean
export function formatToolCall(call: ToolCallView): string
export function formatToolResult(call: ToolCallView, result: ToolResultView): string
export function formatToolResultNotice(call: ToolCallView, result: ToolResultView): string
```

所有格式化函数返回不含尾部空行的完整 Markdown 条目；notice 为单行短终态提示。

- [ ] **Step 1: 写分类与三种状态的失败测试**

覆盖 `read`、`write`、`edit`、`read_image`、`glob`、`grep`、`bash`/`pwsh`、`web_search`/`web_fetch`、`team_delegate`、`todo_write`、jobs、`skill`、未知工具，以及 `fs_read`/`shell`/`run_code` 别名。断言运行条目以对应状态符号和中文动作开头，包含路径/命令/查询等关键对象，不包含 `{`、`"path"` 等原始 JSON；结果条目只改变状态与摘要，不改变工具对象。

- [ ] **Step 2: 写安全降级与截断失败测试**

断言损坏 JSON、空对象、数组参数和缺字段均安全显示；`ask_user_question`、`exit_plan_mode` 被识别为交互工具；参数中的 `![x](...)`、链接和控制字符不能形成飞书图片/链接或多余段落；长命令 100 字符、长搜索词 60 字符、长路径保留文件名；敏感白名单外字段不出现。

- [ ] **Step 3: 写结果摘要失败测试**

断言 error 优先取 reason、无 reason 才取安全文本；成功/失败在 `showDetail=false` 时只显示类别完成语/失败语；空文本回退“执行完成”/“执行失败”；连续空白压平并按 maxChars 截断；notice 为单行且不含关键对象 JSON。

- [ ] **Step 4: 运行测试并确认因模块不存在而失败**

Run: `pnpm --filter dsh-agent-toolkit exec vitest run src/channels/tool-presenter.test.ts`
Expected: FAIL，无法解析 `./tool-presenter.ts`。

- [ ] **Step 5: 实现展示模块**

按 spec 分类表建立名称到类别的映射和固定交互工具集合；仅提取白名单字段，格式化两行 call/result 与单行 notice。未知工具显示原始工具名但不显示参数；没有可靠统计时只使用完成语。

- [ ] **Step 6: 运行测试并确认通过**

Run: `pnpm --filter dsh-agent-toolkit exec vitest run src/channels/tool-presenter.test.ts`
Expected: 全部 PASS。

### Task 2: Outbound 调用登记与原位状态更新

**Files:**
- Modify: `packages/toolkit/src/channels/ports.ts:96-106`
- Modify: `packages/toolkit/src/channels/outbound.ts:227-259,323-349`
- Modify: `packages/toolkit/src/channels/outbound.test.ts`
- Test: `packages/toolkit/src/channels/outbound.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `ToolCallView`、`ToolVisualStatus`、`formatToolCall`、`formatToolResult`、`isInteractiveTool`。
- Produces:

```ts
export interface TrackedToolCall {
  call: ToolCallView
  segmentIndex: number
  start: number
  end: number
  status: ToolVisualStatus
}
```

`SessionRuntime.turn.toolCalls?: Map<string, TrackedToolCall>` 替代 `toolNames`；区间基于未截尾的 runtime segment 原文。

- [ ] **Step 1: 将现有调用/结果测试改为新语义并确认失败**

保留事件构造方式，断言 `tool/call` 只追加一个运行条目；`tool/result` 后 segment 数量不变、条目数量不变、运行条目被同位置成功/失败条目替换，不再出现 `　└` 结果行或参数 JSON。

- [ ] **Step 2: 写并行、偏移与混合交替失败测试**

同段加入 read 与 shell 两个调用，按相反顺序返回不同长度结果，再追加 reasoning；断言两次替换后两个条目均正确、后续 reasoning 原样保留。覆盖思考→工具→思考→连续工具，并确认 mixed 只在相邻同类内容间合并。

- [ ] **Step 3: 写未知 callId 与重复事件失败测试**

未知 callId 不新增内容；已完成 callId 的重复 result 不重复更新；重复 callId 不覆盖既有完成状态或制造重复条目。

- [ ] **Step 4: 运行定向测试并确认失败**

Run: `pnpm --filter dsh-agent-toolkit exec vitest run src/channels/outbound.test.ts`
Expected: 新断言 FAIL，旧实现仍输出参数行和独立结果行。

- [ ] **Step 5: 实现跟踪模型与替换辅助方法**

在 `ports.ts` 引入只读类型并替换 toolNames。Outbound 追加 call 时若 map 已含 callId 则直接忽略，否则记录追加前后偏移；替换 result 时更新目标区间，并对同段 `start > 原 start` 的记录统一累加长度差。仅 running 可进入 success/error；未知或重复终态事件直接返回。

- [ ] **Step 6: 接入格式化器并保留现有快照出站**

tool/call 和正常尾段 tool/result 都调用既有 `updateSegments`；追加文本统一为条目加 `\n\n`。交互工具在 call 阶段过滤，其 result 因无记录自然忽略。同步更新 `processOf` 的 tool_call 分支复用语义格式化器，移除原始参数摘要出口。

- [ ] **Step 7: 运行定向测试并确认通过**

Run: `pnpm --filter dsh-agent-toolkit exec vitest run src/channels/tool-presenter.test.ts src/channels/outbound.test.ts`
Expected: 全部 PASS。

### Task 3: 迟到结果、取消与配置兼容

**Files:**
- Modify: `packages/toolkit/src/channels/outbound.ts`
- Modify: `packages/toolkit/src/channels/outbound.test.ts`
- Modify: `packages/toolkit/src/channels/runtime.ts:43-47`
- Modify: `packages/toolkit/src/index.ts:123-128`
- Modify: `packages/toolkit/src/index.test.ts`
- Test: `packages/toolkit/src/channels/outbound.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `toolCalls` 和替换辅助方法；Task 1 的 `formatToolResultNotice`。
- Produces: 历史段终态提示、abort/interrupted 取消定格，以及统一的 toolResults 详情开关语义。

- [ ] **Step 1: 写历史段迟到结果失败测试**

构造 call 后出现 `text` 段再返回 result；断言历史 call 不被假装原位更新，当前新增/合并的过程尾段只出现一条 `formatToolResultNotice`，正文不变。

- [ ] **Step 2: 写取消与 finalize 顺序失败测试**

对 aborted 和 interrupted 各构造 running 项，断言尾段 running 变为 `— 已取消`，recorder 中最后一次 update 先于 finalize；completed/error 不把 running 伪造成终态；历史段 running 不触发旧卡重写。

- [ ] **Step 3: 写 split 与 toolResults=false 失败测试**

split 使用同一语义条目和状态更新，不改变既有 title/按 step 分面；`toolResults=false` 仍更新成功/失败状态，但不包含 result text/reason。更新配置注释和旧“结果事件不产出任何行”测试。

- [ ] **Step 4: 运行定向测试并确认失败**

Run: `pnpm --filter dsh-agent-toolkit exec vitest run src/channels/outbound.test.ts src/index.test.ts`
Expected: 新增边界断言 FAIL。

- [ ] **Step 5: 实现边界行为**

历史段结果走 notice + `appendKind`；取消只遍历 runtime 当前尾段内 running 记录，复用区间替换并在 turn/end finalize 前排入更新。result 始终计算状态，`showDetail` 由 `processDisplay.toolResults` 控制。

- [ ] **Step 6: 运行定向测试并确认通过**

Run: `pnpm --filter dsh-agent-toolkit exec vitest run src/channels/tool-presenter.test.ts src/channels/outbound.test.ts src/channels/runtime.test.ts src/bots/index.test.ts src/index.test.ts`
Expected: 全部 PASS。

### Task 4: 飞书协议回归、文档与完整验证

**Files:**
- Modify: `packages/toolkit/src/channels/feishu/feishu-stream-integrity.test.ts`
- Modify: `packages/toolkit/src/channels/feishu/feishu-images.test.ts`（仅更新受新条目影响的 fixture）
- Modify: `packages/toolkit/src/channels/feishu/feishu-cards.test.ts`（仅更新受新条目影响的 fixture）
- Modify: `docs/domains/feishu.md:11`
- Modify: `docs/usage/` 中涉及工具结果开关的现行说明（仅当检索到旧语义）
- Test: `packages/toolkit/src/channels/feishu/*.test.ts`

**Interfaces:**
- Consumes: Tasks 1–3 的最终 Markdown 条目与状态语义。
- Produces: 可构建、可在真实飞书会话验收的插件产物与同步后的现行事实文档。

- [ ] **Step 1: 更新并补充飞书协议失败/回归测试**

将旧参数行 fixture 改为新语义条目；断言 `buildSegmentJson` 仍 `expanded:false`、静态标题不变；流式结果原位 update 后能关流重放，过程区超限仍走既有拆卡；图片净化不将工具参数文本变成图片。

- [ ] **Step 2: 运行飞书渠道测试并确认协议不回归**

Run: `pnpm --filter dsh-agent-toolkit exec vitest run src/channels/feishu`
Expected: 全部 PASS；若出现旧文案之外的协议失败，先修复实现再继续。

- [ ] **Step 3: 更新现行文档**

将工具行旧格式、独立结果行和 toolResults 旧语义替换为分类条目、原位状态、混合默认收起、交互工具过滤、迟到历史段 notice 和取消边界；不写入浏览器稿专有的右侧标签或动态计数。

- [ ] **Step 4: 运行 toolkit 全量验证**

Run: `pnpm --filter dsh-agent-toolkit test`
Expected: 全部测试通过；随后 `pnpm --filter dsh-agent-toolkit typecheck` 与 `pnpm --filter dsh-agent-toolkit bundle` 均退出码 0。

- [ ] **Step 5: 运行 usage 包回归验证**

Run: `pnpm --filter @dsh-agent-toolkit/token-usage test`
Expected: 全部通过；随后 `pnpm --filter @dsh-agent-toolkit/token-usage typecheck` 退出码 0。未修改 usage src 时不重复 bundle。

- [ ] **Step 6: 在真实飞书开发环境验收**

使用既有 link 插件与 bot 配置启动 dsh web，触发：单工具成功、命令失败、思考与多工具交替、两个并行工具、问答/计划评审。确认默认收起、展开后时间线正确、无参数 JSON、结果原位更新、独立交互卡不重复；记录实际效果供用户继续提出视觉调整。

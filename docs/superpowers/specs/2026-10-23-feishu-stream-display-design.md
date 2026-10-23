# 飞书流式卡展示优化设计（工具调用可视化 + 提问打断修复）

> 状态：设计已批准（2026-10-23）。范围 = Spec A（问题 1 工具调用可视化 + 问题 3 提问打断消息不全）；问题 2（定时任务执行结果推送飞书）为独立 Spec B，另行设计。

## 背景与问题

### 问题 1：工具调用展示

现状：过程区（reasoning + 工具调用行）合并进单一 process 段，渲染为一张折叠面板（`collapsible_panel`，标题「思考与工具调用过程」，cards.ts `buildSegmentJson`），整个 turn 混排在一个面板的一大段 markdown 里；工具行是裸文本 `🔧 name — args(120字)`（outbound.ts `TOOL_ARGS_MAX_CHARS`），且不消费宿主 `tool/result` 事件（含结果内容块与 `isError`）。

目标：按 step 分组折叠（用户裁定）；面板内展示格式化参数摘要 + 结果摘要（截断、错误标注）（用户裁定）。

### 问题 3：提问工具调用时上一条消息展示不完全

现象（用户报告，三者并存）：流式卡打字机没走完 / 定格时机不对 / 正文被截断缺段。

根因分析：

1. **打字机没走完**：打字机推进由 `update()` 事件驱动；`ask_user_question` 挂起 turn 后不再有更新事件，存量永不推进。
2. **定格时机不对**：`breakCard()` 在问答 **settle 时**才调用（questions/center.ts），提问挂起期间（最长 `feishu.questionTimeoutMs` 5 分钟）旧卡残留「⏳ 输出中…」，问答卡悬在一张进行中的卡下方，时序错乱。
3. **正文缺段**：确切根因待诊断——设计中安排复现测试先行，确认是前移即修复还是 breakCard 后 carry/基线存在独立 bug。

同病：`ApprovalCenter`（审批卡）从未调用 breakCard，审批挂起期间打字机同样停滞、审批卡顺序同样错乱。纳入本 spec 同治（用户批准）。

## 设计

### 段模型与按 step 切段（`src/channels/outbound.ts`）

`TurnSegment` 增加可选 `title?: string`；`kind` 扩展出 `'tools'`（内容仍为字符串，与 process 同型）。

- **切段时机**：`start` 帧携带 step；step 变化时后续过程内容强制开新段（不与上一 step 尾段合并），切段时写入 `title: '步骤 N'`。
- **mixed 模式**（`feishu.processPanelMode: 'mixed'`）：reasoning 与工具行同进 process 段（现状合并逻辑 + step 边界切段）。
- **split 模式**（`'split'`）：reasoning 进 process 段、工具行/结果行进 tools 段，两类段互不合并 → 同级两张独立折叠面板。某 step 无 reasoning 或无工具调用时只出对应一张。
- **新增消费 `tool/result`**：持久 session 事件（可靠、无需对账），按序向当前 step 的工具段（split）/过程段（mixed）追加结果行；文本截断 `feishu.toolResultMaxChars`（默认 200）；`isError` 用 ❌ 标记。
- 工具行格式：`🔧 **read_file** — path: src/…`；结果行：`　└ ✅ 已读取 1.2KB…` / `　└ ❌ …`。
- 对账零改动：`reconcileProcess` 只处理 process 段 reasoning；切段在 `start` 帧建 attempt 基线之前完成，顺序安全；tools 段不参与对账。

### 渲染（`src/channels/feishu/cards.ts`）

- `buildSegmentJson` 标题参数化：mixed = 现标题「思考与工具调用过程」；split = `步骤 N · 思考` / `步骤 N · 工具调用`。title 存 `segments[i].title`；重放（`buildClosedCardJson`）同源读取，cardSegs 台账不动。
- tools 段与 process 同治理：折叠面板（默认收起）、按 2 计组件数（面板 + 内嵌 markdown，`CARD_ELEMENT_LIMIT` 190）、`processMaxBytes` 截尾窗口。

### 问题 3 修复：breakCard 前移到 present 时

- `QuestionCenter.handleRequest` 在 presenter 发卡**之前** `await reply.breakCard()`（enqueue 串行链保证问答卡落在定格旧卡之后）；settle 处删除现 breakCard 调用。
- `ApprovalCenter` present 前同样 breakCard 前移。
- 状态行参数化：问答打断定格为「⏸ 等待回答，后续输出见下方新卡片」，审批打断定格为「⏸ 等待审批，后续输出见下方新卡片」。
- 诊断任务先行：写「提问/审批打断」复现测试（部分正文未打完 + 作答/审批后继续输出），确认缺段是否前移即修复；若存在独立 bug（breakCard 后 carry/基线交互），在本 spec 内一并修复。

### Config

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `feishu.processPanelMode` | `'mixed'` | `'mixed' | 'split'`；对比期供用户实测两套视觉，定案后败者删除或保留开关（届时定） |
| `feishu.toolResultMaxChars` | `200` | 工具结果摘要截断字符数 |
| `feishu.toolResults` | `true` | 关闭后退回只显调用行（不消费 tool/result） |

### 测试

- outbound 单测：step 切段、tools 段隔离、tool/result 追加与截断、isError 标记、两种模式。
- cards 单测：标题渲染、重放含 title、tools 组件数记账、截尾窗口。
- questions/approval：present 前 breakCard 调用顺序测试（mock reply handle）；settle 不再 breakCard。
- 问题 3 复现测试先行（提问打断场景）。
- 门禁：两包 test + typecheck + bundle 全绿；随后开发回路（link 插件 + 真实飞书）实测对比两套模式。

## 非目标

- 定时任务执行结果推送飞书（Spec B，另行设计）。
- 工具调用独立块 / 面板内二级折叠（飞书 collapsible_panel 不支持嵌套，已排除）。
- 正文 text 段的渲染变更。

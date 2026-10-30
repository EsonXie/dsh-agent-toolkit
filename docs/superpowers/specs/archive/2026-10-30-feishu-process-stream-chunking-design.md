# 飞书过程区前缀续卡与对账补写设计

日期：2026-10-30
状态：已确认（用户选择方案 A 并要求实施、发布补丁版本）

## 意图

修复过程区超过 `feishu.processMaxBytes` 后滑动截尾导致飞书打字机停止，以及 reasoning 在正文后结算时已封闭过程段收不到权威补齐的问题。保持现有段模型、折叠面板和确认式卡片 op 状态机，不引入历史卡重写。

## 目标

- process/tools 在同一元素内始终满足新内容为旧内容的前缀追加。
- 超过 `processMaxBytes` 时关流旧卡并从已提交偏移在新卡续写，不丢弃旧内容、不显示省略标记。
- 关流重放、breakCard、abandon 与普通过程段使用相同的 base/len/carry 语义。
- reasoning 结算目标已被正文封闭时，若权威内容以已流式内容为前缀，仅将缺失后缀追加为新过程段。

## 非目标

- 不扩大为任意历史段/历史卡原位更新。
- 不改变 mixed/split、工具条目、正文拆卡和卡片尺寸配置。
- 不保证非前缀的权威重写可安全补回；该情形继续保守跳过，避免重复输出。

## 方案

### 采用：前缀切段续卡

`planSync` 不再调用 `sliceTailByBytes`。process/tools 与 text 一样从 `tail.base` 或 `carry.base` 取未提交内容，用 `sliceByBytes` 取当前面板的前缀片段；达到 `processMaxBytes` 后设置 carry、closeCard，并在同一规划循环内以同一 segIndex 开新卡续写。

`CardSeg.base/len` 对面板同样表示本卡已提交区间；`buildClosedCardJson` 对所有封闭段按 base+len 重放，对当前尾段使用 tail.shownText，因此不再需要 processMaxBytes 参数。`abandon` 删除面板恒回卷 base=0 的特例，reshowTail=true 从 tail.base 重演，false 从 tail.base+shownText.length 续写。

删除生产代码中的 `PROCESS_OMITTED`/`sliceTailByBytes` 及对应旧语义测试。`processMaxBytes` 的配置含义改为单个过程面板在当前卡中的最大原始 UTF-8 字节数，超限续卡而非省略前文。

### 对账补写

`reconcileProcess` 仅在目标为 runtime 尾段时原位替换。目标已封闭且权威以当前 attempt 已流式文本为前缀时，将权威剩余后缀通过 `appendToSegments` 写到当前尾部之后；非前缀时返回 `skipped-closed`，不重写封闭段。

## 备选方案

- 截尾后每次整卡 replace：仍中断打字机且增加 API 与闪烁，否决。
- 仅调大 processMaxBytes：只能推迟问题，否决。

## 验证

- process/tools 跨上限及跨 flush 增长：所有 update 保持前缀追加，卡片拼接完整，无省略标记。
- 重放和废弃恢复：面板按 base/len/carry 精确续写，不整段重播。
- reasoning → text → assistant/message 权威补齐：运行态与真实假卡均出现缺失后缀；非前缀封闭段保持不动。
- 两包测试、类型检查，toolkit bundle、pack 核查；发布 `dsh-agent-toolkit@0.4.15` 后 npm view 验证。

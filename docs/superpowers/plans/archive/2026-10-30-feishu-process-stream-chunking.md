# 飞书过程区前缀续卡与对账补写实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 消除过程区超上限后的非前缀整窗更新，并补回正文封闭过程段后的权威 reasoning 缺失后缀。

**Architecture:** 在现有 `planSync` 状态机内让 process/tools 复用 text 的 base/len/carry 跨卡续写模型；不扩展历史卡更新。Outbound 对已封闭目标只追加可证明的权威后缀。

**Tech Stack:** TypeScript、Vitest、飞书 CardKit 2.0、pnpm。

**Spec:** `docs/superpowers/specs/2026-10-30-feishu-process-stream-chunking-design.md`

## Global Constraints

- 不修改 `deepseek-harness/`，不新增依赖，不自动提交 git commit。
- 同一面板元素的新内容必须以旧内容为前缀；不得再输出 `…（已省略前文）`。
- 非前缀的封闭段权威重写继续保守跳过，避免重复内容。
- 仅发布 `dsh-agent-toolkit`，版本从 0.4.14 升至 0.4.15。

## Review Focus

- 多字节字符与 emoji 切点：不得劈开 UTF-8 字符或代理对（Task 1 测试）。
- 单次 planSync 连续跨多张卡：carry 必须推进且无死循环（Task 1 测试）。
- abandon/breakCard 发生在续卡面板：不得回卷到段首造成整段重复（Task 1 测试）。
- 封闭段权威非前缀：不得重写或追加重复全文（Task 2 测试）。
- 重放只能包含本卡已提交切片，不能泄漏后续未提交内容（Task 1 测试）。

---

### Task 1: 过程段前缀续卡与恢复

**Files:**
- Modify: `packages/toolkit/src/channels/feishu/cards.ts`
- Modify: `packages/toolkit/src/channels/feishu/reply.ts`
- Test: `packages/toolkit/src/channels/feishu/feishu-cards.test.ts`
- Test: `packages/toolkit/src/channels/feishu/feishu-reply.test.ts`

**Interfaces:**
- Consumes: 现有 `StreamState.tail/carry/cardSegs`、`sliceByBytes`。
- Produces: `buildClosedCardJson(cardSegs, segments, tail, statusLine)`；`planFinalize(state, status, segments)`；process/tools 与 text 一致的 base/len/carry 语义。

- [ ] **Step 1: 将旧截尾测试改为失败的前缀续卡测试**

用 40 字节上限驱动 process 与 tools：首卡满 40 后关流，续卡从偏移 40 开始；跨 flush 增长到 70/90 字节时，每个 update 满足 `next.startsWith(previous)`，全部面板拼接等于原文且不含省略标记。补多字节/emoji 切点、单批多卡和重放 base+len 断言。

- [ ] **Step 2: 增加面板废弃恢复失败测试**

在续卡面板上触发持续 update 失败，reshowTail=true 时新卡只从当前 tail.base 重演本卡片段；200860 的 reshowTail=false 只从已确认末尾续写，不回卷到 segment 0。

- [ ] **Step 3: 运行定向测试并确认失败**

Run: `pnpm --filter dsh-agent-toolkit exec vitest run src/channels/feishu/feishu-cards.test.ts src/channels/feishu/feishu-reply.test.ts`
Expected: FAIL，旧实现产生截尾窗口、整段重放或面板 base=0。

- [ ] **Step 4: 实现前缀续卡**

`planSync` 对所有 kind 使用 content.slice(base)；面板用 sliceByBytes(elementContent, processMaxBytes) 限制当前片段，更新/插入后若仍有剩余则写 carry 并 closeCard。`buildClosedCardJson` 统一按 tail.shownText 或 base+len 重放，并移除不再使用的 processMaxBytes 参数、PROCESS_OMITTED 和 sliceTailByBytes。

- [ ] **Step 5: 对齐恢复路径**

`reply.finalize/breakCard` 适配重放函数签名；`abandon` 对面板不再强制 base=0，统一按 reshowTail 选择 tail.base 或已确认末尾。

- [ ] **Step 6: 运行定向测试并确认通过**

Run: 同 Step 3。
Expected: 全部 PASS。

### Task 2: 封闭过程段对账补写

**Files:**
- Modify: `packages/toolkit/src/channels/outbound.ts`
- Test: `packages/toolkit/src/channels/outbound.test.ts`
- Test: `packages/toolkit/src/channels/feishu/feishu-stream-integrity.test.ts`

**Interfaces:**
- Consumes: Task 1 的尾段追加同步。
- Produces: `ProcessReconcileResult` 增加 `skipped-closed`；封闭目标的前缀缺失后缀经 `appendToSegments` 追加。

- [ ] **Step 1: 写运行态与假卡失败测试**

事件序列 start → reasoning-delta('思考-前') → text-delta('正文') → assistant/message(reasoning='思考-前-权威补齐', text='正文')。断言运行态新增只含权威后缀及段落分隔的新 process 段，假卡实际收到该后缀；另断言权威非前缀时封闭段与段数均不变。

- [ ] **Step 2: 运行定向测试并确认失败**

Run: `pnpm --filter dsh-agent-toolkit exec vitest run src/channels/outbound.test.ts src/channels/feishu/feishu-stream-integrity.test.ts`
Expected: FAIL，旧实现只改已封闭运行时段，假卡无补齐 op。

- [ ] **Step 3: 实现封闭段后缀补写**

在 `reconcileProcess` 原位替换前判断 target 是否 runtime 尾段；非尾段且 authoritative.startsWith(streamed) 时 append 剩余后缀并返回 appended，否则返回 skipped-closed。尾段原位替换逻辑保持不变。

- [ ] **Step 4: 运行定向测试并确认通过**

Run: 同 Step 2。
Expected: 全部 PASS。

### Task 3: 文档、版本与发布

**Files:**
- Modify: `docs/domains/feishu.md`
- Modify: `docs/usage/config-reference.md`
- Modify: `docs/usage/feishu-bots.md`
- Modify: `packages/toolkit/package.json`
- Modify: `docs/domains/releases.md`（发布成功后）

- [ ] **Step 1: 更新现行语义和补丁版本**

将 processMaxBytes 从“截尾省略前文”改为“单卡过程片段上限，超限续卡”，记录封闭段后缀补写；版本改为 0.4.15。

- [ ] **Step 2: 运行完整门禁**

Run: `pnpm --filter dsh-agent-toolkit test`、`pnpm --filter dsh-agent-toolkit typecheck`、`pnpm --filter dsh-agent-toolkit bundle`、`pnpm --filter @dsh-agent-toolkit/token-usage test`、`pnpm --filter @dsh-agent-toolkit/token-usage typecheck`。
Expected: 全部退出码 0。

- [ ] **Step 3: 发布并核验**

Run: `powershell -File scripts/publish.ps1 -Package dsh-agent-toolkit`，人工确认输入 yes。
Expected: pack 必需文件核查通过，publish 成功，npm view 返回 0.4.15；随后在 releases.md 追加发布记录。

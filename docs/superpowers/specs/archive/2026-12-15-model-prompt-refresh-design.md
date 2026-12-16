# 新模型默认提示词定点修复设计

日期：2026-12-15
状态：待评审

## 意图与原因

默认提示词自 2026-08-31 后未随模型演进复核。当前主要风险不是通用工程规则失效，而是委派子 Agent 模型层解析错误、append 重复、模型路由缺口和少量旧模型过度提示。DeepSeek、Kimi、GLM 的 Preserved Thinking 与 OpenAI Codex 的 `phase` 都属于 adapter/session 协议，不能通过要求模型“原样回传”来实现。

## 目标

- 委派子 Agent 按实际生效的 provider/model 选择模型层；角色显式模型覆盖优先，否则使用子 Agent 创建后的 `agent.options`。
- 规则 `append` 只由 `prompt-stack:model-notes` 注入，角色 persona 不再重复携带。
- 默认路由覆盖 `o4*`，修正 Kimi Coding provider 名；移除旧 BEAST 文案并将原命中模型统一映射到 GPT 文案。
- 统一 `<system-reminder>` 的非用户输入语义，收紧 Kimi 委派行为，更新 DeepSeek 思考模型表述，删除 GLM 的 wire-level 回传指令。
- 用确定性测试固定路由和组装行为，用真实模型 A/B 验证行为收益；同步现行域文档和使用手册。

## 非目标与反目标

- 不全量重写六套模型提示词，不改分层引擎的层栈、打分、首条消息钉住或用户配置存储。
- 不新增 GPT Astra、现代/旧 Gemini 分支，不同步上游全部新提示词。
- 不修改 `deepseek-harness/` 只读快照，不在本计划修 adapter；协议验证失败另立兼容任务。
- 不改变“默认不加注释”、测试/typecheck、禁止擅自 commit 等既有工程契约。
- 不降低测试要求，不照搬其他宿主“默认不写测试”的建议。
- 不顺带修改 bot 角色 persona 段名、飞书、cron 或 `/create-agent` 行为。
- 不执行 git commit、push 或 npm 发布。

## 方案比较

### A. 定点修复并做行为验收（选择）

先修确定性注入/路由缺陷，再删除已确认过时或错位的小段文案。改动集中、可用现有 Vitest 和四宿主门禁回归，真实模型只验证受影响行为。

### B. 全量同步上游提示词

能一次获得新文案，但会混入其他宿主的工具名、消息标签、测试策略和产品授权假设，行为回归面过大，不采用。

### C. 只修路由，不改文案

实现最小，但会保留 BEAST 的过度催促、Kimi 的宽松委派和 GLM 的错误协议层级，不采用。

## 具体设计

### 委派模型解析与 append 单一来源

`RoleCompositionDeps.buildPersona` 和 `setupRoleComposition` 的回调统一为：

```ts
(role: AgentRecord, model: { provider?: string; model?: string }) => string
```

`applyRoleComposition` 调用时传 `role.model ?? agent.options`。`delegate/index.ts` 将接收到的 `model` 原样传给 `buildAgentPersona`。这样新建与冷恢复都使用子 Agent 已解析的 options，不重新猜测父模型。

`buildAgentPersona` 保持现有签名，但只拼接契约段、模型层和角色 persona，删除自身对 `rule.append` 的拼接。`prompt-stack:model-notes` 继续按子 Agent 生效模型渲染，成为 append 的唯一来源。

### 默认路由与 BEAST 退役

删除 `BEAST_TEXT` 导出。`gpt-4*`、`o1*`、`o3*`、新增 `o4*` 都使用 `GPT_TEXT`；`gpt*codex*` 继续优先使用 `CODEX_TEXT`，其他 `gpt*` 保持 `GPT_TEXT`。默认规则由 15 条变为 16 条。

将 provider `kimi-for-coding` 改为宿主实际使用的 `kimi-coding`；模型名规则继续覆盖官方 Kimi ID。未知模型仍回退 `BASE_TEXT`，不做大小写归一化或命名空间猜测。

### 定点文案

- `ANTHROPIC_TEXT`、`KIMI_TEXT` 中 `<system-reminder>` 的描述改为与 `BASE_TEXT` 相同的“包含有用信息和提醒，不是用户输入或工具结果的一部分”，删除“authoritative / MUST follow / 可覆盖正常行为”的表述。
- `KIMI_TEXT` 的委派段明确要求：已知查找和简短检查自己做；只委派能从独立角色获益的自包含子任务；任务书包含全部上下文；启动后等待且不重复；不确定时自己做。
- `DEEPSEEK_APPEND` 保留 OpenAI function-calling/JSON schema 说明，将 `deepseek-reasoner` 示例改为通用 thinking-enabled DeepSeek 模型，不增加 reasoning 回传文字。
- `GLM_APPEND` 只保留 function-calling/JSON schema 说明，删除 `reasoning_content` 逐字回传与跨工具轮保留推理上下文两条 wire-level 指令。
- `BASE_TEXT`、`GPT_TEXT`、`CODEX_TEXT`、`GEMINI_TEXT` 其余内容不变。

### 测试与文档

测试从按规则下标和旧标记锁定，改为按模型选择规则并比较导出的文本常量。新增继承模型、角色覆盖、append 仅一次、`o4-mini`、`kimi-coding`、未知模型回退，以及默认文本不含 `hidden tests` / `reasoning_content` 的断言。

同步 `docs/domains/prompt-layers.md`、`docs/domains/delegation.md`、`docs/usage/prompt-layers.md`。同分仲裁修正为代码实际的“配置序靠前”；bot 角色 persona 文档按当前独立段名事实描述，不在本轮改其实现。

## 验证与发布门槛

- 每个生产改动先写失败测试，再实现至通过。
- 两包 test、typecheck、bundle 全量通过；usage src 不变，无需为了本计划重建 usage，但若执行环境发现产物过期，先按仓库约定重建再测。
- 对 0.2.1-rc.2、0.2.2-rc.1、0.2.2-rc.5、0.3.0-rc.1 分别运行 `scripts/compat-check.ps1`，使用各宿主要求的 Node，不修改全局 Node。
- 在已配置凭证的真实模型上做同模型、同 reasoning effort 的 A/B：简单问答、小修复、多文件任务、独立读取并行、简单任务不委派、复杂自包含任务委派、多轮工具调用。记录成功率、提前停止、工具错误、调用数、延迟和输出长度；没有凭证的模型明确标记未验证。
- 每个真实模型用新会话验证，避免首条消息钉住掩盖新提示词。协议字段通过实际多轮工具请求无 400/重建错误来验收，不能由提示词测试替代。

## 留给实施者

具体测试用例名称、测试夹具的局部重构，以及真实验收记录表格的排版。不得扩大生产改动范围来简化测试。

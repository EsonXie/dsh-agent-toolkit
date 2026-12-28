# 非 Agent 团队模块开关与思考强度设计

> 2026-12-24。状态：待用户审批。
> 目标：在设置面板中控制工具箱模块是否注入非 Agent 团队 preset，并为委派、定时任务和飞书分别提供按真实模型能力解析的思考强度设置。

## 1. 背景与意图

当前 `dsh-agent-toolkit` 是全局单插件：分层提示词与委派能力全局注册，`cron_*` 工具挂到所有非子 Agent、非 cron 执行会话。用户希望 Agent 团队保持完整能力，同时能在其他 preset 中逐项关闭这些模型可见能力；token 用量统计不参与这套开关。

当前 Agent 仅保存 `provider/model`，飞书主 Agent Bot 可单独保存 `agentOptions`，委派只在角色覆盖模型时传递 `agentOptions`。宿主已经支持 `AgentOptions.reasoningEffort` 和按模型查询 `reasoning.efforts`，但各模型支持的档位不同，不能固定写死低/中/高，也不能把父会话档位无条件带给子 Agent。

本次同时解决两个问题：

1. 非 Agent 团队会话的模块能力可配置，且开关变化立即影响存量和新会话。
2. 委派、定时任务、飞书可以显式设置思考强度；不支持的档位按已确认规则降级，而不是让任务失败。

## 2. 已确认的需求

### 2.1 非 Agent 团队模块开关

- 只给实际会向其他 preset 注入模型可见能力的模块提供开关：**提示词、委派、定时任务**。
- 三个开关默认全部开启，保持升级前行为。
- Agent 团队 preset 始终豁免；其子 Agent 因继承同一 preset 也豁免。
- 无 preset 的会话按“其他 preset”处理。
- 开关只控制模型可见能力，不关闭设置页、存储、HTTP API、飞书后台或定时任务调度。
- Agents 管理、`/create-agent`、飞书和 token 用量统计不提供此类开关。
- 开关放在设置面板「Agent 工具箱」新增的“通用”页，持久化保存，立即影响存量及新会话。
- 关闭委派或定时任务后，相应工具必须从模型可见面消失，不能仅在 `execute` 中抛错。

### 2.2 Agent、委派与定时任务思考强度

- Agent 编辑器增加思考强度设置，默认“不指定”。模型可以保持“跟随默认”，思考强度仍可单独设置。
- 动态档位来自当前实际 Provider/模型的宿主模型信息，不使用固定枚举。
- Agent 的 Provider/模型未显式覆盖时，UI 根据宿主当前默认模型展示档位，但不把该默认路由固化进 Agent 记录。
- 委派不再继承父会话的思考强度，模型路由仍按现有规则继承或采用角色覆盖。
- 委派回退链：**工具指定且受支持 → Agent 配置且受支持 → 模型默认**。
- 工具显式值不受支持时回退 Agent 配置；Agent 配置未设置或同样不受支持时回退模型默认。委派不因这些已知的不支持情况失败。
- 委派结果包含最终采用的配置来源、最终档位（或模型默认）以及降级信息，让主 Agent 不会误以为不受支持的显式值已经生效。
- 定时任务回退链：**Agent 配置且受支持 → 模型默认**。角色任务使用对应 Agent 配置，主 Agent 任务使用 `main` Agent 配置。
- 定时任务与委派共用 Agent 的思考强度，不另设任务级字段。

### 2.3 飞书思考强度

- 每个飞书 Bot 都有独立的思考强度设置，保存在 Bot 记录中，与 Agent 的委派/定时任务配置互不复用。
- 主 Agent Bot 和角色 Bot 都提供该设置。
- 主 Agent Bot 按自己的 Provider/模型展示动态档位；角色 Bot 按绑定 Agent 的实际模型展示动态档位。
- 飞书回退链：**Bot 配置且受支持 → 模型默认**，不回退到 Agent 的思考强度。

## 3. 方案比较与选择

### 方案 A：统一策略层 + 运行面门控（已选择）

新增共享的模块设置源、preset 判定与思考强度解析器。提示词在组装时按当前会话和开关决定输出；委派与 cron 工具按 Agent scope 挂载/摘除；设置变化统一协调存量 Agent。UI 通过 Node 半 API 查询实际模型档位。

优点是行为一致、存量会话可可靠更新、回退规则可集中测试。代价是需要抽出共享逻辑，并完整处理 Agent 创建、设置变化、HMR 和卸载。

### 方案 B：各模块分别实现

三个模块各自保存开关、处理存量 Agent；委派、定时任务和飞书分别查询模型信息并实现回退。初期共享代码较少，但同一套动态档位和回退逻辑会重复三遍，容易产生入口间行为差异。

选择 A，因为本次需求的核心是跨模块一致行为，而不是三个互不相干的局部功能。

## 4. 模块设置与 preset 门控

### 4.1 设置存储与 API

在现有 `dsh_agent_toolkit` 存储域中增加一份结构化设置记录，逻辑模型为：

```ts
interface OtherPresetModuleSettings {
  prompt: boolean
  delegate: boolean
  schedule: boolean
}
```

- 缺失记录或缺失字段均视为 `true`；存储读取后归一化为完整对象。
- 使用带订阅的内存视图：持久化成功后更新内存并通知订阅者，顺序与现有 `LayerSource` 一致。
- Node 半提供 GET/PUT API；PUT 只接受完整三字段布尔对象，成功后返回归一化结果。
- 不新增 `cordis.yml` 配置项；现有 `Config` 中的 `agentTeamPreset.id` 继续作为 Agent 团队身份来源。
- 设置页“通用”tab 展示三个“在其他 preset 中启用”开关，使用共享保存反馈与错误呈现。

### 4.2 会话分类

共享判定器以 Agent 实际组合的 preset 为准，通过可选 `agentPresets.composedPreset(agent.ctx)` 读取：

- 等于 `agentTeamPreset.id`：Agent 团队，始终启用三个模块。
- 其他 id、无 preset、`agentPresets` 服务缺席：非 Agent 团队，按开关处理。
- 子 Agent 不按 `origin === 'subagent'` 一概豁免，仍读实际组合 preset；Agent 团队子 Agent 因继承而命中豁免。
- 飞书和定时任务自建会话仍按现有逻辑挂 Agent 团队；若部署关闭了 Agent 团队 preset，则按实际无 preset 会话处理，不虚构豁免。

### 4.3 各模块门控范围

**提示词**

- 关闭后，非 Agent 团队会话不再输出本插件的 `base`、可编辑层、`model-notes` 和 identity 覆盖。
- `system-prompt/assemble` waterfall 不再对这些会话改写上述内容或首条消息模型钉住结果；其他宿主段不受影响。
- Agent 团队主会话维持现状；Agent 团队子 Agent 继续沿用现有“base/可编辑层隔离、model-notes 按子模型保留”语义。

**委派**

- 关闭后，非 Agent 团队会话不可见 `team_delegate`，团队名册段同时为空，因此不能再发起新的角色委派。
- 已存在子 Agent 的 role persona 与工具白名单继续保留；冷恢复仍按既有 role composition 重放历史约束。开关不得摘除这些限制，否则会把既有子 Agent 从角色白名单扩大为完整 preset 工具面。
- 委派路由存储、查询 API、委派卡渲染和 Agent 注册表继续存在；已有历史委派结果仍可回放。
- 工具从全局单次注册改为可控的 Agent scope 贡献，或采用能达到同等可见性语义的共享挂载器。无论具体实现如何，Agents 工具名册仍需列出 `team_delegate` 供白名单配置，不能因改为 scope 注册而意外丢失该配置项。

**定时任务**

- 关闭后，仅从非 Agent 团队会话摘除 `cron_task_create/list/update/delete/trigger`。
- 调度器、rearm/tick、任务执行、运行历史、HTTP API 和设置页继续运行；既有任务不因开关暂停或删除。
- cron 执行会话上的任务来源段与工具排除规则保持现状。

### 4.4 存量会话与生命周期

- 共享挂载协调器覆盖 `agent/created`、`agents.list()` 存量枚举、设置变化和插件卸载。
- 开关变化对存量 Agent 幂等挂载/摘除；同一 Agent 同一模块不得重复注册。
- HMR 重挂不得遗留旧工具或重复监听；卸载后不得残留 Agent scope 贡献。
- 已经在执行的工具调用不被开关 retroactively 取消；开关决定后续模型请求的工具与提示词面。
- 委派开关只关闭新的委派入口，不 retroactively 改写既有子 Agent 的 role persona/白名单，也不阻止冷恢复重放这些安全约束。
- 提示词和工具可见性必须在后续模型请求前完成更新，不能以“调用时拒绝”代替不可见。

## 5. 思考强度数据模型与 UI

### 5.1 持久化字段

- `AgentRecord` 增加顶层可选 `reasoningEffort?: string`，独立于可选 `model`，因此模型跟随默认时仍能保存显式档位。
- `BotRecord` 增加顶层可选 `reasoningEffort?: string`，与 `agentOptions` 和 Agent 配置分离。
- 两者均只接受非空字符串；“不指定”通过省略字段表示。存量记录缺字段，无需迁移。
- Agents 与 Bots 的现有创建/更新 API 接受并持久化字段；服务端保留字段的现有剥离与校验规则不变。

### 5.2 动态档位查询

Node 半提供共享查询能力，输入实际 `provider/model`，调用 `ctx.llm.resolveModelInfo()`，返回：

- 实际路由；
- `reasoning.efforts` 的 `id/name/description`；
- 可选的模型默认档位说明；
- 模型是否根本不支持显式思考强度。

另提供读取宿主当前默认路由的能力，供“跟随默认”的 Agent 与角色 Bot 使用。浏览器半不得复制固定档位表。

### 5.3 Agent 编辑器

- 模型区新增“思考强度”下拉，首项为“默认（不指定）”。
- 显式模型使用所选路由；跟随默认使用宿主当前默认路由。
- 修改思考强度不改变 Provider/模型字段；跟随默认的记录保存后仍然跟随默认。
- 用户主动切换 Provider/模型时，将思考强度重置为“不指定”，避免把旧模型档位误带到新模型。
- 已保存档位不在当前模型支持清单时，保留并明确标示“运行时将降级到模型默认”，不得在打开或保存编辑器时静默清除。
- 模型信息查询失败时展示错误并保留已保存配置，不伪造固定选项。

### 5.4 Bot 表单

- 主 Agent Bot 与角色 Bot 均显示独立的“思考强度”设置。
- 主 Agent Bot 使用自身 `agentOptions` 路由；角色 Bot 使用 `role.model ?? 宿主默认模型`，但只把 `reasoningEffort` 保存到 Bot，不改写 Agent。
- 切换主 Agent Bot 的 Provider/模型时重置 Bot 档位；角色 Agent 的模型变化不复制或固化到 Bot。
- 不支持档位的回显、查询失败和保存语义与 Agent 编辑器一致。

## 6. 统一思考强度解析器

共享解析器接收实际路由和有序候选值，使用 `resolveModelInfo()` 的真实 `reasoning.efforts` 校验：

```ts
type EffortSource = 'tool' | 'agent' | 'bot' | 'default'

interface ResolvedEffort {
  reasoningEffort?: string
  source: EffortSource
  rejected: Array<{ source: 'tool' | 'agent' | 'bot'; value: string }>
}
```

- 候选缺省则跳过；首个受支持候选生效。
- 所有候选均缺省或不受支持时，`reasoningEffort` 为 `undefined`、`source` 为 `default`。
- 模型无 `reasoning` 或支持清单为空时，所有显式候选都视为不受支持。
- “模型默认”指**最终模型请求不包含 `reasoningEffort`**，让宿主/适配器解析默认值；不把 `defaultEffort` 当作普通显式覆盖写回。仅省略顶层 `agentOptions` 不足以表达该语义，因为宿主可能从父会话或持久请求头恢复旧档位。
- `resolveModelInfo()` 自身抛错不属于“档位不受支持”：保留原始错误并终止本次创建/委派，不能把模型目录或适配器故障伪装成默认降级。
- 解析在 `startActivation` 或 Agent create/resume 前完成，确保不支持的工具参数不会先进入宿主请求。

各入口候选与路由：

| 入口 | 实际路由 | 有序候选 |
| --- | --- | --- |
| `team_delegate` | `role.model ?? parentAgentOptionsForDelegation(parent)` 的 Provider/模型 | 工具参数 → Agent 配置 |
| 定时任务角色 | `role.model ?? 宿主默认模型` | Agent 配置 |
| 定时任务 main | 宿主默认模型 | `main` Agent 配置 |
| 飞书角色 Bot | `role.model ?? 宿主默认模型` | Bot 配置 |
| 飞书主 Agent Bot | `bot.agentOptions ?? 宿主默认模型` | Bot 配置 |

委派的父路由必须调用宿主同名 `parentAgentOptionsForDelegation(parent)` 获取，与真实子 Agent 路由解析同源：优先最新 `request/header` 的 Provider/模型，仅在首条请求前回退创建时 `parent.options`。不能直接读 `parent.options`，否则用户在会话中切换模型后会按旧模型错误校验档位。角色未覆盖模型时，将这份完整父路由显式传入子 Agent `agentOptions`，使外部 provider 也消费同一路由，而不是各自猜测部署默认。解析后仍得不到完整 Provider/模型属于真实配置/能力错误，响亮失败，不用宿主默认模型冒充子 Agent 实际路由。

### 6.1 清除父会话与历史会话继承

宿主有两条恢复旧档位的路径：`resolveChildAgentOptions()` 会在同路由且请求未指定档位时继承父会话；Agent create/resume 还可能从持久 `request/header` 恢复同路由的显式旧档位。seeded/fork 子会话尤其不能仅靠 `reasoningEffort: undefined`，因为 `?? persistedReasoningEffort` 与 JSON 边界都会让它重新落到历史值。

因此采用两层处理：

- 解析得到有效显式档位时，通过本次 `agentOptions.reasoningEffort` 传递，覆盖父会话或持久旧值。
- 解析结果为 `default` 时，在该次创建的子 Agent/会话 scope 注册最终 `agent/request` 覆盖：等待下游组装完成后移除 `reasoningEffort`，保证实际请求回到模型默认。该覆盖随子 Agent/会话生命周期销毁，必须位于最终请求改写层，不能注册成全局监听，也不能影响其他会话。

这一覆盖统一处理 spawn、seeded/fork、定时任务冷恢复和飞书冷恢复；不能只测试全新 spawn。角色换路由时仍可保留宿主自身的换路由清理作为防御，但不以它替代最终请求断言。

委派输出/presentationMeta 在现有 `provider/model` 之外携带最终 `reasoningEffort`（默认时省略）、`source` 与 `rejected`；工具结果中的降级说明包含被拒绝的来源和值。浏览器卡可继续以 generic/现有芯片为主，本期不强制新增档位芯片。

### 6.2 生效时机

- 委派在每次调用时解析，Agent 配置修改影响下一次委派。
- 定时任务在每次执行会话创建/恢复时解析。
- 飞书沿用现有 Bot 会话模型装配语义：新建和冷恢复应用最新配置；活跃复用或接管已存活会话时不中途改写其模型选项。需要立即切换时沿用 `/new` 或冷恢复路径。
- 冷恢复时若最新配置解析为 `default`，必须移除持久请求头可能恢复的旧显式档位，不能让“不指定”意外恢复上次的高/低档位。
- 不使用全局 `agent/request` 改写；仅允许 §6.1 所述本次新建/恢复子 Agent 或会话的 scoped 最终覆盖。

## 7. 非目标与反目标

- 不为宿主 preset YAML 的每个插件条目提供开关。
- 不提供飞书、token 用量、Agents 管理或 `/create-agent` 的“其他 preset”开关。
- 不让模块开关暂停飞书后台、定时任务调度或删除历史数据。
- 不固定思考强度枚举，不在浏览器半维护另一份模型能力表。
- 不让子 Agent 继承父会话思考强度。
- 不在已知不支持档位时直接让委派、定时任务或飞书失败。
- 不把模型信息查询故障、未知 Provider 等真实错误吞成“使用默认档位”。
- 不静默删除用户已保存但当前不受支持的配置。
- 不在本次改造中重设计时任务 UI、飞书会话模型切换或委派卡视觉。

## 8. 测试与验收

### 8.1 设置与门控

- 设置记录缺省/缺字段归一化为全 `true`，GET/PUT 校验、持久化与订阅顺序正确。
- Agent 团队、其他 preset、无 preset、服务缺席、Agent 团队子 Agent 的分类测试。
- 提示词关闭后非 Agent 团队的各段与 identity 覆盖消失，Agent 团队原样保留。
- 委派关闭后工具和团队段同时不可见；既有/冷恢复子 Agent 的 role 白名单与 persona 保留，重新开启后新委派恢复。
- cron 开关对存量/新建 Agent 幂等挂载与摘除，后台任务仍按计划执行。
- 设置变化、`agents.list()`、HMR 与卸载均无重复或残留注册。
- Agents 工具名册仍包含可配置的委派工具。

### 8.2 思考强度

- 解析器覆盖：首个候选有效、工具无效回退 Agent、Agent 无效回退默认、两者均无效、模型不支持 reasoning、缺省候选。
- 委派使用 `parentAgentOptionsForDelegation` 的最新路由；同路由与换路由、全新 spawn 与 seeded/fork 的默认结果都不继承父档位。
- 定时任务与飞书冷恢复在最新配置为默认时不恢复持久旧档位；有效新配置则覆盖旧档位。
- 委派结果与 presentationMeta 包含来源、最终值和全部 rejected 信息。
- 定时任务角色/main 使用正确 Agent 配置；飞书角色/main 只使用 Bot 配置。
- 模型信息查询错误原样传播，不进入默认降级。
- Agent/Bot 存储 schema 接受可选非空字段，空字符串拒绝，旧记录无需迁移。
- UI 覆盖跟随默认不固化路由、动态档位、主动换模型重置、不支持值保留提示、查询失败保留配置、两类 Bot 均可编辑。

### 8.3 验证

按仓库门禁运行两包测试、typecheck、bundle；usage 无源码改动时仍按既有顺序验证。完成后运行四宿主兼容门禁，重点验证真实 preset 组合中的工具可见性、设置变化与委派 `agentOptions.reasoningEffort`。

手工验收至少覆盖：

1. standard 会话关闭委派后工具消失，Agent 团队及子 Agent 仍可使用。
2. standard 会话关闭 cron 后工具消失，既有定时任务仍触发。
3. standard 会话关闭提示词后恢复宿主提示面，Agent 团队不受影响。
4. 委派分别传入有效、无效档位，验证工具 → Agent → 默认回退链和结果说明。
5. Agent 保持跟随默认时设置档位，验证定时任务使用 Agent 配置、飞书使用独立 Bot 配置。

## 9. 文档同步

实施时同步 `docs/domains/agents.md`、`delegation.md`、`schedule.md`、`feishu.md` 与 `docs/usage/`；发布后在 `docs/domains/releases.md` 追加记录。本设计实施并发布后移入 `docs/superpowers/specs/archive/`。
